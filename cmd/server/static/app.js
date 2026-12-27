"use strict";

const $ = (id) => document.getElementById(id);
const lines = Object.fromEntries(
  [...document.querySelectorAll(".line")].map((el) => [el.dataset.p, el]),
);
const PROVIDERS = Object.keys(lines);
const PROMPT = "How do you keep going when I kill a provider?";

const dead = new Set();
let run = null; // the answer in progress
let models = []; // names of the real models, if the server has any
let real = false; // whether the next answer comes from them

function setLine(p, cls, text) {
  lines[p].className = "line " + cls;
  lines[p].querySelector(".state").textContent = text;
}

function drawLines() {
  for (const p of PROVIDERS) {
    const button = lines[p].querySelector(".kill");
    if (dead.has(p)) {
      if (!lines[p].classList.contains("dead")) setLine(p, "dead", "Dead");
      button.textContent = run ? "Killed" : "Revive " + p.toUpperCase();
      button.disabled = !!run;
      continue;
    }
    if (run && run.speaker === p) setLine(p, "live", "Writing");
    else setLine(p, "", run ? "Standing by" : "Ready");
    button.textContent = "Kill " + p.toUpperCase();
    button.disabled = false;
  }
}

// readStream calls the handlers for each piece of a chat completion stream and
// returns how it ended: "done", an error message, or "cut".
async function readStream(response, onText, onComment) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let end = "cut";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return end;
      buffer += value;
      let at;
      while ((at = buffer.indexOf("\n\n")) >= 0) {
        const event = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        if (event.startsWith(": ")) {
          onComment(event.slice(2));
        } else if (event === "data: [DONE]") {
          end = "done";
        } else if (event.startsWith("data: ")) {
          const chunk = JSON.parse(event.slice(6));
          if (chunk.error) end = chunk.error.message;
          else onText(chunk.choices[0]?.delta?.content || "", chunk.id);
        }
      }
    }
  } catch {
    return end; // the connection was dropped
  }
}

function ask(url, model, headers) {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: PROMPT }] }),
  });
}

function askReal(key) {
  return fetch("ask", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ run: key, question: $("question").value }),
  });
}

async function throughGateway(r, key) {
  const box = $("gateway");
  const result = $("gateway-result");
  const headers = Object.fromEntries(PROVIDERS.map((p) => ["X-Provider-Key-" + p, key]));
  const response = await (real ? askReal(key) : ask("v1/chat/completions", "live", headers));
  if (!response.ok) {
    let why = "No provider was left to answer, and the gateway said so. Revive one and try again.";
    if (response.status === 400) why = "Type a question of up to 300 characters.";
    if (response.status === 429) {
      why = real
        ? "Real answers are limited. Wait a minute, or switch to the simulated providers."
        : "You have started a lot of answers. Wait a few seconds and try again.";
    }
    result.textContent = why;
    result.className = "result bad";
    return;
  }

  const ids = new Set();
  let span;
  const speak = (p) => {
    r.speaker = p;
    span = document.createElement("span");
    span.dataset.p = p;
    box.append(span);
    drawLines();
  };
  const first = (response.headers.get("X-Gateway-Target") || "a")[0];
  speak(first);

  let length = 0;
  let joins = 0;
  const end = await readStream(
    response,
    (text, id) => {
      ids.add(id);
      if (!length && text) result.textContent = "Writing.";
      length += text.length;
      span.append(text);
      if (real && !joins && first === "a") $("direct").append(text);
    },
    (comment) => {
      const m = comment.match(/^spliced from=(\w)\S* to=(\w)/);
      if (!m) return;
      joins++;
      const mark = document.createElement("span");
      mark.className = "join";
      mark.title = `${m[1].toUpperCase()} was cut, ${m[2].toUpperCase()} took over`;
      box.append(mark);
      setLine(m[1], "dead", `Cut after ${length} characters`);
      speak(m[2]);
      $("status").textContent = `${m[2].toUpperCase()} took over in the same stream.`;
    },
  );
  r.speaker = null;
  if (real) {
    const alone = $("direct").textContent.length;
    const whole = end === "done" && !joins && first === "a";
    $("direct-result").textContent = whole
      ? `Complete: ${alone} characters.`
      : alone
        ? `The answer would have ended here, after ${alone} characters.`
        : "Nothing. Provider A was dead before the first word.";
    $("direct-result").className = "result " + (whole ? "good" : "bad");
  }
  const times = joins === 1 ? "one join" : `${joins} joins`;
  if (end === "done") {
    result.textContent = joins
      ? `Complete: ${length} characters, ${times}, ${ids.size} stream id.`
      : `Complete: ${length} characters from one provider. Run it again and kill one while it writes.`;
    result.className = "result good";
  } else {
    result.textContent = `Incomplete, and marked as incomplete: no provider was left after ${length} characters.`;
    result.className = "result bad";
  }
}

