// Command demo starts a gateway and a fake provider in one process, breaks the
// provider on purpose and shows what the caller sees. It needs no API keys.
package main

import (
	"bufio"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/gbabhi125-svg/streamsplice/internal/chaos"
	"github.com/gbabhi125-svg/streamsplice/internal/config"
	"github.com/gbabhi125-svg/streamsplice/internal/gateway"
)

func main() {
	n := flag.Int("n", 1000, "answers in the failure trial")
	flag.Parse()

	slow, fast := serve(chaos.Handler(35*time.Millisecond)), serve(chaos.Handler(0))
	cfg := &config.Config{
		RateLimit: config.RateLimit{PerMinute: 1e9, Burst: 1e6},
		// High enough to stay closed, so every trial answer meets the broken targets.
		Breaker: config.Breaker{Failures: 1 << 30},
		Providers: map[string]config.Provider{
			"down":    {BaseURL: slow + "/down"},
			"cuts":    {BaseURL: slow + "/cut/38"},
			"healthy": {BaseURL: slow + "/ok"},
			"flaky-a": {BaseURL: fast + "/flaky/a"},
			"flaky-b": {BaseURL: fast + "/flaky/b"},
			"fast":    {BaseURL: fast + "/ok"},
		},
		Routes: map[string][]config.Target{
			"outage": {{Provider: "down", Model: "m"}, {Provider: "healthy", Model: "m"}},
			"cut":    {{Provider: "cuts", Model: "m"}, {Provider: "healthy", Model: "m"}},
			"trial":  {{Provider: "flaky-a", Model: "m"}, {Provider: "flaky-b", Model: "m"}, {Provider: "fast", Model: "m"}},
			"clean":  {{Provider: "fast", Model: "m"}},
		},
	}
	cfg.ApplyDefaults()
	if err := cfg.Validate(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	gw := gateway.New(cfg, slog.New(slog.NewTextHandler(io.Discard, nil)))
	base := serve(gw.Handler()) + "/v1"

	fmt.Println("1. The first provider is down. The caller never finds out.")
	show(base, "outage")
	fmt.Println("\n2. The first provider dies after 38 words. The answer carries on.")
	show(base, "cut")
	trial(gw, base, *n)
	overhead(base, fast+"/ok", 3000)
}

func serve(h http.Handler) string {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	srv := &http.Server{Handler: h, ErrorLog: slog.NewLogLogger(slog.NewTextHandler(io.Discard, nil), slog.LevelError)}
	go srv.Serve(l)
	return "http://" + l.Addr().String()
}

var client = &http.Client{Transport: &http.Transport{MaxIdleConnsPerHost: 64}}

// ask streams one answer. Every piece of text goes to onText, every SSE
// comment to onNote.
func ask(base, route, prompt string, onText, onNote func(string)) (whole bool, err error) {
	body, _ := json.Marshal(map[string]any{"model": route, "stream": true,
		"messages": []map[string]string{{"role": "user", "content": prompt}}})
	resp, err := client.Post(base+"/chat/completions", "application/json", strings.NewReader(string(body)))
	if err != nil {
		return false, err
	}
	defer resp.Body.Close()
	sc := bufio.NewScanner(resp.Body)
	for sc.Scan() {
		line := sc.Text()
		if note, ok := strings.CutPrefix(line, ": "); ok {
			onNote(note)
		}
		data, ok := strings.CutPrefix(line, "data: ")
		if !ok {
			continue
		}
		if data == "[DONE]" {
			whole = true
			continue
		}
		var c struct {
			Choices []struct{ Delta struct{ Content string } }
		}
		if json.Unmarshal([]byte(data), &c) == nil && len(c.Choices) > 0 {
			onText(c.Choices[0].Delta.Content)
		}
	}
	return whole, sc.Err()
}

func show(base, route string) {
	fmt.Print("\n   ")
	col := 0
	print := func(s string) {
		if col+len(s) > 76 && strings.HasPrefix(s, " ") {
			fmt.Print("\n   ")
			s, col = s[1:], 0
		}
		fmt.Print(s)
		col += len(s)
	}
	whole, err := ask(base, route, "How does TCP backpressure work?", print, func(note string) {
		fmt.Printf("\n\n   >> %s\n\n   ", note)
		col = 0
	})
	fmt.Printf("\n\n   complete: %v", whole)
	if err != nil {
		fmt.Printf(" (%v)", err)
	}
	fmt.Println()
}

func trial(gw *gateway.Gateway, base string, n int) {
	fmt.Printf("\n3. %d answers, 32 at a time. The first two providers mostly break at random points.\n\n", n)
	var mu sync.Mutex
	var wg sync.WaitGroup
	exact, whole, splices := 0, 0, 0
	slots := make(chan struct{}, 32)
	for i := range n {
		wg.Add(1)
		slots <- struct{}{}
		go func() {
			defer wg.Done()
			defer func() { <-slots }()
			prompt := fmt.Sprintf("trial %d", i)
			var text strings.Builder
			joined := 0
			done, err := ask(base, "trial", prompt,
				func(s string) { text.WriteString(s) }, func(string) { joined++ })
			mu.Lock()
			defer mu.Unlock()
			splices += joined
			if done && err == nil {
				whole++
				if text.String() == chaos.Answer(prompt) {
					exact++
				}
			}
		}()
	}
	wg.Wait()
	unbroken := gw.Metrics().Get("gateway_attempts_total", "target", "flaky-a/m", "result", "ok")
	fmt.Printf("   finished by the first provider alone    %5d\n", unbroken)
	fmt.Printf("   finished through the gateway            %5d\n", whole)
	fmt.Printf("   identical to the unbroken text          %5d\n", exact)
	fmt.Printf("   streams joined part way                 %5d\n", splices)
}

func overhead(gateway, direct string, n int) {
	fmt.Printf("\n4. Time to first token, %d requests one after another, this machine.\n\n", n)
	measure := func(base, route string) []time.Duration {
		out := make([]time.Duration, n)
		for i := range out {
			start := time.Now()
			var first time.Duration
			ask(base, route, "trial", func(s string) {
				if first == 0 && s != "" {
					first = time.Since(start)
				}
			}, func(string) {})
			out[i] = first
		}
		slices.Sort(out)
		return out
	}
	measure(direct, "m") // warm up
	d, g := measure(direct, "m"), measure(gateway, "clean")
	fmt.Printf("   %-10s %10s %10s %10s\n", "", "direct", "gateway", "added")
	for _, p := range []struct {
		name string
		at   int
	}{{"p50", n / 2}, {"p95", n * 95 / 100}, {"p99", n * 99 / 100}} {
		fmt.Printf("   %-10s %10s %10s %10s\n", p.name, us(d[p.at]), us(g[p.at]), us(g[p.at]-d[p.at]))
	}
}

func us(d time.Duration) string { return fmt.Sprintf("%.2f ms", float64(d.Microseconds())/1000) }
