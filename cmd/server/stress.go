package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gbabhi125-svg/streamsplice/internal/chaos"
	"github.com/gbabhi125-svg/streamsplice/internal/config"
	"github.com/gbabhi125-svg/streamsplice/internal/gateway"
)

const (
	stressAnswers = 200
	stressAtOnce  = 16
)

// answerResult is one square on the page: who wrote how much of an answer.
type answerResult struct {
	Parts []part `json:"parts"`
	Whole bool   `json:"whole"` // it reached the end
	Exact bool   `json:"exact"` // and matches the unbroken text, byte for byte
	Alone bool   `json:"alone"` // the first provider would have managed by itself
}

type part struct {
	Line  int `json:"line"`
	Bytes int `json:"bytes"`
}

// stress sends a batch of new prompts through a gateway whose first two
// providers mostly break, and reports each answer as it finishes.
func stress(base string) (http.HandlerFunc, error) {
	cfg := &config.Config{
		RateLimit: config.RateLimit{PerMinute: 1e9, Burst: 1e9},
		Breaker:   config.Breaker{Failures: 1 << 30}, // every answer should meet the broken ones
		Providers: map[string]config.Provider{
			"0": {BaseURL: base + "/flaky/a"},
			"1": {BaseURL: base + "/flaky/b"},
			"2": {BaseURL: base + "/ok"},
		},
		Routes: map[string][]config.Target{"m": {{Provider: "0", Model: "m"}, {Provider: "1", Model: "m"}, {Provider: "2", Model: "m"}}},
	}
	cfg.ApplyDefaults()
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	gw := gateway.New(cfg, slog.New(slog.DiscardHandler)).Handler()
	running := make(chan struct{}, 2)

	return func(w http.ResponseWriter, r *http.Request) {
		select {
		case running <- struct{}{}:
			defer func() { <-running }()
		default:
			http.Error(w, "someone else is running this test", http.StatusTooManyRequests)
			return
		}
		w.Header().Set("Content-Type", "application/x-ndjson")
		w.Header().Set("Cache-Control", "no-store")
		seed := rand.Uint64()
		results := make(chan answerResult)
		slots := make(chan struct{}, stressAtOnce)
		var wg sync.WaitGroup
		go func() {
			for i := range stressAnswers {
				slots <- struct{}{}
				wg.Add(1)
				go func() {
					defer wg.Done()
					results <- runOne(gw, fmt.Sprintf("trial %d %d", seed, i))
					<-slots
				}()
			}
			wg.Wait()
			close(results)
		}()
		start := time.Now()
		enc := json.NewEncoder(w)
		for res := range results { // always drained, so no goroutine is left behind
			enc.Encode(res)
			http.NewResponseController(w).Flush()
		}
		enc.Encode(map[string]int64{"ms": time.Since(start).Milliseconds()})
	}, nil
}

func runOne(gw http.Handler, prompt string) answerResult {
	body, _ := json.Marshal(map[string]any{"model": "m", "stream": true,
		"messages": []map[string]string{{"role": "user", "content": prompt}}})
	req, _ := http.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(body))
	req.RemoteAddr = "127.0.0.1:0"
	req.Header.Set("X-Gateway-Trace", "1")
	rec := &recorder{header: http.Header{}}
	gw.ServeHTTP(rec, req)

	var res answerResult
	var text strings.Builder
	for line := range strings.Lines(rec.body.String()) {
		line = strings.TrimSpace(line)
		if raw, ok := strings.CutPrefix(line, ": trace "); ok {
			var trace struct {
				Attempts []struct {
					Target string
					Bytes  int
				}
			}
			json.Unmarshal([]byte(raw), &trace)
			for _, a := range trace.Attempts {
				if a.Bytes > 0 {
					res.Parts = append(res.Parts, part{Line: int(a.Target[0] - '0'), Bytes: a.Bytes})
				}
			}
			res.Alone = len(trace.Attempts) == 1
		}
		data, ok := strings.CutPrefix(line, "data: ")
		if data == "[DONE]" {
			res.Whole = true
		}
		var c struct {
			Choices []struct{ Delta struct{ Content string } }
		}
		if ok && json.Unmarshal([]byte(data), &c) == nil && len(c.Choices) > 0 {
			text.WriteString(c.Choices[0].Delta.Content)
		}
	}
	res.Exact = res.Whole && text.String() == chaos.Answer(prompt)
	return res
}

// recorder keeps a response in memory. Only one goroutine writes to it.
type recorder struct {
	header http.Header
	body   bytes.Buffer
}

func (r *recorder) Header() http.Header         { return r.header }
func (r *recorder) WriteHeader(int)             {}
func (r *recorder) Write(b []byte) (int, error) { return r.body.Write(b) }
func (r *recorder) Flush()                      {}
