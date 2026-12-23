package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/mmrzaf/plaincall/internal/config"
	"github.com/mmrzaf/plaincall/internal/rooms"
	"github.com/mmrzaf/plaincall/internal/rtc"
)

var (
	host  = rtc.Person{Identity: "p_host", Role: rtc.RoleMember}
	guest = rtc.Person{Identity: "p_guest", Role: rtc.RoleGuest}
)

// roomSID is LiveKit's name for the room in these tests.
const roomSID = "RM_1"

func openRoom(people ...rtc.Person) rtc.Presence {
	p := rtc.Presence{Room: rtc.Room{SID: roomSID, Participants: len(people)}, People: people}
	for _, person := range people {
		p.MemberPresent = p.MemberPresent || person.Role == rtc.RoleMember
	}
	return p
}

func lockedRoom(people ...rtc.Person) rtc.Presence {
	p := openRoom(people...)
	p.Locked = true
	return p
}

// joinAsync starts a guest's join request and returns where its response will
// arrive.
func (h *harness) joinAsync(body string) <-chan *httptest.ResponseRecorder {
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- h.post("/api/join", body) }()
	return done
}

func (h *harness) webhook(kind rtc.EventKind, room string, p rtc.Person) *httptest.ResponseRecorder {
	body, _ := json.Marshal(map[string]string{"kind": string(kind), "room": room, "sid": roomSID, "identity": p.Identity, "role": string(p.Role)})
	return h.post("/api/livekit/webhook", string(body), "Authorization", "signed")
}

func TestWaitingGuestJoinsWhenHostArrives(t *testing.T) {
	h := newHarness(t)
	h.srv.wait = 5 * time.Second
	pending := h.joinAsync(`{"room":"standup","name":"Ada","wait":true}`)

	time.Sleep(20 * time.Millisecond)
	h.lk.setPresence(openRoom(host))
	started := time.Now()
	h.webhook(rtc.EventParticipantJoined, "standup", host)

	rec := <-pending
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}
	if waited := time.Since(started); waited > time.Second {
		t.Errorf("the guest was let in %v after the host arrived", waited)
	}
}

func TestWaitingGuestIsToldToAskAgain(t *testing.T) {
	h := newHarness(t)
	started := time.Now()
	expectError(t, h.post("/api/join", `{"room":"standup","name":"Ada","wait":true}`), http.StatusConflict, "waiting_for_host")
	if waited := time.Since(started); waited < testWait {
		t.Errorf("returned after %v, before the wait was over", waited)
	}
}

func TestFirstRequestAnswersAtOnce(t *testing.T) {
	h := newHarness(t)
	h.srv.wait = time.Minute
	started := time.Now()
	expectError(t, h.post("/api/join", `{"room":"standup","name":"Ada"}`), http.StatusConflict, "waiting_for_host")
	h.lk.setPresence(lockedRoom(host))
	expectError(t, h.post("/api/join", `{"room":"standup","name":"Ada"}`), http.StatusConflict, "knocking")
	if waited := time.Since(started); waited > time.Second {
		t.Errorf("requests without wait took %v", waited)
	}
}

func TestKnockAdmitted(t *testing.T) {
	h := newHarness(t)
	h.srv.wait = 5 * time.Second
	h.lk.setPresence(lockedRoom(host))
	pending := h.joinAsync(`{"room":"standup","name":"Ada","wait":true}`)

	var list rooms.Knocks
	deadline := time.Now().Add(2 * time.Second)
	for len(list.Knocks) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
		list = decode[rooms.Knocks](t, h.do(http.MethodGet, "/api/rooms/standup/knocks", "", "Authorization", bearer(memberKey)))
	}
	if len(list.Knocks) != 1 || list.Knocks[0].Name != "Ada" {
		t.Fatalf("knocks = %+v", list)
	}

	// The host was told, on the server-only topic, and only the host.
	sent := h.lk.sentData()
	if len(sent) == 0 || sent[0].topic != KnocksTopic || len(sent[0].to) != 1 || sent[0].to[0] != host.Identity {
		t.Fatalf("sent = %+v", sent)
	}

	if rec := h.post("/api/rooms/standup/knocks/"+list.Knocks[0].ID, `{"admit":true}`, "Authorization", bearer(memberKey)); rec.Code != http.StatusNoContent {
		t.Fatalf("answer: %d %s", rec.Code, rec.Body.String())
	}
	rec := <-pending
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}

	// The identity in the token is let into the locked room when it connects.
	identity := h.lk.tokenCalls()[0].identity
	h.webhook(rtc.EventParticipantJoined, "standup", rtc.Person{Identity: identity, Role: rtc.RoleGuest})
	if removed := h.lk.removedCalls(); len(removed) != 0 {
		t.Errorf("an admitted guest was disconnected: %v", removed)
	}
}

