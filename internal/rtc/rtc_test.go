package rtc

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

const (
	testKey    = "test-key"
	testSecret = "test-secret-that-is-long-enough-1234"
)

func TestJoinToken(t *testing.T) {
	c := New("http://unused", testKey, testSecret)
	fixed := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	c.now = func() time.Time { return fixed }

	raw, err := c.JoinToken("standup", "p_ada", "Ada Lovelace", RoleMember)
	if err != nil {
		t.Fatalf("JoinToken: %v", err)
	}
	// Parse without time validation, since the token is dated in the past.
	var claims accessClaims
	if _, err := jwt.ParseWithClaims(raw, &claims, func(*jwt.Token) (any, error) { return []byte(testSecret), nil },
		jwt.WithValidMethods([]string{"HS256"}), jwt.WithTimeFunc(func() time.Time { return fixed })); err != nil {
		t.Fatalf("token does not verify: %v", err)
	}

	if claims.Issuer != testKey {
		t.Errorf("issuer = %q", claims.Issuer)
	}
	if claims.Subject != "p_ada" {
		t.Errorf("identity = %q", claims.Subject)
	}
	if want := fixed.Add(joinTokenTTL); !claims.ExpiresAt.Equal(want) {
		t.Errorf("expiry = %v, want %v", claims.ExpiresAt.Time, want)
	}
	if claims.Name != "Ada Lovelace" {
		t.Errorf("name = %q", claims.Name)
	}
	if claims.Attributes[RoleAttribute] != "member" {
		t.Errorf("attributes = %v", claims.Attributes)
	}
	v := claims.Video
	if v.Room != "standup" || !v.RoomJoin {
		t.Errorf("grant = %+v", v)
	}
	if v.RoomAdmin || v.RoomCreate || v.RoomList {
		t.Errorf("join tokens must not carry admin grants: %+v", v)
	}
	if v.CanPublish == nil || !*v.CanPublish || v.CanSubscribe == nil || !*v.CanSubscribe {
		t.Errorf("participants should publish and subscribe: %+v", v)
	}
	if v.CanPublishData == nil || !*v.CanPublishData {
		t.Errorf("participants should publish chat messages: %+v", v)
	}
	if len(v.CanPublishSources) != 4 {
		t.Errorf("sources = %v", v.CanPublishSources)
	}
}

func TestNewIdentity(t *testing.T) {
	a, err := NewIdentity()
	if err != nil {
		t.Fatal(err)
	}
	b, _ := NewIdentity()
	if a == b {
		t.Error("two identities are the same")
	}
	if !strings.HasPrefix(a, "p_") || len(a) < 10 {
		t.Errorf("identity = %q", a)
	}
}

func TestPeopleAndSendData(t *testing.T) {
	f, c := newFake(t)
	f.responses["ListParticipants"] = `{"participants":[
		{"identity":"p_host","state":"ACTIVE","attributes":{"role":"member"}},
		{"identity":"p_guest","state":"JOINED","attributes":{"role":"guest"}},
		{"identity":"p_gone","state":"DISCONNECTED","attributes":{"role":"guest"}}]}`
	people, err := c.People(context.Background(), "standup")
	if err != nil {
		t.Fatal(err)
	}
	want := []Person{{Identity: "p_host", Role: RoleMember}, {Identity: "p_guest", Role: RoleGuest}}
	if len(people) != 2 || people[0] != want[0] || people[1] != want[1] {
		t.Errorf("people = %+v", people)
	}

	if err := c.SendData(context.Background(), "standup", "plaincall.knocks", []byte(`{"a":1}`), []string{"p_host"}); err != nil {
		t.Fatal(err)
	}
	req := f.requests["SendData"]
	if req["room"] != "standup" || req["topic"] != "plaincall.knocks" || req["kind"] != "RELIABLE" || req["data"] != "eyJhIjoxfQ==" {
		t.Errorf("request = %v", req)
	}
	if to, _ := req["destinationIdentities"].([]any); len(to) != 1 || to[0] != "p_host" {
		t.Errorf("destinations = %v", req["destinationIdentities"])
	}
	if !f.claims["SendData"].Video.RoomAdmin || f.claims["SendData"].Video.Room != "standup" {
		t.Errorf("grant = %+v", f.claims["SendData"].Video)
	}
}

