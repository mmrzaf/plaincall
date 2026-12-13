package server

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/mmrzaf/plaincall/internal/metrics"
	"github.com/mmrzaf/plaincall/internal/rtc"
)

const (
	// readyTTL is how long one readiness answer is reused, so probes cannot
	// turn into a stream of calls to LiveKit.
	readyTTL = 5 * time.Second
	// readyTimeout bounds one check of LiveKit.
	readyTimeout = 3 * time.Second
)

// latencyBuckets suit both quick API answers and waiting guests' long polls.
var latencyBuckets = []float64{0.005, 0.025, 0.1, 0.25, 1, 2.5, 10, 30}

// instruments are the metrics the server keeps. Labels hold route patterns,
// status codes, LiveKit method names and roles: bounded sets, never rooms
// or people.
type instruments struct {
	registry        *metrics.Registry
	requests        *metrics.Counter
	duration        *metrics.Histogram
	livekitRequests *metrics.Counter
	livekitDuration *metrics.Histogram
	livekitUp       *metrics.Gauge
	tokens          *metrics.Counter
}

func newInstruments(r *metrics.Registry) instruments {
	return instruments{
		registry: r,
		requests: r.Counter("plaincall_http_requests_total",
			"HTTP requests answered, by route and status code.", "route", "status"),
		duration: r.Histogram("plaincall_http_request_duration_seconds",
			"Time to answer HTTP requests, by route. Waiting guests' long polls count in full.", latencyBuckets, "route"),
		livekitRequests: r.Counter("plaincall_livekit_requests_total",
			"Calls to LiveKit's API, by method and outcome.", "method", "outcome"),
		livekitDuration: r.Histogram("plaincall_livekit_request_duration_seconds",
			"Time LiveKit's API takes to answer, by method.", latencyBuckets, "method"),
		livekitUp: r.Gauge("plaincall_livekit_up",
			"1 when the last readiness check reached LiveKit's API, 0 when it failed."),
		tokens: r.Counter("plaincall_join_tokens_issued_total",
			"Join tokens handed out, by role.", "role"),
	}
}

// ObserveLiveKit records one call to LiveKit's API. Pass it to rtc.Client.Observe.
func (s *Server) ObserveLiveKit(method string, took time.Duration, err error) {
	outcome := "ok"
	switch {
	case errors.Is(err, rtc.ErrNotFound):
		outcome = "not_found"
	case err != nil:
		outcome = "error"
	}
	s.metrics.livekitRequests.Inc(method, outcome)
	s.metrics.livekitDuration.Observe(took.Seconds(), method)
}

// MetricsHandler serves /metrics. Serve it on its own address, never the
// public one: the numbers describe how the installation is used.
func (s *Server) MetricsHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /metrics", func(w http.ResponseWriter, r *http.Request) {
		// Keeps plaincall_livekit_up current even when nothing probes /readyz.
		_ = s.ready(r.Context())
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		s.metrics.registry.WriteText(w)
	})
	return mux
}

// readiness remembers the last check of LiveKit.
type readiness struct {
	mu      sync.Mutex
	checked time.Time
	err     error
}

// readyz answers whether this server can serve calls: whether LiveKit's API
// answers. It says no more than that; the reason goes to the log.
func (s *Server) readyz(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	if err := s.ready(r.Context()); err != nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = io.WriteString(w, "not ready\n")
		return
	}
	_, _ = io.WriteString(w, "ok\n")
}

func (s *Server) ready(ctx context.Context) error {
	s.readiness.mu.Lock()
	defer s.readiness.mu.Unlock()
	if !s.readiness.checked.IsZero() && time.Since(s.readiness.checked) < readyTTL {
		return s.readiness.err
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), readyTimeout)
	defer cancel()
	err := s.lk.Ready(ctx)
	switch {
	case err != nil && (s.readiness.err == nil || s.readiness.checked.IsZero()):
		s.log.Warn("LiveKit's API is not reachable", "error", err)
	case err == nil && s.readiness.err != nil:
		s.log.Info("LiveKit's API is reachable again")
	}
	s.readiness.checked = time.Now()
	s.readiness.err = err
	up := 1.0
	if err != nil {
		up = 0
	}
	s.metrics.livekitUp.Set(up)
	return err
}

// observeRequest records one answered request.
func (s *Server) observeRequest(r *http.Request, status int, took time.Duration) {
	route := r.Pattern
	if route == "" {
		route = "unmatched"
	}
	s.metrics.requests.Inc(route, strconv.Itoa(status))
	s.metrics.duration.Observe(took.Seconds(), route)
}
