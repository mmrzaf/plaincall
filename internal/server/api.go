package server

import (
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"strings"

	"github.com/mmrzaf/plaincall/internal/rtc"
)

const maxBodyBytes = 4 << 10

type apiError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	// Request names a pending request to join, for the "knocking" code.
	Request string `json:"request,omitempty"`
}

type joinRequest struct {
	Room string `json:"room"`
	Name string `json:"name"`
	Key  string `json:"key"`
	// Request continues a pending request to join a locked room.
	Request string `json:"request"`
	// Wait lets a guest's request wait for a host to arrive or answer. The
	// first request answers at once, so the browser can say what is going on.
	Wait bool `json:"wait"`
	// Rejoin is the proof from an earlier join to this room, presented after
	// the connection broke, to come back as the same participant.
	Rejoin string `json:"rejoin"`
}

type joinResponse struct {
	URL   string   `json:"url"`
	Token string   `json:"token"`
	Role  rtc.Role `json:"role"`
	// Rejoin lets this browser come back as the same participant if its
	// connection breaks.
	Rejoin string `json:"rejoin"`
}

type kickRequest struct {
	Identity string `json:"identity"`
}

// muteRequest names one person, or asks to mute every guest.
type muteRequest struct {
	Identity string `json:"identity"`
	All      bool   `json:"all"`
}

type muteResponse struct {
	Muted int `json:"muted"`
}

type lockRequest struct {
	Locked bool `json:"locked"`
}

type answerRequest struct {
	Admit bool `json:"admit"`
}

// limited applies the per-address request limit to an API handler.
func (s *Server) limited(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.requests.Allow(s.limitKey(r)) {
			writeError(w, http.StatusTooManyRequests, "rate_limited", "Too many requests. Wait a moment and try again.")
			return
		}
		next(w, r)
	}
}

func (s *Server) kick(w http.ResponseWriter, r *http.Request) {
	room, label, ok := s.memberRequest(w, r)
	if !ok {
		return
	}
	var req kickRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	if req.Identity == "" || len(req.Identity) > 128 {
		writeError(w, http.StatusBadRequest, "invalid_identity", "Choose a participant to remove.")
		return
	}
	// Refuse the identity before disconnecting it, so the token it holds
	// cannot bring it straight back.
	s.hub.Remove(room, req.Identity)
	if err := s.lk.Remove(r.Context(), room, req.Identity); err != nil {
		s.livekitFailed(w, "remove participant", err)
		return
	}
	s.log.Info("participant removed", "room", room, "key", label)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) mute(w http.ResponseWriter, r *http.Request) {
	room, label, ok := s.memberRequest(w, r)
	if !ok {
		return
	}
	var req muteRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	if req.All == (req.Identity != "") || len(req.Identity) > 128 {
		writeError(w, http.StatusBadRequest, "invalid_target", "Choose one person, or all guests.")
		return
	}
	muted := 1
	var err error
	if req.All {
		muted, err = s.lk.MuteGuests(r.Context(), room)
	} else {
		err = s.lk.MuteMicrophone(r.Context(), room, req.Identity)
	}
	if err != nil {
		s.livekitFailed(w, "mute", err)
		return
	}
	s.log.Info("microphones muted", "room", room, "all", req.All, "key", label)
	writeJSON(w, http.StatusOK, muteResponse{Muted: muted})
}