func TestPeopleInMissingRoom(t *testing.T) {
	f, c := newFake(t)
	f.status["ListParticipants"] = http.StatusNotFound
	f.responses["ListParticipants"] = `{"code":"not_found","msg":"room does not exist"}`
	people, err := c.People(context.Background(), "standup")
	if err != nil || len(people) != 0 {
		t.Errorf("people = %v, err = %v", people, err)
	}
}

// fakeLiveKit serves LiveKit's room service from canned responses and records
// what it was asked.
type fakeLiveKit struct {
	t         *testing.T
	responses map[string]string // method -> JSON body
	status    map[string]int    // method -> HTTP status, default 200
	requests  map[string]map[string]any
	muted     []map[string]any // every MutePublishedTrack request, in order
	claims    map[string]accessClaims
}

func newFake(t *testing.T) (*fakeLiveKit, *Client) {
	t.Helper()
	f := &fakeLiveKit{
		t:         t,
		responses: map[string]string{},
		status:    map[string]int{},
		requests:  map[string]map[string]any{},
		claims:    map[string]accessClaims{},
	}
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	return f, New(srv.URL, testKey, testSecret)
}

func (f *fakeLiveKit) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	method, ok := strings.CutPrefix(r.URL.Path, "/twirp/livekit.RoomService/")
	if !ok || r.Method != http.MethodPost || r.Header.Get("Content-Type") != "application/json" {
		f.t.Errorf("unexpected request %s %s (%s)", r.Method, r.URL.Path, r.Header.Get("Content-Type"))
		http.NotFound(w, r)
		return
	}
	token, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	var claims accessClaims
	if _, err := jwt.ParseWithClaims(token, &claims, func(*jwt.Token) (any, error) { return []byte(testSecret), nil }); err != nil {
		f.t.Errorf("%s: bad admin token: %v", method, err)
	}
	f.claims[method] = claims
	body, _ := io.ReadAll(r.Body)
	var req map[string]any
	_ = json.Unmarshal(body, &req)
	f.requests[method] = req
	if method == "MutePublishedTrack" {
		f.muted = append(f.muted, req)
	}

	w.Header().Set("Content-Type", "application/json")
	if status := f.status[method]; status != 0 {
		w.WriteHeader(status)
	}
	response := f.responses[method]
	if response == "" {
		response = "{}"
	}
	_, _ = io.WriteString(w, response)
}

func TestPresence(t *testing.T) {
	tests := []struct {
		name         string
		rooms        string
		participants string
		want         Presence
	}{
		{"room does not exist", `{"rooms":[]}`, "", Presence{}},
		{"room without members", `{"rooms":[{"name":"x","metadata":""}]}`,
			`{"participants":[{"state":"ACTIVE","attributes":{"role":"guest"}}]}`,
			Presence{Room: Room{Participants: 1}}},
		{"member present", `{"rooms":[{"name":"x"}]}`,
			`{"participants":[{"state":"ACTIVE","attributes":{"role":"guest"}},{"state":"JOINED","attributes":{"role":"member"}}]}`,
			Presence{Room: Room{Participants: 2}, MemberPresent: true}},
		{"member still joining", `{"rooms":[{"name":"x"}]}`,
			`{"participants":[{"state":"JOINING","attributes":{"role":"member"}}]}`,
			Presence{Room: Room{Participants: 1}, MemberPresent: true}},
		{"disconnected member does not count", `{"rooms":[{"name":"x"}]}`,
			`{"participants":[{"state":"DISCONNECTED","attributes":{"role":"member"}}]}`, Presence{}},
		{"participant without attributes", `{"rooms":[{"name":"x"}]}`,
			`{"participants":[{"state":"ACTIVE"}]}`, Presence{Room: Room{Participants: 1}}},
		{"locked room", `{"rooms":[{"name":"x","metadata":"{\"locked\":true}","sid":"RM_1"}]}`,
			`{"participants":[{"state":"ACTIVE","attributes":{"role":"member"}}]}`,
			Presence{Room: Room{SID: "RM_1", Locked: true, Participants: 1}, MemberPresent: true}},
		{"unreadable metadata is unlocked", `{"rooms":[{"name":"x","metadata":"not json"}]}`,
			`{"participants":[]}`, Presence{}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			f, c := newFake(t)
			f.responses["ListRooms"] = tt.rooms
			f.responses["ListParticipants"] = tt.participants
			got, err := c.Presence(context.Background(), "x")
			if err != nil {
				t.Fatalf("Presence: %v", err)
			}
			if len(got.People) != got.Participants {
				t.Errorf("people = %+v, but %d participants", got.People, got.Participants)
			}
			got.People = nil
			if !reflect.DeepEqual(got, tt.want) {
				t.Errorf("Presence = %+v, want %+v", got, tt.want)
			}
		})
	}
}

