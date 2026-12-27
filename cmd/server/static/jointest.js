// Cuts real answers one after another and shows every join: jointest.html?n=20
import { cutAnswer, faults } from "./joins.js";
import { QUESTIONS } from "./questions.js";

const params = new URLSearchParams(location.search);
const total = Math.min(+params.get("n") || 10, 200);
const list = document.getElementById("joins");
const state = document.getElementById("state");
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const make = (tag, text, line) => {
  const el = document.createElement(tag);
  el.textContent = text;
  if (line) el.dataset.p = line;
  return el;
};

let kept = 0;
let flagged = 0;
let gaps = [];
for (let i = +params.get("from") || 0; kept < total; i++) {
  const q = QUESTIONS[i % QUESTIONS.length];
  // Half the cuts are A to B, a quarter A to C, a quarter B to C.
  const dead = ["", "b", "", "a"][i % 4];
  const at = 110 + Math.floor(Math.random() * 420);
  const r = await cutAnswer(q, at, dead).catch(() => ({ status: 0 }));
  if (r.status === 429 || r.status === 0) { await pause(12000); i--; continue; }
  if (r.status !== 200 || r.parts.length < 2) continue; // it finished before the cut landed
  const [[from, before], [to, after]] = r.parts;
  const found = faults(before, after);
  if (!r.whole) found.push("not finished");
  kept++;
  if (found.length) flagged++;
  gaps.push(r.gap);
  const item = document.createElement("li");
  const near = make("summary", "");
  near.append(make("span", before.slice(-70), from), make("b", "|"), make("span", after.slice(0, 80), to));
  if (found.length) near.append(make("em", ` [${found.join(", ")}]`));
  const all = document.createElement("details");
  all.append(near, make("p", q), make("p", before, from), make("p", after, to));
  item.append(all);
  list.append(item);
  gaps.sort((a, b) => a - b);
  state.textContent = `${kept} of ${total} cut, ${flagged} flagged, half took over within ${gaps[gaps.length >> 1]} ms`;
}
state.textContent += ". Done.";
