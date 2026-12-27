// Command gateway runs the proxy.
package main

import (
	"context"
	"errors"
	"flag"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/gbabhi125-svg/streamsplice/internal/config"
	"github.com/gbabhi125-svg/streamsplice/internal/gateway"
)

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

	srv := &http.Server{
		Addr:              cfg.Listen,
		Handler:           gw.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       2 * time.Minute,
		// No ReadTimeout or WriteTimeout: both would end long answers early.
		// The handler sets a deadline on the body and on every write instead.
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		<-ctx.Done()
		grace, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()
		srv.Shutdown(grace)
	}()

	log.Info("listening", "addr", cfg.Listen, "routes", len(cfg.Routes))
	if err := srv.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		log.Error("server", "err", err)
		os.Exit(1)
	}
	<-ctx.Done()
}