func TestKnockDenied(t *testing.T) {
	h := newHarness(t)
	h.srv.wait = 5 * time.Second
	h.lk.setPresence(lockedRoom(host))
	pending := h.joinAsync(`{"room":"standup","name":"Ada","wait":true}`)
	time.Sleep(20 * time.Millisecond)
	id := h.srv.hub.Pending("standup").Knocks[0].ID
	h.post("/api/rooms/standup/knocks/"+id, `{"admit":false}`, "Authorization", bearer(memberKey))
	expectError(t, <-pending, http.StatusForbidden, "denied")
	if len(h.lk.tokenCalls()) != 0 {
		t.Error("a token was issued to someone turned away")
	}
}

func TestKnockContinuesAcrossRequests(t *testing.T) {
	h := newHarness(t)
	h.lk.setPresence(lockedRoom(host))
	rec := h.post("/api/join", `{"room":"standup","name":"Ada"}`)
	expectError(t, rec, http.StatusConflict, "knocking")
	id := decode[apiError](t, rec).Request
	if id == "" {
		t.Fatal("no request id to continue with")
	}

	// The host answers between two polls; the next poll gets the answer.
	h.post("/api/rooms/standup/knocks/"+id, `{"admit":true}`, "Authorization", bearer(memberKey))
	if rec := h.post("/api/join", `{"room":"standup","name":"Ada","request":"`+id+`"}`); rec.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}
	if n := len(h.srv.hub.Pending("standup").Knocks); n != 0 {
		t.Errorf("%d requests left", n)
	}
}

func TestUnlockAdmitsEveryoneAsking(t *testing.T) {
	h := newHarness(t)
	h.srv.wait = 5 * time.Second
	h.lk.setPresence(lockedRoom(host))
	pending := h.joinAsync(`{"room":"standup","name":"Ada","wait":true}`)
	time.Sleep(20 * time.Millisecond)

	h.lk.setPresence(openRoom(host))
	if rec := h.post("/api/rooms/standup/lock", `{"locked":false}`, "Authorization", bearer(memberKey)); rec.Code != http.StatusNoContent {
		t.Fatalf("unlock: %d", rec.Code)
	}
	if rec := <-pending; rec.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}
}

func TestAdmittedIntoFullRoom(t *testing.T) {
	h := newHarness(t, func(c *config.Config) { c.MaxParticipants = 1 })
	h.lk.setPresence(lockedRoom(host))
	rec := h.post("/api/join", `{"room":"standup","name":"Ada"}`)
	id := decode[apiError](t, rec).Request
	h.post("/api/rooms/standup/knocks/"+id, `{"admit":true}`, "Authorization", bearer(memberKey))
	expectError(t, h.post("/api/join", `{"room":"standup","name":"Ada","request":"`+id+`"}`), http.StatusConflict, "room_full")
}

func TestAnsweringNeedsAKeyAndALiveRequest(t *testing.T) {
	h := newHarness(t)
	expectError(t, h.post("/api/rooms/standup/knocks/nope", `{"admit":true}`), http.StatusUnauthorized, "invalid_key")
	expectError(t, h.post("/api/rooms/standup/knocks/nope", `{"admit":true}`, "Authorization", bearer(memberKey)), http.StatusNotFound, "not_found")
	expectError(t, h.do(http.MethodGet, "/api/rooms/standup/knocks", ""), http.StatusUnauthorized, "invalid_key")
}

func TestLockRefusesGuestsWhoWereNotInside(t *testing.T) {
	h := newHarness(t)
	h.lk.setPresence(lockedRoom(host, guest))
	if rec := h.post("/api/rooms/standup/lock", `{"locked":true}`, "Authorization", bearer(memberKey)); rec.Code != http.StatusNoContent {
		t.Fatalf("lock: %d", rec.Code)
	}
	h.webhook(rtc.EventParticipantJoined, "standup", guest)
	late := rtc.Person{Identity: "p_late", Role: rtc.RoleGuest}
	h.webhook(rtc.EventParticipantJoined, "standup", late)
	if got := h.lk.removedCalls(); len(got) != 1 || got[0] != "standup/p_late" {
		t.Errorf("removed = %v, want only the late guest", got)
	}
}

func TestRemovedGuestCannotReturn(t *testing.T) {
	h := newHarness(t)
	h.lk.setPresence(openRoom(host, guest))
	h.post("/api/rooms/standup/kick", `{"identity":"p_guest"}`, "Authorization", bearer(memberKey))
	h.webhook(rtc.EventParticipantJoined, "standup", guest)
	if got := h.lk.removedCalls(); len(got) != 2 {
		t.Errorf("removed = %v, want the guest removed again on return", got)
	}
}