async function straightToA(key) {
  const box = $("direct");
  const result = $("direct-result");
  const response = await ask("direct/a/chat/completions", "live", { Authorization: "Bearer " + key });
  if (!response.ok) {
    result.textContent = "Failed before the first word.";
    result.className = "result bad";
    return;
  }
  let length = 0;
  const end = await readStream(response, (text) => {
    if (!length && text) result.textContent = "Writing.";
    length += text.length;
    box.append(text);
  }, () => {});
  result.textContent = end === "done"
    ? `Complete: ${length} characters.`
    : `Connection lost after ${length} characters. The rest never arrived.`;
  result.className = "result " + (end === "done" ? "good" : "bad");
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
  const already = dead.size ? "." + [...dead].join("") : "";
  run = { id, speaker: null };
  $("mode").inert = true;
  for (const name of ["gateway", "direct"]) {
    $(name).replaceChildren();
    $(name + "-result").textContent = "Waiting for the first word.";
    $(name + "-result").className = "result";
  }
  $("start").disabled = true;
  $("start").textContent = "Answering";
  $("status").textContent = dead.size === PROVIDERS.length
    ? "Every provider is dead. Watch what the gateway says."
    : "Now kill the one that is writing.";
  drawLines();
  if (matchMedia("(max-width: 55.99rem)").matches) {
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    document.querySelector(".bench").scrollIntoView({ behavior: still ? "auto" : "smooth" });
  }

  const failed = (name) => () => {
    $(name + "-result").textContent = "Could not reach the server. Check your connection and try again.";
    $(name + "-result").className = "result bad";
  };
  const jobs = [throughGateway(run, id + already).catch(failed("gateway"))];
  // A second real call would be a different answer, so real mode shows the
  // first model's own words instead.
  if (real) $("direct-result").textContent = "";
  else jobs.push(straightToA(id + "-direct" + already).catch(failed("direct")));
  await Promise.all(jobs);

  run = null;
  $("mode").inert = false;
  $("start").disabled = false;
  $("start").textContent = dead.size ? "Revive all and run again" : "Run it again";
  $("status").textContent = "";
  drawLines();
}

$("start").addEventListener("click", () => {
  if ($("start").textContent.startsWith("Revive")) {
    dead.clear();
    PROVIDERS.forEach((p) => setLine(p, "", "Ready"));
  }
  start();
});

for (const p of PROVIDERS) {
  lines[p].querySelector(".kill").addEventListener("click", async () => {
    if (!run) {
      if (!dead.delete(p)) dead.add(p);
      else setLine(p, "", "Ready");
      $("start").textContent = "Start the answer";
      drawLines();
      return;
    }
    dead.add(p);
    setLine(p, "dead", "Cutting the line");
    drawLines();
    const { id } = run;
    const calls = [kill(id, p)];
    if (p === "a" && !real) calls.push(kill(id + "-direct", p));
    const [landed] = await Promise.all(calls);
    if (!landed) $("status").textContent = "The kill did not reach the server. Run it again.";
    else if (lines[p].querySelector(".state").textContent === "Cutting the line") setLine(p, "dead", "Dead");
  });
}

const NOTES = {
  sim: $("note").textContent,
  real: "These are real models from Groq and Google, slowed to reading speed so that you have time to act. The second model has never seen the first one's plan. It gets the half answer and finishes it in its own words.",
};

function setMode(mode) {
  real = mode === "real";
  dead.clear();
  PROVIDERS.forEach((p, i) => {
    setLine(p, "", "Ready");
    lines[p].querySelector(".model").textContent = real ? models[i] : "";
  });
  for (const name of ["gateway", "direct"]) {
    $(name).replaceChildren();
    $(name + "-result").className = "result";
  }
  $("ask").hidden = !real;
  $("gateway-result").textContent = "Each provider writes in its own colour, so you can see where they were joined.";
  $("direct-title").textContent = real ? "Without the gateway" : "Straight to provider A";
  $("direct-result").textContent = real
    ? "What the first model wrote before you cut it."
    : "The same answer with nothing in between.";
  $("note").textContent = NOTES[mode];
  $("start").textContent = "Start the answer";
  $("status").textContent = "You can also kill a provider before you start.";
  drawLines();
}

$("mode").addEventListener("change", (e) => {
  if (e.target.name === "mode") setMode(e.target.value);
});
$("mode").addEventListener("submit", (e) => e.preventDefault());

fetch("models").then((r) => r.json()).then((names) => {
  models = names;
  $("mode").hidden = names.length !== PROVIDERS.length;
}).catch(() => {}); // the simulated providers still work

const command = `curl -N ${location.origin}/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -d '{"model":"cut","stream":true,"messages":[{"role":"user","content":"hi"}]}'`;
$("curl").textContent = command;
$("copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(command);
    $("copy").textContent = "Copied";
  } catch {
    getSelection().selectAllChildren($("curl"));
    $("copy").textContent = "Selected, now copy it";
  }
  setTimeout(() => ($("copy").textContent = "Copy command"), 2000);
});
drawLines();
