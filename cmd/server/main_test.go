package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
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

const ask = `{"model":"live","stream":true,"messages":[{"role":"user","content":"hi"}]}`

// A visitor kills A while it writes and B while it stands by, so C finishes.
func TestVisitorKillsTwoProviders(t *testing.T) {
	h, err := handler(5 * time.Millisecond)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(h)
	defer srv.Close()

	resp := post(t, srv.URL+"/v1/chat/completions", ask,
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
	h, err := handler(0)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(h)
	defer srv.Close()
	resp := post(t, srv.URL+"/v1/chat/completions", ask,
		"X-Provider-Key-A", "r.abc", "X-Provider-Key-B", "r.abc", "X-Provider-Key-C", "r.abc")
	if resp.StatusCode != http.StatusBadGateway {
		t.Fatalf("status = %d", resp.StatusCode)
	}
}
