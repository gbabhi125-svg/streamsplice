package sse

import (
	"errors"
	"io"
	"strings"
	"testing"
)

func TestReader(t *testing.T) {
	long := strings.Repeat("x", 40<<10)
	in := ": keep-alive\n\ndata: one\n\nevent: x\r\ndata:two\r\ndata: three\r\n\r\ndata: " + long + "\n\ndata: half"
	r := NewReader(strings.NewReader(in))
	for _, want := range []string{"one", "two\nthree", long} {
		got, err := r.Next()
		if err != nil || string(got) != want {
			t.Fatalf("got %.20q, %v, want %.20q", got, err, want)
		}
	}
	if got, err := r.Next(); err != io.EOF {
		t.Fatalf("half an event came back as %q, %v", got, err)
	}
}

func TestReaderLimitsEventSize(t *testing.T) {
	r := NewReader(strings.NewReader("data: " + strings.Repeat("x", maxEvent+10) + "\n\n"))
	if _, err := r.Next(); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("err = %v", err)
	}
}
