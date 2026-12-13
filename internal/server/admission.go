package server

import (
	"context"
	"encoding/json"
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
	var identity string
	if req.Rejoin != "" {
		proof, err := s.lk.ReadRejoin(req.Rejoin)
		if err != nil || proof.Room != room {
			writeError(w, http.StatusBadRequest, "invalid_rejoin", "Join the call again.")
			return
		}
		identity = proof.Identity
	}
	if req.Key == "" {
		if identity != "" && s.rejoinGuest(w, r, room, name, identity) {
			return
		}
		wait := time.Duration(0)
		if req.Wait {
			wait = s.wait
		}
		s.admitGuest(w, r, room, name, identity, req.Request, wait)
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
	s.issue(w, room, name, identity, rtc.RoleMember, state)
}

// rejoinGuest answers a guest coming back after their connection broke, and
// reports whether it did. A guest the room has no record of goes through
// admission again, keeping their identity.
func (s *Server) rejoinGuest(w http.ResponseWriter, r *http.Request, room, name, identity string) bool {
	admitted, removed := s.hub.Returning(room, identity)
	if removed {
		writeError(w, http.StatusForbidden, "removed", "A host removed you from this call.")
		return true
	}
	if !admitted {
		return false
	}
	presence, err := s.lk.Presence(r.Context(), room)
	if err != nil {
		s.livekitFailed(w, "check room", err)
		return true
	}
	s.issue(w, room, name, identity, rtc.RoleGuest, presence.Room)
	return true
}

// admitGuest lets a guest in once a host is there or answers. identity is
// empty for a new guest, who gets a new one.
func (s *Server) admitGuest(w http.ResponseWriter, r *http.Request, room, name, identity, request string, wait time.Duration) {
	ctx := r.Context()
	deadline := time.Now().Add(wait)
	if request != "" {
		if k, ok := s.hub.Resume(room, request); ok {
			s.awaitAnswer(w, r, room, name, identity, k, deadline)
			return
		}
		// The request expired. Start again as if it never existed.
	}
	for {
		presence, err := s.lk.Presence(ctx, room)
		if err != nil {
			s.livekitFailed(w, "check room", err)
			return
		}
		s.hub.Load(room, presence.Locked, rtc.Identities(presence.People))
		switch {
		case presence.Locked:
			k, err := s.hub.Knock(room, name)
			if err != nil {
				writeError(w, http.StatusTooManyRequests, "too_many_knocks", "Too many people are asking to join. Try again later.")
				return
			}
			s.announceKnocks(room)
			s.awaitAnswer(w, r, room, name, identity, k, deadline)
			return
		case presence.MemberPresent:
			s.issue(w, room, name, identity, rtc.RoleGuest, presence.Room)
			return
		}

		remaining := time.Until(deadline)
		if remaining <= 0 {
			writeError(w, http.StatusConflict, "waiting_for_host", "The host has not arrived yet.")
			return
		}
		timer := time.NewTimer(remaining)
		select {
		case <-s.hub.HostArrival(room):
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return
		}
		timer.Stop()
	}
}

// awaitAnswer waits for a host to answer a request to join.
func (s *Server) awaitAnswer(w http.ResponseWriter, r *http.Request, room, name, identity string, k *rooms.Knock, deadline time.Time) {
	switch s.hub.Wait(r.Context(), room, k, time.Until(deadline)) {
	case rooms.Admitted:
		presence, err := s.lk.Presence(r.Context(), room)
		if err != nil {
			s.livekitFailed(w, "check room", err)
			return
		}
		s.issue(w, room, name, identity, rtc.RoleGuest, presence.Room)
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

// issue writes a join token, and a proof to rejoin with, for a participant in
// a room in state. identity is empty for a new participant, who gets a new
// one. A guest's identity is admitted before the token exists, so a host's
// answer to let someone into a locked room holds when they connect.
func (s *Server) issue(w http.ResponseWriter, room, name, identity string, role rtc.Role, state rtc.Room) {
	// Someone coming back may still be counted in the room, on the connection
	// that broke. LiveKit replaces it when they connect again.
	if state.Participants >= s.cfg.MaxParticipants && identity == "" {
		writeError(w, http.StatusConflict, "room_full", "This room is full.")
		return
	}
	var err error
	if identity == "" {
		identity, err = rtc.NewIdentity()
	}
	if err == nil && role == rtc.RoleGuest {
		s.hub.Admit(room, identity)
	}
	var token, rejoin string
	if err == nil {
		token, err = s.lk.JoinToken(room, identity, name, role)
	}
	if err == nil {
		rejoin, err = s.lk.RejoinProof(room, identity, role)
	}
	if err != nil {
		s.log.Error("issue join token", "error", err)
		writeError(w, http.StatusInternalServerError, "internal", "Could not join the room.")
		return
	}
	s.metrics.tokens.Inc(string(role))
	writeJSON(w, http.StatusOK, joinResponse{URL: s.cfg.LiveKitURL, Token: token, Role: role, Rejoin: rejoin})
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
