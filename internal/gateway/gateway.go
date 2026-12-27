// Package gateway is an OpenAI-compatible proxy that keeps an answer going
// when the provider producing it fails, before or after the first token.
package gateway

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/gbabhi125-svg/streamsplice/internal/breaker"
	"github.com/gbabhi125-svg/streamsplice/internal/config"
	"github.com/gbabhi125-svg/streamsplice/internal/metrics"
	"github.com/gbabhi125-svg/streamsplice/internal/ratelimit"
)

const (
	maxRequestBody  = 2 << 20
	maxResponseBody = 16 << 20
)

type Gateway struct {
	cfg      *config.Config
	client   *http.Client
	breakers map[string]*breaker.Breaker
	limiter  *ratelimit.Limiter
	metrics  *metrics.Registry
	log      *slog.Logger
	keys     map[[32]byte]bool

	bodyTimeout time.Duration
	slots       chan struct{} // one per request that may run at once
	draining    atomic.Bool
	adminKey    string
}

func New(cfg *config.Config, log *slog.Logger) *Gateway {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.MaxIdleConns = 512
	tr.MaxIdleConnsPerHost = 128
	tr.DisableCompression = true // compressed event streams arrive in bursts
	g := &Gateway{
		cfg: cfg,
		client: &http.Client{
			Transport: tr,
			// A redirect could carry a provider key to another host.
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
		breakers: map[string]*breaker.Breaker{},
		limiter:  ratelimit.New(cfg.RateLimit.PerMinute, cfg.RateLimit.Burst),
		metrics:  metrics.New(),
		log:      log,
		keys:     map[[32]byte]bool{},

		bodyTimeout: 30 * time.Second,
		slots:       make(chan struct{}, cfg.MaxInFlight),
	}
	if cfg.AdminKeyEnv != "" {
		g.adminKey = os.Getenv(cfg.AdminKeyEnv)
	}
	for _, targets := range cfg.Routes {
		for _, t := range targets {
			if g.breakers[t.ID()] == nil {
				g.breakers[t.ID()] = breaker.New(cfg.Breaker.Failures, cfg.Breaker.Cooldown.D())
			}
		}
	}
	for _, k := range cfg.GatewayKeys() {
		g.keys[sha256.Sum256([]byte(k))] = true
	}
	return g
}

func (g *Gateway) Metrics() *metrics.Registry { return g.metrics }

// KeepStateFrom carries counters and open circuits over from the gateway this
// one replaces, so that a config reload does not forget which providers are
// down. Call it before the new gateway takes requests.
func (g *Gateway) KeepStateFrom(old *Gateway) {
	g.metrics = old.metrics
	if g.cfg.Breaker != old.cfg.Breaker {
		return
	}
	for id := range g.breakers {
		if b := old.breakers[id]; b != nil {
			g.breakers[id] = b
		}
	}
}

// Drain makes /readyz fail, so that load balancers stop sending requests.
func (g *Gateway) Drain() { g.draining.Store(true) }

// Open reports whether callers can use the gateway without a key.
func (g *Gateway) Open() bool { return len(g.keys) == 0 }

func (g *Gateway) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/chat/completions", g.chat)
	mux.HandleFunc("GET /v1/models", g.models)
	mux.HandleFunc("GET /healthz", g.health)
	mux.HandleFunc("GET /readyz", g.ready)
	mux.HandleFunc("GET /metrics", func(w http.ResponseWriter, r *http.Request) {
		if !g.admin(r) {
			writeError(w, http.StatusUnauthorized, "invalid_api_key", "the admin key is required")
			return
		}
		w.Header().Set("Content-Type", "text/plain; version=0.0.4")
		g.metrics.Write(w)
	})
	return mux
}

// exchange is the state of one caller request across all its attempts.
type exchange struct {
	id      string
	route   string
	req     *chatRequest
	header  http.Header
	started time.Time
	tried   int
	last    *failure
	from    string // target that failed last
	trace   []attempt
}

// attempt is one try at one target. Times are milliseconds since the request
// arrived. First is zero if no token came.
type attempt struct {
	Target string `json:"target"`
	Start  int64  `json:"start_ms"`
	First  int64  `json:"first_token_ms,omitempty"`
	End    int64  `json:"end_ms"`
	Bytes  int    `json:"bytes"` // text sent to the caller
	Result string `json:"result"`
}

func (x *exchange) now() int64 { return time.Since(x.started).Milliseconds() }

func (x *exchange) current() *attempt { return &x.trace[len(x.trace)-1] }

