"use strict";

const $ = (id) => document.getElementById(id);
const PROVIDERS = ["a", "b", "c"];
const keys = Object.fromEntries([...document.querySelectorAll(".kill")].map((el) => [el.dataset.p, el]));
const narrow = matchMedia("(max-width: 63.99rem)");
const still = matchMedia("(prefers-reduced-motion: reduce)");

const NOTES = {
  sim: "These providers are simulated, so breaking them costs nothing. The gateway is the real one, and pulling a plug drops a real connection.",
  real: "Groq and Google models, slowed to reading speed so that you have time to act. Pulling a plug drops the real connection.",
};
const READY = "Ready";

// The server fills these in when it has keys for real models.
const models = document.documentElement.dataset.models.split("|").filter(Boolean);
let real = false;
const dead = new Set();
let run = null; // the answer in progress: { id, speaker }

// ---- the board

let board = null; // arrives a moment after the page, which works without it

const modelName = (p) => (real ? models[PROVIDERS.indexOf(p)] : "Simulated " + p.toUpperCase());

function drawBoard() {
  for (const p of PROVIDERS) {
    const writing = !!run && run.speaker === p && !dead.has(p);
    const name = p.toUpperCase();
    keys[p].className = "kill" + (dead.has(p) ? " dead" : writing ? " writing" : "");
    keys[p].textContent = dead.has(p) ? (run ? name + " is out" : "Plug " + name + " back in") : "Pull " + name;
    keys[p].disabled = dead.has(p) && !!run;
  }
  board?.state(PROVIDERS.map((p) =>
    dead.has(p) ? "dead" : !run ? "ready" : run.speaker === p ? "writing" : "waiting"));
}

const boardOptions = () => ({
  names: PROVIDERS.map(modelName),
  onPull: (line) => pullPlug(PROVIDERS[line]),
  onPlug: (line) => plugIn(line),
  onTooSlow: useFlatBoard,
  sound,
});

async function useFlatBoard() {
  const { createFlatBoard } = await import("./flat.js");
  $("still")?.remove();
  board = createFlatBoard($("scene"), boardOptions());
  drawBoard();
}

let sound = null;

(async () => {
  try {
    ({ sound } = await import("./sound.js"));
    $("sound").hidden = !window.AudioContext;
  } catch { /* a quiet desk works too */ }
  try {
    const { createBoard } = await import("./board.js");
    board = await createBoard($("scene"), boardOptions());
  } catch { /* fall through to the drawing */ }
  if (board) {
    drawBoard();
    setTimeout(() => $("still")?.remove(), 120); // by now the first frame is up
  } else useFlatBoard();
})();

const say = (text) => { $("status").textContent = text; };
const result = (text) => { $("result").textContent = text; };
const seconds = (ms) => (ms < 1000 ? `${Math.round(ms)}\u00a0ms` : `${(ms / 1000).toFixed(1)}\u00a0s`);

// ---- one answer

// readStream calls the handlers for each piece of a chat stream and returns
// how it ended: "done", "cut", or the gateway's own error message.
async function readStream(response, onText, onComment) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let end = "cut";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return end;
      buffer += value;
      for (let at; (at = buffer.indexOf("\n\n")) >= 0; buffer = buffer.slice(at + 2)) {
        const event = buffer.slice(0, at);
        if (event.startsWith(": ")) onComment(event.slice(2));
        else if (event === "data: [DONE]") end = "done";
        else if (event.startsWith("data: ")) {
          const chunk = JSON.parse(event.slice(6));
          if (chunk.error) end = chunk.error.message;
          else onText(chunk.choices[0]?.delta?.content || "");
        }
      }
    }
  } catch {
    return end;
  }
}

function send(key) {
  if (real) {
    return fetch("ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ run: key, question: $("question").value }),
    });
  }
  return fetch("v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Gateway-Trace": "1",
      ...Object.fromEntries(PROVIDERS.map((p) => ["X-Provider-Key-" + p, key])),
    },
    body: JSON.stringify({
      model: "live", stream: true, messages: [{ role: "user", content: "How do you survive this?" }],
    }),
  });
}

function refusal(status) {
  if (status === 400) return "Type a question of up to 300 characters.";
  if (status === 429) {
    return real
      ? "Real answers are limited so that everyone gets some. Wait a minute, or switch to the simulated providers."
      : "That was a lot of answers. Wait a few seconds and try again.";
  }
  return "No model was left to answer, and the gateway said so. Plug one back in and try again.";
}

