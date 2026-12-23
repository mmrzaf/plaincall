package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/mmrzaf/plaincall/internal/rooms"
	"github.com/mmrzaf/plaincall/internal/rtc"
)

// KnocksTopic is the data-message topic on which hosts receive the list of
// people asking to join. The server sends it, so no participant can forge it.
const KnocksTopic = "plaincall.knocks"

// announceTimeout bounds telling hosts about join requests.
const announceTimeout = 5 * time.Second

// joiner is someone asking to join a room.
type joiner struct {
	room, name, identity string
	// returning is true for someone who proved they were in the room before.
	returning bool
}

// join issues a LiveKit token. Members present a key and may always join.
// Guests join an unlocked room while a host is in it. A locked room makes them
// ask, and a host lets them in or turns them away.
//
// A guest's request that asks to wait does so for up to s.wait until a host
// arrives or answers, then tells the browser to ask again, so admission is
// immediate without polling.
//
// A browser whose connection broke presents its rejoin proof and comes back
// as the same participant. A guest who was let in is let in again, even into
// a locked room with no host, like guests who never dropped. A removed guest
// stays out.
func (s *Server) join(w http.ResponseWriter, r *http.Request) {
	var req joinRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	room, ok := normalizeRoom(req.Room)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid_room", "Room names use 3 to 48 letters, digits and hyphens.")
		return
	}
	name, ok := cleanName(req.Name)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid_name", "Enter a name of up to 40 characters.")
		return
	}
	j := joiner{room: room, name: name}
	if req.Rejoin != "" {
		proof, err := s.lk.ReadRejoin(req.Rejoin)
		if err != nil || proof.Room != room {
			writeError(w, http.StatusBadRequest, "invalid_rejoin", "Join the call again.")
			return
		}
		j.identity, j.returning = proof.Identity, true
	} else {
		identity, err := rtc.NewIdentity()
		if err != nil {
			s.joinFailed(w, err)
			return
		}
		j.identity = identity
	}
	if req.Key == "" {
		if j.returning && s.rejoinGuest(w, r, j) {
			return
		}
		wait := time.Duration(0)
		if req.Wait {
			wait = s.wait
		}
		s.admitGuest(w, r, j, req.Request, wait)
		return
	}
	label, ok := s.authenticate(w, r, req.Key)
	if !ok {
		return
	}
	s.log.Info("member joining", "room", room, "key", label)
	state, err := s.lk.OpenRoom(r.Context(), room, s.cfg.MaxParticipants)
	if err != nil {
		s.livekitFailed(w, "open room", err)
		return
	}
	s.expectWebhooks()
	if s.full(w, j, state) {
		return
	}
	s.issue(w, j, rtc.RoleMember)
}

// look reads the room from LiveKit, tells the hub, and reports whether guests
// have to ask to join. It writes the error response itself when LiveKit does
// not answer.
func (s *Server) look(w http.ResponseWriter, r *http.Request, room string) (presence rtc.Presence, locked, ok bool) {
	presence, err := s.lk.Presence(r.Context(), room)
	if err != nil {
		s.livekitFailed(w, "check room", err)
		return presence, false, false
	}
	return presence, s.hub.Load(room, live(presence)), true
}

// live is a room's presence as the hub takes it.
func live(p rtc.Presence) rooms.Live {
	return rooms.Live{SID: p.SID, Locked: p.Locked, Present: rtc.Identities(p.People)}
}

// rejoinGuest answers a guest coming back after their connection broke, and
// reports whether it did. A guest the room has no record of goes through
// admission again, keeping their identity.
func (s *Server) rejoinGuest(w http.ResponseWriter, r *http.Request, j joiner) bool {
	presence, _, ok := s.look(w, r, j.room)
	if !ok {
		return true
	}
	admitted, removed := s.hub.Returning(j.room, j.identity)
	if removed {
		writeError(w, http.StatusForbidden, "removed", "A host removed you from this call.")
		return true
	}
	if !admitted || presence.SID == "" {
		return false
	}
	s.issue(w, j, rtc.RoleGuest)
	return true
}

