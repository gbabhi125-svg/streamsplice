package chaos

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"time"
)

// LiveAnswer is what the live page's providers write. It explains the thing
// the visitor is watching.
const LiveAnswer = "This answer is being written by whichever provider is still alive. Until the first word " +
	"arrives, the gateway can swap a dead provider without telling you, because you have not seen anything " +
	"yet. Once words are on your screen it has to be more careful. It keeps a copy of everything it has sent. " +
	"When the connection drops, it opens a request to the next provider, adds the half-finished text as if " +
	"that provider had written it, and asks it to carry on from the last character. Providers often repeat " +
	"the last few words when they do this, so the gateway holds back the start of the new text, compares it " +
	"with the end of the old text, and removes the overlap. Your browser never reconnects. It sees one " +
	"stream, with one id, that happened to have more than one author. If every provider is gone, the gateway " +
	"says so, instead of passing off half an answer as a whole one."

const (
	runTTL  = 2 * time.Minute
	maxRuns = 5000
)

// Live is a set of fake providers that a visitor can kill while they are
// answering. The first path segment names the provider. The bearer token names
// the visitor's run, so one visitor cannot break another one's answer. Letters
// after a dot name providers that are already dead: "x7f.ab".
type Live struct {
	delay time.Duration
	mu    sync.Mutex
	runs  map[string]*run
}

type run struct {
	dead map[string]chan struct{} // closed when the provider is killed
	last time.Time
}

func NewLive(delay time.Duration) *Live {
	return &Live{delay: delay, runs: map[string]*run{}}
}

// Kill cuts a provider's open connections for one run and refuses new ones. It
// returns false if this process has not seen the run.
func (l *Live) Kill(id, provider string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	r := l.runs[id]
	if r == nil {
		return false
	}
	c := r.provider(provider)
	select {
	case <-c:
	default:
		close(c)
	}
	return true
}

func (r *run) provider(name string) chan struct{} {
	if r.dead[name] == nil {
		r.dead[name] = make(chan struct{})
	}
	return r.dead[name]
}

// join registers a run and returns the channel that signals a provider's death.
func (l *Live) join(id, provider string) (<-chan struct{}, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	r := l.runs[id]
	if r == nil {
		for k, old := range l.runs {
			if now.Sub(old.last) > runTTL {
				delete(l.runs, k)
			}
		}
		if len(l.runs) >= maxRuns {
			return nil, false
		}
		r = &run{dead: map[string]chan struct{}{}}
		l.runs[id] = r
	}
	r.last = now
	return r.provider(provider), true
}

// open reads a request, registers it with its run and refuses it if the
// provider is already dead. The returned channel closes when it is killed.
func (l *Live) open(w http.ResponseWriter, r *http.Request, provider string) ([]message, <-chan struct{}, bool) {
	id, alreadyDead, _ := strings.Cut(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "), ".")
	var req struct {
		Messages []message `json:"messages"`
	}
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req) != nil ||
		len(req.Messages) == 0 || len(id) > 64 || len(provider) != 1 {
		fail(w, http.StatusBadRequest, "invalid_request")
		return nil, nil, false
	}
	var dead <-chan struct{}
	if id != "" {
		var ok bool
		if dead, ok = l.join(id, provider); !ok {
			fail(w, http.StatusServiceUnavailable, "too_busy")
			return nil, nil, false
		}
	}
	select {
	case <-dead:
	default:
		if !strings.Contains(alreadyDead, provider) {
			return req.Messages, dead, true
		}
	}
	fail(w, http.StatusServiceUnavailable, "killed")
	return nil, nil, false
}

func (l *Live) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	provider, _, _ := strings.Cut(strings.Trim(r.URL.Path, "/"), "/")
	msgs, dead, ok := l.open(w, r, provider)
	if !ok {
		return
	}
	s := startStream(w, "live-"+provider, provider)
	for _, t := range tokenize(rest(LiveAnswer, msgs)) {
		if !wait(r.Context(), dead, l.delay) {
			return
		}
		s.send(map[string]string{"content": t}, nil)
	}
	s.finish("stop")
}

// wait sleeps for d. It drops the connection if the provider is killed, and
// returns false if the caller has gone.
func wait(ctx context.Context, dead <-chan struct{}, d time.Duration) bool {
	select {
	case <-dead:
		panic(http.ErrAbortHandler)
	case <-ctx.Done():
		return false
	case <-time.After(d):
		return true
	}
}
