# StreamSplice

An OpenAI-compatible gateway in Go that finishes an answer when the model provider dies half way through it.

Simple failover happens before the first token: the request fails, so you send it somewhere else. The harder case is a stream that breaks after 200 words. The reader already has half an answer, and a retry would start again from the top. StreamSplice hands the half-finished text to the next provider, asks it to carry on, removes any words it repeats, and keeps the same stream open.

**Live: https://streamsplice.vercel.app** Ask real models a question, pull the plug of the one that is writing, and watch the next one finish its sentence.

[![The live page, a yellow switchboard desk: the first cord was pulled out, the second is in the jack, and 200 lamps show which model wrote each word](cmd/server/static/share.png)](https://streamsplice.vercel.app)

## See it break and recover

No API keys needed. Works on Windows, macOS and Linux with Go 1.26 or newer.

```
go run ./cmd/demo
```

This starts the gateway and a fake provider that fails on purpose, then shows an outage, a mid-answer cut, 1,000 answers under random failures, and the latency the gateway adds.

To run the live page on your own machine, use `go run ./cmd/server` and open http://localhost:3000. You can unplug three providers while they write. The 3D switchboard is in `cmd/server/board`, and `npm install && npm run build` there rebuilds it. The Go build does not need Node.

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

These numbers test the gateway, not the models. The fake provider knows the exact text it was going to say. A real second model finishes the thought in its own words, and a small one can make a clumsy join.

A join between real models, from the live page. GPT-OSS 120B on Groq was killed at the bar, and Gemini Flash-Lite carried on:

> The cat first rotates its head to face **|** the ground. Next, it twists its flexible spine and aligns its front paws, then arches its back to protect its internal organs

## Use it with real providers

Copy `config.example.json` to `config.json`, then set your keys.

PowerShell:

```powershell
$env:GROQ_API_KEY="..."; $env:GEMINI_API_KEY="..."; $env:GATEWAY_KEYS="pick-a-long-random-string"; $env:ADMIN_KEY="another-one"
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
3. **At the join** the next provider is told the last six words and asked to begin with them. That shows exactly where the two texts meet, even inside a word. The gateway holds the new text back, finds those words, and removes them, also when the model says something else first or starts the whole answer again. If the model goes back to an earlier sentence, it is asked once more before the caller sees anything.
4. **Circuit breakers** stop calls to a provider after 3 failures in a row and let one test request through after 20 seconds. A 429 with `Retry-After` closes that provider for as long as it asked.
5. **An answer that cannot be finished is never marked as finished.** The caller gets an error event and no `[DONE]`.

A caller's own mistakes, a caller's bad key and a caller hanging up do not count against a provider.

## How good are the joins?

On 28 December 2026, 97 real answers were cut at random places and finished by another model (GPT-OSS 120B, Gemini Flash-Lite and GPT-OSS 20B, in turn). Every join was checked, one by one:

| | |
| --- | --- |
| Repeats itself, breaks a word or starts again | 0 of 97 |
| Correct but clumsy, such as a comma where a new sentence should start | 2 of 97 |
| Median takeover time | 0.36 s |

The first version got 10 of 34 wrong. Two changes fixed that: the next model is told the exact words where it must begin, instead of being asked to repeat "the last five words", and a model that goes back to an earlier sentence is asked again before the caller sees anything.

To run the test yourself, open [the join test](https://streamsplice.vercel.app/jointest.html?n=5), or `/jointest.html` on your own copy with `GROQ_API_KEY` and `GEMINI_API_KEY` set.

## Running it

- **Reload:** send `SIGHUP` after editing the config, for example to swap a retired model. Running answers finish on the old config, open circuits are remembered, and a broken file is refused.
- **Shutdown:** on `SIGTERM`, `/readyz` fails first so that load balancers look elsewhere. Running answers then get 25 seconds to finish.
- **Overload:** past `max_in_flight`, new requests get a 503 with `Retry-After` straight away.
- **Traces:** add the header `X-Gateway-Trace: 1` to a streaming request, and the stream ends with a comment that lists every attempt, its timing and how it ended. The same list is in the JSON log line for every request. Prompts, answers and keys are never logged.
- **Metrics:** requests, attempts and joins by result, time to first token, and `gateway_takeover_seconds`, the silence between a cut and the next model's first token.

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
| `GET /readyz` | 200 when it can take requests, 503 while draining or when every circuit is open |
| `GET /healthz` | 200 while the process runs, with the state of each circuit for the admin key |
| `GET /metrics` | Prometheus format, needs the admin key |

The admin key comes from the variable named in `admin_key_env`. If that setting is left out, `/metrics` and the circuit details are open to anyone.

## Tests

```
go test ./...
```

The tests cover each failure above, the join at every possible token size, and 400 broken streams at once. One test runs the real program and checks that a reload and a shutdown let a running answer finish. CI runs them with the race detector, scans for known vulnerabilities, and breaks a provider inside the Docker containers.