func TestOpenRoom(t *testing.T) {
	f, c := newFake(t)
	f.responses["CreateRoom"] = `{"name":"standup","metadata":"{\"locked\":true}"}`
	f.responses["ListParticipants"] = `{"participants":[{"state":"ACTIVE"},{"state":"ACTIVE"},{"state":"JOINING"},{"state":"DISCONNECTED"}]}`

	room, err := c.OpenRoom(context.Background(), "standup", 12)
	if err != nil {
		t.Fatalf("OpenRoom: %v", err)
	}
	// The room already existed, so LiveKit's answer, not the request, decides.
	if room != (Room{Locked: true, Participants: 3}) {
		t.Errorf("room = %+v", room)
	}
	r := f.requests["CreateRoom"]
	if r["name"] != "standup" || r["maxParticipants"] != float64(12) {
		t.Errorf("CreateRoom request = %v", r)
	}
	if got := parseMetadata(r["metadata"].(string)); got.Locked {
		t.Errorf("CreateRoom metadata = %v", r["metadata"])
	}
	if v := f.claims["CreateRoom"].Video; !v.RoomCreate || v.Room != "standup" {
		t.Errorf("CreateRoom grant = %+v", v)
	}
}

func TestPresenceRequestsAndGrants(t *testing.T) {
	f, c := newFake(t)
	f.responses["ListRooms"] = `{"rooms":[{"name":"standup"}]}`
	f.responses["ListParticipants"] = `{"participants":[]}`
	if _, err := c.Presence(context.Background(), "standup"); err != nil {
		t.Fatal(err)
	}
	if names, _ := f.requests["ListRooms"]["names"].([]any); len(names) != 1 || names[0] != "standup" {
		t.Errorf("ListRooms request = %v", f.requests["ListRooms"])
	}
	if f.requests["ListParticipants"]["room"] != "standup" {
		t.Errorf("ListParticipants request = %v", f.requests["ListParticipants"])
	}
	for method, claims := range f.claims {
		v := claims.Video
		if v.Room != "standup" || !v.RoomAdmin || !v.RoomList || !v.RoomCreate {
			t.Errorf("%s token grant = %+v", method, v)
		}
		if claims.ExpiresAt == nil || time.Until(claims.ExpiresAt.Time) > adminTokenTTL {
			t.Errorf("%s token lives too long: %v", method, claims.ExpiresAt)
		}
	}
}

func TestPresenceRoomVanishesBetweenCalls(t *testing.T) {
	f, c := newFake(t)
	f.responses["ListRooms"] = `{"rooms":[{"name":"x","metadata":"{\"locked\":true}"}]}`
	f.status["ListParticipants"] = http.StatusNotFound
	f.responses["ListParticipants"] = `{"code":"not_found","msg":"room does not exist"}`
	got, err := c.Presence(context.Background(), "x")
	if err != nil {
		t.Fatalf("Presence: %v", err)
	}
	if !got.Locked || got.MemberPresent {
		t.Errorf("Presence = %+v", got)
	}
}

