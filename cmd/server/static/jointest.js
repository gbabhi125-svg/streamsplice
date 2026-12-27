// Collects cut answers as lines of JSON: jointest.html?n=20
import { cutAnswer } from "./joins.js";
import { QUESTIONS } from "./questions.js";

const params = new URLSearchParams(location.search);
const total = Math.min(+params.get("n") || 10, 200);
const from = +params.get("from") || 0;
const out = document.getElementById("out");
const state = document.getElementById("state");
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

let kept = 0;
for (let i = from; kept < total; i++) {
  const q = QUESTIONS[i % QUESTIONS.length];
  // Half the cuts are A to B, a quarter A to C, a quarter B to C.
  const dead = ["", "b", "", "a"][i % 4];
  const at = 110 + Math.floor(Math.random() * 420);
  state.textContent = `${kept} of ${total}: ${q}`;
  const r = await cutAnswer(q, at, dead).catch(() => ({ status: 0 }));
  if (r.status === 429 || r.status === 0) { await pause(15000); i--; continue; }
  if (r.status !== 200) { out.append(JSON.stringify({ i, q, status: r.status }) + "\n"); await pause(5000); continue; }
  if (r.parts.length < 2) continue; // it finished before the cut landed
  out.append(JSON.stringify({ i, q, parts: r.parts, gap: r.gap, whole: r.whole }) + "\n");
  kept++;
}
state.textContent = `Collected ${kept}`;
