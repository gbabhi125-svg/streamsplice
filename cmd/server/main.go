// Command server is the live page: the real gateway in front of three
// providers that visitors can kill while they are answering. The providers are
// simulated, and with GROQ_API_KEY and GEMINI_API_KEY set, also real.
package main

import (
	"bytes"
	"embed"
	"encoding/json"
	"html"
	"io"
	"io/fs"
	"log"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gbabhi125-svg/streamsplice/internal/chaos"
	"github.com/gbabhi125-svg/streamsplice/internal/config"
	"github.com/gbabhi125-svg/streamsplice/internal/gateway"
	"github.com/gbabhi125-svg/streamsplice/internal/ratelimit"
)

//go:embed static
var static embed.FS

func main() {
	h, err := handler(75*time.Millisecond, realProviders())
	if err != nil {
		log.Fatal(err)
	}
	port := os.Getenv("PORT")
	if port == "" {
		port = "3000"
	}
	log.Printf("live page on http://localhost:%s", port)
	srv := &http.Server{Addr: ":" + port, Handler: h, ReadHeaderTimeout: 10 * time.Second}
	log.Fatal(srv.ListenAndServe())
}

// realProviders returns the models behind lines A, B and C, or nothing if a key
// is missing. A and B belong to different companies, so that losing one of them
// is a real outage.
func realProviders() []chaos.Real {
	groq, gemini := os.Getenv("GROQ_API_KEY"), os.Getenv("GEMINI_API_KEY")
	if groq == "" || gemini == "" {
		return nil
	}
	const groqURL = "https://api.groq.com/openai/v1"
	const geminiURL = "https://generativelanguage.googleapis.com/v1beta/openai"
	return []chaos.Real{
		{Name: "GPT-OSS 120B", URL: groqURL, Model: "openai/gpt-oss-120b", Effort: "low", Key: groq},
		{Name: "Gemini Flash-Lite", URL: geminiURL, Model: "gemini-3.5-flash-lite", Effort: "minimal", Key: gemini},
		{Name: "GPT-OSS 20B", URL: groqURL, Model: "openai/gpt-oss-20b", Effort: "low", Key: groq},
	}
}

func handler(delay time.Duration, real []chaos.Real) (http.Handler, error) {
	live := chaos.NewLive(delay)

	// The gateway reaches the providers over a real connection, so killing one
	// drops a real socket.
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	up := http.NewServeMux()
	up.Handle("/live/", http.StripPrefix("/live", live))
	up.Handle("/", chaos.Handler(delay))
	up.Handle("/fast/", http.StripPrefix("/fast", chaos.Handler(0)))
	for i, r := range real {
		line := string(rune('a' + i))
		up.Handle("/real/"+line+"/", live.Relay(line, r))
	}
	go (&http.Server{Handler: up, ReadHeaderTimeout: 10 * time.Second}).Serve(l)
	base := "http://" + l.Addr().String()

	gw, err := newGateway(config.RateLimit{PerMinute: 60, Burst: 20},
		map[string]config.Provider{
			"a":       {BaseURL: base + "/live/a"},
			"b":       {BaseURL: base + "/live/b"},
			"c":       {BaseURL: base + "/live/c"},
			"cuts":    {BaseURL: base + "/cut/30"},
			"healthy": {BaseURL: base + "/ok"},
		},
		map[string][]config.Target{
			"live": {{Provider: "a", Model: "live"}, {Provider: "b", Model: "live"}, {Provider: "c", Model: "live"}},
			"cut":  {{Provider: "cuts", Model: "m"}, {Provider: "healthy", Model: "m"}},
		})
	if err != nil {
		return nil, err
	}

	files, err := fs.Sub(static, "static")
	if err != nil {
		return nil, err
	}
	mux := http.NewServeMux()
	mux.Handle("/v1/", gw)
	mux.Handle("GET /healthz", gw)
	mux.HandleFunc("POST /kill", kill(live))
	mux.Handle("/", cached(http.FileServerFS(files)))
	page, err := pageFor(files, real)
	if err != nil {
		return nil, err
	}
	mux.Handle("GET /{$}", cached(page))
	run, err := stress(base + "/fast")
	if err != nil {
		return nil, err
	}
	mux.HandleFunc("POST /stress", run)

	if len(real) > 0 {
		// Real answers use up a quota, so each visitor gets 5 and then 2 a minute.
		realGW, err := newGateway(config.RateLimit{PerMinute: 2, Burst: 5},
			map[string]config.Provider{
				"a": {BaseURL: base + "/real/a"},
				"b": {BaseURL: base + "/real/b"},
				"c": {BaseURL: base + "/real/c"},
			},
			map[string][]config.Target{
				"real": {{Provider: "a", Model: "real"}, {Provider: "b", Model: "real"}, {Provider: "c", Model: "real"}},
			})
		if err != nil {
			return nil, err
		}
		mux.HandleFunc("POST /ask", ask(realGW))
	}
	return headers(mux), nil
}

