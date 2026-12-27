// Command chaos runs the fake provider on its own. See internal/chaos for the
// failures it can play.
package main

import (
	"flag"
	"log"
	"net/http"
	"time"

	"github.com/gbabhi125-svg/streamsplice/internal/chaos"
)

func main() {
	addr := flag.String("listen", "127.0.0.1:9000", "address to listen on")
	delay := flag.Duration("delay", 40*time.Millisecond, "wait between tokens")
	flag.Parse()
	log.Printf("fake provider on http://%s", *addr)
	srv := &http.Server{Addr: *addr, Handler: chaos.Handler(*delay), ReadHeaderTimeout: 10 * time.Second}
	log.Fatal(srv.ListenAndServe())
}