async function answer(r, key) {
  const response = await send(key);
  if (!response.ok) {
    say(response.status >= 500 ? "Nobody left to ask" : READY);
    result(refusal(response.status));
    return;
  }

  const box = $("answer");
  box.replaceChildren();
  let span;
  let length = 0;
  let words = 0;
  let inWord = false;
  let firstCut = 0;
  let joins = 0;
  let trace = null;

  const speak = (p) => {
    r.speaker = p;
    span = document.createElement("span");
    span.dataset.p = p;
    box.append(span);
    drawBoard();
  };
  speak((response.headers.get("X-Gateway-Target") || "a")[0]);
  say(`${modelName(r.speaker)} is writing. Pull it out!`);

  const end = await readStream(
    response,
    (text) => {
      if (!text) return;
      length += text.length;
      span.append(text);
      for (const c of text) {
        const letter = /\S/.test(c);
        if (letter && !inWord) words++;
        inWord = letter;
      }
      board?.word(PROVIDERS.indexOf(r.speaker), words, text.length);
      sound?.key();
    },
    (comment) => {
      if (comment.startsWith("trace ")) {
        trace = JSON.parse(comment.slice(6));
        return;
      }
      const m = comment.match(/^spliced from=(\w)\S* to=(\w).* gap_ms=(\d+)/);
      if (!m) return;
      joins++;
      firstCut ||= length;
      dead.add(m[1]);
      const mark = document.createElement("span");
      mark.className = "join";
      mark.title = `${modelName(m[1])} was cut here, ${modelName(m[2])} took over`;
      box.append(mark);
      speak(m[2]);
      say(`${modelName(m[2])} took over in ${seconds(+m[3])}`);
    },
  );

  r.speaker = null;
  board?.end();
  if (end === "done") sound?.bell();
  if (joins) {
    const lost = document.createElement("span");
    lost.className = "lost";
    lost.textContent = "connection lost";
    box.append(lost);
    $("bare").hidden = false;
  }
  if (end === "done") {
    say(joins ? "Finished" : "Finished, unharmed");
    result(joins
      ? `${length} characters in one stream, by ${joins + 1} models. Without the gateway it ends at ${firstCut}.`
      : `${length} characters from one model. Run it again and pull its plug while it writes.`);
  } else {
    say("Nobody left to ask");
    result(`Stopped at ${length} characters, and marked as incomplete so that no code mistakes it for a full answer.`);
  }
  if (trace) drawTimeline(trace);
}

// kill repeats until the server that is running the answer has heard it. With
// several copies of the server running, the first try can reach the wrong one.
async function kill(id, provider) {
  for (let i = 0; i < 12 && run; i++) {
    try {
      const response = await fetch("kill", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ run: id, provider }),
      });
      if ((await response.json()).landed) return true;
    } catch { /* try again */ }
    await new Promise((done) => setTimeout(done, 120));
  }
  return !run;
}

async function start() {
  const id = crypto.randomUUID();
  const key = dead.size ? `${id}.${[...dead].join("")}` : id;
  run = { id, speaker: null };
  $("answer").replaceChildren();
  $("answer").classList.remove("bare");
  $("bare").hidden = true;
  $("bare").setAttribute("aria-pressed", "false");
  $("bare").textContent = "Show it without the gateway";
  $("mode").disabled = $("start").disabled = true;
  $("start").textContent = "Answering";
  say("Asking");
  result("");
  board?.begin();
  drawBoard();
  if (narrow.matches) $("rig").scrollIntoView({ behavior: still.matches ? "auto" : "smooth" });

  try {
    await answer(run, key);
  } catch {
    say("No connection");
    result("Could not reach the server. Check your connection and try again.");
  }
  run = null;
  $("mode").disabled = $("start").disabled = false;
  $("start").textContent = dead.size ? "Plug all in and run again" : "Run it again";
  drawBoard();
}

$("form").addEventListener("submit", (e) => {
  e.preventDefault();
  if (run) return;
  if ($("start").textContent.startsWith("Plug all")) dead.clear();
  start();
});