func TestRemoveEndAndLock(t *testing.T) {
	f, c := newFake(t)
	ctx := context.Background()

	if err := c.Remove(ctx, "standup", "p_123"); err != nil {
		t.Fatalf("Remove: %v", err)
	}
	if r := f.requests["RemoveParticipant"]; r["room"] != "standup" || r["identity"] != "p_123" {
		t.Errorf("RemoveParticipant request = %v", r)
	}

	if err := c.End(ctx, "standup"); err != nil {
		t.Fatalf("End: %v", err)
	}
	if f.requests["DeleteRoom"]["room"] != "standup" {
		t.Errorf("DeleteRoom request = %v", f.requests["DeleteRoom"])
	}

	f.responses["ListRooms"] = `{"rooms":[{"name":"standup","metadata":"{}"}]}`
	if err := c.SetLocked(ctx, "standup", true); err != nil {
		t.Fatalf("SetLocked: %v", err)
	}
	r := f.requests["UpdateRoomMetadata"]
	if r["room"] != "standup" {
		t.Errorf("UpdateRoomMetadata request = %v", r)
	}
	if m := parseMetadata(r["metadata"].(string)); !m.Locked {
		t.Errorf("metadata = %v, want locked", r["metadata"])
	}
	if err := c.SetLocked(ctx, "standup", false); err != nil {
		t.Fatal(err)
	}
	if m := parseMetadata(f.requests["UpdateRoomMetadata"]["metadata"].(string)); m.Locked {
		t.Errorf("metadata = %v, want unlocked", f.requests["UpdateRoomMetadata"]["metadata"])
	}

	f.responses["ListRooms"] = `{"rooms":[]}`
	if err := c.SetLocked(ctx, "gone", true); !errors.Is(err, ErrNotFound) {
		t.Errorf("SetLocked on a missing room = %v, want ErrNotFound", err)
	}
}

const roomOfThree = `{"participants":[
 {"identity":"host","state":"ACTIVE","attributes":{"role":"member"},"tracks":[{"sid":"TR_h","source":"MICROPHONE"}]},
 {"identity":"ann","state":"ACTIVE","attributes":{"role":"guest"},"tracks":[{"sid":"TR_a1","source":"CAMERA"},{"sid":"TR_a2","source":"MICROPHONE"}]},
 {"identity":"bob","state":"ACTIVE","attributes":{"role":"guest"},"tracks":[{"sid":"TR_b","source":"MICROPHONE","muted":true}]},
 {"identity":"cy","state":"ACTIVE","attributes":{"role":"guest"},"tracks":[{"sid":"TR_c","source":"CAMERA"}]},
 {"identity":"dee","state":"DISCONNECTED","attributes":{"role":"guest"},"tracks":[{"sid":"TR_d","source":"MICROPHONE"}]}
]}`

func TestMuteMicrophone(t *testing.T) {
	f, c := newFake(t)
	f.responses["ListParticipants"] = roomOfThree
	ctx := context.Background()

	if err := c.MuteMicrophone(ctx, "standup", "ann"); err != nil {
		t.Fatalf("MuteMicrophone: %v", err)
	}
	if len(f.muted) != 1 {
		t.Fatalf("muted = %v", f.muted)
	}
	got := f.muted[0]
	if got["room"] != "standup" || got["identity"] != "ann" || got["trackSid"] != "TR_a2" || got["muted"] != true {
		t.Errorf("request = %v; want ann's microphone, not her camera", got)
	}

	// Already muted, or no microphone: nothing to do, and no error.
	f.muted = nil
	for _, identity := range []string{"bob", "cy"} {
		if err := c.MuteMicrophone(ctx, "standup", identity); err != nil {
			t.Errorf("MuteMicrophone(%s): %v", identity, err)
		}
	}
	if len(f.muted) != 0 {
		t.Errorf("muted %v, want nothing", f.muted)
	}

	if err := c.MuteMicrophone(ctx, "standup", "nobody"); !errors.Is(err, ErrNotFound) {
		t.Errorf("unknown participant = %v, want ErrNotFound", err)
	}
}