// admitGuest lets a guest in once a host is there or answers.
func (s *Server) admitGuest(w http.ResponseWriter, r *http.Request, j joiner, request string, wait time.Duration) {
	waiting, stop := s.waitContext(r.Context(), wait)
	defer stop()
	if request != "" {
		if k, ok := s.hub.Resume(j.room, request); ok {
			s.awaitAnswer(waiting, w, r, j, k)
			return
		}
		// The request expired. Start again as if it never existed.
	}
	// The hub decides whether the room is locked, and its record may change
	// between any two steps here. Whenever it did, look again.
	for {
		arrived, unwatch := s.hub.WatchHost(j.room)
		presence, locked, ok := s.look(w, r, j.room)
		if !ok {
			unwatch()
			return
		}
		switch {
		case locked:
			unwatch()
			k, err := s.hub.Knock(j.room, j.name)
			if errors.Is(err, rooms.ErrNotLocked) {
				continue
			}
			if err != nil {
				writeError(w, http.StatusTooManyRequests, "too_many_knocks", "Too many people are asking to join. Try again later.")
				return
			}
			s.announceKnocks(j.room)
			s.awaitAnswer(waiting, w, r, j, k)
			return
		case presence.MemberPresent:
			unwatch()
			if s.full(w, j, presence.Room) {
				return
			}
			if !s.hub.AdmitUnlocked(j.room, j.identity) {
				continue
			}
			s.issue(w, j, rtc.RoleGuest)
			return
		}

		if waiting.Err() == nil {
			select {
			case <-arrived:
			case <-waiting.Done():
			}
			unwatch()
			if r.Context().Err() != nil {
				return
			}
			continue
		}
		unwatch()
		writeError(w, http.StatusConflict, "waiting_for_host", "The host has not arrived yet.")
		return
	}
}

// waitContext bounds how long a guest's request may wait. It also ends when
// the guest goes away and when the server shuts down.
func (s *Server) waitContext(ctx context.Context, wait time.Duration) (context.Context, func()) {
	ctx, cancel := context.WithTimeout(ctx, wait)
	stop := context.AfterFunc(s.draining, cancel)
	return ctx, func() { stop(); cancel() }
}

// awaitAnswer waits for a host to answer a request to join.
func (s *Server) awaitAnswer(waiting context.Context, w http.ResponseWriter, r *http.Request, j joiner, k *rooms.Knock) {
	switch s.hub.Wait(waiting, j.room, k) {
	case rooms.Admitted:
		presence, _, ok := s.look(w, r, j.room)
		if !ok || s.full(w, j, presence.Room) {
			return
		}
		s.hub.Admit(j.room, j.identity)
		s.issue(w, j, rtc.RoleGuest)
	case rooms.Denied:
		writeError(w, http.StatusForbidden, "denied", "A host did not let you in.")
	case rooms.Gone:
		writeError(w, http.StatusConflict, "waiting_for_host", "The host has not arrived yet.")
	default:
		if r.Context().Err() != nil {
			return
		}
		writeJSON(w, http.StatusConflict, apiError{Code: "knocking", Message: "Waiting for a host to let you in.", Request: k.ID})
	}
}

// full refuses a newcomer when the room has no place left, and reports whether
// it did. Someone coming back may still be counted in the room, on the
// connection that broke. LiveKit replaces it when they connect again.
func (s *Server) full(w http.ResponseWriter, j joiner, state rtc.Room) bool {
	if j.returning || state.Participants < s.cfg.MaxParticipants {
		return false
	}
	writeError(w, http.StatusConflict, "room_full", "This room is full.")
	return true
}

// issue writes a join token, and a proof to rejoin with. A guest must be
// admitted to the hub before, so that being let into a locked room holds when
// they connect.
func (s *Server) issue(w http.ResponseWriter, j joiner, role rtc.Role) {
	token, err := s.lk.JoinToken(j.room, j.identity, j.name, role)
	if err != nil {
		s.joinFailed(w, err)
		return
	}
	rejoin, err := s.lk.RejoinProof(j.room, j.identity, role)
	if err != nil {
		s.joinFailed(w, err)
		return
	}
	s.metrics.tokens.Inc(string(role))
	writeJSON(w, http.StatusOK, joinResponse{URL: s.cfg.LiveKitURL, Token: token, Role: role, Rejoin: rejoin})
}

func (s *Server) joinFailed(w http.ResponseWriter, err error) {
	s.log.Error("issue join token", "error", err)
	writeError(w, http.StatusInternalServerError, "internal", "Could not join the room.")
}

// announceKnocks sends the room's pending requests to every host in it.
func (s *Server) announceKnocks(room string) {
	ctx, cancel := context.WithTimeout(context.Background(), announceTimeout)
	defer cancel()
	people, err := s.lk.People(ctx, room)
	if err != nil {
		s.log.Warn("list hosts for join requests", "room", room, "error", err)
		return
	}
	var hosts []string
	for _, p := range people {
		if p.Role == rtc.RoleMember {
			hosts = append(hosts, p.Identity)
		}
	}
	if len(hosts) == 0 {
		return
	}
	data, err := json.Marshal(s.hub.Pending(room))
	if err != nil {
		s.log.Error("encode join requests", "error", err)
		return
	}
	if err := s.lk.SendData(ctx, room, KnocksTopic, data, hosts); err != nil {
		s.log.Warn("tell hosts about join requests", "room", room, "error", err)
	}
}
