package rtc

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"testing"
)

// These tests run against a real LiveKit server. Start one and point them at
// it, for example:
//
//	livekit-server --dev &
//	LIVEKIT_TEST_URL=http://127.0.0.1:7880 go test ./internal/rtc
//
// LIVEKIT_TEST_KEY and LIVEKIT_TEST_SECRET default to the dev credentials.
func liveClient(t *testing.T) (*Client, string) {
	t.Helper()
	base := os.Getenv("LIVEKIT_TEST_URL")
	if base == "" {
		t.Skip("set LIVEKIT_TEST_URL to test against a real LiveKit server")
	}
	key, secret := os.Getenv("LIVEKIT_TEST_KEY"), os.Getenv("LIVEKIT_TEST_SECRET")
	if key == "" {
		key, secret = "devkey", "secret"
	}
	return New(base, key, secret), base
}

func TestLiveKitAcceptsJoinTokens(t *testing.T) {
	c, base := liveClient(t)
	// LiveKit runs without auto_create, so a host opens the room first.
	ctx := context.Background()
	if _, err := c.OpenRoom(ctx, "integration-room", 6); err != nil {
		t.Fatalf("OpenRoom: %v", err)
	}
	t.Cleanup(func() { _ = c.End(ctx, "integration-room") })
	for _, role := range []Role{RoleGuest, RoleMember} {
		identity, err := NewIdentity()
		if err != nil {
			t.Fatal(err)
		}
		token, err := c.JoinToken("integration-room", identity, "Ada", role)
		if err != nil {
			t.Fatal(err)
		}
		resp, err := http.Get(base + "/rtc/validate?access_token=" + url.QueryEscape(token))
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Errorf("%s token rejected: %d %s", role, resp.StatusCode, body)
		}
	}
}

func TestLiveKitRoomLifecycle(t *testing.T) {
	c, _ := liveClient(t)
	ctx := context.Background()
	const room = "integration-lifecycle"
	t.Cleanup(func() { _ = c.End(ctx, room) })

	presence, err := c.Presence(ctx, room)
	if err != nil {
		t.Fatalf("Presence on a missing room: %v", err)
	}
	if presence.Room != (Room{}) || presence.MemberPresent || len(presence.People) != 0 {
		t.Errorf("a missing room should be empty and unlocked, got %+v", presence)
	}

	if err := c.SetLocked(ctx, room, true); !errors.Is(err, ErrNotFound) {
		t.Errorf("SetLocked on a missing room = %v, want ErrNotFound", err)
	}

	// A second OpenRoom returns the room as it is, lock included.
	first, err := c.OpenRoom(ctx, room, 6)
	if err != nil || first.SID == "" {
		t.Fatalf("OpenRoom = %+v, %v", first, err)
	}
	if err := c.SetLocked(ctx, room, true); err != nil {
		t.Fatalf("SetLocked: %v", err)
	}
	if again, err := c.OpenRoom(ctx, room, 6); err != nil || !again.Locked || again.SID != first.SID {
		t.Errorf("a second OpenRoom = %+v, %v; the lock should survive", again, err)
	}
	if presence, err = c.Presence(ctx, room); err != nil || !presence.Locked || presence.SID != first.SID {
		t.Errorf("Presence after locking = %+v, %v", presence, err)
	}
	if err := c.SetLocked(ctx, room, false); err != nil {
		t.Fatal(err)
	}
	if presence, _ = c.Presence(ctx, room); presence.Locked {
		t.Error("room is still locked after unlocking")
	}

	if err := c.Remove(ctx, room, "nobody"); !errors.Is(err, ErrNotFound) {
		t.Errorf("Remove of an absent participant = %v, want ErrNotFound", err)
	}
	if err := c.End(ctx, room); err != nil {
		t.Fatalf("End: %v", err)
	}
	if err := c.End(ctx, room); !errors.Is(err, ErrNotFound) {
		t.Errorf("End of a closed room = %v, want ErrNotFound", err)
	}
	// Opened again, it is another run of the room, and unlocked.
	if next, err := c.OpenRoom(ctx, room, 6); err != nil || next.SID == first.SID || next.Locked {
		t.Errorf("reopened room = %+v, %v; the first was %s", next, err, first.SID)
	}
}

func TestLiveKitRejectsWrongSecret(t *testing.T) {
	_, base := liveClient(t)
	bad := New(base, "devkey", "not-the-secret-not-the-secret-1234")
	if err := bad.End(context.Background(), "integration-room"); err == nil || errors.Is(err, ErrNotFound) {
		t.Errorf("a wrong secret should fail with an authorization error, got %v", err)
	}
}
