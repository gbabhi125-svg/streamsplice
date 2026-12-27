// Package splice joins the text of a resumed answer onto the text that was
// already sent. A model asked to continue repeats the last few words first,
// and sometimes the whole answer, so the joiner holds back the start of the
// new text until it knows how much of it is a repeat.
package splice

import (
	"slices"
	"strings"
	"unicode"
)

// All of these are in characters.
const (
	window     = 240 // how far back a repeat may start
	minOverlap = 8   // shorter matches are treated as coincidence...
	minWord    = 3   // ...unless they start where a word starts
	minSpaced  = 2   // ...or include the space before a word, as in " a"
	minAnchor  = 16  // how much of the end to look for further into the new text
	maxLead    = 32  // how far into the new text to look for it
	minStale   = 16  // this much text from further back means it lost its place
)

type Joiner struct {
	sent   []rune // folded
	raw    []rune // as sent
	starts []int  // places in sent where a repeat may start, earliest first
	anchor int    // where the last few words start, or -1
	head   []rune // folded
	held   []rune // the same text as it came
	done   bool
	lost   bool
}

func New(sent string) *Joiner {
	raw := []rune(sent)
	j := &Joiner{sent: fold(raw), raw: raw, done: sent == "", anchor: -1}
	from := max(0, len(j.sent)-window)
	if from > 0 {
		j.starts = append(j.starts, 0) // the model may start all over again
	}
	for p := from; p < len(j.sent); p++ {
		if j.counts(p) {
			j.starts = append(j.starts, p)
		}
	}
	if p := len(j.sent) - minAnchor; p >= 0 {
		j.anchor = p
		for back := p; back >= max(0, p-2*minAnchor); back-- {
			if back == 0 || j.sent[back-1] == ' ' {
				j.anchor = back
				break
			}
		}
	}
	return j
}

// Push takes the next piece of new text and returns what can be sent now.
func (j *Joiner) Push(s string) string {
	if j.done {
		return s
	}
	piece := []rune(s)
	j.held = append(j.held, piece...)
	j.head = append(j.head, fold(piece)...)
	if len(j.head) == 0 || j.mayGrow() {
		return ""
	}
	if j.overlap() == 0 && j.lead() < 0 && j.anchor >= 0 &&
		len(j.head) < len(j.sent)-j.anchor+maxLead {
		return "" // the repeat may still come, after a few words of something else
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
		return string(j.held[n:])
	}
	if at := j.lead(); at >= 0 {
		return string(j.held[at+len(j.sent)-j.anchor:])
	}
	if j.stale() {
		j.lost = true
		return ""
	}
	return j.whole()
}

// Lost reports whether the model went back to an earlier part of the answer
// and carried on from there. The gateway should ask again. If it cannot,
// Anyway returns the text as it came.
func (j *Joiner) Lost() bool { return j.lost }

func (j *Joiner) Anyway() string {
	if !j.lost {
		return ""
	}
	j.lost = false
	return j.whole()
}

func (j *Joiner) whole() string {
	if len(j.held) > 0 && needsSpace(j.raw[len(j.raw)-1], j.held[0]) {
		return " " + string(j.held)
	}
	return string(j.held)
}

// mayGrow reports whether more text could still turn the start into a repeat,
// or into a longer one.
func (j *Joiner) mayGrow() bool {
	for _, p := range j.starts {
		tail := j.sent[p:]
		if len(j.head) < len(tail) && hasPrefix(tail, j.head) ||
			slices.Equal(j.head, tail) && j.wholeWord(p) {
			return true
		}
	}
	return false
}

func (j *Joiner) overlap() int {
	for _, p := range j.starts {
		n := len(j.sent) - p
		if !hasPrefix(j.head, j.sent[p:]) {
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

// lead finds the last words that were sent a little way into the new text, as
// in "be visible. Carotenoids" after "become visible. Carotenoids". It returns
// where they start, or -1.
func (j *Joiner) lead() int {
	if j.anchor < 0 {
		return -1
	}
	want := j.sent[j.anchor:]
	for at := 0; at <= min(maxLead, len(j.head)-len(want)); at++ {
		if slices.Equal(j.head[at:at+len(want)], want) {
			return at
		}
	}
	return -1
}

// stale reports whether the new text starts with words from further back.
func (j *Joiner) stale() bool {
	start := j.head
	for len(start) > 0 && start[0] == ' ' {
		start = start[1:]
	}
	if len(start) < minStale {
		return false
	}
	start = start[:minStale]
	if slices.Index(start, ' ') < 0 && !unspaced(start[0]) {
		return false // one long word proves nothing
	}
	return strings.Contains(string(j.sent), string(start))
}

// counts reports whether a repeat starting at sent[p] is long enough to be
// believed. A sentence that really does say the same word twice in a row at
// the join ("had had") loses one of them.
func (j *Joiner) counts(p int) bool {
	n := len(j.sent) - p
	switch {
	case n >= minOverlap || p == 0:
		return true
	case j.sent[p] == ' ':
		return n >= minSpaced
	case j.sent[p-1] == ' ':
		return n >= minWord || unspaced(j.sent[p])
	}
	return false
}

// wholeWord reports whether a repeat from sent[p] must stop where a word stops.
// That goes for short ones that start with a space, and for tiny ones. Without
// the space, a longer one is a word that was cut in half ("bro" then "brown").
func (j *Joiner) wholeWord(p int) bool {
	n := len(j.sent) - p
	return n < minWord || n < minOverlap && j.sent[p] == ' '
}

// needsSpace reports whether next would run into the last word that was sent.
// Chat models start a reply without a space, so "it has" and "to wait" would
// come out as "it hasto wait". When the stream broke inside a word this adds a
// space that should not be there, but that is much rarer: the model is asked
// to repeat the last words, and a repeat is joined exactly.
func needsSpace(last, first rune) bool {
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

// fold hides differences that do not matter in a comparison. One model writes
// curly quotes and special hyphens where the next one writes plain ones. Every
// character stays one character, so positions still line up.
func fold(s []rune) []rune {
	out := make([]rune, len(s))
	for i, r := range s {
		switch r {
		case '\u2018', '\u2019':
			r = '\''
		case '\u201c', '\u201d':
			r = '"'
		case '\u2010', '\u2011', '\u2013':
			r = '-'
		default:
			if unicode.IsSpace(r) {
				r = ' '
			}
		}
		out[i] = unicode.ToLower(r)
	}
	return out
}

// unspaced reports whether r belongs to a script written without spaces.
func unspaced(r rune) bool {
	return unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Thai,
		unicode.Lao, unicode.Khmer, unicode.Myanmar)
}

func hasPrefix(s, prefix []rune) bool {
	return len(s) >= len(prefix) && slices.Equal(s[:len(prefix)], prefix)
}

func isWord(r rune) bool {
	return r == '_' || unicode.IsLetter(r) || unicode.IsMark(r) || unicode.IsDigit(r)
}
