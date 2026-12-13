package rtc

import (
	"errors"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

func TestRejoinProofRoundTrip(t *testing.T) {
	c := New("http://unused", testKey, testSecret)
	proof, err := c.RejoinProof("standup", "p_ada", RoleGuest)
	if err != nil {
		t.Fatalf("RejoinProof: %v", err)
	}
	got, err := c.ReadRejoin(proof)
	if err != nil {
		t.Fatalf("ReadRejoin: %v", err)
	}
	if got != (Rejoin{Room: "standup", Identity: "p_ada", Role: RoleGuest}) {
		t.Errorf("got %+v", got)
	}
}

func TestRejoinProofRefusals(t *testing.T) {
	c := New("http://unused", testKey, testSecret)
	start := time.Now()
	c.now = func() time.Time { return start }
	proof, err := c.RejoinProof("standup", "p_ada", RoleGuest)
	if err != nil {
		t.Fatal(err)
	}
	joinToken, err := c.JoinToken("standup", "p_ada", "Ada", RoleMember)
	if err != nil {
		t.Fatal(err)
	}
	other := New("http://unused", testKey, "another-secret-that-is-long-enough")

	tests := map[string]struct {
		client *Client
		proof  string
		at     time.Time
	}{
		"expired":               {c, proof, start.Add(RejoinWindow + time.Minute)},
		"signed by another":     {other, proof, start},
		"a LiveKit token":       {c, joinToken, start},
		"not a token at all":    {c, "nonsense", start},
		"changed after signing": {c, proof[:len(proof)-2] + "AA", start},
	}
	for name, tc := range tests {
		t.Run(name, func(t *testing.T) {
			tc.client.now = func() time.Time { return tc.at }
			if _, err := tc.client.ReadRejoin(tc.proof); !errors.Is(err, ErrBadRejoin) {
				t.Errorf("err = %v, want ErrBadRejoin", err)
			}
		})
	}
}

// A proof is not a LiveKit token: it does not verify with the API secret, so
// LiveKit refuses it.
func TestRejoinProofIsNotSignedWithTheAPISecret(t *testing.T) {
	c := New("http://unused", testKey, testSecret)
	proof, err := c.RejoinProof("standup", "p_ada", RoleMember)
	if err != nil {
		t.Fatal(err)
	}
	_, err = jwt.Parse(proof, func(*jwt.Token) (any, error) { return []byte(testSecret), nil })
	if !errors.Is(err, jwt.ErrTokenSignatureInvalid) {
		t.Errorf("err = %v, want an invalid signature", err)
	}
}
