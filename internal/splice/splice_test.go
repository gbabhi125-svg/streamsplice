package splice

import (
	"strings"
	"testing"
)

var long = strings.Repeat("The receiver tells the sender how much space is left. ", 8) + "The end."

func TestJoin(t *testing.T) {
	for _, c := range []struct{ name, sent, next, want string }{
		{"clean continuation", "The window", " shrinks to zero", " shrinks to zero"},
		{"repeats three words", "the sender has to wait", " has to wait until", " until"},
		{"restarts the half word", "The quick bro", "brown fox", "wn fox"},
		{"repeats five words, no space first", "and the sender has to wait", "the sender has to wait until", " until"},
		{"repeats words around a half word", "The quick bro", "The quick brown fox", "wn fox"},
		{"starts all over again", long, long + " And more.", " And more."},
		{"only one tiny word was sent", "It", "It depends", " depends"},
		{"tiny word starts the next one", "A", "Again", " Again"},
		{"drops the space", "the sender has", "to wait", " to wait"},
		{"drops the space after a full stop", "It waits.", "Then it reads", " Then it reads"},
		{"number carries on", "about 3.", "5 seconds", "5 seconds"},
		{"opening bracket", "a window (", "in bytes)", "in bytes)"},
		{"script without spaces", "\u53d1\u9001", "\u7a97\u53e3", "\u7a97\u53e3"},
		{"repeats a one letter word", "it needs a", " a socket", " socket"},
		{"new word starts like the last one", "the a", " again", " again"},
		{"new word after in", "written in", " internal notes", " internal notes"},
		{"repeat then punctuation", "stop at the end", " end. Then", ". Then"},
		{"ends right after a repeat", "it needs a", " a", ""},
		{"one shared letter is chance", "wait. S", " o it does", " o it does"},
		{"repeats everything sent", "Yes, it does.", "Yes, it does. Here is why", " Here is why"},
		{"nothing sent", "", "Hello", "Hello"},
		{"only a repeat", "that is all there is", "all there is", ""},
		// These four are from real models.
		{"says a word first", "present all along to become visible. Carotenoids, which produce",
			"be visible. Carotenoids, which produce vibrant yellows", " vibrant yellows"},
		{"says a word first, then a number", "pressure reaches roughly 135 psi (about 9 ",
			"about 135 psi (about 9 atmospheres), the hull ruptures", "atmospheres), the hull ruptures"},
		{"writes plain quotes and hyphens", "the Moon\u2019s long\u2011term pull on Earth\u2019s", "long-term pull on Earth's oceans", " oceans"},
		{"cut inside a word", "define \u201clocal time.\u201d When rail", "\"local time.\" When railways expanded", "ways expanded"},
		{"multi byte text", "ಹಾಗಲಕಾಯಿ ಬೆಳೆ", " ಬೆಳೆ ಲಾಭ", " ಲಾಭ"},
	} {
		t.Run(c.name, func(t *testing.T) {
			// The result must not depend on how the text is cut into tokens.
			next := []rune(c.next)
			for size := 1; size <= len(next); size++ {
				j := New(c.sent)
				var got strings.Builder
				for i := 0; i < len(next); i += size {
					got.WriteString(j.Push(string(next[i:min(i+size, len(next))])))
				}
				got.WriteString(j.Flush())
				if j.Lost() {
					t.Fatalf("token size %d: thinks the model lost its place", size)
				}
				if got.String() != c.want {
					t.Fatalf("token size %d: got %q, want %q", size, got.String(), c.want)
				}
			}
		})
	}
}

// Small models sometimes go back to an earlier sentence instead of the end.
func TestLostPlace(t *testing.T) {
	for _, c := range []struct{ sent, next string }{
		{"high-pressure air is vented and seawater is allowed to flood in through flood valves; the",
			"seawater is allowed to flood in, increasing the vessel's weight and lowering its buoyancy."},
		{"caused by the pull of the Moon and the Sun on Earth\u2019s oceans. As the Moon orbits,",
			"the Sun on Earth's oceans. Tides are the regular rise and fall of sea level."},
		{long, long[:60] + "different"},
	} {
		for size := 1; size <= len(c.next); size++ {
			j := New(c.sent)
			got := ""
			for i := 0; i < len(c.next) && !j.Lost(); i += size {
				got += j.Push(c.next[i:min(i+size, len(c.next))])
			}
			got += j.Flush()
			if !j.Lost() || got != "" {
				t.Fatalf("token size %d: did not notice that %q goes back, sent %q", size, c.next, got)
			}
			if text := j.Anyway(); !strings.Contains(c.next, strings.TrimSpace(text)) || len(text) < minStale {
				t.Fatalf("token size %d: Anyway = %q", size, text)
			}
		}
	}
}
