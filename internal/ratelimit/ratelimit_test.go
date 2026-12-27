package ratelimit

import (
	"testing"
	"time"
)

func TestBurstRefillAndSweep(t *testing.T) {
	now := time.Unix(1000, 0)
	l := New(60, 2)
	l.now = func() time.Time { return now }
	for i := range 2 {
		if ok, _ := l.Allow("a"); !ok {
			t.Fatalf("request %d of the burst was refused", i)
		}
	}
	ok, wait := l.Allow("a")
	if ok || wait <= 0 || wait > time.Second {
		t.Fatalf("got ok=%v wait=%v, want a refusal and at most 1s", ok, wait)
	}
	if ok, _ := l.Allow("b"); !ok {
		t.Fatal("callers must not share a bucket")
	}
	now = now.Add(time.Second)
	if ok, _ := l.Allow("a"); !ok {
		t.Fatal("bucket did not refill")
	}
	now = now.Add(2 * time.Minute)
	l.Allow("c")
	if len(l.buckets) != 1 {
		t.Fatalf("%d buckets left, want 1", len(l.buckets))
	}
}
