package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/gbabhi125-svg/streamsplice/internal/breaker"
	"github.com/gbabhi125-svg/streamsplice/internal/config"
)

const (
	maxErrorBody  = 64 << 10
	maxRetryAfter = 5 * time.Minute
)

var (
	errFirstToken = errors.New("first token timeout")
	errIdle       = errors.New("idle timeout")
	errAttempt    = errors.New("attempt timeout")
)

// failure describes why one attempt did not work out.
type failure struct {
	reason     string
	status     int
	body       []byte
	retryAfter time.Duration
	callerErr  bool // the request itself is wrong, so other targets would refuse it too
	neutral    bool // says nothing about the provider's health
}

func (f *failure) settle(p *breaker.Permit) {
	switch {
	case f.neutral || f.callerErr:
		p.Release()
	case f.retryAfter > 0:
		p.Trip(f.retryAfter)
	default:
		p.Failure()
	}
}

// keyFor picks the caller's own key if they sent one, else the gateway's.
func keyFor(name string, p config.Provider, h http.Header) (key string, own, ok bool) {
	if k := strings.TrimSpace(h.Get("X-Provider-Key-" + name)); k != "" {
		return k, true, true
	}
	if p.KeyEnv == "" {
		return "", false, true
	}
	k := os.Getenv(p.KeyEnv)
	return k, false, k != ""
}

// call sends one request upstream. A non-200 answer comes back as a failure.
func (g *Gateway) call(ctx context.Context, t config.Target, body []byte, key string, own bool) (*http.Response, *failure) {
	url := strings.TrimRight(g.cfg.Providers[t.Provider].BaseURL, "/") + "/chat/completions"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return nil, &failure{reason: "bad_request", neutral: true}
	}
	req.Header.Set("Content-Type", "application/json")
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	resp, err := g.client.Do(req)
	if err != nil {
		return nil, broken(ctx, "connect")
	}
	if resp.StatusCode == http.StatusOK {
		return resp, nil
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, maxErrorBody))
	return nil, classify(resp.StatusCode, resp.Header, b, own)
}

func classify(status int, h http.Header, body []byte, own bool) *failure {
	f := &failure{reason: fmt.Sprintf("http_%d", status), status: status, body: body}
	switch status {
	case http.StatusBadRequest, http.StatusRequestEntityTooLarge, http.StatusUnprocessableEntity:
		// Some providers answer 400 for a model they have shut down. That is
		// the target's problem, not the caller's.
		f.callerErr = !modelGone(body)
	case http.StatusUnauthorized, http.StatusForbidden:
		f.neutral = own
	case http.StatusTooManyRequests:
		// A limit on the caller's own key must not close the target to others.
		f.neutral = own
		f.retryAfter = parseRetryAfter(h.Get("Retry-After"), time.Now())
	}
	return f
}

func modelGone(body []byte) bool {
	var e struct {
		Error struct {
			Code any `json:"code"`
		} `json:"error"`
	}
	if json.Unmarshal(body, &e) != nil {
		return false
	}
	code, _ := e.Error.Code.(string)
	return code == "model_decommissioned" || code == "model_not_found"
}

func parseRetryAfter(v string, now time.Time) time.Duration {
	var d time.Duration
	if s, err := strconv.ParseFloat(v, 64); err == nil {
		d = time.Duration(min(s, maxRetryAfter.Seconds()) * float64(time.Second))
	} else if t, err := http.ParseTime(v); err == nil {
		d = t.Sub(now)
	}
	return max(0, min(d, maxRetryAfter))
}

// broken describes a connection that failed, using the timeout that caused it
// if there was one.
func broken(ctx context.Context, fallback string) *failure {
	switch cause := context.Cause(ctx); {
	case errors.Is(cause, errFirstToken):
		return &failure{reason: "first_token_timeout"}
	case errors.Is(cause, errIdle):
		return &failure{reason: "idle_timeout"}
	case errors.Is(cause, errAttempt):
		return &failure{reason: "attempt_timeout"}
	case errors.Is(cause, context.DeadlineExceeded):
		// The request as a whole ran out of time. That is not this target's fault.
		return &failure{reason: "total_timeout", neutral: true}
	}
	return &failure{reason: fallback}
}
