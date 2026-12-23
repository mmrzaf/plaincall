package server

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"time"

	"github.com/mmrzaf/plaincall/internal/rtc"
)

// enforceTimeout bounds the LiveKit calls made while handling one webhook.
const enforceTimeout = 8 * time.Second

// webhook receives LiveKit's notifications. A notification only says that
// something happened, and may arrive twice or out of order, so every decision
// is made from the hub and from LiveKit's current state, never from the
// notification alone.
func (s *Server) webhook(w http.ResponseWriter, r *http.Request) {
	event, err := s.lk.ReadWebhook(r)
	if errors.Is(err, rtc.ErrBadWebhook) {
		s.log.Warn("rejected webhook", "error", err, "ip", s.clientIP(r))
		writeError(w, http.StatusUnauthorized, "invalid_signature", "The webhook is not signed by LiveKit.")
		return
	}
	if err != nil {
		writeError(w, http.StatusBadRequest, "bad_request", "The webhook could not be read.")
		return
	}
	s.webhooks.Store(true)

	ctx, cancel := context.WithTimeout(context.Background(), enforceTimeout)
	defer cancel()
	switch event.Kind {
	case rtc.EventParticipantJoined:
		s.participantJoined(ctx, event)
	case rtc.EventRoomFinished:
		s.hub.Forget(event.Room, event.RoomSID)
	}
	w.WriteHeader(http.StatusNoContent)
}

// participantJoined admits hosts and wakes those waiting for one, and
// disconnects a guest who may not be in the room: someone who was removed, or
// who joined a locked room without being let in.
func (s *Server) participantJoined(ctx context.Context, event rtc.Event) {
	if event.Role == rtc.RoleMember {
		s.hub.HostArrived(event.Room)
		if len(s.hub.Pending(event.Room).Knocks) > 0 {
			s.announceKnocks(event.Room)
		}
		return
	}

	allowed, known := s.hub.Allowed(event.Room, event.RoomSID, event.Identity)
	if !known {
		presence, err := s.lk.Presence(ctx, event.Room)
		if err != nil {
			s.log.Error("check room for a new participant", "room", event.Room, "error", err)
			return
		}
		if presence.SID == "" {
			return // the room has closed, and everyone in it is gone
		}
		// The newcomer is already listed. In a locked room they count as
		// arriving after the lock, unless the hub let them in.
		state := live(presence)
		state.Present = slices.DeleteFunc(state.Present, func(id string) bool { return id == event.Identity })
		s.hub.Load(event.Room, state)
		allowed, _ = s.hub.Allowed(event.Room, presence.SID, event.Identity)
	}
	if allowed {
		return
	}
	s.log.Info("participant refused", "room", event.Room)
	if err := s.lk.Remove(ctx, event.Room, event.Identity); err != nil && !errors.Is(err, rtc.ErrNotFound) {
		s.log.Error("disconnect refused participant", "room", event.Room, "error", err)
	}
}

// expectWebhooks warns once if LiveKit's webhooks do not arrive soon after a
// host joins. Without them, locks and removals are not enforced against
// tokens issued earlier.
func (s *Server) expectWebhooks() {
	if s.webhooks.Load() || !s.webhookCheck.CompareAndSwap(false, true) {
		return
	}
	time.AfterFunc(webhookGrace, func() {
		if !s.webhooks.Load() {
			s.log.Error("no webhooks from LiveKit: locks and removals are not enforced. See docs/DEPLOYMENT.md.")
			return
		}
		s.webhookCheck.Store(false)
	})
}