func TestHostsAreNeverRefused(t *testing.T) {
	h := newHarness(t)
	h.lk.setPresence(lockedRoom(guest))
	h.webhook(rtc.EventParticipantJoined, "standup", host)
	if got := h.lk.removedCalls(); len(got) != 0 {
		t.Errorf("removed = %v", got)
	}
}

func TestUnknownRoomIsReadFromLiveKit(t *testing.T) {
	// After a restart the hub knows nothing. A locked room keeps whoever is
	// inside, except the newcomer the webhook is about.
	h := newHarness(t)
	h.lk.setPresence(lockedRoom(host, guest))
	h.webhook(rtc.EventParticipantJoined, "standup", guest)
	if got := h.lk.removedCalls(); len(got) != 1 || got[0] != "standup/p_guest" {
		t.Errorf("removed = %v", got)
	}
}

func TestUnsignedWebhookIsRejected(t *testing.T) {
	h := newHarness(t)
	rec := h.post("/api/livekit/webhook", `{"kind":"participant_joined","room":"standup","identity":"p_x"}`, "Authorization", "forged")
	expectError(t, rec, http.StatusUnauthorized, "invalid_signature")
	if h.srv.webhooks.Load() {
		t.Error("a forged webhook counted as LiveKit's")
	}
}

func TestRoomFinishedEndsWaits(t *testing.T) {
	h := newHarness(t)
	h.srv.wait = 5 * time.Second
	h.lk.setPresence(lockedRoom(host))
	pending := h.joinAsync(`{"room":"standup","name":"Ada","wait":true}`)
	time.Sleep(20 * time.Millisecond)
	h.webhook(rtc.EventRoomFinished, "standup", rtc.Person{})
	expectError(t, <-pending, http.StatusConflict, "waiting_for_host")
}

// rejoinAs joins the way a browser does after its connection broke.
func (h *harness) rejoinAs(identity string, key ...string) *httptest.ResponseRecorder {
	body := map[string]string{"room": "standup", "name": "Ada", "rejoin": "rejoin:standup:" + identity + ":guest"}
	if len(key) > 0 {
		body["key"] = key[0]
	}
	raw, _ := json.Marshal(body)
	return h.post("/api/join", string(raw))
}

func TestJoinGivesAProofToRejoinWith(t *testing.T) {
	h := newHarness(t)
	h.lk.setPresence(openRoom(host))
	got := decode[joinResponse](t, h.post("/api/join", `{"room":"standup","name":"Ada"}`))
	identity := h.lk.tokenCalls()[0].identity
	if got.Rejoin != "rejoin:standup:"+identity+":guest" {
		t.Errorf("rejoin = %q", got.Rejoin)
	}
}

func TestGuestRejoinsLockedRoomWithoutAHost(t *testing.T) {
	h := newHarness(t)
	h.lk.setPresence(lockedRoom(host, guest))
	h.srv.hub.Load("standup", live(lockedRoom(host, guest)))
	// The host left, and the guest's connection broke.
	h.lk.setPresence(lockedRoom(guest))

	rec := h.rejoinAs(guest.Identity)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}
	if calls := h.lk.tokenCalls(); len(calls) != 1 || calls[0].identity != guest.Identity || calls[0].role != rtc.RoleGuest {
		t.Errorf("tokens = %+v, want one for the same guest", calls)
	}
	if len(h.lk.sentData()) != 0 {
		t.Error("a returning guest asked to join")
	}
}

func TestRejoinIsNotCountedAgainstAFullRoom(t *testing.T) {
	h := newHarness(t, func(c *config.Config) { c.MaxParticipants = 2 })
	h.lk.setPresence(openRoom(host, guest))
	h.srv.hub.Admit("standup", guest.Identity)
	h.srv.hub.Load("standup", live(openRoom(host, guest)))
	if rec := h.rejoinAs(guest.Identity); rec.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}
}

func TestRemovedGuestCannotRejoin(t *testing.T) {
	h := newHarness(t)
	h.lk.setPresence(openRoom(host, guest))
	h.post("/api/rooms/standup/kick", `{"identity":"p_guest"}`, "Authorization", bearer(memberKey))
	expectError(t, h.rejoinAs(guest.Identity), http.StatusForbidden, "removed")
	if len(h.lk.tokenCalls()) != 0 {
		t.Error("a removed guest got a token")
	}
}

