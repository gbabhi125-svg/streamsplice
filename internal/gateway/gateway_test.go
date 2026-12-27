package gateway

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gbabhi125-svg/streamsplice/internal/breaker"
	"github.com/gbabhi125-svg/streamsplice/internal/chaos"
	"github.com/gbabhi125-svg/streamsplice/internal/config"
)

type env struct {
	t   *testing.T
	gw  *Gateway
	url string
}

// setup starts a fake provider and a gateway with one route, "m", whose
// targets are the given chaos modes in order.
func setup(t *testing.T, edit func(*config.Config), modes ...string) *env {
	t.Helper()
	up := httptest.NewServer(chaos.Handler(0))
	t.Cleanup(up.Close)
	return setupURL(t, edit, up.URL, modes...)
}

func setupURL(t *testing.T, edit func(*config.Config), base string, modes ...string) *env {
	t.Helper()
	cfg := &config.Config{
		RateLimit: config.RateLimit{PerMinute: 1e9, Burst: 1e6},
		Providers: map[string]config.Provider{},
		Routes:    map[string][]config.Target{},
	}
	for _, m := range modes {
		name := strings.ReplaceAll(m, "/", "-")
		cfg.Providers[name] = config.Provider{BaseURL: base + "/" + m}
		cfg.Routes["m"] = append(cfg.Routes["m"], config.Target{Provider: name, Model: "x"})
	}
	if edit != nil {
		edit(cfg)
	}
	cfg.ApplyDefaults()
	if err := cfg.Validate(); err != nil {
		t.Fatal(err)
	}
	gw := New(cfg, slog.New(slog.NewTextHandler(io.Discard, nil)))
	srv := httptest.NewServer(gw.Handler())
	t.Cleanup(srv.Close)
	return &env{t, gw, srv.URL}
}

type result struct {
	status int
	header http.Header
	raw    string
	text   string
	ids    map[string]bool
	roles  int
	done   bool
	errs   int
}

func (e *env) post(body string, header ...string) result {
	e.t.Helper()
	req, _ := http.NewRequest("POST", e.url+"/v1/chat/completions", strings.NewReader(body))
	for i := 0; i+1 < len(header); i += 2 {
		req.Header.Set(header[i], header[i+1])
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		e.t.Fatal(err)
	}
	out := result{status: resp.StatusCode, header: resp.Header, raw: string(b), ids: map[string]bool{}}
	sc := bufio.NewScanner(bytes.NewReader(b))
	for sc.Scan() {
		data, ok := strings.CutPrefix(sc.Text(), "data: ")
		if !ok {
			continue
		}
		if data == "[DONE]" {
			out.done = true
			continue
		}
		var c struct {
			ID      string
			Error   any
			Choices []struct {
				Delta struct{ Role, Content string }
			}
		}
		if err := json.Unmarshal([]byte(data), &c); err != nil {
			e.t.Fatalf("bad chunk %q: %v", data, err)
		}
		if c.Error != nil {
			out.errs++
			continue
		}
		out.ids[c.ID] = true
		if c.Choices[0].Delta.Role != "" {
			out.roles++
		}
		out.text += c.Choices[0].Delta.Content
	}
	return out
}

func ask(prompt string, extra ...string) string {
	return fmt.Sprintf(`{"model":"m","stream":true,"messages":[{"role":"user","content":%q}]%s}`,
		prompt, strings.Join(extra, ""))
}

func (e *env) attempts(target, result string) uint64 {
	return e.gw.metrics.Get("gateway_attempts_total", "target", target, "result", result)
}

func (r result) mustBeWhole(t *testing.T, prompt string) {
	t.Helper()
	if r.status != 200 || !r.done || r.errs != 0 {
		t.Fatalf("status=%d done=%v errs=%d\n%s", r.status, r.done, r.errs, r.raw)
	}
	if want := chaos.Answer(prompt); r.text != want {
		t.Fatalf("text differs\n got: %q\nwant: %q", r.text, want)
	}
}

