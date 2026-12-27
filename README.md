# StreamSplice

An OpenAI-compatible gateway in Go that finishes an answer when the model provider dies half way through it.

Simple failover happens before the first token: the request fails, so you send it somewhere else. The harder case is a stream that breaks after 200 words. The reader already has half an answer, and a retry would start again from the top. StreamSplice hands the half-finished text to the next provider, asks it to carry on, removes any words it repeats, and keeps the same stream open.

**Live: https://streamsplice.vercel.app** Start an answer, kill the provider while it writes, and watch the next one finish it.

## See it break and recover

No API keys needed. Works on Windows, macOS and Linux with Go 1.24 or newer.

```
go run ./cmd/demo
```

This starts the gateway and a fake provider that fails on purpose, then shows an outage, a mid-answer cut, 1,000 answers under random failures, and the latency the gateway adds.

To run the live page on your own machine, use `go run ./cmd/server` and open http://localhost:3000. You can kill three providers while they write.

With `GROQ_API_KEY` and `GEMINI_API_KEY` set, the page also offers real models and takes your own question. Real answers are limited to 5 in a row and then 2 a minute for each visitor, and the server writes everything in the request except the question, so the page cannot be used as a free API.

## Results

Measured with `go run ./cmd/demo -n 5000` on a 2-core Linux machine, against the fake provider.

| 5,000 answers, first two providers mostly broken | |
|---|---|
| Finished by the first provider alone | 771 |
| Finished through the gateway | 5,000 |
| Identical to the unbroken text, byte for byte | 4,997 |
| Streams joined part way | 6,687 |

The other 3 broke at a point where the text really did repeat itself ("the packet the packet"), and lost one copy.

| Time to first token | Direct | Gateway | Added |
|---|---|---|---|
| p50 | 0.23 ms | 0.48 ms | 0.25 ms |
| p99 | 0.68 ms | 1.34 ms | 0.66 ms |

These numbers test the gateway, not the models. The fake provider knows the exact text it was going to say. A real second model will finish the thought in its own words.

## Use it with real providers

Copy `config.example.json` to `config.json`, then set your keys.

PowerShell:

```powershell
$env:GROQ_API_KEY="..."; $env:GEMINI_API_KEY="..."; $env:GATEWAY_KEYS="pick-a-long-random-string"
go run ./cmd/gateway
```

Any OpenAI client works by changing the base URL:

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8080/v1", api_key="pick-a-long-random-string")
for chunk in client.chat.completions.create(
    model="chat",  # a route name from config.json
    messages=[{"role": "user", "content": "Explain TCP backpressure"}],
    stream=True,
):
    if chunk.choices:
        print(chunk.choices[0].delta.content or "", end="")
```

Callers can send their own key for a provider in `X-Provider-Key-Groq` or `X-Provider-Key-Gemini`. It is used for that request and never stored or logged.

## How it works

```
caller -> key check -> rate limit -> route -> circuit breaker -> provider A
                                                             \-> provider B (rest of the answer)
```

1. **Before the first token** nothing is sent to the caller, so a failed provider can be swapped without a trace. HTTP errors, timeouts, dropped connections and error events all count. So does a 400 saying the model has been retired.
2. **After the first token** the text sent so far goes to the next provider as an assistant turn, with an instruction to continue it. The caller sees one stream with one id. A comment line in the stream marks the join.
3. **At the join** the next provider is asked to repeat the last five words first. That shows exactly where the two texts meet, even inside a word. The gateway holds those words back, checks them against what was sent, and removes them. If the model starts the whole answer again, that is removed too.
4. **Circuit breakers** stop calls to a provider after 3 failures in a row and let one test request through after 20 seconds. A 429 with `Retry-After` closes that provider for as long as it asked.
5. **An answer that cannot be finished is never marked as finished.** The caller gets an error event and no `[DONE]`.

A caller's own mistakes, a caller's bad key and a caller hanging up do not count against a provider.

## Limits

- Tool calls, JSON output and `n > 1` are not joined, because half a JSON object continued by another model is not safe to trust. They end with an error event.
- `usage` in a joined stream covers only the last provider. `max_tokens` is reduced at the join by an estimate of what was already spent, at 4 bytes a token.
- If the next model ignores the request to repeat the last words, the gateway has to guess whether a space belongs at the join. It gets this wrong when the stream broke inside a word.
- Circuits and rate limits live in memory, so each copy of the gateway has its own.

## Endpoints

| | |
|---|---|
| `POST /v1/chat/completions` | streaming and non-streaming |
| `GET /v1/models` | the route names |
| `GET /healthz` | state of each circuit |
| `GET /metrics` | Prometheus format |

`/healthz` and `/metrics` need no key. Keep them private if you put this on the internet.

## Tests

```
go test ./...
```

The tests cover each failure above, the join at every possible token size, and 400 broken streams at once. CI runs them with the race detector.
