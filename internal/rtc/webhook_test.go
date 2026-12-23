package rtc

import (
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// A participant_joined webhook as LiveKit 1.13 sends it, trimmed.
const joinedBody = `{"event":"participant_joined","room":{"sid":"RM_1","name":"standup","metadata":"{\"locked\":true}"},` +
	`"participant":{"sid":"PA_1","identity":"p_ada","state":"JOINED","name":"Ada","attributes":{"role":"guest"}},` +
	`"id":"EV_1","createdAt":"1797152319"}`

func signWebhook(t *testing.T, body, secret string, now time.Time) string {
	t.Helper()
	sum := sha256.Sum256([]byte(body))
	claims := webhookClaims{
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer:    testKey,
			IssuedAt:  jwt.NewNumericDate(now),
			NotBefore: jwt.NewNumericDate(now),
			ExpiresAt: jwt.NewNumericDate(now.Add(5 * time.Minute)),
		},
		SHA256: base64.StdEncoding.EncodeToString(sum[:]),
	}
	signed, err := jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString([]byte(secret))
	if err != nil {
		t.Fatal(err)
	}
	return signed
}

func readWebhook(t *testing.T, c *Client, body, auth string) (Event, error) {
	t.Helper()
	req := httptest.NewRequest("POST", "/api/livekit/webhook", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/webhook+json")
	req.Header.Set("Authorization", auth)
	return c.ReadWebhook(req)
}

func TestReadWebhook(t *testing.T) {
	c := New("http://unused", testKey, testSecret)
	now := time.Now()
	event, err := readWebhook(t, c, joinedBody, signWebhook(t, joinedBody, testSecret, now))
	if err != nil {
		t.Fatal(err)
	}
	want := Event{Kind: EventParticipantJoined, Room: "standup", RoomSID: "RM_1", Identity: "p_ada", Role: RoleGuest}
	if event != want {
		t.Errorf("event = %+v, want %+v", event, want)
	}
}

func TestReadWebhookRejectsForgeries(t *testing.T) {
	c := New("http://unused", testKey, testSecret)
	now := time.Now()
	tampered := strings.Replace(joinedBody, `"role":"guest"`, `"role":"member"`, 1)
	tests := map[string]struct{ body, auth string }{
		"no signature":       {joinedBody, ""},
		"wrong secret":       {joinedBody, signWebhook(t, joinedBody, "another-secret-that-is-long-enough", now)},
		"body changed":       {tampered, signWebhook(t, joinedBody, testSecret, now)},
		"expired":            {joinedBody, signWebhook(t, joinedBody, testSecret, now.Add(-time.Hour))},
		"not a token at all": {joinedBody, "Bearer nonsense"},
	}
	for name, tc := range tests {
		t.Run(name, func(t *testing.T) {
			if _, err := readWebhook(t, c, tc.body, tc.auth); !errors.Is(err, ErrBadWebhook) {
				t.Errorf("err = %v, want ErrBadWebhook", err)
			}
		})
	}
}

func TestReadWebhookRejectsOtherIssuer(t *testing.T) {
	c := New("http://unused", "another-key", testSecret)
	if _, err := readWebhook(t, c, joinedBody, signWebhook(t, joinedBody, testSecret, time.Now())); !errors.Is(err, ErrBadWebhook) {
		t.Errorf("err = %v", err)
	}
}
