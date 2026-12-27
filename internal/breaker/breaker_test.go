package breaker

import (
	"testing"
	"time"
)

func fixture() (*Breaker, func(time.Duration)) {
	now := time.Unix(0, 0)
	b := New(2, 10*time.Second)
	b.now = func() time.Time { return now }
	return b, func(d time.Duration) { now = now.Add(d) }
}

func acquire(t *testing.T, b *Breaker) *Permit {
	t.Helper()
	p, ok := b.Acquire()
	if !ok {
		t.Fatal("expected a permit")
	}
	return p
}

func want(t *testing.T, b *Breaker, s State) {
	t.Helper()
	if got, _ := b.State(); got != s {
		t.Fatalf("state = %v, want %v", got, s)
	}
}

func TestOpensAfterFailuresInARow(t *testing.T) {
	b, _ := fixture()
	acquire(t, b).Failure()
	acquire(t, b).Success()
	acquire(t, b).Failure()
	want(t, b, Closed)
	acquire(t, b).Failure()
	want(t, b, Open)
	if _, ok := b.Acquire(); ok {
		t.Fatal("open circuit gave out a permit")
	}
}

func TestOneProbeAtATime(t *testing.T) {
	b, advance := fixture()
	acquire(t, b).Trip(time.Second)
	advance(time.Second)
	probe := acquire(t, b)
	if _, ok := b.Acquire(); ok {
		t.Fatal("second probe was allowed")
	}
	probe.Release()
	acquire(t, b).Failure()
	want(t, b, Open)
	advance(10 * time.Second)
	acquire(t, b).Success()
	want(t, b, Closed)
}

func TestLateResultIsIgnored(t *testing.T) {
	b, advance := fixture()
	late := acquire(t, b)
	acquire(t, b).Trip(time.Second)
	advance(time.Second)
	acquire(t, b).Success()
	late.Trip(time.Hour)
	want(t, b, Closed)
}