async function pullPlug(p) {
  if (!run) {
    if (!dead.delete(p)) dead.add(p);
    $("start").textContent = "Start the answer";
    drawBoard();
    return;
  }
  if (dead.has(p)) return;
  const speaking = run.speaker === p;
  dead.add(p);
  if (speaking) say(`${modelName(p)} is cut off`);
  drawBoard();
  if (!(await kill(run.id, p))) say("The pull did not reach the server. Try again.");
}
for (const p of PROVIDERS) keys[p].addEventListener("click", () => pullPlug(p));

// plugIn starts an answer with the plug that a visitor pushed into the jack.
// The gateway tries its models in order, so the ones before it have to be out.
function plugIn(line) {
  if (run) return;
  PROVIDERS.forEach((p, i) => { if (i < line) dead.add(p); });
  dead.delete(PROVIDERS[line]);
  if (real && !$("question").value.trim()) $("question").value = $("question").defaultValue;
  start();
}

$("sound").addEventListener("click", () => {
  const on = sound.toggle();
  $("sound").setAttribute("aria-pressed", String(on));
  $("sound").textContent = on ? "Sound on" : "Sound off";
  if (on) sound.plugIn();
});

$("bare").addEventListener("click", () => {
  const on = $("answer").classList.toggle("bare");
  $("bare").setAttribute("aria-pressed", String(on));
  $("bare").textContent = on ? "Show the whole answer" : "Show it without the gateway";
});

// ---- timeline

const REASONS = {
  ok: "finished",
  stream_cut: "cut",
  http_503: "already dead",
  http_429: "over its limit",
  http_502: "refused",
  first_token_timeout: "too slow to start",
  idle_timeout: "went silent",
};

function drawTimeline(trace) {
  const total = Math.max(trace.total_ms, 1);
  const at = (ms) => `${(ms / total) * 100}%`;
  const list = $("bars");
  list.replaceChildren();
  const gaps = [];
  trace.attempts.forEach((a, i) => {
    const line = a.target[0];
    const item = document.createElement("li");
    item.dataset.line = line;
    const who = document.createElement("div");
    who.className = "who";
    const name = document.createElement("span");
    name.textContent = modelName(line);
    const what = document.createElement("span");
    what.textContent = `${REASONS[a.result] || a.result} at ${seconds(a.end_ms)}`;
    who.append(name, what);
    const track = document.createElement("div");
    track.className = "track";
    const bar = (cls, from, to) => {
      const el = document.createElement("i");
      el.className = cls;
      el.style.left = at(from);
      el.style.width = `max(3px, ${at(to - from)})`;
      track.append(el);
    };
    bar("wait", a.start_ms, a.first_token_ms || a.end_ms);
    if (a.first_token_ms) bar("talk" + (a.result === "ok" ? "" : " cut"), a.first_token_ms, a.end_ms);
    item.append(who, track);
    list.append(item);
    const before = trace.attempts[i - 1];
    if (before?.first_token_ms && a.first_token_ms) gaps.push(a.first_token_ms - before.end_ms);
  });
  $("gap").textContent = gaps.length
    ? `After a cut, the next model's first word arrived in ${gaps.map(seconds).join(" and then ")}. Striped means waiting, solid means writing. The times come from the gateway's own trace.`
    : "Striped means waiting, solid means writing. The times come from the gateway's own trace.";
  $("timeline").hidden = false;
}

// ---- 200 at once

const TOTAL = 200;
const strips = Array.from({ length: TOTAL }, () => document.createElement("i"));
$("strips").append(...strips);

$("stress").addEventListener("click", async () => {
  const count = { n: 0, whole: 0, alone: 0, exact: 0 };
  $("stress").disabled = true;
  $("stress").textContent = "Breaking them";
  for (const el of strips) { el.style.background = ""; el.className = ""; }
  const show = () => {
    $("t-whole").textContent = `${count.whole} of ${count.n}`;
    $("t-alone").textContent = `${count.alone} of ${count.n}`;
    $("t-exact").textContent = `${count.exact} of ${count.n}`;
  };
  try {
    const response = await fetch("stress", { method: "POST" });
    if (!response.ok) throw new Error("busy");
    $("tally").hidden = false;
    $("t-ms").textContent = "";
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      for (let at; (at = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(at + 1)) {
        const res = JSON.parse(buffer.slice(0, at));
        if (res.ms !== undefined) {
          $("t-ms").textContent = seconds(res.ms);
          continue;
        }
        paintStrip(strips[count.n], res);
        count.n++;
        count.whole += res.whole;
        count.alone += res.alone;
        count.exact += res.exact;
      }
      show();
    }
    $("strips").setAttribute("aria-label", `${count.whole} of ${count.n} answers finished`);
    $("stress-note").textContent = count.exact === count.n
      ? "Simulated providers, so the right text is known and every byte was checked."
      : "The ringed lamps lost a phrase that the text really repeats at the join. Nobody can tell that apart from a model repeating itself.";
  } catch {
    $("stress-note").textContent = "The server is busy with someone else's test. Try again in a moment.";
  }
  $("stress").disabled = false;
  $("stress").textContent = "Break another 200";
});

