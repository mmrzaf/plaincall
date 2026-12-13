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

func allowed(t *testing.T, h *Hub, room, identity string) bool {
	t.Helper()
	ok, known := h.Allowed(room, identity)
	if !known {
		t.Fatalf("hub does not know %s", room)
	}
	return ok
}

func TestUnknownRoomMustBeLoaded(t *testing.T) {
	h, _ := newHub()
	if _, known := h.Allowed("standup", "p_a"); known {
		t.Fatal("a room never loaded must not be judged")
	}
	h.Load("standup", false, nil)
	if !allowed(t, h, "standup", "p_a") {
		t.Error("an unlocked room admits guests")
	}
}

func TestLockAdmitsOnlyThoseInside(t *testing.T) {
	h, _ := newHub()
	h.SetLocked("standup", true, []string{"p_in"})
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
	h.SetLocked("standup", false, nil)
	if !allowed(t, h, "standup", "p_other") {
		t.Error("an unlocked room refused a guest")
	}
}

func TestLoadDoesNotOverwriteNewerState(t *testing.T) {
	h, _ := newHub()
	h.SetLocked("standup", true, []string{"p_in"})
	h.Load("standup", false, nil) // a stale read from LiveKit
	if allowed(t, h, "standup", "p_late") {
		t.Error("a stale load unlocked the room")
	}
}

func TestRemovalLastsTheBanWindow(t *testing.T) {
	h, c := newHub()
	h.Load("standup", false, nil)
	h.Remove("standup", "p_a")
	if allowed(t, h, "standup", "p_a") {
		t.Fatal("a removed identity was allowed back")
	}
	h.Forget("standup") // the room closing does not lift the removal
	if ok, known := h.Allowed("standup", "p_a"); ok || !known {
		t.Errorf("after the room closed: allowed=%v known=%v", ok, known)
	}
	c.advance(BanWindow + time.Second)
	h.Load("standup", false, nil)
	if !allowed(t, h, "standup", "p_a") {
		t.Error("the removal outlived its window")
	}
}

func TestRemovalAlsoRevokesAdmission(t *testing.T) {
	h, _ := newHub()
	h.SetLocked("standup", true, []string{"p_a"})
	h.Remove("standup", "p_a")
	if allowed(t, h, "standup", "p_a") {
		t.Error("a removed guest kept their place in a locked room")
	}
}

func TestHostArrivalWakesWaiters(t *testing.T) {
	h, _ := newHub()
	arrival := h.HostArrival("standup")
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
	select {
	case <-h.HostArrival("standup"):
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
	if got := h.Wait(context.Background(), "standup", k, time.Second); got != Admitted {
		t.Fatalf("outcome = %v", got)
	}
	if got := h.Pending("standup"); len(got.Knocks) != 0 {
		t.Errorf("answered request still pending: %+v", got)
	}
}

func TestAnswerWaitsForTheNextPoll(t *testing.T) {
	h, _ := newHub()
	k, _ := h.Knock("standup", "Ada")
	if got := h.Wait(context.Background(), "standup", k, time.Millisecond); got != Pending {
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
	if got := h.Wait(context.Background(), "standup", again, time.Second); got != Denied {
		t.Fatalf("outcome = %v", got)
	}
	if _, ok := h.Resume("standup", k.ID); ok {
		t.Error("an answer was given twice")
	}
}

func TestUnpolledKnockExpires(t *testing.T) {
	h, c := newHub()
	k, _ := h.Knock("standup", "Ada")
	h.Wait(context.Background(), "standup", k, time.Millisecond)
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
	go func() { done <- h.Wait(context.Background(), "standup", k, time.Second) }()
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
	h.Forget("standup")
	if got := h.Wait(context.Background(), "standup", a, time.Second); got != Gone {
		t.Errorf("outcome after the room closed = %v", got)
	}

	b, _ := h.Knock("standup", "Bo")
	h.AdmitAll("standup")
	if got := h.Wait(context.Background(), "standup", b, time.Second); got != Admitted {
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
	h.SetLocked("standup", true, []string{"p_in"})
	h.Admit("standup", "p_let_in")
	h.SetLocked("standup", true, []string{"p_in"})
	if !allowed(t, h, "standup", "p_let_in") {
		t.Error("locking a locked room again revoked an admission")
	}
}

func TestReturning(t *testing.T) {
	h, c := newHub()
	if admitted, removed := h.Returning("standup", "p_ada"); admitted || removed {
		t.Error("an unknown room knows the guest")
	}
	h.Load("standup", true, []string{"p_host"})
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
