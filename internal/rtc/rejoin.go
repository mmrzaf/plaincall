package rtc

import (
	"crypto/hmac"
	"crypto/sha256"
	"errors"
	"fmt"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// RejoinWindow is how long after joining a browser may come back as the same
// participant once its connection broke for good. It bounds a call's length
// for this purpose, not a session: admission is checked again on every rejoin.
const RejoinWindow = 12 * time.Hour

// rejoinIssuer keeps rejoin proofs apart from every other token.
const rejoinIssuer = "plaincall-rejoin"

// ErrBadRejoin is returned for a rejoin proof this server did not issue, or
// one that has expired.
var ErrBadRejoin = errors.New("rejoin proof not valid")

// Rejoin is what a rejoin proof says: who was in which room, and as what.
type Rejoin struct {
	Room     string
	Identity string
	Role     Role
}

type rejoinClaims struct {
	jwt.RegisteredClaims
	Room string `json:"room"`
	Role Role   `json:"role"`
}

// rejoinKey signs rejoin proofs. It is derived from the API secret, so a proof
// is not a LiveKit token and LiveKit refuses it, and nothing new needs to be
// configured.
func (c *Client) rejoinKey() []byte {
	mac := hmac.New(sha256.New, c.secret)
	mac.Write([]byte("plaincall rejoin proof"))
	return mac.Sum(nil)
}

// RejoinProof returns a proof that identity joined room with role. A browser
// whose connection breaks presents it to come back as the same participant,
// so the room keeps one tile for them and their admission still applies.
func (c *Client) RejoinProof(room, identity string, role Role) (string, error) {
	now := c.now()
	claims := rejoinClaims{
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer:    rejoinIssuer,
			Subject:   identity,
			IssuedAt:  jwt.NewNumericDate(now),
			ExpiresAt: jwt.NewNumericDate(now.Add(RejoinWindow)),
		},
		Room: room,
		Role: role,
	}
	signed, err := jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString(c.rejoinKey())
	if err != nil {
		return "", fmt.Errorf("sign rejoin proof: %w", err)
	}
	return signed, nil
}

// ReadRejoin verifies a proof from RejoinProof.
func (c *Client) ReadRejoin(proof string) (Rejoin, error) {
	var claims rejoinClaims
	_, err := jwt.ParseWithClaims(proof, &claims, func(*jwt.Token) (any, error) { return c.rejoinKey(), nil },
		jwt.WithValidMethods([]string{jwt.SigningMethodHS256.Alg()}),
		jwt.WithIssuer(rejoinIssuer),
		jwt.WithExpirationRequired(),
		jwt.WithTimeFunc(c.now),
	)
	if err != nil || claims.Subject == "" || claims.Room == "" {
		return Rejoin{}, ErrBadRejoin
	}
	if claims.Role != RoleMember && claims.Role != RoleGuest {
		return Rejoin{}, ErrBadRejoin
	}
	return Rejoin{Room: claims.Room, Identity: claims.Subject, Role: claims.Role}, nil
}