func (s *Server) end(w http.ResponseWriter, r *http.Request) {
	room, label, ok := s.memberRequest(w, r)
	if !ok {
		return
	}
	if err := s.lk.End(r.Context(), room); err != nil {
		s.livekitFailed(w, "end room", err)
		return
	}
	s.hub.Forget(room, "")
	s.log.Info("room ended", "room", room, "key", label)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) lock(w http.ResponseWriter, r *http.Request) {
	room, label, ok := s.memberRequest(w, r)
	if !ok {
		return
	}
	var req lockRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	presence, err := s.lk.Presence(r.Context(), room)
	if err == nil && presence.SID == "" {
		err = rtc.ErrNotFound
	}
	if err != nil {
		s.livekitFailed(w, "check room", err)
		return
	}
	// The hub applies the new rule before LiveKit stores it, so nobody slips
	// in between. Locking admits exactly the people inside now.
	change := live(presence)
	change.Locked = req.Locked
	s.hub.SetLocked(room, change)
	if err := s.lk.SetLocked(r.Context(), room, req.Locked); err != nil {
		s.hub.Invalidate(room)
		s.livekitFailed(w, "set room lock", err)
		return
	}
	if !req.Locked {
		s.hub.AdmitAll(room)
		s.announceKnocks(room)
	}
	s.log.Info("room lock changed", "room", room, "locked", req.Locked, "key", label)
	w.WriteHeader(http.StatusNoContent)
}

// knocks lists who is asking to join a locked room.
func (s *Server) knocks(w http.ResponseWriter, r *http.Request) {
	room, _, ok := s.memberRequest(w, r)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, s.hub.Pending(room))
}

// answer lets someone asking to join in, or turns them away.
func (s *Server) answer(w http.ResponseWriter, r *http.Request) {
	room, label, ok := s.memberRequest(w, r)
	if !ok {
		return
	}
	var req answerRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	if !s.hub.Decide(room, r.PathValue("id"), req.Admit) {
		writeError(w, http.StatusNotFound, "not_found", "That person is no longer asking to join.")
		return
	}
	s.announceKnocks(room)
	s.log.Info("join request answered", "room", room, "admitted", req.Admit, "key", label)
	w.WriteHeader(http.StatusNoContent)
}

// memberRequest checks the room name in the path and the member key in the
// Authorization header. It writes the error response itself when either fails.
func (s *Server) memberRequest(w http.ResponseWriter, r *http.Request) (room, label string, ok bool) {
	room, ok = normalizeRoom(r.PathValue("room"))
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid_room", "Room names use 3 to 48 letters, digits and hyphens.")
		return "", "", false
	}
	scheme, key, found := strings.Cut(r.Header.Get("Authorization"), " ")
	if !found || !strings.EqualFold(scheme, "Bearer") || strings.TrimSpace(key) == "" {
		writeError(w, http.StatusUnauthorized, "invalid_key", "A member key is required.")
		return "", "", false
	}
	label, ok = s.authenticate(w, r, strings.TrimSpace(key))
	return room, label, ok
}

// authenticate checks a member key. Repeated wrong keys from one address are
// refused for a while, so a key cannot be guessed by trial.
func (s *Server) authenticate(w http.ResponseWriter, r *http.Request, key string) (label string, ok bool) {
	client := s.limitKey(r)
	if s.failures.Blocked(client) {
		writeError(w, http.StatusTooManyRequests, "rate_limited", "Too many wrong keys. Try again later.")
		return "", false
	}
	label, ok = s.cfg.Keys.Match(key)
	if !ok {
		s.failures.Allow(client)
		writeError(w, http.StatusUnauthorized, "invalid_key", "That key is not valid.")
		return "", false
	}
	return label, true
}

func (s *Server) livekitFailed(w http.ResponseWriter, action string, err error) {
	if errors.Is(err, rtc.ErrNotFound) {
		writeError(w, http.StatusNotFound, "not_found", "That room or participant is no longer active.")
		return
	}
	s.log.Error("livekit request failed", "action", action, "error", err)
	writeError(w, http.StatusBadGateway, "unavailable", "The call server is not responding. Try again in a moment.")
}

// decodeJSON reads a small JSON object from the request body. It writes the
// error response itself and returns false when the body is unacceptable.
func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	mediaType, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if mediaType != "application/json" {
		writeError(w, http.StatusUnsupportedMediaType, "bad_request", "Send the request as application/json.")
		return false
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(dst); err != nil {
		writeError(w, http.StatusBadRequest, "bad_request", "The request body is not valid.")
		return false
	}
	if _, err := decoder.Token(); !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "bad_request", "The request body is not valid.")
		return false
	}
	return true
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, apiError{Code: code, Message: message})
}
