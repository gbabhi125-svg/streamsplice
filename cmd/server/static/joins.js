// One real answer, cut on purpose. The join test and the "find the join" game
// both use it. It goes through the same routes as any visitor, with the same limits.
const LINES = ["a", "b", "c"];

async function kill(run, provider, alive) {
  for (let i = 0; i < 14 && alive(); i++) {
    const response = await fetch("kill", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ run, provider }),
    }).catch(() => null);
    if (response && (await response.json()).landed) return;
    await new Promise((done) => setTimeout(done, 120));
  }
}

// cutAnswer asks a question, cuts whoever is writing after `at` characters, and
// returns { status, parts: [[line, text], ...], gap, whole }. `dead` names
// lines that are out before it starts, such as "a".
export async function cutAnswer(question, at, dead = "", onProgress = () => {}) {
  const id = crypto.randomUUID();
  const response = await fetch("ask", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ run: dead ? `${id}.${dead}` : id, question }),
  });
  if (!response.ok) return { status: response.status };
  const out = { status: 200, parts: [[(response.headers.get("X-Gateway-Target") || "a")[0], ""]], gap: 0, whole: false };
  let open = true;
  let cut = false;
  let length = 0;
  let buffer = "";
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      for (let end; (end = buffer.indexOf("\n\n")) >= 0; buffer = buffer.slice(end + 2)) {
        const event = buffer.slice(0, end);
        const spliced = event.match(/^: spliced from=(\w)\S* to=(\w).* gap_ms=(\d+)/);
        if (spliced) {
          out.parts.push([spliced[2], ""]);
          out.gap = +spliced[3];
        } else if (event === "data: [DONE]") out.whole = true;
        else if (event.startsWith("data: ")) {
          const text = JSON.parse(event.slice(6)).choices?.[0]?.delta?.content || "";
          out.parts.at(-1)[1] += text;
          length += text.length;
          onProgress(length);
          if (length >= at && !cut) {
            cut = true;
            kill(id, out.parts.at(-1)[0], () => open);
          }
        }
      }
    }
  } catch { /* what arrived is still worth showing */ }
  open = false;
  return out;
}

// faults lists what a program can see is wrong with a join. It knows nothing
// about style: a clumsy but correct join passes.
export function faults(before, after) {
  const found = [];
  const words = (s) => s.toLowerCase().match(/[\p{L}\p{N}'’-]+/gu) || [];
  const [left, right] = [words(before).slice(-12), words(after).slice(0, 12)];
  for (let n = Math.min(left.length, right.length, 8); n > 0; n--) {
    // "…the wheel train. The wheel train moves…" is good English.
    if (n < 5 && /[.!?]["”’)]*\s*$/.test(before)) break;
    if (left.slice(-n).join(" ") === right.slice(0, n).join(" ")) {
      found.push(n > 1 ? `repeats ${n} words` : "repeats a word");
      break;
    }
  }
  if (/\s$/.test(before) && /^\s/.test(after)) found.push("two spaces");
  if (/[,;:]$/.test(before) && /^\S/.test(after)) found.push("no space");
  if (/^\s*[.,;:!?]/.test(after) && /[.,;:!?]\s*$/.test(before)) found.push("two marks");
  const start = words(before).slice(0, 6).join(" ");
  if (start.length > 20 && words(after).join(" ").includes(start)) found.push("starts again");
  return found;
}

export { LINES };
