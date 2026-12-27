// Command server is the live page: the real gateway in front of three fake
// providers that visitors can kill while they are answering.
package main

import (
	"embed"
	"encoding/json"
	"io/fs"
	"log"
	"log/slog"
	"net"
	"net/http"
	"os"
	"time"

	"github.com/gbabhi125-svg/streamsplice/internal/chaos"
	"github.com/gbabhi125-svg/streamsplice/internal/config"
	"github.com/gbabhi125-svg/streamsplice/internal/gateway"
)

//go:embed static
var static embed.FS

func main() {
	h, err := handler(75 * time.Millisecond)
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

func handler(delay time.Duration) (http.Handler, error) {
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
	go (&http.Server{Handler: up, ReadHeaderTimeout: 10 * time.Second}).Serve(l)
	base := "http://" + l.Addr().String()

	cfg := &config.Config{
		TrustProxy: os.Getenv("VERCEL") != "", // Vercel sets X-Forwarded-For itself
		RateLimit:  config.RateLimit{PerMinute: 60, Burst: 20},
		// Visitors share this server. With the usual threshold, one of them
		// killing a provider would take it away from the others.
		Breaker: config.Breaker{Failures: 1 << 30},
		Providers: map[string]config.Provider{
			"a":       {BaseURL: base + "/live/a"},
			"b":       {BaseURL: base + "/live/b"},
			"c":       {BaseURL: base + "/live/c"},
			"cuts":    {BaseURL: base + "/cut/30"},
			"healthy": {BaseURL: base + "/ok"},
		},
		Routes: map[string][]config.Target{
			"live": {{Provider: "a", Model: "live"}, {Provider: "b", Model: "live"}, {Provider: "c", Model: "live"}},
			"cut":  {{Provider: "cuts", Model: "m"}, {Provider: "healthy", Model: "m"}},
		},
	}
	cfg.ApplyDefaults()
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	gw := gateway.New(cfg, slog.New(slog.NewJSONHandler(os.Stdout, nil))).Handler()

	files, err := fs.Sub(static, "static")
	if err != nil {
		return nil, err
	}
	mux := http.NewServeMux()
	mux.Handle("/v1/", gw)
	mux.Handle("GET /healthz", gw)
	mux.Handle("POST /direct/", http.StripPrefix("/direct", live))
	mux.HandleFunc("POST /kill", kill(live))
	mux.Handle("/", http.FileServerFS(files))
	return headers(mux), nil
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
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		json.NewEncoder(w).Encode(map[string]bool{"landed": live.Kill(k.Run, k.Provider)})
	}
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
