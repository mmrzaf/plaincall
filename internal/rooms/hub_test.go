package rooms

import (
	"context"
	"testing"
	"time"
)

type clock struct{ t time.Time }

func (c *clock) now() time.Time          { return c.t }
func (c *clock) advance(d time.Duration) { c.t = c.t.Add(d) }

func newHub() (*Hub, *clock) {
	c := &clock{t: time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)}
	h := New()
	h.now = c.now
	return h, c
}

// run is the LiveKit room most tests are about.
const run = "RM_1"

func open(present ...string) Live   { return Live{SID: run, Present: present} }
func locked(present ...string) Live { return Live{SID: run, Locked: true, Present: present} }

// wait waits for an answer for at most d.
func wait(h *Hub, k *Knock, d time.Duration) Outcome {
	ctx, cancel := context.WithTimeout(context.Background(), d)
	defer cancel()
	return h.Wait(ctx, "standup", k)
}

func allowed(t *testing.T, h *Hub, room, identity string) bool {
	t.Helper()
	ok, known := h.Allowed(room, run, identity)
	if !known {
		t.Fatalf("hub does not know %s", room)
	}
	return ok
}

func TestUnknownRoomMustBeLoaded(t *testing.T) {
	h, _ := newHub()
	if _, known := h.Allowed("standup", run, "p_a"); known {
		t.Fatal("a room never loaded must not be judged")
	}
	h.Load("standup", open())
	if !allowed(t, h, "standup", "p_a") {
		t.Error("an unlocked room admits guests")
	}
}

func TestLockAdmitsOnlyThoseInside(t *testing.T) {
	h, _ := newHub()
	h.SetLocked("standup", locked("p_in"))
	if !allowed(t, h, "standup", "p_in") {
		t.Error("someone inside when the room was locked was refused")
	}
	if allowed(t, h, "standup", "p_late") {
		t.Error("someone arriving after the lock got in")
	}
	h.Admit("standup", "p_late")
	if !allowed(t, h, "standup", "p_late") {
		t.Error("an admitted guest was refused")
	}
	h.SetLocked("standup", open())
	if !allowed(t, h, "standup", "p_other") {
		t.Error("an unlocked room refused a guest")
	}
}

func TestLoadDoesNotOverwriteNewerState(t *testing.T) {
	h, _ := newHub()
	h.SetLocked("standup", locked("p_in"))
	h.Load("standup", open()) // a stale read from LiveKit
	if allowed(t, h, "standup", "p_late") {
		t.Error("a stale load unlocked the room")
	}
}

func TestRemovalLastsTheBanWindow(t *testing.T) {
	h, c := newHub()
	h.Load("standup", open())
	h.Remove("standup", "p_a")
	if allowed(t, h, "standup", "p_a") {
		t.Fatal("a removed identity was allowed back")
	}
	h.Forget("standup", run) // the room closing does not lift the removal
	if ok, known := h.Allowed("standup", run, "p_a"); ok || !known {
		t.Errorf("after the room closed: allowed=%v known=%v", ok, known)
	}
	c.advance(BanWindow + time.Second)
	h.Load("standup", open())
	if !allowed(t, h, "standup", "p_a") {
		t.Error("the removal outlived its window")
	}
}

func TestRemovalAlsoRevokesAdmission(t *testing.T) {
	h, _ := newHub()
	h.SetLocked("standup", locked("p_a"))
	h.Remove("standup", "p_a")
	if allowed(t, h, "standup", "p_a") {
		t.Error("a removed guest kept their place in a locked room")
	}
}

func TestHostArrivalWakesWaiters(t *testing.T) {
	h, _ := newHub()
	arrival, stop := h.WatchHost("standup")
	defer stop()
	select {
	case <-arrival:
		t.Fatal("woke before a host arrived")
	default:
	}
	h.HostArrived("standup")
	select {
	case <-arrival:
	case <-time.After(time.Second):
		t.Fatal("waiter not woken")
	}
	next, stopNext := h.WatchHost("standup")
	defer stopNext()
	select {
	case <-next:
		t.Fatal("the next wait should not be finished already")
	default:
	}
}

func TestKnockAdmitted(t *testing.T) {
	h, _ := newHub()
	k, err := h.Knock("standup", "Ada")
	if err != nil {
		t.Fatal(err)
	}
	if got := h.Pending("standup"); len(got.Knocks) != 1 || got.Knocks[0].Name != "Ada" || got.Version == 0 {
		t.Fatalf("pending = %+v", got)
	}
	go func() {
		time.Sleep(10 * time.Millisecond)
		h.Decide("standup", k.ID, true)
	}()
	if got := wait(h, k, time.Second); got != Admitted {
		t.Fatalf("outcome = %v", got)
	}
	if got := h.Pending("standup"); len(got.Knocks) != 0 {
		t.Errorf("answered request still pending: %+v", got)
	}
}