func TestStreamPassesThrough(t *testing.T) {
	e := setup(t, nil, "ok")
	r := e.post(ask("hi"))
	r.mustBeWhole(t, "hi")
	if r.header.Get("X-Gateway-Target") != "ok/x" || r.header.Get("X-Request-Id") == "" {
		t.Fatalf("headers: %v", r.header)
	}
}

func TestFailoverBeforeFirstTokenIsInvisible(t *testing.T) {
	short := func(c *config.Config) { c.Timeouts.FirstToken = config.Duration(50 * time.Millisecond) }
	for mode, reason := range map[string]string{
		"down":    "http_503",
		"limited": "http_429",
		"retired": "http_400",
		"hang":    "first_token_timeout",
		"cut/0":   "stream_cut",
	} {
		t.Run(mode, func(t *testing.T) {
			e := setup(t, short, mode, "ok")
			r := e.post(ask("hi"))
			r.mustBeWhole(t, "hi")
			if strings.Contains(r.raw, "spliced") || r.roles != 1 {
				t.Fatal("the failed target leaked into the stream")
			}
			if n := e.attempts(strings.ReplaceAll(mode, "/", "-")+"/x", reason); n != 1 {
				t.Fatalf("%s was not recorded", reason)
			}
		})
	}
}

func TestBrokenStreamIsResumed(t *testing.T) {
	idle := func(c *config.Config) { c.Timeouts.Idle = config.Duration(50 * time.Millisecond) }
	for _, mode := range []string{"cut/1", "cut/12", "stall/12"} {
		t.Run(mode, func(t *testing.T) {
			e := setup(t, idle, mode, "ok")
			r := e.post(ask("hi"))
			r.mustBeWhole(t, "hi")
			if len(r.ids) != 1 || r.roles != 1 {
				t.Fatalf("ids=%v roles=%d, want one of each", r.ids, r.roles)
			}
			if strings.Count(r.raw, ": spliced from=") != 1 {
				t.Fatal("expected one splice marker")
			}
		})
	}
}

func TestSurvivesTwoBreaksInOneAnswer(t *testing.T) {
	e := setup(t, nil, "cut/9", "cut/7", "ok")
	r := e.post(ask("hi"))
	r.mustBeWhole(t, "hi")
	if strings.Count(r.raw, ": spliced from=") != 2 {
		t.Fatal("expected two splices")
	}
}

// A model that goes back to an earlier sentence is asked once more, and nobody
// sees the first try.
func TestLostModelIsAskedAgain(t *testing.T) {
	const start, end = "Air is let out and seawater is allowed to flood in through the valves; the", " boat sinks."
	tries := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		say := func(text string) {
			fmt.Fprintf(w, "data: {\"id\":\"x\",\"choices\":[{\"delta\":{\"content\":%q}}]}\n\n", text)
			w.(http.Flusher).Flush()
		}
		if !bytes.Contains(b, []byte("cut off")) {
			say(start)
			panic(http.ErrAbortHandler)
		}
		if !bytes.Contains(b, []byte(`flood in through the valves; the\n`)) {
			t.Errorf("the model was not told where it stopped: %s", b)
		}
		if tries++; tries == 1 {
			say("seawater is allowed to flood in, which makes the boat heavier than before.")
		} else {
			say("in through the valves; the" + end)
		}
		fmt.Fprint(w, "data: {\"id\":\"x\",\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
	}))
	defer srv.Close()
	e := setup(t, func(c *config.Config) {
		c.Providers = map[string]config.Provider{"one": {BaseURL: srv.URL}, "two": {BaseURL: srv.URL}}
		c.Routes = map[string][]config.Target{"m": {{Provider: "one", Model: "m"}, {Provider: "two", Model: "m"}}}
	}, "ok")
	r := e.post(ask("hi"))
	if r.text != start+end || !r.done || tries != 2 || strings.Count(r.raw, ": spliced from=") != 1 {
		t.Fatalf("tries=%d done=%v text=%q", tries, r.done, r.text)
	}
}

