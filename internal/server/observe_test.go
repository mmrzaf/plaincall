package server

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/mmrzaf/plaincall/internal/rtc"
)

func TestReadyzReportsLiveKitWithoutDetail(t *testing.T) {
	h := newHarness(t)
	if rec := h.do(http.MethodGet, "/readyz", ""); rec.Code != http.StatusOK || rec.Body.String() != "ok\n" {
		t.Fatalf("readyz = %d %q", rec.Code, rec.Body.String())
	}

	// The answer is reused for a few seconds, so probes cannot flood LiveKit.
	h.lk.readyErr = errors.New("dial tcp 10.0.0.7:7880: connection refused")
	h.do(http.MethodGet, "/readyz", "")
	if h.lk.readyCalls != 1 {
		t.Errorf("LiveKit checked %d times, want 1", h.lk.readyCalls)
	}

	h.srv.readiness.checked = time.Now().Add(-readyTTL)
	rec := h.do(http.MethodGet, "/readyz", "")
	if rec.Code != http.StatusServiceUnavailable || rec.Body.String() != "not ready\n" {
		t.Errorf("readyz = %d %q", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "10.0.0.7") {
		t.Error("readyz revealed an internal address")
	}
}

func TestMetricsCountRequestsByRouteNotByRoom(t *testing.T) {
	h := newHarness(t)
	h.do(http.MethodGet, "/healthz", "")
	h.do(http.MethodPost, "/api/join", `{"room":"secret-room","name":"Ada","key":"`+memberKey+`"}`)
	h.do(http.MethodPost, "/api/rooms/secret-room/kick", `{}`)
	h.do(http.MethodGet, "/nope/deeper", "")
	h.srv.ObserveLiveKit("ListParticipants", 20*time.Millisecond, nil)
	h.srv.ObserveLiveKit("RemoveParticipant", time.Millisecond, rtc.ErrNotFound)

	rec := httptest.NewRecorder()
	h.srv.MetricsHandler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	out := rec.Body.String()
	for _, want := range []string{
		`plaincall_http_requests_total{route="GET /healthz",status="200"} 1`,
		`plaincall_http_requests_total{route="POST /api/join",status="200"} 1`,
		`plaincall_http_requests_total{route="POST /api/rooms/{room}/kick",status="401"} 1`,
		`plaincall_http_requests_total{route="GET /",status="200"} 1`,
		`plaincall_join_tokens_issued_total{role="member"} 1`,
		`plaincall_livekit_requests_total{method="ListParticipants",outcome="ok"} 1`,
		`plaincall_livekit_requests_total{method="RemoveParticipant",outcome="not_found"} 1`,
		`plaincall_http_request_duration_seconds_count{route="POST /api/join"} 1`,
		`plaincall_livekit_up 1`,
	} {
		if !strings.Contains(out, want) {
			t.Errorf("metrics lack %s", want)
		}
	}
	if strings.Contains(out, "secret-room") || strings.Contains(out, "Ada") {
		t.Error("metrics name a room or a person")
	}
	if h.do(http.MethodGet, "/metrics", "").Body.String() == out {
		t.Error("the public handler serves metrics")
	}
}