func TestAnswerWaitsForTheNextPoll(t *testing.T) {
	h, _ := newHub()
	k, _ := h.Knock("standup", "Ada")
	if got := wait(h, k, time.Millisecond); got != Pending {
		t.Fatalf("outcome = %v", got)
	}
	// The host answers between two of the guest's polls.
	if !h.Decide("standup", k.ID, false) {
		t.Fatal("decide failed")
	}
	again, ok := h.Resume("standup", k.ID)
	if !ok {
		t.Fatal("the answer was lost between polls")
	}
	if got := wait(h, again, time.Second); got != Denied {
		t.Fatalf("outcome = %v", got)
	}
	if _, ok := h.Resume("standup", k.ID); ok {
		t.Error("an answer was given twice")
	}
}

func TestUnpolledKnockExpires(t *testing.T) {
	h, c := newHub()
	k, _ := h.Knock("standup", "Ada")
	wait(h, k, time.Millisecond)
	c.advance(knockLinger / 2)
	if _, ok := h.Resume("standup", k.ID); !ok {
		t.Fatal("a guest polling in time lost their place")
	}
	c.advance(knockLinger + time.Second)
	if changed := h.Sweep(); len(changed) != 1 || changed[0] != "standup" {
		t.Errorf("changed = %v", changed)
	}
	if _, ok := h.Resume("standup", k.ID); ok {
		t.Error("an abandoned request was kept")
	}
	if h.Decide("standup", k.ID, true) {
		t.Error("an expired request was answered")
	}
}

func TestWaitingKnockDoesNotExpire(t *testing.T) {
	h, c := newHub()
	k, _ := h.Knock("standup", "Ada")
	done := make(chan Outcome)
	go func() { done <- wait(h, k, time.Second) }()
	time.Sleep(10 * time.Millisecond)
	c.advance(time.Hour)
	if len(h.Pending("standup").Knocks) != 1 {
		t.Error("a request expired while its guest was waiting on it")
	}
	<-done
}

func TestForgetAndAdmitAll(t *testing.T) {
	h, _ := newHub()
	a, _ := h.Knock("standup", "Ada")
	h.Forget("standup", run)
	if got := wait(h, a, time.Second); got != Gone {
		t.Errorf("outcome after the room closed = %v", got)
	}

	b, _ := h.Knock("standup", "Bo")
	h.AdmitAll("standup")
	if got := wait(h, b, time.Second); got != Admitted {
		t.Errorf("outcome after unlocking = %v", got)
	}
}