// pageFor writes the names of the real models into the page. If the page had to
// ask for them, its layout would jump when the answer came.
func pageFor(files fs.FS, real []chaos.Real) (http.HandlerFunc, error) {
	page, err := fs.ReadFile(files, "index.html")
	if err != nil {
		return nil, err
	}
	names := make([]string, len(real))
	for i, r := range real {
		names[i] = r.Name
	}
	page = bytes.Replace(page, []byte(`data-models=""`),
		[]byte(`data-models="`+html.EscapeString(strings.Join(names, "|"))+`"`), 1)
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Write(page)
	}, nil
}

func newGateway(limit config.RateLimit, providers map[string]config.Provider, routes map[string][]config.Target) (http.Handler, error) {
	cfg := &config.Config{
		TrustProxy: os.Getenv("VERCEL") != "", // Vercel sets X-Forwarded-For itself
		RateLimit:  limit,
		// Visitors share this server. With the usual threshold, one of them
		// killing a provider would take it away from the others.
		Breaker:   config.Breaker{Failures: 1 << 30},
		Providers: providers,
		Routes:    routes,
	}
	cfg.ApplyDefaults()
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	return gateway.New(cfg, slog.New(slog.NewJSONHandler(os.Stdout, nil))).Handler(), nil
}

const (
	maxQuestion = 300 // characters
	perMinute   = 20  // real answers a minute, all visitors together
)

// ask lets a visitor put one question to the real models. The server writes the
// rest of the request, so this cannot be used as a free general-purpose API.
func ask(gw http.Handler) http.HandlerFunc {
	all := ratelimit.New(perMinute, perMinute)
	return func(w http.ResponseWriter, r *http.Request) {
		var q struct{ Run, Question string }
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&q) != nil ||
			strings.TrimSpace(q.Question) == "" || utf8.RuneCountInString(q.Question) > maxQuestion {
			http.Error(w, "send one question of up to 300 characters", http.StatusBadRequest)
			return
		}
		if ok, _ := all.Allow(""); !ok {
			http.Error(w, "too many questions right now", http.StatusTooManyRequests)
			return
		}
		body, _ := json.Marshal(map[string]any{
			"model": "real", "stream": true,
			"messages": []map[string]string{{"role": "user", "content": strings.TrimSpace(q.Question)}},
		})
		in := r.Clone(r.Context())
		in.URL.Path = "/v1/chat/completions"
		in.Body = io.NopCloser(bytes.NewReader(body))
		in.ContentLength = int64(len(body))
		in.Header.Set("X-Gateway-Trace", "1")
		for _, line := range []string{"A", "B", "C"} {
			in.Header.Set("X-Provider-Key-"+line, q.Run)
		}
		gw.ServeHTTP(w, in)
	}
}

// kill answers {"landed": false} when another copy of the server is handling
// the run, so the page knows to try again.
func kill(live *chaos.Live) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var k struct{ Run, Provider string }
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<10)).Decode(&k) != nil || len(k.Provider) != 1 {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		writeJSON(w, map[string]bool{"landed": live.Kill(k.Run, k.Provider)})
	}
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	json.NewEncoder(w).Encode(v)
}

// cached lets the CDN keep the page's files, so that they do not each wake the
// server. Vercel empties its cache on every deploy, and browsers always ask.
func cached(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/fonts/") {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		} else {
			w.Header().Set("Cache-Control", "public, max-age=0, s-maxage=86400, must-revalidate")
		}
		next.ServeHTTP(w, r)
	})
}

func headers(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "strict-origin-when-cross-origin")
		next.ServeHTTP(w, r)
	})
}