function paintStrip(el, res) {
  const total = res.parts.reduce((sum, p) => sum + p.bytes, 0);
  let from = 0;
  const stops = res.parts.map((p) => {
    const to = from + (p.bytes / total) * 100;
    const stop = `var(--${PROVIDERS[p.line]}) ${from}% ${to}%`;
    from = to;
    return stop;
  });
  el.style.background = `linear-gradient(90deg, ${stops.join(", ")})`;
  el.style.setProperty("--glow", `var(--${PROVIDERS[res.parts.at(-1).line]})`);
  el.className = res.exact ? "on" : "on odd";
}

// ---- code

const base = `${location.origin}/v1`;
const SNIPPETS = {
  py: `from openai import OpenAI

client = OpenAI(base_url="${base}", api_key="any")

for chunk in client.chat.completions.create(
    model="cut",
    messages=[{"role": "user", "content": "hi"}],
    stream=True,
):
    print(chunk.choices[0].delta.content or "", end="")`,
  js: `import OpenAI from "openai";

const client = new OpenAI({ baseURL: "${base}", apiKey: "any" });

const stream = await client.chat.completions.create({
  model: "cut",
  messages: [{ role: "user", content: "hi" }],
  stream: true,
});
for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta?.content ?? "");
}`,
  sh: `curl -N ${base}/chat/completions \\
  -H "Content-Type: application/json" \\
  -d '{"model":"cut","stream":true,
       "messages":[{"role":"user","content":"hi"}]}'

# Look for the line that starts with ": spliced".
# That is the join. Clients skip it.`,
};
const tabs = [...document.querySelectorAll("[role=tab]")];

function openTab(tab) {
  for (const t of tabs) {
    t.setAttribute("aria-selected", String(t === tab));
    t.tabIndex = t === tab ? 0 : -1;
  }
  $("code").setAttribute("aria-labelledby", tab.id);
  $("snippet").textContent = SNIPPETS[tab.id.slice(4)];
}
tabs.forEach((tab, i) => {
  tab.addEventListener("click", () => openTab(tab));
  tab.addEventListener("keydown", (e) => {
    const move = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!move) return;
    const next = tabs[(i + move + tabs.length) % tabs.length];
    openTab(next);
    next.focus();
  });
});
openTab(tabs[0]);

$("copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("snippet").textContent);
    $("copy").textContent = "Copied";
  } catch {
    getSelection().selectAllChildren($("snippet"));
    $("copy").textContent = "Selected";
  }
  setTimeout(() => { $("copy").textContent = "Copy"; }, 1800);
});

// ---- start up

function setMode(mode) {
  real = mode === "real";
  dead.clear();
  board?.names(PROVIDERS.map(modelName));
  $("ask").hidden = !real;
  $("note").textContent = NOTES[mode];
  $("start").textContent = "Start the answer";
  drawBoard();
}

$("mode").addEventListener("change", (e) => setMode(e.target.value));
if (models.length === PROVIDERS.length) {
  $("mode").hidden = false;
  document.querySelector("[value=real]").checked = true;
  setMode("real");
} else {
  setMode("sim");
}

// The game waits until it is near, so that it costs the first view nothing.
new IntersectionObserver(async ([entry], observer) => {
  if (!entry.isIntersecting) return;
  observer.disconnect();
  const { startGame } = await import("./game.js");
  startGame({
    box: $("game-text"), title: $("game-title"), status: $("game-status"),
    next: $("game-next"), fresh: $("game-fresh"), models,
  });
}, { rootMargin: "900px" }).observe(document.querySelector(".game"));
