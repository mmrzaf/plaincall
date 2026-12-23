// Package rooms keeps what PlainCall must remember about rooms beyond what
// LiveKit stores: who was removed, who may be in a locked room, who is waiting
// for a host and who is asking to join.
//
// LiveKit stays the authority on rooms and participants. The hub's view of a
// room is derived from it and rebuilt from it when the hub has none, for
// example after a restart. The Hub is the only writer of this state.
package rooms

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"slices"
	"sync"
	"time"
)

const (
	// BanWindow is how long a removed participant's identity stays refused.
	// It outlasts every token the participant could still hold: LiveKit's own
	// refreshed tokens are valid for ten minutes.
	BanWindow = 15 * time.Minute
	// knockLinger is how long a join request survives without anyone waiting
	// on it, so a guest polling again in time keeps their place.
	knockLinger = 10 * time.Second
	// MaxKnocks bounds the join requests one room holds at a time.
	MaxKnocks = 50
)

var (
	// ErrTooManyKnocks is returned when a room already holds MaxKnocks requests.
	ErrTooManyKnocks = errors.New("too many people are asking to join")
	// ErrNotLocked is returned for a request to join a room that is open, which
	// nobody would answer.
	ErrNotLocked = errors.New("the room is not locked")
)

// Outcome is how a wait for a join request ended.
type Outcome int

const (
	// Pending means nobody has answered yet.
	Pending Outcome = iota
	// Admitted means a host let the person in, or the room was unlocked.
	Admitted
	// Denied means a host turned the person away.
	Denied
	// Gone means the room closed, or no longer needs asking, while the person
	// waited. They start again.
	Gone
)

// Live is a room as LiveKit reports it.
type Live struct {
	// SID is LiveKit's name for this run of the room. A room that closes and
	// opens again under the same name gets another. It is empty when LiveKit
	// has no such room.
	SID    string
	Locked bool
	// Present are the identities of everyone connected.
	Present []string
}

// Knock is one person asking to join a locked room.
type Knock struct {
	ID    string    `json:"id"`
	Name  string    `json:"name"`
	Since time.Time `json:"since"`

	waiting int // requests currently waiting on this knock
	seen    time.Time
	done    chan struct{}
	outcome Outcome
}

// Knocks is the list of pending requests for a room. Version grows with every
// change, so a receiver can ignore a list older than one it already has.
type Knocks struct {
	Version uint64  `json:"version"`
	Knocks  []Knock `json:"knocks"`
}

type room struct {
	sid      string // the LiveKit room that known, locked and admitted are about
	known    bool   // the lock flag has been read from LiveKit
	locked   bool
	admitted map[string]bool // who was let in, and may be there while it is locked
	removed  map[string]time.Time
	host     chan struct{} // closed when a host arrives, then replaced
	watching int           // how many wait for host
	knocks   []*Knock
	// answered holds decided requests until their guest learns the outcome.
	answered map[string]*Knock
	version  uint64
}

// Hub holds the state of every room PlainCall has seen.
type Hub struct {
	mu    sync.Mutex
	now   func() time.Time
	rooms map[string]*room
}

// New returns an empty Hub.
func New() *Hub {
	return &Hub{now: time.Now, rooms: make(map[string]*room)}
}

func (h *Hub) room(name string) *room {
	r := h.rooms[name]
	if r == nil {
		r = &room{
			admitted: make(map[string]bool),
			removed:  make(map[string]time.Time),
			answered: make(map[string]*Knock),
			host:     make(chan struct{}),
			version:  h.firstVersion(),
		}
		h.rooms[name] = r
	}
	return r
}

// firstVersion is where a room's list version starts. Browsers keep the last
// version they saw across a restart of this server, so it starts from the
// clock: later than any version an earlier hub reached.
func (h *Hub) firstVersion() uint64 { return uint64(h.now().UnixMilli()) }

// Load records the room's state as read from LiveKit, and reports whether the
// room is locked. It changes nothing when the hub already knows this run of the
// room, because its own record is newer. A room LiveKit does not have is not
// remembered, so asking for names nobody opened costs nothing.
func (h *Hub) Load(name string, live Live) (locked bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if live.SID == "" {
		return false
	}
	r := h.room(name)
	if r.is(live.SID) {
		return r.locked
	}
	clear(r.admitted)
	r.set(live)
	if !r.locked {
		// Nobody answers requests to join an open room.
		r.decideAll(Gone)
	}
	return r.locked
}

