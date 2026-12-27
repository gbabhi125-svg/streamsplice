package gateway

import (
	"encoding/json"
	"errors"
)

// continuePrompt asks the next model to pick up a half-finished answer.
const continuePrompt = "Your previous reply was cut off by a network error. " +
	"Continue it from the exact character where it stopped. Output only the remaining text. " +
	"Do not repeat or summarise what is already written, and do not mention the interruption."

// chatRequest keeps every field the caller sent and only decodes the few the
// gateway needs, so new API parameters pass through untouched.
type chatRequest struct {
	fields   map[string]json.RawMessage
	model    string
	stream   bool
	messages []json.RawMessage
	// joinable is false when half an answer cannot be continued as plain text:
	// JSON output, or several choices at once.
	joinable bool
}

func parseRequest(body []byte) (*chatRequest, error) {
	r := &chatRequest{joinable: true}
	if err := json.Unmarshal(body, &r.fields); err != nil || r.fields == nil {
		return nil, errors.New("body must be a JSON object")
	}
	var known struct {
		Model          string            `json:"model"`
		Stream         bool              `json:"stream"`
		Messages       []json.RawMessage `json:"messages"`
		N              *int              `json:"n"`
		ResponseFormat *struct {
			Type string `json:"type"`
		} `json:"response_format"`
	}
	if err := json.Unmarshal(body, &known); err != nil {
		return nil, err
	}
	if known.Model == "" {
		return nil, errors.New("model is required")
	}
	if len(known.Messages) == 0 {
		return nil, errors.New("messages must not be empty")
	}
	r.model, r.stream, r.messages = known.Model, known.Stream, known.Messages
	if known.N != nil && *known.N > 1 {
		r.joinable = false
	}
	if f := known.ResponseFormat; f != nil && f.Type != "" && f.Type != "text" {
		r.joinable = false
	}
	return r, nil
}

// bodyFor builds the request for one target. When part of the answer has
// already been sent, it is added as an assistant turn to be continued.
func (r *chatRequest) bodyFor(model, sent string) ([]byte, error) {
	out := make(map[string]any, len(r.fields))
	for k, v := range r.fields {
		out[k] = v
	}
	out["model"] = model
	if sent != "" {
		msgs := make([]any, 0, len(r.messages)+2)
		for _, m := range r.messages {
			msgs = append(msgs, m)
		}
		out["messages"] = append(msgs,
			map[string]string{"role": "assistant", "content": sent},
			map[string]string{"role": "user", "content": continuePrompt},
		)
	}
	return json.Marshal(out)
}