func TestKnockLimit(t *testing.T) {
	h, _ := newHub()
	for range MaxKnocks {
		if _, err := h.Knock("standup", "x"); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := h.Knock("standup", "x"); err != ErrTooManyKnocks {
		t.Errorf("err = %v", err)
	}
}

func TestSweepDropsIdleRooms(t *testing.T) {
	h, c := newHub()
	h.Remove("standup", "p_a")
	h.Sweep()
	if len(h.rooms) != 1 {
		t.Fatal("a room with an active removal was dropped")
	}
	c.advance(BanWindow + time.Second)
	h.Sweep()
	if len(h.rooms) != 0 {
		t.Errorf("rooms left: %d", len(h.rooms))
	}
}

func TestLockingAgainKeepsAdmissions(t *testing.T) {
	h, _ := newHub()
	h.SetLocked("standup", locked("p_in"))
	h.Admit("standup", "p_let_in")
	h.SetLocked("standup", locked("p_in"))
	if !allowed(t, h, "standup", "p_let_in") {
		t.Error("locking a locked room again revoked an admission")
	}
}

func TestReturning(t *testing.T) {
	h, c := newHub()
	if admitted, removed := h.Returning("standup", "p_ada"); admitted || removed {
		t.Error("an unknown room knows the guest")
	}
	h.Load("standup", locked("p_host"))
	h.Admit("standup", "p_ada")
	if admitted, removed := h.Returning("standup", "p_ada"); !admitted || removed {
		t.Errorf("admitted guest: admitted=%v removed=%v", admitted, removed)
	}
	if admitted, _ := h.Returning("standup", "p_other"); admitted {
		t.Error("a stranger counts as admitted")
	}
	h.Remove("standup", "p_ada")
	if admitted, removed := h.Returning("standup", "p_ada"); admitted || !removed {
		t.Errorf("removed guest: admitted=%v removed=%v", admitted, removed)
	}
	c.advance(BanWindow + time.Second)
	if admitted, removed := h.Returning("standup", "p_ada"); admitted || removed {
		t.Errorf("after the ban: admitted=%v removed=%v", admitted, removed)
	}
}

func TestRoomsLiveKitDoesNotHaveAreNotRemembered(t *testing.T) {
	h, _ := newHub()
	for _, name := range []string{"one", "two", "three"} {
		_, stop := h.WatchHost(name)
		if h.Load(name, Live{}) {
			t.Errorf("%s: a room that does not exist is locked", name)
		}
		stop()
	}
	h.Sweep()
	if len(h.rooms) != 0 {
		t.Errorf("%d rooms nobody opened are remembered", len(h.rooms))
	}
}

func TestSweepKeepsRoomsSomeoneWaitsFor(t *testing.T) {
	h, _ := newHub()
	arrival, stop := h.WatchHost("standup")
	h.Sweep()
	h.HostArrived("standup")
	select {
	case <-arrival:
	default:
		t.Error("the sweep lost a waiting guest")
	}
	stop()
	h.Sweep()
	if len(h.rooms) != 0 {
		t.Error("the room is kept after the last guest stopped waiting")
	}
}

func TestReopenedRoomStartsFresh(t *testing.T) {
	// LiveKit restarted, so it never said that the locked room closed.
	h, _ := newHub()
	h.SetLocked("standup", locked("p_old"))
	again := Live{SID: "RM_2", Present: []string{"p_host"}}
	if h.Load("standup", again) {
		t.Error("the new room inherited the old one's lock")
	}
	if admitted, _ := h.Returning("standup", "p_old"); admitted {
		t.Error("the new room inherited the old one's guests")
	}
	// A late notice about the old run changes nothing for the new one.
	h.Forget("standup", run)
	if _, known := h.Allowed("standup", "RM_2", "p_new"); !known {
		t.Error("the old run closing made the hub forget the new one")
	}
}

func TestLockWinsOverAGuestBeingLetIn(t *testing.T) {
	h, _ := newHub()
	h.Load("standup", open("p_host"))
	h.SetLocked("standup", locked("p_host"))
	if h.AdmitUnlocked("standup", "p_late") || allowed(t, h, "standup", "p_late") {
		t.Error("a guest slipped in as the room was locked")
	}
}

func TestNobodyAsksToJoinAnOpenRoom(t *testing.T) {
	h, _ := newHub()
	h.Load("standup", locked("p_host"))
	h.SetLocked("standup", open("p_host"))
	if _, err := h.Knock("standup", "Ada"); err != ErrNotLocked {
		t.Errorf("err = %v, want ErrNotLocked: nobody would answer", err)
	}
}

func TestUnlockingKeepsWhoWasLetIn(t *testing.T) {
	h, _ := newHub()
	h.Load("standup", locked("p_host", "p_ada"))
	h.SetLocked("standup", open("p_host", "p_ada"))
	if admitted, _ := h.Returning("standup", "p_ada"); !admitted {
		t.Error("unlocking the room forgot a guest who was inside")
	}
	h.SetLocked("standup", locked("p_host"))
	if allowed(t, h, "standup", "p_ada") {
		t.Error("locking admits only the people present")
	}
}

func TestAnswerSurvivesACancelledRequest(t *testing.T) {
	h, _ := newHub()
	k, _ := h.Knock("standup", "Ada")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	h.Decide("standup", k.ID, true)
	h.Wait(ctx, "standup", k)
	again, ok := h.Resume("standup", k.ID)
	if !ok {
		t.Fatal("the answer went to a connection that was gone")
	}
	if got := wait(h, again, time.Second); got != Admitted {
		t.Errorf("outcome = %v", got)
	}
}

func TestVersionsGrowAcrossARestart(t *testing.T) {
	before, c := newHub()
	for range 5 {
		_, _ = before.Knock("standup", "Ada")
	}
	c.advance(time.Second)
	after := New()
	after.now = c.now
	if empty, last := after.Pending("standup").Version, before.Pending("standup").Version; empty <= last {
		t.Errorf("version %d after a restart, %d before: hosts would ignore it", empty, last)
	}
	empty := after.Pending("standup").Version
	_, _ = after.Knock("standup", "Bo")
	if got := after.Pending("standup").Version; got <= empty {
		t.Errorf("version %d after a new request, %d before it", got, empty)
	}
}