// SetLocked records that the room is being locked or unlocked, as live.Locked
// says. Locking an unlocked room admits exactly the people present; locking it
// again also keeps everyone already admitted. Call it before changing LiveKit,
// and Invalidate the room if that fails, so a join that races the change is
// judged by the new rule.
func (h *Hub) SetLocked(name string, live Live) {
	h.mu.Lock()
	defer h.mu.Unlock()
	r := h.room(name)
	if !r.is(live.SID) || (live.Locked && !r.locked) {
		clear(r.admitted)
	}
	r.set(live)
}

// is reports whether the hub knows this run of the room.
func (r *room) is(sid string) bool { return r.known && r.sid == sid }

func (r *room) set(live Live) {
	r.known, r.sid, r.locked = true, live.SID, live.Locked
	for _, identity := range live.Present {
		r.admitted[identity] = true
	}
}

// Invalidate makes the hub read the room from LiveKit again before judging
// anyone, for when a change it recorded may not have reached LiveKit.
func (h *Hub) Invalidate(name string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if r := h.rooms[name]; r != nil {
		r.known = false
	}
}

// Admit lets identity into the room even while it is locked.
func (h *Hub) Admit(name, identity string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.room(name).admitted[identity] = true
}

// AdmitUnlocked lets identity into the room unless it is locked, and reports
// whether it did. Checking and admitting are one step, so a guest who was about
// to be let in when a host locks the room has to ask like everyone else.
func (h *Hub) AdmitUnlocked(name, identity string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	r := h.room(name)
	if r.known && r.locked {
		return false
	}
	r.admitted[identity] = true
	return true
}

// Remove refuses identity in the room for BanWindow.
func (h *Hub) Remove(name, identity string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	r := h.room(name)
	r.removed[identity] = h.now().Add(BanWindow)
	delete(r.admitted, identity)
}

// Allowed reports whether a guest with identity may be in the run of the room
// that LiveKit calls sid. When the hub does not know whether it is locked,
// known is false and the caller must Load it first.
func (h *Hub) Allowed(name, sid, identity string) (allowed, known bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	r := h.rooms[name]
	if r == nil {
		return false, false
	}
	if until, ok := r.removed[identity]; ok && h.now().Before(until) {
		return false, true
	}
	if !r.is(sid) {
		return false, false
	}
	return !r.locked || r.admitted[identity], true
}

// Returning reports what the room knows about a participant who comes back
// after their connection broke: whether they were let in, and whether they
// were removed since.
func (h *Hub) Returning(name, identity string) (admitted, removed bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	r := h.rooms[name]
	if r == nil {
		return false, false
	}
	if until, ok := r.removed[identity]; ok && h.now().Before(until) {
		return false, true
	}
	return r.known && r.admitted[identity], false
}

// HostArrived wakes everyone waiting for a host in the room.
func (h *Hub) HostArrived(name string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	r := h.room(name)
	close(r.host)
	r.host = make(chan struct{})
}

// WatchHost returns a channel that is closed when a host next arrives. Take it
// before looking whether a host is there, or one arriving in between is missed.
// Call stop when done with it.
func (h *Hub) WatchHost(name string) (arrived <-chan struct{}, stop func()) {
	h.mu.Lock()
	defer h.mu.Unlock()
	r := h.room(name)
	r.watching++
	return r.host, func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		r.watching--
	}
}

// Forget drops what the hub knows about the run of the room that LiveKit calls
// sid, which has closed. An empty sid means whichever run the hub knows. A late
// notice about an earlier run leaves a room that has opened again alone.
// Removals are kept, because a removed person's token outlives the room. Anyone
// still asking to join learns that the room is gone.
func (h *Hub) Forget(name, sid string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	r := h.rooms[name]
	if r == nil || (sid != "" && r.known && r.sid != sid) {
		return
	}
	r.known = false
	r.locked = false
	clear(r.admitted)
	r.decideAll(Gone)
}