func (g *Gateway) chat(w http.ResponseWriter, r *http.Request) {
	x := &exchange{id: newID(), header: r.Header, started: time.Now()}
	w.Header().Set("X-Request-Id", x.id)

	caller, ok := g.caller(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "invalid_api_key", "missing or unknown gateway key")
		return
	}
	if ok, wait := g.limiter.Allow(caller); !ok {
		g.metrics.Inc("gateway_rate_limited_total")
		setRetryAfter(w, wait)
		writeError(w, http.StatusTooManyRequests, "rate_limited", "too many requests")
		return
	}
	rc := http.NewResponseController(w)
	rc.SetReadDeadline(time.Now().Add(g.bodyTimeout))
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRequestBody))
	// Clear it, so that it cannot end an answer that takes longer to stream.
	rc.SetReadDeadline(time.Time{})
	if err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			writeError(w, http.StatusRequestEntityTooLarge, "request_too_large", "request body is over 2 MiB")
			return
		}
		writeError(w, http.StatusBadRequest, "invalid_request", "could not read the body")
		return
	}
	if x.req, err = parseRequest(body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	targets, ok := g.cfg.Routes[x.req.model]
	if !ok {
		writeError(w, http.StatusNotFound, "model_not_found", "no route with that name, see /v1/models")
		return
	}
	x.route = x.req.model
	select {
	case g.slots <- struct{}{}:
		defer func() { <-g.slots }()
	default:
		g.metrics.Inc("gateway_shed_total")
		setRetryAfter(w, time.Second)
		writeError(w, http.StatusServiceUnavailable, "overloaded", "too many requests are running, try again shortly")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), g.cfg.Timeouts.Total.D())
	defer cancel()

	var outcome string
	if x.req.stream {
		outcome = g.stream(ctx, w, x, targets)
	} else {
		outcome = g.complete(ctx, w, x, targets)
	}
	g.metrics.Inc("gateway_requests_total", "route", x.route, "outcome", outcome)
	// Prompts, answers and keys are never logged.
	g.log.Info("request", "id", x.id, "route", x.route, "stream", x.req.stream,
		"outcome", outcome, "attempts", x.trace, "ms", x.now())
}

// attempts runs fn on each usable target in order. fn returns nil when the
// request is settled, or a failure to move on to the next target.
func (g *Gateway) attempts(ctx context.Context, x *exchange, targets []config.Target,
	fn func(t config.Target, key string, own bool, permit *breaker.Permit) *failure) (settled bool) {
	for _, t := range targets {
		if ctx.Err() != nil {
			return false
		}
		key, own, ok := keyFor(t.Provider, g.cfg.Providers[t.Provider], x.header)
		if !ok {
			g.metrics.Inc("gateway_attempts_total", "target", t.ID(), "result", "no_key")
			continue
		}
		permit, ok := g.breakers[t.ID()].Acquire()
		if !ok {
			g.metrics.Inc("gateway_attempts_total", "target", t.ID(), "result", "circuit_open")
			continue
		}
		x.tried++
		x.trace = append(x.trace, attempt{Target: t.ID(), Start: x.now()})
		f := fn(t, key, own, permit)
		if f == nil {
			if a := x.current(); a.Result == "" {
				a.End, a.Result = x.now(), "stopped"
			}
			return true
		}
		g.failed(x, t, f, permit)
	}
	return false
}

func (g *Gateway) failed(x *exchange, t config.Target, f *failure, permit *breaker.Permit) {
	f.settle(permit)
	x.last, x.from = f, t.ID()
	x.current().End, x.current().Result = x.now(), f.reason
	g.metrics.Inc("gateway_attempts_total", "target", t.ID(), "result", f.reason)
	g.log.Warn("attempt failed", "id", x.id, "target", t.ID(), "reason", f.reason)
}

func (g *Gateway) succeeded(x *exchange, t config.Target, permit *breaker.Permit) {
	permit.Success()
	x.current().End, x.current().Result = x.now(), "ok"
	g.metrics.Inc("gateway_attempts_total", "target", t.ID(), "result", "ok")
}

// complete handles requests without streaming.
func (g *Gateway) complete(ctx context.Context, w http.ResponseWriter, x *exchange, targets []config.Target) string {
	outcome := "failed"
	settled := g.attempts(ctx, x, targets, func(t config.Target, key string, own bool, permit *breaker.Permit) *failure {
		answer, f := g.fetch(ctx, x, t, key, own)
		switch {
		case ctx.Err() == context.Canceled:
			permit.Release()
			outcome = "caller_left"
		case f != nil && f.callerErr:
			permit.Release()
			relayError(w, f)
			outcome = "caller_error"
		case f != nil:
			return f
		default:
			g.succeeded(x, t, permit)
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("X-Gateway-Target", t.ID())
			w.Header().Set("X-Gateway-Attempts", strconv.Itoa(x.tried))
			w.Write(answer)
			outcome = "ok"
			if x.tried > 1 {
				outcome = "ok_after_failover"
			}
		}
		return nil
	})
	if !settled {
		g.exhausted(w, x, targets)
	}
	return outcome
}