func TestJoinSpendsTheCallersTokenLimitOnce(t *testing.T) {
	for _, c := range []struct{ limit, sent, want int }{
		{500, 400, 400}, // 400 bytes is about 100 tokens
		{100, 4000, 32}, // always leave room to finish
		{10, 4000, 10},  // but never more than the caller allowed
	} {
		r, err := parseRequest([]byte(fmt.Sprintf(`{"model":"m","messages":[{}],"max_tokens":%d}`, c.limit)))
		if err != nil {
			t.Fatal(err)
		}
		b, _ := r.bodyFor("x", strings.Repeat("x", c.sent))
		var got struct {
			MaxTokens int `json:"max_tokens"`
		}
		json.Unmarshal(b, &got)
		if got.MaxTokens != c.want {
			t.Errorf("limit %d after %d bytes: got %d, want %d", c.limit, c.sent, got.MaxTokens, c.want)
		}
	}
}

func TestIncompleteAnswerIsNeverMarkedDone(t *testing.T) {
	t.Run("no target left", func(t *testing.T) {
		r := setup(t, nil, "cut/5").post(ask("hi"))
		if r.done || r.errs != 1 {
			t.Fatalf("done=%v errs=%d", r.done, r.errs)
		}
	})
	t.Run("JSON output", func(t *testing.T) {
		e := setup(t, nil, "cut/5", "ok")
		r := e.post(ask("hi", `,"response_format":{"type":"json_object"}`))
		if r.done || r.errs != 1 {
			t.Fatalf("done=%v errs=%d", r.done, r.errs)
		}
		if e.attempts("ok/x", "ok") != 0 {
			t.Fatal("JSON output must not be continued by another model")
		}
	})
}

// scripted is a provider that plays back fixed bytes.
func scripted(t *testing.T, script string) string {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, script)
	}))
	t.Cleanup(srv.Close)
	return srv.URL
}

func TestToolCallsAreNotResumed(t *testing.T) {
	url := scripted(t, `data: {"id":"a","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"q"}}]}}]}`+"\n\n")
	r := setupURL(t, nil, url, "one", "two").post(ask("hi"))
	if r.done || r.errs != 1 || strings.Contains(r.raw, "spliced") {
		t.Fatalf("done=%v errs=%d\n%s", r.done, r.errs, r.raw)
	}
}

func TestFinishReasonWithoutDoneIsComplete(t *testing.T) {
	url := scripted(t, `data: {"id":"a","choices":[{"delta":{"content":"hey"},"finish_reason":"stop"}]}`+"\n\n")
	r := setupURL(t, nil, url, "one").post(ask("hi"))
	if !r.done || r.text != "hey" || r.errs != 0 {
		t.Fatalf("%+v", r)
	}
}

func TestErrorEventTriggersFailover(t *testing.T) {
	url := scripted(t, `data: {"error":{"message":"overloaded"}}`+"\n\n")
	e := setupURL(t, nil, url, "one", "two")
	if r := e.post(ask("hi")); r.status != http.StatusBadGateway {
		t.Fatalf("status = %d", r.status)
	}
	if e.attempts("two/x", "error_event") != 1 {
		t.Fatal("second target was not tried")
	}
}

func TestCallerMistakeIsRelayedOnce(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(400)
		io.WriteString(w, `{"error":{"message":"temperature must be below 2"}}`)
	}))
	defer srv.Close()
	for _, body := range []string{ask("hi"), strings.Replace(ask("hi"), "true", "false", 1)} {
		calls.Store(0)
		e := setupURL(t, nil, srv.URL, "one", "two")
		r := e.post(body)
		if r.status != 400 || !strings.Contains(r.raw, "temperature") || calls.Load() != 1 {
			t.Fatalf("status=%d calls=%d body=%s", r.status, calls.Load(), r.raw)
		}
		if s, _ := e.gw.breakers["one/x"].State(); s != breaker.Closed {
			t.Fatal("a caller's mistake counted against the provider")
		}
	}
}

