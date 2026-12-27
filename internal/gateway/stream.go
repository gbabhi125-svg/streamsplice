package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gbabhi125-svg/streamsplice/internal/breaker"
	"github.com/gbabhi125-svg/streamsplice/internal/config"
	"github.com/gbabhi125-svg/streamsplice/internal/splice"
	"github.com/gbabhi125-svg/streamsplice/internal/sse"
)

const writeTimeout = 30 * time.Second

var (
	doneData      = []byte("[DONE]")
	errCallerLeft = errors.New("caller left")

	// errLostPlace means that a model asked to continue went back to an earlier
	// part of the answer. Nothing of it has been sent, so it can be asked again.
	errLostPlace = &failure{reason: "lost_place"}
)

// chunk is the part of a streamed completion the gateway looks at.
type chunk struct {
	ID      string          `json:"id"`
	Created int64           `json:"created"`
	Error   json.RawMessage `json:"error"`
	Choices []struct {
		Delta struct {
			Content          string          `json:"content"`
			Reasoning        string          `json:"reasoning"`
			ReasoningContent string          `json:"reasoning_content"`
			ToolCalls        json.RawMessage `json:"tool_calls"`
		} `json:"delta"`
		FinishReason *string `json:"finish_reason"`
	} `json:"choices"`
}

func (c *chunk) hasTools() bool {
	return len(c.Choices) > 0 && len(c.Choices[0].Delta.ToolCalls) > 0 &&
		!bytes.Equal(c.Choices[0].Delta.ToolCalls, []byte("null"))
}

func (c *chunk) content() string {
	if len(c.Choices) == 0 {
		return ""
	}
	return c.Choices[0].Delta.Content
}

// hasToken reports whether the chunk carries anything a reader would see.
func (c *chunk) hasToken() bool {
	if len(c.Choices) == 0 {
		return false
	}
	d := c.Choices[0].Delta
	return d.Content != "" || d.Reasoning != "" || d.ReasoningContent != "" || c.hasTools()
}

func (c *chunk) finished() bool {
	return len(c.Choices) > 0 && c.Choices[0].FinishReason != nil && *c.Choices[0].FinishReason != ""
}

// answer is what the caller has received so far, across every target.
type answer struct {
	w  http.ResponseWriter
	rc *http.ResponseController

	committed bool // headers and the first token have been sent
	tools     bool // a tool call has started
	splices   int
	id        string
	created   int64
	text      strings.Builder
}

func (a *answer) write(parts ...[]byte) error {
	a.rc.SetWriteDeadline(time.Now().Add(writeTimeout))
	for _, p := range parts {
		if _, err := a.w.Write(p); err != nil {
			return errCallerLeft
		}
	}
	if err := a.rc.Flush(); err != nil {
		return errCallerLeft
	}
	return nil
}

func (a *answer) event(data []byte) error {
	return a.write([]byte("data: "), data, []byte("\n\n"))
}

// stream relays a streamed completion. Until the first token arrives nothing
// is sent, so a failing target can be replaced without the caller noticing.
// After that, a broken stream is resumed on the next target.
func (g *Gateway) stream(ctx context.Context, w http.ResponseWriter, x *exchange, targets []config.Target) string {
	a := &answer{w: w, rc: http.NewResponseController(w)}
	// The connection may be reused, so do not leave our deadline behind.
	defer a.rc.SetWriteDeadline(time.Time{})

	outcome := "failed"
	settled := g.attempts(ctx, x, targets, func(t config.Target, key string, own bool, permit *breaker.Permit) *failure {
		err, f := g.relay(ctx, x, a, t, key, own, false)
		if f == errLostPlace {
			err, f = g.relay(ctx, x, a, t, key, own, true)
		}
		switch {
		case err != nil || ctx.Err() == context.Canceled:
			permit.Release()
			outcome = "caller_left"
		case f != nil && f.callerErr && !a.committed:
			permit.Release()
			relayError(w, f)
			outcome = "caller_error"
		case f != nil && a.committed && (a.tools || !x.req.joinable):
			g.failed(x, t, f, permit)
			g.interrupt(a, "the provider failed part way and this kind of output cannot be resumed")
			outcome = "interrupted"
		case f != nil:
			return f
		default:
			g.succeeded(x, t, permit)
			outcome = "ok"
			if a.splices > 0 {
				outcome = "ok_after_splice"
			} else if x.tried > 1 {
				outcome = "ok_after_failover"
			}
		}
		return nil
	})
	if !settled && !a.committed {
		g.exhausted(w, x, targets)
		return outcome
	}
	if !settled {
		g.interrupt(a, "the provider failed part way and no other target could continue")
		outcome = "interrupted"
	}
	// Clients ignore SSE comments, so this is safe to add after the end.
	if x.header.Get("X-Gateway-Trace") != "" {
		b, _ := json.Marshal(map[string]any{"id": x.id, "outcome": outcome, "attempts": x.trace, "total_ms": x.now()})
		a.write([]byte(": trace "), b, []byte("\n\n"))
	}
	return outcome
}

// interrupt tells a caller mid-stream that the answer is incomplete. There is
// no [DONE] after it, so a client cannot mistake it for a normal ending.
func (g *Gateway) interrupt(a *answer, msg string) {
	b, _ := json.Marshal(errorBody("stream_interrupted", msg))
	a.event(b)
}

