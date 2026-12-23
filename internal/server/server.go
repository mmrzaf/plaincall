// Package server implements PlainCall's HTTP interface: the join and
// room-management API and the embedded web app.
package server

import (
	"context"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync/atomic"
	"time"

	"github.com/mmrzaf/plaincall/internal/config"
	"github.com/mmrzaf/plaincall/internal/metrics"
	"github.com/mmrzaf/plaincall/internal/ratelimit"
	"github.com/mmrzaf/plaincall/internal/rooms"
	"github.com/mmrzaf/plaincall/internal/rtc"
)

const (
	// Requests to the API allowed per client address each minute. Generous
	// enough for a whole office behind one address to join at once, with
	// waiting guests' long polls; wrong keys have their own, tighter limit.
	requestsPerMinute = 600
	// Wrong keys allowed per client address every ten minutes.
	keyFailuresPer10Minutes = 10
	// How long a guest's join request waits for a host or an answer before
	// the browser is told to ask again. It stays well below the HTTP server's
	// write timeout, to leave time for LiveKit's answers, and below common
	// proxy timeouts.
	defaultWaitTimeout = 25 * time.Second
	// How often abandoned join requests and expired removals are cleared.
	sweepInterval = 5 * time.Second
	// How long after a host joins LiveKit's webhook must have arrived.
	webhookGrace = time.Minute
)

// LiveKit is what the server needs from the media server.
type LiveKit interface {
	JoinToken(room, identity, name string, role rtc.Role) (string, error)
	RejoinProof(room, identity string, role rtc.Role) (string, error)
	ReadRejoin(proof string) (rtc.Rejoin, error)
	Presence(ctx context.Context, room string) (rtc.Presence, error)
	People(ctx context.Context, room string) ([]rtc.Person, error)
	SendData(ctx context.Context, room, topic string, data []byte, to []string) error
	ReadWebhook(r *http.Request) (rtc.Event, error)
	OpenRoom(ctx context.Context, room string, maxParticipants int) (rtc.Room, error)
	Remove(ctx context.Context, room, identity string) error
	End(ctx context.Context, room string) error
	MuteMicrophone(ctx context.Context, room, identity string) error
	MuteGuests(ctx context.Context, room string) (int, error)
	SetLocked(ctx context.Context, room string, locked bool) error
	Ready(ctx context.Context) error
}

// Options configures a Server.
type Options struct {
	Config  config.Config
	LiveKit LiveKit
	// Assets holds the built web app, with index.html at its root.
	Assets fs.FS
	Logger *slog.Logger
	// WaitTimeout is how long a guest's join request may wait. Zero means
	// the default.
	WaitTimeout time.Duration
	// Metrics receives the server's metrics. Nil keeps them to itself.
	Metrics *metrics.Registry
}

// Server is PlainCall's HTTP handler.
type Server struct {
	cfg      config.Config
	lk       LiveKit
	assets   fs.FS
	log      *slog.Logger
	requests *ratelimit.Limiter
	failures *ratelimit.Limiter
	hub      *rooms.Hub
	wait     time.Duration
	// draining ends every guest's wait when the server shuts down.
	draining context.Context
	drain    context.CancelFunc
	brand    branding
	// index is the app's index page with the brand in it, or nil when the
	// app has not been built.
	index []byte
	// packed holds the app's compressed files, by name.
	packed map[string][]byte
	// webhooks is true once a verified webhook from LiveKit has arrived.
	webhooks atomic.Bool
	// webhookCheck is set while a check for missing webhooks is pending or
	// has already warned.
	webhookCheck atomic.Bool
	metrics      instruments
	readiness    readiness
}

// New returns a Server.
func New(opts Options) *Server {
	logger := opts.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	wait := opts.WaitTimeout
	if wait <= 0 {
		wait = defaultWaitTimeout
	}
	registry := opts.Metrics
	if registry == nil {
		registry = metrics.New()
	}
	draining, drain := context.WithCancel(context.Background())
	s := &Server{
		cfg:      opts.Config,
		lk:       opts.LiveKit,
		assets:   opts.Assets,
		log:      logger,
		requests: ratelimit.New(requestsPerMinute, time.Minute),
		failures: ratelimit.New(keyFailuresPer10Minutes, 10*time.Minute),
		hub:      rooms.New(),
		wait:     wait,
		draining: draining,
		drain:    drain,
		brand:    newBranding(opts.Config.Brand),
		metrics:  newInstruments(registry),
	}
	if opts.Assets == nil {
		return s
	}
	if index, err := fs.ReadFile(opts.Assets, "index.html"); err == nil {
		s.index, err = brandIndex(index, opts.Config.Brand, s.brand)
		if err != nil {
			// The page comes from this build, so this is a bug, not a setting.
			panic(err)
		}
	}
	s.packed = packAssets(opts.Assets)
	return s
}

// Drain answers every waiting guest at once, so a shutdown does not have to
// outlast their requests. Their browsers ask again until a server is back.
func (s *Server) Drain() { s.drain() }

// Maintain clears abandoned join requests and expired removals until ctx
// ends, and tells hosts when the requests in their room change.
func (s *Server) Maintain(ctx context.Context) {
	ticker := time.NewTicker(sweepInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			for _, room := range s.hub.Sweep() {
				s.announceKnocks(room)
			}
		}
	}
}

// Handler returns the HTTP handler for the whole application.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", s.healthz)
	mux.HandleFunc("GET /readyz", s.readyz)
	mux.HandleFunc("POST /api/join", s.limited(s.join))
	mux.HandleFunc("POST /api/rooms/{room}/kick", s.limited(s.kick))
	mux.HandleFunc("POST /api/rooms/{room}/end", s.limited(s.end))
	mux.HandleFunc("POST /api/rooms/{room}/mute", s.limited(s.mute))
	mux.HandleFunc("POST /api/rooms/{room}/lock", s.limited(s.lock))
	mux.HandleFunc("GET /api/rooms/{room}/knocks", s.limited(s.knocks))
	mux.HandleFunc("POST /api/rooms/{room}/knocks/{id}", s.limited(s.answer))
	// LiveKit signs its webhooks, and they all come from one address, so they
	// are not rate-limited like browsers.
	mux.HandleFunc("POST /api/livekit/webhook", s.webhook)
	mux.HandleFunc("GET "+brandThemePath, s.brandTheme)
	mux.HandleFunc("GET "+brandLogoPath, brandImage(s.brand.logo))
	mux.HandleFunc("GET "+brandFaviconPath, brandImage(s.brand.icon))
	mux.HandleFunc("GET /", s.static)
	return s.recoverer(s.securityHeaders(s.logRequests(mux)))
}

// limitKey names who a request counts against. An IPv6 client is its /64: that
// is one network, like one IPv4 address, and anyone on it can pick a new
// address within it for every request.
func (s *Server) limitKey(r *http.Request) string {
	ip := s.clientIP(r)
	addr, err := netip.ParseAddr(ip)
	if err != nil || !addr.Is6() || addr.Is4In6() {
		return ip
	}
	return netip.PrefixFrom(addr.WithZone(""), 64).Masked().String()
}

// clientIP returns the address a request came from.
func (s *Server) clientIP(r *http.Request) string {
	if s.cfg.TrustProxyHeaders {
		// The last entry of the last line is the one added by our own proxy;
		// earlier ones are supplied by the client and cannot be trusted.
		if lines := r.Header.Values("X-Forwarded-For"); len(lines) > 0 {
			parts := strings.Split(lines[len(lines)-1], ",")
			if ip := strings.TrimSpace(parts[len(parts)-1]); ip != "" {
				return ip
			}
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}