func TestCircuitStopsCallsToADeadTarget(t *testing.T) {
	e := setup(t, func(c *config.Config) { c.Breaker.Failures = 3 }, "down", "ok")
	for range 10 {
		e.post(ask("hi")).mustBeWhole(t, "hi")
	}
	if n := e.attempts("down/x", "http_503"); n != 3 {
		t.Fatalf("dead target was called %d times, want 3", n)
	}
	if n := e.attempts("down/x", "circuit_open"); n != 7 {
		t.Fatalf("circuit skipped %d calls, want 7", n)
	}
}

func TestEveryCircuitOpenSaysWhenToRetry(t *testing.T) {
	e := setup(t, nil, "limited")
	e.post(ask("hi"))
	r := e.post(ask("hi"))
	if r.status != 503 || r.header.Get("Retry-After") != "2" {
		t.Fatalf("status=%d retry-after=%q", r.status, r.header.Get("Retry-After"))
	}
}

func TestCallerHangingUpIsNotAProviderFailure(t *testing.T) {
	released := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		fmt.Fprint(w, `data: {"id":"a","choices":[{"delta":{"content":"hey"}}]}`+"\n\n")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		close(released)
	}))
	defer srv.Close()
	e := setupURL(t, func(c *config.Config) { c.Breaker.Failures = 1 }, srv.URL, "one", "two")
	ctx, cancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(ctx, "POST", e.url+"/v1/chat/completions", strings.NewReader(ask("hi")))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Read(make([]byte, 10))
	cancel()
	select {
	case <-released:
	case <-time.After(3 * time.Second):
		t.Fatal("the upstream call was not cancelled")
	}
	deadline := time.Now().Add(3 * time.Second)
	for e.gw.metrics.Get("gateway_requests_total", "route", "m", "outcome", "caller_left") != 1 {
		if time.Now().After(deadline) {
			t.Fatal("outcome was not recorded as caller_left")
		}
		time.Sleep(5 * time.Millisecond)
	}
	if s, _ := e.gw.breakers["one/x"].State(); s != breaker.Closed {
		t.Fatal("circuit opened because the caller left")
	}
}

func TestAnswerMayOutlastTheBodyDeadline(t *testing.T) {
	up := httptest.NewServer(chaos.Handler(5 * time.Millisecond)) // about 0.4s in total
	defer up.Close()
	e := setupURL(t, nil, up.URL, "ok")
	e.gw.bodyTimeout = 100 * time.Millisecond
	e.post(ask("hi")).mustBeWhole(t, "hi")
}

func TestKeys(t *testing.T) {
	var auth atomic.Value
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth.Store(r.Header.Get("Authorization"))
		if r.Header.Get("Authorization") == "Bearer bad" {
			w.WriteHeader(401)
			return
		}
		io.WriteString(w, `{"ok":true}`)
	}))
	defer srv.Close()
	t.Setenv("TEST_UPSTREAM", "ours")
	t.Setenv("TEST_GATEWAY", "alpha, beta")
	e := setupURL(t, func(c *config.Config) {
		c.GatewayKeysEnv = "TEST_GATEWAY"
		c.Breaker.Failures = 1
		c.Providers["one"] = config.Provider{BaseURL: srv.URL, KeyEnv: "TEST_UPSTREAM"}
	}, srv.URL, "one")
	body := strings.Replace(ask("hi"), "true", "false", 1)

	if r := e.post(body); r.status != 401 {
		t.Fatalf("no key: status = %d", r.status)
	}
	if r := e.post(body, "Authorization", "Bearer beta"); r.status != 200 || auth.Load() != "Bearer ours" {
		t.Fatalf("status=%d, provider saw %q", r.status, auth.Load())
	}
	e.post(body, "Authorization", "Bearer beta", "X-Provider-Key-One", "bad")
	if auth.Load() != "Bearer bad" {
		t.Fatal("the caller's own key was not used")
	}
	if s, _ := e.gw.breakers["one/x"].State(); s != breaker.Closed {
		t.Fatal("one caller's bad key closed the target for everyone")
	}
}