// relay copies one target's stream to the caller. It returns errCallerLeft
// when the caller is gone, a failure when the target is at fault, or neither
// when the answer is complete. With again set, this is the second time the same
// target is asked to continue, and its text is used wherever it starts.
func (g *Gateway) relay(parent context.Context, x *exchange, a *answer, t config.Target, key string, own, again bool) (error, *failure) {
	resuming := a.committed
	sent := a.text.String()
	body, err := x.req.bodyFor(t.Model, sent)
	if err != nil {
		return nil, &failure{reason: "encode", neutral: true}
	}

	ctx, cancel := context.WithCancelCause(parent)
	defer cancel(nil)
	started := false
	first := time.AfterFunc(g.cfg.Timeouts.FirstToken.D(), func() { cancel(errFirstToken) })
	defer first.Stop()
	idle := time.AfterFunc(time.Hour, func() { cancel(errIdle) })
	defer idle.Stop()

	resp, f := g.call(ctx, t, body, key, own)
	if f != nil {
		return nil, f
	}
	defer resp.Body.Close()

	join := splice.New(sent)
	events := sse.NewReader(resp.Body)
	var held [][]byte // chunks that arrived before the first token
	finished := false

	begin := func() error {
		started = true
		first.Stop()
		if again {
			return nil // the caller has already heard about this target
		}
		x.current().First = x.now()
		if resuming {
			a.splices++
			gap := time.Duration(x.now()-x.trace[len(x.trace)-2].End) * time.Millisecond
			g.metrics.Observe("gateway_takeover_seconds", gap, "to", t.ID())
			g.metrics.Inc("gateway_splices_total", "from", x.from, "to", t.ID())
			// Clients ignore SSE comments. This one is for people reading the wire.
			return a.write(fmt.Appendf(nil, ": spliced from=%s to=%s after_bytes=%d reason=%s gap_ms=%d\n\n",
				x.from, t.ID(), len(sent), x.last.reason, gap.Milliseconds()))
		}
		h := a.w.Header()
		h.Set("Content-Type", "text/event-stream")
		h.Set("Cache-Control", "no-cache")
		h.Set("X-Accel-Buffering", "no")
		h.Set("X-Gateway-Target", t.ID())
		h.Set("X-Gateway-Attempts", strconv.Itoa(x.tried))
		a.committed = true
		g.metrics.Observe("gateway_first_token_seconds", time.Since(x.started), "route", x.route)
		for _, b := range held {
			if err := a.event(b); err != nil {
				return err
			}
		}
		held = nil
		return nil
	}

	for {
		data, err := events.Next()
		if err != nil {
			if parent.Err() == context.Canceled {
				return errCallerLeft, nil
			}
			// The answer is whole once finish_reason has arrived, whether or not
			// the server went on to send [DONE].
			if finished {
				return a.event(doneData), nil
			}
			return nil, broken(ctx, "stream_cut")
		}
		if bytes.Equal(data, doneData) {
			if !started {
				return nil, &failure{reason: "empty_stream"}
			}
			rest := join.Flush()
			if join.Lost() {
				if !again {
					return nil, errLostPlace
				}
				rest = join.Anyway()
			}
			if rest != "" {
				if err := a.event(a.textChunk(rest)); err != nil {
					return err, nil
				}
			}
			return a.event(doneData), nil
		}
		var c chunk
		if json.Unmarshal(data, &c) != nil {
			return nil, &failure{reason: "bad_chunk"}
		}
		if len(c.Error) > 0 && !bytes.Equal(c.Error, []byte("null")) {
			if finished {
				return a.event(doneData), nil
			}
			return nil, &failure{reason: "error_event"}
		}
		if !started {
			if !c.hasToken() && !c.finished() {
				if !resuming {
					held = append(held, bytes.Clone(data))
				}
				continue
			}
			if err := begin(); err != nil {
				return err, nil
			}
		}
		idle.Reset(g.cfg.Timeouts.Idle.D())

		if a.id == "" {
			a.id, a.created = c.ID, c.Created
		}
		a.tools = a.tools || c.hasTools()
		text := c.content()
		if resuming {
			text = join.Push(text)
			if c.finished() {
				text += join.Flush()
			}
			if join.Lost() {
				if !again {
					g.metrics.Inc("gateway_lost_place_total", "target", t.ID())
					return nil, errLostPlace
				}
				text = join.Anyway()
			}
			if data, err = a.rewrite(data, text); err != nil {
				return nil, &failure{reason: "bad_chunk"}
			}
			if text == "" && c.content() != "" && !c.finished() {
				continue // still comparing with what was already sent
			}
		}
		if err := a.event(data); err != nil {
			return err, nil
		}
		a.text.WriteString(text)
		x.current().Bytes += len(text)
		finished = finished || c.finished()
	}
}

func (a *answer) textChunk(text string) []byte {
	b, _ := json.Marshal(map[string]any{
		"id": a.id, "object": "chat.completion.chunk", "created": a.created,
		"choices": []any{map[string]any{"index": 0, "delta": map[string]string{"content": text}, "finish_reason": nil}},
	})
	return b
}

// rewrite makes a chunk from a second target look like part of the first
// answer: same id and timestamp, no second role, and the joined text.
func (a *answer) rewrite(data []byte, text string) ([]byte, error) {
	var m map[string]any
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	if err := dec.Decode(&m); err != nil {
		return nil, err
	}
	if a.id != "" {
		m["id"], m["created"] = a.id, a.created
	}
	if choices, ok := m["choices"].([]any); ok && len(choices) > 0 {
		if ch, ok := choices[0].(map[string]any); ok {
			if d, ok := ch["delta"].(map[string]any); ok {
				delete(d, "role")
				if _, ok := d["content"]; ok || text != "" {
					d["content"] = text
				}
			}
		}
	}
	return json.Marshal(m)
}
