// Command gateway runs the proxy. Send it SIGHUP to reload the config file
// without dropping a request.
package main

import (
	"context"
	"errors"
	"flag"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/gbabhi125-svg/streamsplice/internal/config"
	"github.com/gbabhi125-svg/streamsplice/internal/gateway"
)

// drainDelay gives load balancers time to notice that /readyz has failed before
// the port closes.
const drainDelay = 3 * time.Second

// swappable serves whichever gateway was set last. Requests that are already
// running finish on the one they started with.
type swappable struct {
	gw atomic.Pointer[gateway.Gateway]
	h  atomic.Pointer[http.Handler]
}

func (s *swappable) set(gw *gateway.Gateway) {
	h := gw.Handler()
	s.gw.Store(gw)
	s.h.Store(&h)
}

func (s *swappable) gateway() *gateway.Gateway { return s.gw.Load() }

func (s *swappable) ServeHTTP(w http.ResponseWriter, r *http.Request) { (*s.h.Load()).ServeHTTP(w, r) }

func main() {
	path := flag.String("config", "config.json", "path to the config file")
	flag.Parse()
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))

	cfg, err := config.Load(*path)
	if err != nil {
		log.Error("config", "err", err)
		os.Exit(1)
	}
	gw := gateway.New(cfg, log)
	if gw.Open() {
		log.Warn("no gateway keys set: anyone who can reach this address can use your provider keys")
	}

	current := &swappable{}
	current.set(gw)
	reload := make(chan os.Signal, 1)
	signal.Notify(reload, syscall.SIGHUP)
	go func() {
		for range reload {
			cfg, err := config.Load(*path)
			if err != nil {
				log.Error("reload refused, still using the old config", "err", err)
				continue
			}
			next := gateway.New(cfg, log)
			next.KeepStateFrom(current.gateway())
			current.set(next)
			log.Info("config reloaded", "routes", len(cfg.Routes))
		}
	}()

	srv := &http.Server{
		Addr:              cfg.Listen,
		Handler:           current,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       2 * time.Minute,
		// No ReadTimeout or WriteTimeout: both would end long answers early.
		// The handler sets a deadline on the body and on every write instead.
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		<-ctx.Done()
		log.Info("draining")
		current.gateway().Drain()
		time.Sleep(drainDelay)
		grace, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()
		if err := srv.Shutdown(grace); err != nil {
			log.Warn("some answers were still running", "err", err)
		}
	}()

	log.Info("listening", "addr", cfg.Listen, "routes", len(cfg.Routes))
	if err := srv.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		log.Error("server", "err", err)
		os.Exit(1)
	}
	// ListenAndServe returns as soon as shutdown begins. Leaving now would cut
	// off the answers that are still running.
	<-stopped
}
