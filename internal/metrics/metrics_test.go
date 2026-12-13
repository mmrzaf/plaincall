package metrics

import (
	"strings"
	"testing"
)

func TestWriteText(t *testing.T) {
	r := New()
	requests := r.Counter("app_requests_total", "Requests handled.", "route", "status")
	up := r.Gauge("app_dependency_up", "Whether the dependency answers.")
	latency := r.Histogram("app_request_duration_seconds", "Time to answer.", []float64{0.1, 1}, "route")

	requests.Inc("/a", "2xx")
	requests.Inc("/a", "2xx")
	requests.Inc("/b", "5xx")
	up.Set(1)
	latency.Observe(0.05, "/a")
	latency.Observe(0.5, "/a")
	latency.Observe(3, "/a")

	var out strings.Builder
	r.WriteText(&out)
	want := `# HELP app_requests_total Requests handled.
# TYPE app_requests_total counter
app_requests_total{route="/a",status="2xx"} 2
app_requests_total{route="/b",status="5xx"} 1
# HELP app_dependency_up Whether the dependency answers.
# TYPE app_dependency_up gauge
app_dependency_up 1
# HELP app_request_duration_seconds Time to answer.
# TYPE app_request_duration_seconds histogram
app_request_duration_seconds_bucket{route="/a",le="0.1"} 1
app_request_duration_seconds_bucket{route="/a",le="1"} 2
app_request_duration_seconds_bucket{route="/a",le="+Inf"} 3
app_request_duration_seconds_sum{route="/a"} 3.55
app_request_duration_seconds_count{route="/a"} 3
`
	if out.String() != want {
		t.Fatalf("got:\n%s\nwant:\n%s", out.String(), want)
	}
}

func TestLabelValuesAreQuoted(t *testing.T) {
	r := New()
	r.Counter("x_total", "X.", "code").Inc(`a"b`)
	var out strings.Builder
	r.WriteText(&out)
	if !strings.Contains(out.String(), `x_total{code="a\"b"} 1`) {
		t.Fatalf("label not escaped:\n%s", out.String())
	}
}

func TestWrongLabelCountPanics(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Fatal("expected a panic")
		}
	}()
	New().Counter("x_total", "X.", "code").Inc()
}
