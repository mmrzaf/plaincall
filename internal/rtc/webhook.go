package rtc

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"

	"github.com/golang-jwt/jwt/v5"
)

// ErrBadWebhook is returned for a webhook request that LiveKit did not sign
// with this server's API secret, or whose body was changed on the way.
var ErrBadWebhook = errors.New("webhook not signed by LiveKit")

// EventKind names a LiveKit webhook event.
type EventKind string

// The events PlainCall acts on. LiveKit sends others too; they are ignored.
const (
	EventParticipantJoined EventKind = "participant_joined"
	EventRoomFinished      EventKind = "room_finished"
)

// Event is a webhook notification from LiveKit. It reports that something
// happened; LiveKit's room service stays the authority on the current state.
type Event struct {
	Kind EventKind
	Room string
	// RoomSID is LiveKit's name for this run of the room, as in Room.SID.
	RoomSID string
	// Identity and Role describe the participant, for participant events.
	Identity string
	Role     Role
}

type webhookClaims struct {
	jwt.RegisteredClaims
	SHA256 string `json:"sha256"`
}

type webhookBody struct {
	Event EventKind `json:"event"`
	Room  struct {
		SID  string `json:"sid"`
		Name string `json:"name"`
	} `json:"room"`
	Participant struct {
		Identity   string            `json:"identity"`
		Attributes map[string]string `json:"attributes"`
	} `json:"participant"`
}

// ReadWebhook verifies and decodes a webhook request from LiveKit. LiveKit
// signs a token with the API secret whose sha256 claim is the hash of the
// body, so the body is trusted only after both checks pass.
func (c *Client) ReadWebhook(r *http.Request) (Event, error) {
	body, err := io.ReadAll(io.LimitReader(r.Body, maxWebhookBody+1))
	if err != nil {
		return Event{}, fmt.Errorf("read webhook: %w", err)
	}
	if len(body) > maxWebhookBody {
		return Event{}, fmt.Errorf("%w: body too large", ErrBadWebhook)
	}

	var claims webhookClaims
	_, err = jwt.ParseWithClaims(r.Header.Get("Authorization"), &claims, func(*jwt.Token) (any, error) {
		return c.secret, nil
	}, jwt.WithValidMethods([]string{"HS256"}), jwt.WithIssuer(c.key), jwt.WithExpirationRequired(), jwt.WithTimeFunc(c.now))
	if err != nil {
		return Event{}, fmt.Errorf("%w: %v", ErrBadWebhook, err)
	}
	sum := sha256.Sum256(body)
	want := base64.StdEncoding.EncodeToString(sum[:])
	if subtle.ConstantTimeCompare([]byte(claims.SHA256), []byte(want)) != 1 {
		return Event{}, fmt.Errorf("%w: body does not match its signature", ErrBadWebhook)
	}

	var decoded webhookBody
	if err := json.Unmarshal(body, &decoded); err != nil {
		return Event{}, fmt.Errorf("decode webhook: %w", err)
	}
	return Event{
		Kind:     decoded.Event,
		Room:     decoded.Room.Name,
		RoomSID:  decoded.Room.SID,
		Identity: decoded.Participant.Identity,
		Role:     roleOf(decoded.Participant.Attributes),
	}, nil
}
