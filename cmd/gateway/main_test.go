package main

import (
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/gbabhi125-svg/streamsplice/internal/chaos"
)

// Stopping the program must not cut off an answer that is being written, and
// a reload must not either. This runs the real binary.
func TestReloadAndStopFinishRunningAnswers(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("needs Unix signals")
	}
	dir := t.TempDir()
	bin := filepath.Join(dir, "gateway")
	if out, err := exec.Command("go", "build", "-o", bin, ".").CombinedOutput(); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	up := httptest.NewServer(chaos.Handler(60 * time.Millisecond)) // about 5s, longer than the drain
	defer up.Close()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := l.Addr().String()
	l.Close()

	path := filepath.Join(dir, "config.json")
	write := func(route string) {
		cfg := `{"listen":"` + addr + `","providers":{"p":{"base_url":"` + up.URL + `/ok"}},"routes":{"` + route + `":[{"provider":"p","model":"m"}]}}`
		if err := os.WriteFile(path, []byte(cfg), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("old")
	cmd := exec.Command(bin, "-config", path)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer cmd.Process.Kill()

	get := func(path string) (int, string) {
		resp, err := http.Get("http://" + addr + path)
		if err != nil {
			return 0, ""
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(b)
	}
	until := func(what string, ok func() bool) {
		t.Helper()
		for end := time.Now().Add(5 * time.Second); !ok(); time.Sleep(20 * time.Millisecond) {
			if time.Now().After(end) {
				t.Fatal(what)
			}
		}
	}
	until("did not start", func() bool { c, _ := get("/readyz"); return c == 200 })

	answer := make(chan string)
	resp, err := http.Post("http://"+addr+"/v1/chat/completions", "application/json",
		strings.NewReader(`{"model":"old","stream":true,"messages":[{"role":"user","content":"hi"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		answer <- string(b)
	}()

	write("new")
	cmd.Process.Signal(syscall.SIGHUP)
	until("did not reload", func() bool { _, b := get("/v1/models"); return strings.Contains(b, `"new"`) })
	cmd.Process.Signal(syscall.SIGTERM)
	until("did not drain", func() bool { c, _ := get("/readyz"); return c == 503 })

	if a := <-answer; !strings.Contains(a, "[DONE]") {
		t.Fatal("the running answer was cut off")
	}
	if err := cmd.Wait(); err != nil {
		t.Fatal(err)
	}
}
