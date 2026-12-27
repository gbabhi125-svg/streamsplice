// Package chaos is a fake OpenAI-compatible provider that fails on request.
// The first path segment picks the behaviour, so one server can play a healthy
// provider and several broken ones at the same time:
//
//	/ok         answers normally
//	/down       HTTP 503
//	/limited    HTTP 429 with Retry-After: 2
//	/retired    HTTP 400 model_decommissioned
//	/hang       accepts the request and never answers
//	/cut/12     drops the connection after 12 tokens
//	/stall/12   goes silent after 12 tokens
//	/flaky/a    mostly cuts at a random point, chosen from the prompt
//
// It continues a half-finished answer the way a real model tends to, by
// repeating a few words first.
package chaos

import (
	"encoding/json"
	"fmt"
	"hash/fnv"
	"math/rand/v2"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const sample = "Backpressure in TCP works through the receive window. The receiver tells the " +
	"sender how much buffer space it has left, and the sender never has more than that amount " +
	"of unacknowledged data in flight. When the application stops reading, the buffer fills, " +
	"the advertised window shrinks to zero, and the sender has to wait. Once the application " +
	"reads again, a window update lets data flow. No packet is dropped and no extra protocol " +
	"is needed, because the slowest reader sets the pace."

var words = strings.Fields("the a stream token server client window buffer the sends reads waits " +
	"fails and then while retry queue the that that is it data model socket packet frame byte a " +
	"never always slowly again, again and. the open closed half probe key route cache the end")

type message struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

// Answer is the full text the fake provider gives for a prompt. Prompts that
// start with "trial" get their own repeatable nonsense.
func Answer(prompt string) string {
	if !strings.HasPrefix(prompt, "trial") {
		return sample
	}
	r := seeded(prompt, "answer")
	out := make([]string, 40+r.IntN(80))
	for i := range out {
		// Never the same word twice in a row: nobody can tell that apart from
		// a model repeating itself, so it would make the trial meaningless.
		for out[i] == "" || i > 0 && out[i] == out[i-1] {
			out[i] = words[r.IntN(len(words))]
		}
	}
	return strings.Join(out, " ")
}

func seeded(parts ...string) *rand.Rand {
	h := fnv.New64a()
	h.Write([]byte(strings.Join(parts, "\x00")))
	return rand.New(rand.NewPCG(h.Sum64(), 1))
}

// Handler serves every behaviour, waiting delay between tokens.
func Handler(delay time.Duration) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mode, arg := splitMode(r.URL.Path)
		var req struct {
			Model    string    `json:"model"`
			Stream   bool      `json:"stream"`
			Messages []message `json:"messages"`
		}
		if json.NewDecoder(r.Body).Decode(&req) != nil || len(req.Messages) == 0 {
			fail(w, http.StatusBadRequest, "invalid_request")
			return
		}
		prompt, text := plan(req.Messages)
		tokens := tokenize(text)
		cut, stall := -1, -1
		switch mode {
		case "down":
			fail(w, http.StatusServiceUnavailable, "overloaded")
			return
		case "limited":
			w.Header().Set("Retry-After", "2")
			fail(w, http.StatusTooManyRequests, "rate_limit_exceeded")
			return
		case "retired":
			fail(w, http.StatusBadRequest, "model_decommissioned")
			return
		case "hang":
			<-r.Context().Done()
			return
		case "cut":
			cut, _ = strconv.Atoi(arg)
		case "stall":
			stall, _ = strconv.Atoi(arg)
		case "flaky":
			rnd := seeded(prompt, arg)
			switch p := rnd.IntN(100); {
			case p < 10:
				fail(w, http.StatusServiceUnavailable, "overloaded")
				return
			case p < 85:
				cut = rnd.IntN(len(tokens))
			}
		case "ok":
		default:
			fail(w, http.StatusNotFound, "unknown_mode")
			return
		}
		if !req.Stream {
			if cut >= 0 {
				panic(http.ErrAbortHandler)
			}
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(map[string]any{
				"id": "chatcmpl-" + mode, "object": "chat.completion", "model": req.Model,
				"choices": []any{map[string]any{"index": 0, "finish_reason": "stop",
					"message": message{"assistant", text}}},
			})
			return
		}

		s := startStream(w, mode, req.Model)
		for i, t := range tokens {
			if i == cut {
				panic(http.ErrAbortHandler)
			}
			if i == stall {
				<-r.Context().Done()
				return
			}
			if delay > 0 {
				time.Sleep(delay)
			}
			s.send(map[string]string{"content": t}, nil)
		}
		s.finish("stop")
	})
}

type stream struct {
	w         http.ResponseWriter
	id, model string
}

func startStream(w http.ResponseWriter, id, model string) *stream {
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	s := &stream{w, "chatcmpl-" + id, model}
	s.send(map[string]string{"role": "assistant", "content": ""}, nil)
	return s
}

func (s *stream) send(delta map[string]string, finish any) {
	b, _ := json.Marshal(map[string]any{
		"id": s.id, "object": "chat.completion.chunk", "created": 1, "model": s.model,
		"choices": []any{map[string]any{"index": 0, "delta": delta, "finish_reason": finish}},
	})
	fmt.Fprintf(s.w, "data: %s\n\n", b)
	s.w.(http.Flusher).Flush()
}

func (s *stream) finish(reason string) {
	s.send(map[string]string{}, reason)
	fmt.Fprint(s.w, "data: [DONE]\n\n")
}

// plan finds the visitor's prompt and works out what is left to say.
func plan(msgs []message) (prompt, text string) {
	prompt = msgs[len(msgs)-1].Content
	if resumed(msgs) {
		prompt = msgs[len(msgs)-3].Content
	}
	return prompt, rest(Answer(prompt), msgs)
}

func resumed(msgs []message) bool {
	return len(msgs) >= 3 && msgs[len(msgs)-2].Role == "assistant"
}

// rest returns the part of full that has not been said. If the caller sent
// back half an answer, it starts there, after repeating some of it. Half of
// the time it repeats the last five words without a space in front, as asked.
// Otherwise it repeats up to three words with one, as models also do.
func rest(full string, msgs []message) string {
	if !resumed(msgs) {
		return full
	}
	sent := msgs[len(msgs)-2].Content
	if !strings.HasPrefix(full, sent) {
		return "[resumed text does not match]"
	}
	rnd := seeded(msgs[len(msgs)-3].Content, sent)
	asked := rnd.IntN(2) == 0
	repeat := rnd.IntN(4)
	if asked {
		repeat = 5
	}
	at := len(sent)
	for range repeat {
		at = max(0, strings.LastIndexByte(full[:at], ' '))
	}
	if asked {
		return strings.TrimPrefix(full[at:], " ")
	}
	return full[at:]
}

func splitMode(path string) (mode, arg string) {
	parts := strings.Split(strings.Trim(path, "/"), "/")
	mode = parts[0]
	if len(parts) > 1 && parts[1] != "chat" {
		arg = parts[1]
	}
	return mode, arg
}

// tokenize splits text into words that carry their leading space.
func tokenize(s string) []string {
	var out []string
	start := 0
	for i := 1; i < len(s); i++ {
		if s[i] == ' ' {
			out = append(out, s[start:i])
			start = i
		}
	}
	return append(out, s[start:])
}

func fail(w http.ResponseWriter, status int, code string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(map[string]any{"error": map[string]string{"message": code, "code": code}})
}