func (e *env) get(path string, header ...string) (int, string) {
	e.t.Helper()
	req, _ := http.NewRequest("GET", e.url+path, nil)
	for i := 0; i+1 < len(header); i += 2 {
		req.Header.Set(header[i], header[i+1])
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b)
}

func TestTraceShowsEveryAttempt(t *testing.T) {
	e := setup(t, nil, "down", "cut/12", "ok")
	if r := e.post(ask("hi")); strings.Contains(r.raw, ": trace") {
		t.Fatal("trace was sent without being asked for")
	}
	r := e.post(ask("hi"), "X-Gateway-Trace", "1")
	r.mustBeWhole(t, "hi")
	_, after, _ := strings.Cut(r.raw, ": trace ")
	var tr struct {
		Outcome  string
		Attempts []attempt
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(after)), &tr); err != nil {
		t.Fatalf("%v in %q", err, after)
	}
	if len(tr.Attempts) != 3 || tr.Outcome != "ok_after_splice" {
		t.Fatalf("%+v", tr)
	}
	sent := 0
	for i, want := range []string{"http_503", "stream_cut", "ok"} {
		if a := tr.Attempts[i]; a.Result != want || a.End < a.Start {
			t.Errorf("attempt %d: %+v, want result %s", i, a, want)
		}
		sent += tr.Attempts[i].Bytes
	}
	if sent != len(chaos.Answer("hi")) {
		t.Errorf("attempts add up to %d bytes, want %d", sent, len(chaos.Answer("hi")))
	}
}

func TestAdminKey(t *testing.T) {
	e := setup(t, nil, "ok")
	e.post(ask("hi"))
	if code, body := e.get("/metrics"); code != 200 || !strings.Contains(body, `gateway_first_token_seconds_count{route="m"} 1`) {
		t.Fatalf("open metrics: %d\n%s", code, body)
	}
	t.Setenv("TEST_ADMIN", "root")
	e = setup(t, func(c *config.Config) { c.AdminKeyEnv = "TEST_ADMIN" }, "ok")
	if code, _ := e.get("/metrics"); code != 401 {
		t.Fatalf("without the key: %d", code)
	}
	if _, body := e.get("/healthz"); strings.Contains(body, "circuits") {
		t.Fatal("health details leaked")
	}
	if code, _ := e.get("/metrics", "Authorization", "Bearer root"); code != 200 {
		t.Fatalf("with the key: %d", code)
	}
	e = setup(t, func(c *config.Config) { c.AdminKeyEnv = "TEST_NOT_SET" }, "ok")
	if code, _ := e.get("/metrics", "Authorization", "Bearer "); code != 401 {
		t.Fatalf("a key that was never set must lock, got %d", code)
	}
}

func TestReadiness(t *testing.T) {
	e := setup(t, nil, "limited")
	if code, _ := e.get("/readyz"); code != 200 {
		t.Fatalf("fresh gateway: %d", code)
	}
	e.post(ask("hi")) // opens the only circuit
	if code, _ := e.get("/readyz"); code != 503 {
		t.Fatalf("no target left: %d", code)
	}
	e = setup(t, nil, "ok")
	e.gw.Drain()
	if code, _ := e.get("/readyz"); code != 503 {
		t.Fatalf("draining: %d", code)
	}
}

func TestReloadKeepsOpenCircuits(t *testing.T) {
	e := setup(t, nil, "limited", "ok")
	e.post(ask("hi"))
	next := New(e.gw.cfg, e.gw.log)
	next.KeepStateFrom(e.gw)
	if s, _ := next.breakers["limited/x"].State(); s != breaker.Open {
		t.Fatal("the new gateway forgot that a provider is down")
	}
	if next.metrics != e.gw.metrics {
		t.Fatal("counters were reset")
	}
}

