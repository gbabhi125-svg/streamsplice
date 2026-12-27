// Package sse reads the data payloads of a server-sent event stream.
package sse

import (
	"bufio"
	"bytes"
	"errors"
	"io"
)

const maxEvent = 1 << 20

var ErrTooLarge = errors.New("sse: event larger than 1 MiB")

type Reader struct{ br *bufio.Reader }

func NewReader(r io.Reader) *Reader {
	return &Reader{br: bufio.NewReaderSize(r, 16<<10)}
}

// Next returns the data of the next event. Comments and other fields are
// skipped. An event cut off before its closing blank line is dropped and
// reported as io.EOF, because half an event is not safe to forward.
func (r *Reader) Next() ([]byte, error) {
	var data []byte
	seen := false
	for {
		line, err := r.line()
		if err != nil {
			return nil, err
		}
		if len(line) == 0 {
			if seen {
				return data, nil
			}
			continue
		}
		v, ok := bytes.CutPrefix(line, []byte("data:"))
		if !ok {
			continue
		}
		v = bytes.TrimPrefix(v, []byte(" "))
		if seen {
			data = append(data, '\n')
		}
		data = append(data, v...)
		seen = true
		if len(data) > maxEvent {
			return nil, ErrTooLarge
		}
	}
}

func (r *Reader) line() ([]byte, error) {
	var full []byte
	for {
		part, err := r.br.ReadSlice('\n')
		if err == nil && full == nil {
			return bytes.TrimRight(part, "\r\n"), nil
		}
		full = append(full, part...)
		if len(full) > maxEvent {
			return nil, ErrTooLarge
		}
		switch {
		case err == nil:
			return bytes.TrimRight(full, "\r\n"), nil
		case errors.Is(err, bufio.ErrBufferFull):
			continue
		default:
			return nil, err
		}
	}
}
