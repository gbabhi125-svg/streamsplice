// Package metrics keeps counters and histograms, and prints them in the
// Prometheus text format.
package metrics

import (
	"fmt"
	"io"
	"sort"
	"strings"
	"sync"
	"time"
)

var buckets = []float64{0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 20}

type Registry struct {
	mu       sync.Mutex
	counters map[string]map[string]uint64
	hists    map[string]map[string]*hist
}

type hist struct {
	counts []uint64
	sum    float64
	n      uint64
}

func New() *Registry {
	return &Registry{counters: map[string]map[string]uint64{}, hists: map[string]map[string]*hist{}}
}

// Labels formats name/value pairs. Values are escaped by %q.
func Labels(kv ...string) string {
	parts := make([]string, 0, len(kv)/2)
	for i := 0; i+1 < len(kv); i += 2 {
		parts = append(parts, fmt.Sprintf("%s=%q", kv[i], kv[i+1]))
	}
	return "{" + strings.Join(parts, ",") + "}"
}

func (r *Registry) Inc(name string, kv ...string) {
	l := Labels(kv...)
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.counters[name] == nil {
		r.counters[name] = map[string]uint64{}
	}
	r.counters[name][l]++
}

// Get returns a counter's value. Tests and the demo use it.
func (r *Registry) Get(name string, kv ...string) uint64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.counters[name][Labels(kv...)]
}

// Observe adds a duration to a histogram.
func (r *Registry) Observe(name string, d time.Duration, kv ...string) {
	l := strings.Trim(Labels(kv...), "{}")
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.hists[name] == nil {
		r.hists[name] = map[string]*hist{}
	}
	h := r.hists[name][l]
	if h == nil {
		h = &hist{counts: make([]uint64, len(buckets))}
		r.hists[name][l] = h
	}
	s := d.Seconds()
	h.sum += s
	h.n++
	for i, b := range buckets {
		if s <= b {
			h.counts[i]++
		}
	}
}

func (r *Registry) Write(w io.Writer) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, name := range sorted(r.counters) {
		fmt.Fprintf(w, "# TYPE %s counter\n", name)
		for _, l := range sorted(r.counters[name]) {
			fmt.Fprintf(w, "%s%s %d\n", name, l, r.counters[name][l])
		}
	}
	for _, name := range sorted(r.hists) {
		fmt.Fprintf(w, "# TYPE %s histogram\n", name)
		for _, l := range sorted(r.hists[name]) {
			h := r.hists[name][l]
			for i, b := range buckets {
				fmt.Fprintf(w, "%s_bucket{%s,le=%q} %d\n", name, l, fmt.Sprint(b), h.counts[i])
			}
			fmt.Fprintf(w, "%s_bucket{%s,le=\"+Inf\"} %d\n", name, l, h.n)
			fmt.Fprintf(w, "%s_sum{%s} %g\n", name, l, h.sum)
			fmt.Fprintf(w, "%s_count{%s} %d\n", name, l, h.n)
		}
	}
}

func sorted[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
