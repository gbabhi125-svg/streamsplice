// "Can you find the join?" with answers that real models wrote and lost.
import { ANSWERS } from "./answers.js";
import { cutAnswer } from "./joins.js";
import { QUESTIONS } from "./questions.js";

export function startGame({ box, title, status, next, fresh, models }) {
  let puzzle, words, join, over;
  let rounds = 0, total = 0, blind = 0;
  let order = [];
  const nameOf = (line) => (models.length ? models : ["GPT-OSS 120B", "Gemini Flash-Lite", "GPT-OSS 20B"])["abc".indexOf(line)];
  const count = (n) => (n === 1 ? "1 word" : `${n} words`);

  function deal(answer) {
    puzzle = answer;
    const { before, after } = answer;
    words = (before + after).trim().split(/\s+/);
    const said = before.trim().split(/\s+/).length;
    join = /\s$/.test(before) || /^\s/.test(after) ? said : said - 1; // or it broke inside a word
    if (/^[^\p{L}\p{N}\s]+\s/u.test(after)) join = said; // only a comma went to the old word
    over = false;
    title.textContent = answer.q;
    box.classList.remove("over");
    box.replaceChildren(...words.flatMap((word, i) => {
      const el = document.createElement("button");
      el.type = "button";
      el.tabIndex = i ? -1 : 0;
      el.dataset.i = i;
      el.textContent = word;
      return [el, " "];
    }));
    status.textContent = "Tap the first word that you think the second model wrote.";
    next.textContent = "Show me";
  }

  function reveal(pick) {
    over = true;
    box.classList.add("over");
    const all = [...box.querySelectorAll("button")];
    all.forEach((el, i) => {
      el.dataset.p = i < join ? puzzle.from : puzzle.to;
      el.classList.toggle("pick", i === pick);
    });
    const mark = document.createElement("span");
    mark.className = "join";
    all[join].before(mark);
    const who = `${nameOf(puzzle.from)} was cut there, and ${nameOf(puzzle.to)} took over${puzzle.gap ? ` in ${(puzzle.gap / 1000).toFixed(1)}\u00a0s` : ""}.`;
    if (pick === undefined) status.textContent = who;
    else {
      const off = Math.abs(pick - join);
      rounds++;
      total += off;
      blind += words.reduce((sum, _, i) => sum + Math.abs(i - join), 0) / words.length;
      const verdict = off === 0 ? "Exactly right." : `${count(off)} off.`;
      const score = rounds > 1
        ? ` After ${rounds} tries you are ${count(Math.round(total / rounds))} off on average. Guessing blind gives ${Math.round(blind / rounds)}.`
        : "";
      status.textContent = `${verdict} ${who}${score}`;
    }
    next.textContent = "Another one";
  }

  function another() {
    if (!order.length) order = ANSWERS.map((_, i) => i).sort(() => Math.random() - 0.5);
    deal(ANSWERS[order.pop()]);
  }

  box.addEventListener("click", (e) => {
    const el = e.target.closest("button");
    if (el && !over) reveal(+el.dataset.i);
  });
  // The arrow keys walk through the words, so that Tab does not have to.
  box.addEventListener("keydown", (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 10, ArrowUp: -10 }[e.key];
    const el = e.target.closest("button");
    if (!step || !el) return;
    e.preventDefault();
    const to = box.querySelector(`[data-i="${Math.max(0, Math.min(words.length - 1, +el.dataset.i + step))}"]`);
    el.tabIndex = -1;
    to.tabIndex = 0;
    to.focus();
  });
  next.addEventListener("click", () => (over ? another() : reveal()));

  if (models.length) {
    fresh.hidden = false;
    fresh.addEventListener("click", async () => {
      const q = QUESTIONS[Math.floor(Math.random() * QUESTIONS.length)];
      fresh.disabled = next.disabled = true;
      title.textContent = q;
      box.replaceChildren();
      status.textContent = "Two real models are writing this now. It takes about ten seconds.";
      const r = await cutAnswer(q, 130 + Math.random() * 380).catch(() => ({ status: 0 }));
      fresh.disabled = next.disabled = false;
      if (r.status === 200 && r.parts.length === 2 && r.whole) {
        const [[from, before], [to, after]] = r.parts;
        deal({ q, from, before, to, after, gap: r.gap });
      } else {
        another();
        status.textContent = r.status === 429
          ? "New answers are limited so that everyone gets some. Here is a saved one."
          : "That one did not work out, so here is a saved one.";
      }
    });
  }
  another();
}
