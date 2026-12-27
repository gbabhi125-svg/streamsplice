// Package breaker is a circuit breaker that hands out permits. Each permit is
// settled exactly once, so a request that started before the circuit opened
// cannot change its state afterwards.
package breaker

import (
	"sync"
	"time"
)

type State int

const (
	Closed State = iota
	HalfOpen
	Open
)

func (s State) String() string {
	return [...]string{"closed", "half_open", "open"}[s]
}

type Breaker struct {
	mu        sync.Mutex
	state     State
	failures  int
	gen       uint64 // goes up on every state change
	openUntil time.Time
	probing   bool

	threshold int
	cooldown  time.Duration
	now       func() time.Time
}

func New(threshold int, cooldown time.Duration) *Breaker {
	return &Breaker{threshold: threshold, cooldown: cooldown, now: time.Now}
}

type Permit struct {
	b     *Breaker
	gen   uint64
	probe bool
	once  sync.Once
}

// Acquire returns a permit, or false while the circuit is open. After the
// cooldown one probe request is let through at a time.
func (b *Breaker) Acquire() (*Permit, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.refresh()
	switch b.state {
	case Open:
		return nil, false
	case HalfOpen:
		if b.probing {
			return nil, false
		}
		b.probing = true
		return &Permit{b: b, gen: b.gen, probe: true}, true
	}
	return &Permit{b: b, gen: b.gen}, true
}

// State reports the current state and, when open, how long it has left.
func (b *Breaker) State() (State, time.Duration) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.refresh()
	if b.state == Open {
		return Open, b.openUntil.Sub(b.now())
	}
	return b.state, 0
}

func (b *Breaker) refresh() {
	if b.state == Open && !b.now().Before(b.openUntil) {
		b.set(HalfOpen)
	}
}

func (b *Breaker) set(s State) {
	b.state = s
	b.gen++
	b.failures = 0
	b.probing = false
}

func (b *Breaker) open(d time.Duration) {
	b.set(Open)
	b.openUntil = b.now().Add(d)
}

func (p *Permit) settle(f func(b *Breaker)) {
	p.once.Do(func() {
		p.b.mu.Lock()
		defer p.b.mu.Unlock()
		if p.gen == p.b.gen {
			f(p.b)
		}
	})
}

func (p *Permit) Success() {
	p.settle(func(b *Breaker) {
		if p.probe {
			b.set(Closed)
			return
		}
		b.failures = 0
	})
}

func (p *Permit) Failure() {
	p.settle(func(b *Breaker) {
		b.failures++
		if p.probe || b.failures >= b.threshold {
			b.open(b.cooldown)
		}
	})
}

// Trip opens the circuit straight away, for a provider that has said how long
// to stay away (HTTP 429 with Retry-After).
func (p *Permit) Trip(d time.Duration) {
	p.settle(func(b *Breaker) { b.open(d) })
}

// Release settles the permit without counting it, for outcomes that say
// nothing about the provider's health, such as the caller hanging up.
func (p *Permit) Release() {
	p.settle(func(b *Breaker) {
		if p.probe {
			b.probing = false
		}
	})
}