func TestShedsLoadWhenFull(t *testing.T) {
	e := setup(t, func(c *config.Config) { c.MaxInFlight = 1 }, "hang")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "POST", e.url+"/v1/chat/completions", strings.NewReader(ask("hi")))
	go http.DefaultClient.Do(req)
	deadline := time.Now().Add(3 * time.Second)
	for len(e.gw.slots) == 0 {
		if time.Now().After(deadline) {
			t.Fatal("the first request never started")
		}
		time.Sleep(time.Millisecond)
	}
	if r := e.post(ask("hi")); r.status != 503 || r.header.Get("Retry-After") != "1" {
		t.Fatalf("status=%d", r.status)
	}
}

func TestRateLimit(t *testing.T) {
	e := setup(t, func(c *config.Config) { c.RateLimit = config.RateLimit{PerMinute: 1, Burst: 2} }, "ok")
	e.post(ask("hi"))
	e.post(ask("hi"))
	if r := e.post(ask("hi")); r.status != 429 || r.header.Get("Retry-After") == "" {
		t.Fatalf("status=%d", r.status)
	}
}

func TestForwardedAddressCannotBeFaked(t *testing.T) {
	e := setup(t, func(c *config.Config) {
		c.TrustProxy = true
		c.RateLimit = config.RateLimit{PerMinute: 1, Burst: 1}
	}, "ok")
	e.post(ask("hi"), "X-Forwarded-For", "1.1.1.1, 9.9.9.9")
	if r := e.post(ask("hi"), "X-Forwarded-For", "2.2.2.2, 9.9.9.9"); r.status != 429 {
		t.Fatalf("a made-up first hop got around the limit, status=%d", r.status)
	}
}

func TestNonStreamingFailover(t *testing.T) {
	e := setup(t, func(c *config.Config) { c.Timeouts.Attempt = config.Duration(50 * time.Millisecond) }, "hang", "cut/3", "ok")
	r := e.post(strings.Replace(ask("hi"), "true", "false", 1))
	if r.status != 200 || r.header.Get("X-Gateway-Attempts") != "3" || !strings.Contains(r.raw, "Backpressure") {
		t.Fatalf("status=%d attempts=%s", r.status, r.header.Get("X-Gateway-Attempts"))
	}
}

func TestBadRequests(t *testing.T) {
	e := setup(t, nil, "ok")
	for body, want := range map[string]int{
		`nope`:                                400,
		`null`:                                400,
		`{"messages":[{}]}`:                   400,
		`{"model":"m"}`:                       400,
		`{"model":"zz","messages":[{}]}`:      404,
		strings.Repeat("x", maxRequestBody+1): 413,
	} {
		if r := e.post(body); r.status != want {
			t.Errorf("%.40s: status=%d, want %d", body, r.status, want)
		}
	}
}

// Many answers at once, each broken at a different point, must all come out
// exactly as the provider would have written them without the break.
func TestManyBrokenStreamsAtOnce(t *testing.T) {
	e := setup(t, func(c *config.Config) { c.Breaker.Failures = 1 << 30 }, "flaky/a", "flaky/b", "ok")
	const n = 400
	var wg sync.WaitGroup
	slots := make(chan struct{}, 32)
	for i := range n {
		wg.Add(1)
		slots <- struct{}{}
		go func() {
			defer wg.Done()
			defer func() { <-slots }()
			p := fmt.Sprintf("trial %d", i)
			if r := e.post(ask(p)); r.text != chaos.Answer(p) || !r.done || len(r.ids) != 1 {
				t.Errorf("%s: done=%v ids=%v\n got %q\nwant %q", p, r.done, r.ids, r.text, chaos.Answer(p))
			}
		}()
	}
	wg.Wait()
}