// fetch gets one target's whole answer.
func (g *Gateway) fetch(ctx context.Context, x *exchange, t config.Target, key string, own bool) ([]byte, *failure) {
	body, err := x.req.bodyFor(t.Model, "")
	if err != nil {
		return nil, &failure{reason: "encode", neutral: true}
	}
	ctx, cancel := context.WithTimeoutCause(ctx, g.cfg.Timeouts.Attempt.D(), errAttempt)
	defer cancel()
	resp, f := g.call(ctx, t, body, key, own)
	if f != nil {
		return nil, f
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBody+1))
	if err != nil || len(b) > maxResponseBody || !json.Valid(b) {
		return nil, broken(ctx, "bad_body")
	}
	return b, nil
}

// exhausted answers a caller who has not been sent anything yet.
func (g *Gateway) exhausted(w http.ResponseWriter, x *exchange, targets []config.Target) {
	if x.tried == 0 || x.last == nil {
		wait := time.Duration(math.MaxInt64)
		for _, t := range targets {
			if s, left := g.breakers[t.ID()].State(); s == breaker.Open {
				wait = min(wait, left)
			}
		}
		if wait < math.MaxInt64 {
			setRetryAfter(w, wait)
		}
		writeError(w, http.StatusServiceUnavailable, "no_target", "every target is cooling down or has no key")
		return
	}
	writeError(w, http.StatusBadGateway, "all_targets_failed", "every target failed, last reason: "+x.last.reason)
}

func (g *Gateway) models(w http.ResponseWriter, _ *http.Request) {
	type model struct {
		ID      string `json:"id"`
		Object  string `json:"object"`
		OwnedBy string `json:"owned_by"`
	}
	list := []model{}
	for name := range g.cfg.Routes {
		list = append(list, model{name, "model", "streamsplice"})
	}
	sort.Slice(list, func(i, j int) bool { return list[i].ID < list[j].ID })
	writeJSON(w, http.StatusOK, map[string]any{"object": "list", "data": list})
}

// admin reports whether r may see operational details.
func (g *Gateway) admin(r *http.Request) bool {
	if g.cfg.AdminKeyEnv == "" {
		return true
	}
	given := sha256.Sum256([]byte(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")))
	want := sha256.Sum256([]byte(g.adminKey))
	// An admin key that was named but never set locks the door.
	return g.adminKey != "" && given == want
}

// ready fails while the gateway is shutting down, or when no route has a
// target left to call.
func (g *Gateway) ready(w http.ResponseWriter, _ *http.Request) {
	if g.draining.Load() {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"status": "draining"})
		return
	}
	for _, b := range g.breakers {
		if s, _ := b.State(); s != breaker.Open {
			writeJSON(w, http.StatusOK, map[string]string{"status": "ready"})
			return
		}
	}
	writeJSON(w, http.StatusServiceUnavailable, map[string]string{"status": "every circuit is open"})
}

func (g *Gateway) health(w http.ResponseWriter, r *http.Request) {
	if !g.admin(r) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
		return
	}
	circuits := map[string]string{}
	for id, b := range g.breakers {
		s, _ := b.State()
		circuits[id] = s.String()
	}
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "circuits": circuits})
}

// caller checks the gateway key and returns the rate limit bucket to use.
func (g *Gateway) caller(r *http.Request) (string, bool) {
	if !g.Open() {
		sum := sha256.Sum256([]byte(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")))
		return "key:" + hex.EncodeToString(sum[:8]), g.keys[sum]
	}
	if g.cfg.TrustProxy {
		// The last entry is the one our own proxy added. Earlier ones come
		// from the caller and can be made up.
		hops := strings.Split(r.Header.Get("X-Forwarded-For"), ",")
		if ip := strings.TrimSpace(hops[len(hops)-1]); net.ParseIP(ip) != nil {
			return "ip:" + ip, true
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	return "ip:" + host, true
}

func newID() string {
	var b [8]byte
	rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func setRetryAfter(w http.ResponseWriter, d time.Duration) {
	w.Header().Set("Retry-After", strconv.Itoa(max(1, int(math.Ceil(d.Seconds())))))
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func errorBody(code, msg string) map[string]any {
	return map[string]any{"error": map[string]string{"message": msg, "type": "gateway_error", "code": code}}
}

func writeError(w http.ResponseWriter, status int, code, msg string) {
	writeJSON(w, status, errorBody(code, msg))
}

// relayError passes on a provider's complaint about the request itself.
func relayError(w http.ResponseWriter, f *failure) {
	if !json.Valid(f.body) {
		writeError(w, f.status, "invalid_request", fmt.Sprintf("the provider refused the request (HTTP %d)", f.status))
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(f.status)
	w.Write(f.body)
}
