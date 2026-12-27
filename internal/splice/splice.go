// Package splice joins the text of a resumed answer onto the text that was
// already sent. A model asked to continue repeats the last few words first,
// and sometimes the whole answer, so the joiner holds back the start of the
// new text until it knows how much of it is a repeat.
package splice

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	window     = 240 // how far back a repeat may start, in bytes
	minOverlap = 8   // shorter matches are treated as coincidence...
	minWord    = 3   // ...unless they start where a word starts
	minSpaced  = 2   // ...or include the space before a word, as in " a"
)

type Joiner struct {
	sent   string
	starts []int // places in sent where a repeat may start, earliest first
	head   string
	done   bool
}

func New(sent string) *Joiner {
	j := &Joiner{sent: sent, done: sent == ""}
	from := max(0, len(sent)-window)
	if from > 0 {
		j.starts = append(j.starts, 0) // the model may start all over again
	}
	for p := from; p < len(sent); p++ {
		if j.counts(p) {
			j.starts = append(j.starts, p)
		}
	}
	return j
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
	if n := j.overlap(); n > 0 {
		return j.head[n:]
	}
	if needsSpace(j.sent, j.head) {
		return " " + j.head
	}
	return j.head
}

// mayGrow reports whether more text could still turn the start into a repeat,
// or into a longer one.
func (j *Joiner) mayGrow() bool {
	for _, p := range j.starts {
		tail := j.sent[p:]
		if len(j.head) < len(tail) && strings.HasPrefix(tail, j.head) ||
			j.head == tail && j.wholeWord(p) {
			return true
		}
	}
	return false
}

func (j *Joiner) overlap() int {
	for _, p := range j.starts {
		n := len(j.sent) - p
		if !strings.HasPrefix(j.head, j.sent[p:]) {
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

// counts reports whether a repeat starting at sent[p] is long enough to be
// believed. A sentence that really does say the same word twice in a row at
// the join ("had had") loses one of them.
func (j *Joiner) counts(p int) bool {
	n := len(j.sent) - p
	switch {
	case n >= minOverlap || p == 0:
		return true
	case isSpace(j.sent[p]):
		return n >= minSpaced
	case isSpace(j.sent[p-1]):
		return n >= minWord
	}
	return false
}

// wholeWord reports whether a repeat from sent[p] must stop where a word stops.
// That goes for short ones that start with a space, and for tiny ones. Without
// the space, a longer one is a word that was cut in half ("bro" then "brown").
func (j *Joiner) wholeWord(p int) bool {
	n := len(j.sent) - p
	return n < minWord || n < minOverlap && isSpace(j.sent[p])
}

// needsSpace reports whether next would run into the last word of sent. Chat
// models start a reply without a space, so "it has" and "to wait" would come
// out as "it hasto wait". When the stream broke inside a word this adds a
// space that should not be there, but that is much rarer: the model is asked
// to repeat the last words, and a repeat is joined exactly.
func needsSpace(sent, next string) bool {
	last, _ := utf8.DecodeLastRuneInString(sent)
	first, _ := utf8.DecodeRuneInString(next)
	if unspaced(last) || unspaced(first) {
		return false
	}
	switch {
	case unicode.IsLetter(first) || unicode.IsMark(first):
		return unicode.IsLetter(last) || unicode.IsMark(last) || unicode.IsDigit(last) ||
			strings.ContainsRune(".,;:!?)", last)
	case unicode.IsDigit(first):
		return unicode.IsLetter(last) || strings.ContainsRune(";!?)", last)
	}
	return false
}

// unspaced reports whether r belongs to a script written without spaces.
func unspaced(r rune) bool {
	return unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Thai,
		unicode.Lao, unicode.Khmer, unicode.Myanmar)
}

func isSpace(b byte) bool { return b == ' ' || b == '\n' || b == '\t' }

func isWord(b byte) bool {
	return b >= 0x80 || b == '_' || '0' <= b && b <= '9' || 'a' <= b|0x20 && b|0x20 <= 'z'
}