func TestUnknownRejoinGoesThroughAdmission(t *testing.T) {
	// After a restart nothing is known: the guest asks like anyone else, but
	// keeps their identity.
	h := newHarness(t)
	h.lk.setPresence(lockedRoom(host))
	expectError(t, h.rejoinAs("p_ada"), http.StatusConflict, "knocking")
	knocks := h.srv.hub.Pending("standup").Knocks
	if len(knocks) != 1 {
		t.Fatalf("knocks = %+v", knocks)
	}
	h.srv.hub.Decide("standup", knocks[0].ID, true)
	rec := h.post("/api/join", `{"room":"standup","name":"Ada","request":"`+knocks[0].ID+`","rejoin":"rejoin:standup:p_ada:guest"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}
	if calls := h.lk.tokenCalls(); len(calls) != 1 || calls[0].identity != "p_ada" {
		t.Errorf("tokens = %+v", calls)
	}
}

func TestMemberRejoinKeepsIdentity(t *testing.T) {
	h := newHarness(t)
	if rec := h.rejoinAs("p_hal", memberKey); rec.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}
	if calls := h.lk.tokenCalls(); len(calls) != 1 || calls[0].identity != "p_hal" || calls[0].role != rtc.RoleMember {
		t.Errorf("tokens = %+v", calls)
	}
}

func TestRejoinProofMustMatchTheRoom(t *testing.T) {
	h := newHarness(t)
	for _, proof := range []string{"rejoin:other-room:p_ada:guest", "forged"} {
		rec := h.post("/api/join", `{"room":"standup","name":"Ada","rejoin":"`+proof+`"}`)
		expectError(t, rec, http.StatusBadRequest, "invalid_rejoin")
	}
}

func TestHostArrivingDuringTheCheckIsNotMissed(t *testing.T) {
	h := newHarness(t)
	h.srv.wait = 5 * time.Second
	// The host connects just after LiveKit answered that nobody is there.
	h.lk.afterPresence = func() {
		h.lk.setPresence(openRoom(host))
		h.srv.hub.HostArrived("standup")
	}
	started := time.Now()
	if rec := h.post("/api/join", `{"room":"standup","name":"Ada","wait":true}`); rec.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}
	if waited := time.Since(started); waited > time.Second {
		t.Errorf("the guest waited %v for a host who was already there", waited)
	}
}

func TestGuestBeingLetInAsTheRoomIsLockedHasToAsk(t *testing.T) {
	h := newHarness(t)
	h.lk.setPresence(openRoom(host))
	h.lk.afterPresence = func() {
		h.lk.setPresence(lockedRoom(host))
		h.srv.hub.SetLocked("standup", live(lockedRoom(host)))
	}
	expectError(t, h.post("/api/join", `{"room":"standup","name":"Ada"}`), http.StatusConflict, "knocking")
	if len(h.lk.tokenCalls()) != 0 {
		t.Error("a guest got into a room that had just been locked")
	}
}

func TestGuestComesBackAfterAnUnlockAndNoHost(t *testing.T) {
	h := newHarness(t)
	auth := []string{"Authorization", bearer(memberKey)}
	h.lk.setPresence(openRoom(host, guest))
	h.post("/api/rooms/standup/lock", `{"locked":true}`, auth...)
	h.post("/api/rooms/standup/lock", `{"locked":false}`, auth...)
	h.lk.setPresence(openRoom())
	if rec := h.rejoinAs(guest.Identity); rec.Code != http.StatusOK {
		t.Errorf("status = %d: %s", rec.Code, rec.Body.String())
	}
}

func TestRejoiningAClosedRoomWaitsForAHost(t *testing.T) {
	h := newHarness(t)
	h.srv.hub.Load("standup", live(openRoom(host, guest)))
	h.lk.setPresence(rtc.Presence{}) // LiveKit restarted and has no such room
	expectError(t, h.rejoinAs(guest.Identity), http.StatusConflict, "waiting_for_host")
}

func TestLockingAMissingRoom(t *testing.T) {
	h := newHarness(t)
	expectError(t, h.post("/api/rooms/standup/lock", `{"locked":true}`, "Authorization", bearer(memberKey)), http.StatusNotFound, "not_found")
}

func TestDrainAnswersWaitingGuests(t *testing.T) {
	h := newHarness(t)
	h.srv.wait = time.Minute
	forHost := h.joinAsync(`{"room":"standup","name":"Ada","wait":true}`)
	time.Sleep(20 * time.Millisecond)
	h.lk.setPresence(lockedRoom(host))
	asking := h.joinAsync(`{"room":"standup","name":"Bo","wait":true}`)
	time.Sleep(20 * time.Millisecond)
	h.lk.setPresence(rtc.Presence{})
	h.srv.Drain()
	for code, pending := range map[string]<-chan *httptest.ResponseRecorder{"waiting_for_host": forHost, "knocking": asking} {
		select {
		case rec := <-pending:
			expectError(t, rec, http.StatusConflict, code)
		case <-time.After(2 * time.Second):
			t.Fatalf("a guest is still held after the drain, want %s", code)
		}
	}
}