func TestMuteGuests(t *testing.T) {
	f, c := newFake(t)
	f.responses["ListParticipants"] = roomOfThree

	n, err := c.MuteGuests(context.Background(), "standup")
	if err != nil {
		t.Fatalf("MuteGuests: %v", err)
	}
	// Only ann: the host is a member, bob is already muted, cy has no
	// microphone and dee has left.
	if n != 1 || len(f.muted) != 1 || f.muted[0]["identity"] != "ann" {
		t.Errorf("muted %d: %v", n, f.muted)
	}
}

func TestMuteGuestsPassesOverSomeoneWhoLeft(t *testing.T) {
	f, c := newFake(t)
	f.responses["ListParticipants"] = `{"participants":[
		{"identity":"ann","state":"ACTIVE","tracks":[{"sid":"TR_a","source":"MICROPHONE"}]},
		{"identity":"bob","state":"ACTIVE","tracks":[{"sid":"TR_b","source":"MICROPHONE"}]}]}`
	f.status["MutePublishedTrack"] = http.StatusNotFound
	f.responses["MutePublishedTrack"] = `{"code":"not_found","msg":"participant does not exist"}`
	n, err := c.MuteGuests(context.Background(), "standup")
	if err != nil || n != 0 {
		t.Errorf("MuteGuests = %d, %v", n, err)
	}
	if len(f.muted) != 2 {
		t.Errorf("tried %d of 2 guests: one leaving must not leave the rest unmuted", len(f.muted))
	}
}

func TestMuteRoomVanishes(t *testing.T) {
	f, c := newFake(t)
	f.status["ListParticipants"] = http.StatusNotFound
	f.responses["ListParticipants"] = `{"code":"not_found","msg":"room does not exist"}`
	if _, err := c.MuteGuests(context.Background(), "gone"); !errors.Is(err, ErrNotFound) {
		t.Errorf("MuteGuests = %v, want ErrNotFound", err)
	}
}

func TestErrors(t *testing.T) {
	f, c := newFake(t)
	ctx := context.Background()

	f.status["RemoveParticipant"] = http.StatusNotFound
	f.responses["RemoveParticipant"] = `{"code":"not_found","msg":"participant does not exist"}`
	if err := c.Remove(ctx, "standup", "gone"); !errors.Is(err, ErrNotFound) {
		t.Errorf("Remove error = %v, want ErrNotFound", err)
	}

	f.status["DeleteRoom"] = http.StatusUnauthorized
	f.responses["DeleteRoom"] = `{"code":"unauthenticated","msg":"invalid token"}`
	err := c.End(ctx, "standup")
	if err == nil || errors.Is(err, ErrNotFound) || !strings.Contains(err.Error(), "401") {
		t.Errorf("End error = %v", err)
	}

	f.responses["ListRooms"] = "not json"
	if _, err := c.Presence(ctx, "standup"); err == nil {
		t.Error("Presence accepted an undecodable response")
	}
}

func TestUnreachableServer(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	url := srv.URL
	srv.Close()
	c := New(url, testKey, testSecret)
	if _, err := c.Presence(context.Background(), "standup"); err == nil {
		t.Error("expected an error when LiveKit is unreachable")
	}
}

func TestReadyAndObserve(t *testing.T) {
	f, c := newFake(t)
	var calls []string
	c.Observe(func(method string, _ time.Duration, err error) {
		calls = append(calls, fmt.Sprintf("%s %v", method, err == nil))
	})
	f.responses["ListRooms"] = `{"rooms":[]}`
	if err := c.Ready(context.Background()); err != nil {
		t.Fatalf("Ready: %v", err)
	}
	if !f.claims["ListRooms"].Video.RoomList {
		t.Errorf("grant = %+v", f.claims["ListRooms"].Video)
	}
	f.status["ListRooms"] = http.StatusUnauthorized
	f.responses["ListRooms"] = `{"code":"unauthenticated","msg":"invalid token"}`
	if err := c.Ready(context.Background()); err == nil {
		t.Error("Ready accepted refused credentials")
	}
	if want := []string{"ListRooms true", "ListRooms false"}; fmt.Sprint(calls) != fmt.Sprint(want) {
		t.Errorf("observed %v, want %v", calls, want)
	}
}
