// Package metrics keeps counters and histograms in memory and writes them in
// the Prometheus text format. Label values must come from bounded sets: route
// patterns, status classes, error codes, never room names or identities.
package metrics

import (
	"fmt"
	"io"
	"math"
	"sort"
	"strconv"
	"strings"
	"sync"
)

// Registry holds every metric the process exports.
type Registry struct {
	mu      sync.Mutex
	metrics []metric
}

// New returns an empty registry.
func New() *Registry { return &Registry{} }

type metric interface {
	write(w io.Writer)
}

// Counter counts events, split by label values.
type Counter struct {
	desc
	mu     sync.Mutex
	values map[string]float64
}

// Gauge holds a value that goes up and down.
type Gauge struct {
	desc
	mu     sync.Mutex
	values map[string]float64
}

// Histogram counts observations into buckets, split by label values.
type Histogram struct {
	desc
	buckets []float64
	mu      sync.Mutex
	series  map[string]*histogramSeries
}

type histogramSeries struct {
	counts []uint64
	count  uint64
	sum    float64
}

type desc struct {
	name, help string
	labels     []string
}

// Counter registers a counter. Names end in _total.
func (r *Registry) Counter(name, help string, labels ...string) *Counter {
	c := &Counter{desc: desc{name, help, labels}, values: map[string]float64{}}
	r.add(c)
	return c
}

// Gauge registers a gauge.
func (r *Registry) Gauge(name, help string, labels ...string) *Gauge {
	g := &Gauge{desc: desc{name, help, labels}, values: map[string]float64{}}
	r.add(g)
	return g
}

// Histogram registers a histogram with the given upper bounds, in ascending order.
func (r *Registry) Histogram(name, help string, buckets []float64, labels ...string) *Histogram {
	h := &Histogram{desc: desc{name, help, labels}, buckets: buckets, series: map[string]*histogramSeries{}}
	r.add(h)
	return h
}

func (r *Registry) add(m metric) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.metrics = append(r.metrics, m)
}

// Inc adds one to the series with these label values.
func (c *Counter) Inc(values ...string) {
	key := c.key(values)
	c.mu.Lock()
	c.values[key]++
	c.mu.Unlock()
}

// Set sets the series with these label values.
func (g *Gauge) Set(v float64, values ...string) {
	key := g.key(values)
	g.mu.Lock()
	g.values[key] = v
	g.mu.Unlock()
}

// Observe records one observation.
func (h *Histogram) Observe(v float64, values ...string) {
	key := h.key(values)
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.series[key]
	if s == nil {
		s = &histogramSeries{counts: make([]uint64, len(h.buckets))}
		h.series[key] = s
	}
	for i, bound := range h.buckets {
		if v <= bound {
			s.counts[i]++
		}
	}
	s.count++
	s.sum += v
}

// WriteText writes every metric in the Prometheus text exposition format.
func (r *Registry) WriteText(w io.Writer) {
	r.mu.Lock()
	metrics := append([]metric(nil), r.metrics...)
	r.mu.Unlock()
	for _, m := range metrics {
		m.write(w)
	}
}

func (c *Counter) write(w io.Writer) {
	c.header(w, "counter")
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, key := range sortedKeys(c.values) {
		fmt.Fprintf(w, "%s%s %s\n", c.name, key, number(c.values[key]))
	}
}

func (g *Gauge) write(w io.Writer) {
	g.header(w, "gauge")
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, key := range sortedKeys(g.values) {
		fmt.Fprintf(w, "%s%s %s\n", g.name, key, number(g.values[key]))
	}
}

func (h *Histogram) write(w io.Writer) {
	h.header(w, "histogram")
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, key := range sortedKeys(h.series) {
		s := h.series[key]
		for i, bound := range h.buckets {
			fmt.Fprintf(w, "%s_bucket%s %d\n", h.name, withLabel(key, "le", number(bound)), s.counts[i])
		}
		fmt.Fprintf(w, "%s_bucket%s %d\n", h.name, withLabel(key, "le", "+Inf"), s.count)
		fmt.Fprintf(w, "%s_sum%s %s\n", h.name, key, number(s.sum))
		fmt.Fprintf(w, "%s_count%s %d\n", h.name, key, s.count)
	}
}

func (d desc) header(w io.Writer, kind string) {
	fmt.Fprintf(w, "# HELP %s %s\n# TYPE %s %s\n", d.name, d.help, d.name, kind)
}

// key renders label values as `{a="x",b="y"}`, the form the output uses.
func (d desc) key(values []string) string {
	if len(values) != len(d.labels) {
		panic(fmt.Sprintf("metric %s: %d label values for %d labels", d.name, len(values), len(d.labels)))
	}
	if len(values) == 0 {
		return ""
	}
	parts := make([]string, len(values))
	for i, v := range values {
		parts[i] = d.labels[i] + `="` + labelEscaper.Replace(v) + `"`
	}
	return "{" + strings.Join(parts, ",") + "}"
}

// labelEscaper escapes a label value as the text format requires.
var labelEscaper = strings.NewReplacer(`\`, `\\`, `"`, `\"`, "\n", `\n`)

func withLabel(key, name, value string) string {
	label := name + `="` + labelEscaper.Replace(value) + `"`
	if key == "" {
		return "{" + label + "}"
	}
	return key[:len(key)-1] + "," + label + "}"
}

func number(v float64) string {
	if math.IsInf(v, 1) {
		return "+Inf"
	}
	return strconv.FormatFloat(v, 'g', -1, 64)
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
