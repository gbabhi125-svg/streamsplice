package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gbabhi125-svg/streamsplice/internal/chaos"
)

func post(t *testing.T, url, body string, header ...string) *http.Response {
	t.Helper()
	req, _ := http.NewRequest("POST", url, strings.NewReader(body))
	for i := 0; i+1 < len(header); i += 2 {
		req.Header.Set(header[i], header[i+1])
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { resp.Body.Close() })
	return resp
}

func text(raw string) string {
	var out strings.Builder
	for _, line := range strings.Split(raw, "\n") {
		data, ok := strings.CutPrefix(line, "data: ")
		var c struct {
			Choices []struct{ Delta struct{ Content string } }
		}
		if ok && json.Unmarshal([]byte(data), &c) == nil && len(c.Choices) > 0 {
			out.WriteString(c.Choices[0].Delta.Content)
		}
	}
	return out.String()
}

const chat = `{"model":"live","stream":true,"messages":[{"role":"user","content":"hi"}]}`

// A visitor kills A while it writes and B while it stands by, so C finishes.
func TestVisitorKillsTwoProviders(t *testing.T) {
	h, err := handler(5*time.Millisecond, nil)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(h)
	defer srv.Close()

	resp := post(t, srv.URL+"/v1/chat/completions", chat,
		"X-Provider-Key-A", "run1", "X-Provider-Key-B", "run1", "X-Provider-Key-C", "run1")
	start := make([]byte, 2000)
	n, err := io.ReadAtLeast(resp.Body, start, 1000)
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{"b", "a"} {
		k, _ := io.ReadAll(post(t, srv.URL+"/kill", `{"run":"run1","provider":"`+p+`"}`).Body)
		if !strings.Contains(string(k), "true") {
			t.Fatalf("kill %s: %s", p, k)
		}
	}
	rest, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	raw := string(start[:n]) + string(rest)
	if got := text(raw); got != chaos.LiveAnswer {
		t.Fatalf("text differs:\n%s", got)
	}
	if strings.Count(raw, ": spliced from=") != 1 || !strings.Contains(raw, "to=c/live") || !strings.Contains(raw, "[DONE]") {
		t.Fatal("expected one join, to provider C, and a normal ending")
	}

	k, _ := io.ReadAll(post(t, srv.URL+"/kill", `{"run":"unknown","provider":"a"}`).Body)
	if !strings.Contains(string(k), "false") {
		t.Fatalf("unknown run: %s", k)
	}
}

func TestEveryProviderDeadBeforeTheStart(t *testing.T) {
	h, err := handler(0, nil)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(h)
	defer srv.Close()
	resp := post(t, srv.URL+"/v1/chat/completions", chat,
		"X-Provider-Key-A", "r.abc", "X-Provider-Key-B", "r.abc", "X-Provider-Key-C", "r.abc")
	if resp.StatusCode != http.StatusBadGateway {
		t.Fatalf("status = %d", resp.StatusCode)
	}
}

// The relay talks to something that behaves like Groq: reasoning first, large
// chunks, extra fields. A is cut half way and B, which is out of quota, is
// skipped.
func TestRealModels(t *testing.T) {
	var asked []string
	var mu sync.Mutex
	api := func(status int, words string) string {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			b, _ := io.ReadAll(r.Body)
			mu.Lock()
			asked = append(asked, r.Header.Get("Authorization")+" "+string(b))
			mu.Unlock()
			if status != 200 {
				w.WriteHeader(status)
				io.WriteString(w, `{"error":{"message":"org_secret is over its limit"}}`)
				return
			}
			io.WriteString(w, `data: {"id":"x","choices":[{"delta":{"role":"assistant","reasoning":"hmm"}}]}`+"\n\n")
			c, _ := json.Marshal(words)
			io.WriteString(w, `data: {"id":"x","choices":[{"delta":{"content":`+string(c)+`}}]}`+"\n\n")
			io.WriteString(w, `data: {"id":"x","choices":[{"delta":{},"finish_reason":"stop"}],"x_groq":{"id":"req_secret"}}`+"\n\ndata: [DONE]\n\n")
		}))
		t.Cleanup(srv.Close)
		return srv.URL
	}
	first := "The window tells the sender how much room is left in the buffer, " + strings.Repeat("and it waits ", 40)
	h, err := handler(0, []chaos.Real{
		{Name: "One", URL: api(200, first), Model: "m1", Key: "k1"},
		{Name: "Two", URL: api(429, ""), Model: "m2", Key: "k2"},
		{Name: "Three", URL: api(200, "then the reader catches up."), Model: "m3", Key: "k3"},
	})
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(h)
	defer srv.Close()

	page, err := http.Get(srv.URL + "/")
	if err != nil {
		t.Fatal(err)
	}
	defer page.Body.Close()
	if b, _ := io.ReadAll(page.Body); !strings.Contains(string(b), `data-models="One|Two|Three"`) {
		t.Fatal("the page does not know the model names")
	}

	resp := post(t, srv.URL+"/ask", `{"run":"r1","question":"How does it work?"}`)
	start := make([]byte, 4000)
	n, err := io.ReadAtLeast(resp.Body, start, 1200)
	if err != nil {
		t.Fatalf("status %d: %v", resp.StatusCode, err)
	}
	post(t, srv.URL+"/kill", `{"run":"r1","provider":"a"}`)
	rest, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	raw := string(start[:n]) + string(rest)
	got := text(raw)
	if !strings.HasPrefix(got, "The window tells") || !strings.HasSuffix(got, " then the reader catches up.") || !strings.Contains(raw, "[DONE]") {
		t.Fatalf("got %q", got)
	}
	if strings.Contains(raw, "secret") || strings.Contains(raw, "hmm") {
		t.Fatal("something private reached the visitor")
	}
	if len(asked) != 3 || !strings.HasPrefix(asked[0], "Bearer k1 ") || !strings.HasPrefix(asked[2], "Bearer k3 ") {
		t.Fatalf("providers saw %q", asked)
	}
}

func TestQuestionsAreLimited(t *testing.T) {
	h, err := handler(0, []chaos.Real{{URL: "http://127.0.0.1:1"}, {URL: "http://127.0.0.1:1"}, {URL: "http://127.0.0.1:1"}})
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(h)
	defer srv.Close()
	for _, body := range []string{`{}`, `{"question":"  "}`, `{"question":"` + strings.Repeat("x", 301) + `"}`, `nope`} {
		if resp := post(t, srv.URL+"/ask", body); resp.StatusCode != 400 {
			t.Errorf("%.40s: status = %d", body, resp.StatusCode)
		}
	}
	last := 0
	for range 7 {
		last = post(t, srv.URL+"/ask", `{"question":"hi"}`).StatusCode
	}
	if last != http.StatusTooManyRequests {
		t.Fatalf("seventh question in a row: status = %d", last)
	}
}

func TestStress(t *testing.T) {
	h, err := handler(0, nil)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(h)
	defer srv.Close()
	dec := json.NewDecoder(post(t, srv.URL+"/stress", "").Body)
	n, joined := 0, 0
	for {
		var res struct {
			answerResult
			MS *int64 `json:"ms"`
		}
		if err := dec.Decode(&res); err != nil {
			t.Fatalf("after %d answers: %v", n, err)
		}
		if res.MS != nil {
			break
		}
		n++
		if !res.Whole {
			t.Error("an answer did not reach the end")
		}
		if len(res.Parts) > 1 {
			joined++
		}
	}
	if n != stressAnswers || joined < stressAnswers/4 {
		t.Fatalf("%d answers, %d joined", n, joined)
	}
}
