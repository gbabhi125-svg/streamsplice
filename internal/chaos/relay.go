package chaos

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"time"

	"github.com/gbabhi125-svg/streamsplice/internal/sse"
)

// Real is a real provider behind the live page.
type Real struct {
	Name  string // shown to visitors
	URL   string // base URL of an OpenAI-compatible API
	Model string
	// Effort is how long the model thinks before its first word. Too much of it
	// is time the reader spends waiting after a cut.
	Effort string
	Key    string
}

const (
	maxAnswer    = 700 // tokens, including any hidden reasoning
	perCharacter = 11 * time.Millisecond
	unpaced      = 90 // characters: the gateway compares these before anyone sees them
	instructions = "Answer in plain text without markdown, in one paragraph of about 110 words."
)

var relayClient = &http.Client{
	Timeout:       time.Minute,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

// Relay is a cable to a real provider that a visitor can cut. It slows the
// answer down to reading speed, or there would be no time to cut anything.
//
// It spends the owner's quota, so it builds its own request and takes only the
// messages from the incoming one.
func (l *Live) Relay(provider string, real Real) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		msgs, dead, ok := l.open(w, r, provider)
		if !ok {
			return
		}
		body, _ := json.Marshal(map[string]any{
			"model": real.Model, "stream": true, "max_tokens": maxAnswer, "reasoning_effort": real.Effort,
			"messages": append([]message{{"system", instructions}}, msgs...),
		})
		ctx, cancel := context.WithCancel(r.Context())
		defer cancel()
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, real.URL+"/chat/completions", bytes.NewReader(body))
		if err != nil {
			fail(w, http.StatusBadGateway, "bad_url")
			return
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+real.Key)
		resp, err := relayClient.Do(req)
		if err != nil {
			slog.Warn("provider unreachable", "provider", real.Name)
			fail(w, http.StatusBadGateway, "unreachable")
			return
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			// The provider's own message can name the account, so it goes to
			// the log and not to the visitor.
			b, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<10))
			slog.Warn("provider refused", "provider", real.Name, "status", resp.StatusCode, "body", string(b))
			// Never 400: the visitor did not write this request, so the gateway
			// should try the next provider.
			status := resp.StatusCode
			if status < 500 && status != http.StatusTooManyRequests {
				status = http.StatusBadGateway
			}
			fail(w, status, "refused")
			return
		}
		free := 0
		if resumed(msgs) {
			free = unpaced
		}
		pace(w, r.Context(), dead, real.Model, sse.NewReader(resp.Body), free)
	})
}

// pace passes on the text of a stream one word at a time, the first few
// characters of it without waiting.
func pace(w http.ResponseWriter, ctx context.Context, dead <-chan struct{}, model string, in *sse.Reader, free int) {
	var out *stream
	reason := ""
	for {
		data, err := in.Next()
		if err != nil || bytes.Equal(data, []byte("[DONE]")) {
			if reason == "" || out == nil {
				panic(http.ErrAbortHandler) // it broke on its own
			}
			out.finish(reason)
			return
		}
		var c struct {
			Choices []struct {
				Delta        struct{ Content string }
				FinishReason string `json:"finish_reason"`
			}
		}
		if json.Unmarshal(data, &c) != nil || len(c.Choices) == 0 {
			continue
		}
		if text := c.Choices[0].Delta.Content; text != "" {
			if out == nil {
				out = startStream(w, "real", model)
			}
			for _, t := range tokenize(text) {
				delay := time.Duration(len(t)) * perCharacter
				if free > 0 {
					free -= len(t)
					delay = 0
				}
				if !wait(ctx, dead, delay) {
					return
				}
				out.send(map[string]string{"content": t}, nil)
			}
		}
		if c.Choices[0].FinishReason != "" {
			reason = c.Choices[0].FinishReason
		}
	}
}