// Knock adds a request from name to join the room, unless it turns out to be
// open. The caller tells the room's hosts.
func (h *Hub) Knock(roomName, name string) (*Knock, error) {
	id, err := newID()
	if err != nil {
		return nil, err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	r := h.room(roomName)
	if r.known && !r.locked {
		return nil, ErrNotLocked
	}
	r.expire(h.now())
	if len(r.knocks) >= MaxKnocks {
		return nil, ErrTooManyKnocks
	}
	now := h.now()
	k := &Knock{ID: id, Name: name, Since: now, seen: now, done: make(chan struct{})}
	r.knocks = append(r.knocks, k)
	r.version++
	return k, nil
}

// Resume finds a request, pending or answered, so its guest can keep waiting
// on it or learn the answer.
func (h *Hub) Resume(roomName, id string) (*Knock, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	r := h.rooms[roomName]
	if r == nil {
		return nil, false
	}
	r.expire(h.now())
	if k, ok := r.answered[id]; ok {
		return k, true
	}
	for _, k := range r.knocks {
		if k.ID == id {
			return k, true
		}
	}
	return nil, false
}

// Wait blocks until the request in roomName is answered, the room closes or ctx
// ends, and reports which. An answer is given once. When ctx was cancelled the
// guest may be gone, so the answer stays for their next request.
func (h *Hub) Wait(ctx context.Context, roomName string, k *Knock) Outcome {
	h.mu.Lock()
	k.waiting++
	h.mu.Unlock()

	select {
	case <-k.done:
	case <-ctx.Done():
	}

	h.mu.Lock()
	defer h.mu.Unlock()
	k.waiting--
	k.seen = h.now()
	if k.outcome != Pending && !errors.Is(ctx.Err(), context.Canceled) {
		if r := h.rooms[roomName]; r != nil {
			delete(r.answered, k.ID)
		}
	}
	return k.outcome
}

// Decide answers a pending request. It reports false when there is no such
// request, for example because it expired.
func (h *Hub) Decide(roomName, id string, admit bool) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	r := h.rooms[roomName]
	if r == nil {
		return false
	}
	r.expire(h.now())
	for _, k := range r.knocks {
		if k.ID == id {
			outcome := Denied
			if admit {
				outcome = Admitted
			}
			r.decide(k, outcome)
			return true
		}
	}
	return false
}

// AdmitAll answers every pending request with yes, as when a room is
// unlocked.
func (h *Hub) AdmitAll(roomName string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if r := h.rooms[roomName]; r != nil {
		r.decideAll(Admitted)
	}
}

// Pending returns the room's current requests, oldest first.
func (h *Hub) Pending(roomName string) Knocks {
	h.mu.Lock()
	defer h.mu.Unlock()
	r := h.rooms[roomName]
	if r == nil {
		return Knocks{Version: h.firstVersion(), Knocks: []Knock{}}
	}
	r.expire(h.now())
	out := Knocks{Version: r.version, Knocks: make([]Knock, 0, len(r.knocks))}
	for _, k := range r.knocks {
		out.Knocks = append(out.Knocks, Knock{ID: k.ID, Name: k.Name, Since: k.Since})
	}
	return out
}

// Sweep drops requests nobody waits for any more, expired removals, and rooms
// with nothing left to remember. It returns the rooms whose requests changed,
// so their hosts can be told.
func (h *Hub) Sweep() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	now := h.now()
	var changed []string
	for name, r := range h.rooms {
		if r.expire(now) {
			changed = append(changed, name)
		}
		for identity, until := range r.removed {
			if !now.Before(until) {
				delete(r.removed, identity)
			}
		}
		if !r.known && r.watching == 0 && len(r.removed) == 0 && len(r.knocks) == 0 && len(r.answered) == 0 {
			delete(h.rooms, name)
		}
	}
	slices.Sort(changed)
	return changed
}

// expire removes requests that nobody has waited on for knockLinger, and
// answers nobody came back for. It reports whether the pending list changed.
func (r *room) expire(now time.Time) bool {
	for id, k := range r.answered {
		if k.waiting == 0 && now.Sub(k.seen) > knockLinger {
			delete(r.answered, id)
		}
	}
	kept := r.knocks[:0]
	for _, k := range r.knocks {
		if k.waiting == 0 && now.Sub(k.seen) > knockLinger {
			continue
		}
		kept = append(kept, k)
	}
	clear(r.knocks[len(kept):])
	changed := len(kept) != len(r.knocks)
	r.knocks = kept
	if changed {
		r.version++
	}
	return changed
}

func (r *room) decide(k *Knock, outcome Outcome) {
	k.outcome = outcome
	close(k.done)
	r.answered[k.ID] = k
	r.knocks = slices.DeleteFunc(r.knocks, func(other *Knock) bool { return other == k })
	r.version++
}

func (r *room) decideAll(outcome Outcome) {
	for _, k := range slices.Clone(r.knocks) {
		r.decide(k, outcome)
	}
}

func newID() (string, error) {
	buf := make([]byte, 9)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}
