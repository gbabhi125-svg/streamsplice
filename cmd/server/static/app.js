"use strict";

const $ = (id) => document.getElementById(id);
const PROVIDERS = ["a", "b", "c"];
const ports = Object.fromEntries([...document.querySelectorAll(".port")].map((el) => [el.dataset.p, el]));
const narrow = matchMedia("(max-width: 63.99rem)");
const still = matchMedia("(prefers-reduced-motion: reduce)");

const NOTES = {
  sim: "These providers are simulated, so breaking them costs nothing. The gateway is the real one, and a kill drops a real connection.",
  real: "Groq and Google models, slowed to reading speed so that you have time to act. A kill drops the real connection.",
};
const READY = "Gateway ready";

let models = [];
let real = false;
const dead = new Set();
let run = null; // the answer in progress: { id, speaker }

// ---- light

const scene = window.createScene($("scene")) || window.createFlatScene($("scene"));

function placeLight() {
  if (!scene) return;
  const box = $("scene").getBoundingClientRect();
  const label = $("status").getBoundingClientRect();
  const tops = PROVIDERS.map((p) => {
    const r = ports[p].getBoundingClientRect();
    return r.left + r.width / 2 - box.left;
  });
  const half = Math.min(box.width * 0.4, 175);
  scene.place(tops, [box.width / 2, label.top + label.height / 2 - box.top, half, 29]);
}

// ---- drawing

function setState(p, text) {
  ports[p].querySelector(".state").textContent = text;
}

function drawPorts() {
  for (const p of PROVIDERS) {
    const button = ports[p].querySelector(".kill");
    const name = p.toUpperCase();
    const writing = !!run && run.speaker === p && !dead.has(p);
    ports[p].className = "port" + (dead.has(p) ? " dead" : writing ? " writing" : "");
    if (!dead.has(p)) setState(p, writing ? "Writing" : run ? "Standing by" : "Ready");
    button.textContent = dead.has(p) ? (run ? "Killed" : "Revive " + name) : "Kill " + name;
    button.disabled = dead.has(p) && !!run;
  }
  const speaker = run?.speaker;
  $("sheet").style.setProperty("--speak", speaker ? `var(--${speaker})` : "var(--quiet)");
  scene?.state(PROVIDERS.map((p) =>
    dead.has(p) ? "dead" : !run ? "ready" : run.speaker === p ? "writing" : "waiting"));
}

const say = (text) => { $("status").textContent = text; };
const result = (text) => { $("result").textContent = text; };
const seconds = (ms) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);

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
  return "No model was left to answer, and the gateway said so. Revive one and try again.";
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
  let firstCut = 0;
  let joins = 0;
  let trace = null;

  const speak = (p) => {
    r.speaker = p;
    span = document.createElement("span");
    span.dataset.p = p;
    box.append(span);
    drawPorts();
  };
  speak((response.headers.get("X-Gateway-Target") || "a")[0]);
  say(`${r.speaker.toUpperCase()} is writing. Kill it.`);

  const end = await readStream(
    response,
    (text) => {
      if (!text) return;
      length += text.length;
      span.append(text);
      scene?.word(PROVIDERS.indexOf(r.speaker));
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
      setState(m[1], `Died at ${length}`);
      const mark = document.createElement("span");
      mark.className = "join";
      mark.title = `${m[1].toUpperCase()} died here, ${m[2].toUpperCase()} took over`;
      box.append(mark);
      speak(m[2]);
      say(`${m[2].toUpperCase()} took over in ${seconds(+m[3])}`);
    },
  );

  r.speaker = null;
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
      : `${length} characters from one model. Run it again and kill it while it writes.`);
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
  drawPorts();
  if (narrow.matches) $("rig").scrollIntoView({ behavior: still.matches ? "auto" : "smooth" });

  try {
    await answer(run, key);
  } catch {
    say("No connection");
    result("Could not reach the server. Check your connection and try again.");
  }
  run = null;
  $("mode").disabled = $("start").disabled = false;
  $("start").textContent = dead.size ? "Revive all and run again" : "Run it again";
  drawPorts();
}

$("form").addEventListener("submit", (e) => {
  e.preventDefault();
  if (run) return;
  if ($("start").textContent.startsWith("Revive")) dead.clear();
  start();
});

for (const p of PROVIDERS) {
  ports[p].querySelector(".kill").addEventListener("click", async () => {
    if (!run) {
      if (dead.delete(p)) setState(p, "Ready");
      else { dead.add(p); setState(p, "Dead"); }
      $("start").textContent = "Start the answer";
      drawPorts();
      return;
    }
    const speaking = run.speaker === p;
    dead.add(p);
    setState(p, "Dead");
    if (speaking) say(`${p.toUpperCase()} is dead`);
    drawPorts();
    if (!(await kill(run.id, p))) say("The kill got lost. Try again.");
  });
}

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
    name.textContent = real ? models[PROVIDERS.indexOf(line)] : "Provider " + line.toUpperCase();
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
      : "The outlined strips lost a phrase that the text really repeats at the join. Nobody can tell that apart from a model repeating itself.";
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
  if (!res.exact) el.className = "odd";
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
  PROVIDERS.forEach((p, i) => {
    ports[p].querySelector(".model").textContent = real ? models[i] : "Simulated";
  });
  $("ask").hidden = !real;
  $("note").textContent = NOTES[mode];
  $("start").textContent = "Start the answer";
  drawPorts();
}

$("mode").addEventListener("change", (e) => setMode(e.target.value));
setMode("sim");
new ResizeObserver(placeLight).observe($("rig"));
document.fonts?.ready.then(placeLight);

fetch("models").then((r) => r.json()).then((names) => {
  if (names.length !== PROVIDERS.length) return;
  models = names;
  $("mode").hidden = false;
  if (run) return;
  document.querySelector("[value=real]").checked = true;
  setMode("real");
}).catch(() => {}); // the simulated providers still work
