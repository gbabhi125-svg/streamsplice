// Package splice joins the text of a resumed answer onto the text that was
// already sent. A model asked to continue often repeats the last few words
// first, so the joiner holds back the start of the new text until it knows
// whether that start is a repeat.
package splice

import "strings"

const (
	window     = 240 // bytes of sent text to compare against
	minOverlap = 8   // shorter matches are treated as coincidence...
	minWord    = 3   // ...unless they start where a word starts
	minSpaced  = 2   // ...or include the space before a word, as in " a"
)

type Joiner struct {
	tail string
	head string
	done bool
}

func New(sent string) *Joiner {
	tail := sent
	if len(tail) > window {
		tail = tail[len(tail)-window:]
	}
	return &Joiner{tail: tail, done: tail == ""}
}

// Push takes the next piece of new text and returns what can be sent now.
func (j *Joiner) Push(s string) string {
	if j.done {
		return s
	}
	j.head += s
	if j.head == "" || j.mayGrow() {
		return ""
	}
	return j.Flush()
}

// Flush ends the comparison and returns whatever is still held back.
func (j *Joiner) Flush() string {
	if j.done {
		return ""
	}
	j.done = true
	return j.head[j.overlap():]
}

// mayGrow reports whether more text could still turn the start into a repeat,
// or into a longer one.
func (j *Joiner) mayGrow() bool {
	for p := range len(j.tail) {
		n := len(j.tail) - p
		if !j.counts(p) || !strings.HasPrefix(j.tail[p:], j.head[:min(n, len(j.head))]) {
			continue
		}
		if len(j.head) < n || len(j.head) == n && j.wholeWord(p) {
			return true
		}
	}
	return false
}

func (j *Joiner) overlap() int {
	for p := range len(j.tail) {
		n := len(j.tail) - p
		if !j.counts(p) || !strings.HasPrefix(j.head, j.tail[p:]) {
			continue
		}
		// " a" followed by "gain" is a new word, not a repeated " a".
		if j.wholeWord(p) && n < len(j.head) && isWord(j.head[n]) {
			continue
		}
		return n
	}
	return 0
}

// counts reports whether a repeat starting at tail[p] is long enough to be
// believed. A sentence that really does say the same word twice in a row at
// the join ("had had") loses one of them.
func (j *Joiner) counts(p int) bool {
	n := len(j.tail) - p
	switch {
	case n >= minOverlap:
		return true
	case isSpace(j.tail[p]):
		return n >= minSpaced
	case p == 0 || isSpace(j.tail[p-1]):
		return n >= minWord
	}
	return false
}

// wholeWord reports whether a repeat from tail[p] must stop where a word stops.
// That goes for short ones that start with a space. Without the space, the
// model is restarting a word that was cut in half ("bro" then "brown").
func (j *Joiner) wholeWord(p int) bool {
	return len(j.tail)-p < minOverlap && isSpace(j.tail[p])
}

func isSpace(b byte) bool { return b == ' ' || b == '\n' || b == '\t' }

func isWord(b byte) bool {
	return b >= 0x80 || b == '_' || '0' <= b && b <= '9' || 'a' <= b|0x20 && b|0x20 <= 'z'
}
