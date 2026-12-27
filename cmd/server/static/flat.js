// The desk for browsers without 3D graphics: the same parts, drawn flat.
const COLORS = ["#1862e6", "#fb5b00", "#0c9a4a"];
const LIT = ["#4a8cff", "#ff7a2a", "#2fd074"];
const COLS = 25, ROWS = 8, LAMPS = COLS * ROWS;
const HOLES = [0.115, 0.42, 0.725]; // across the desk, 0 to 1
const SHELF = 0.735, JACK = [0.5, 0.185];

export function createFlatBoard(canvas, { names, onPull, sound }) {
  const fresh = canvas.cloneNode();
  canvas.replaceWith(fresh);
  fresh.classList.add("flat");
  const g = fresh.getContext("2d");
  const lamps = new Int8Array(LAMPS).fill(-1);
  let states = [];
  let labels = names;
  let plugs = [];
  let cursor = 0, count = 0, queued = false;

  function draw() {
    queued = false;
    const { width: w, height: h } = fresh.getBoundingClientRect();
    if (!w) return;
    const ratio = Math.min(devicePixelRatio || 1, 2);
    fresh.width = w * ratio;
    fresh.height = h * ratio;
    g.scale(ratio, ratio);
    const u = w / 100;
    const dot = (x, y, r, color) => { g.fillStyle = color; g.beginPath(); g.arc(x, y, r, 0, 7); g.fill(); };
    const box = (x, y, bw, bh, r, color) => { g.fillStyle = color; g.beginPath(); g.roundRect(x, y, bw, bh, r); g.fill(); };
    const text = (s, x, y, size, weight, color, align = "center", max) => {
      g.fillStyle = color;
      g.textAlign = align;
      g.textBaseline = "middle";
      g.font = `${weight} ${size}px Archivo, sans-serif`;
      g.fillText(s, x, y, max);
    };
    box(3.2 * u, h * 0.03 + 1.2 * u, 95 * u, h * 0.92, 2.6 * u, "rgb(0 0 0 / .17)");
    box(2.5 * u, h * 0.02, 95 * u, h * 0.92, 2.6 * u, "#ffc800");
    box(5 * u, h * 0.05, 90 * u, h * 0.655, 1 * u, "#1a1918");

    // counter and jack
    text("Your answer", w * JACK[0], h * 0.083, 2 * u, 700, "#e9e4d3");
    const [jx, jy] = [w * JACK[0], h * JACK[1]];
    dot(jx, jy, 5.6 * u, "#e8bd52");
    dot(jx, jy, 4.9 * u, "#161514");
    dot(jx, jy, 3.6 * u, "#d5d8db");
    dot(jx, jy, 2.5 * u, "#e8bd52");
    dot(jx, jy, 1.8 * u, "#050505");
    [...String(count).padStart(3, "0")].forEach((digit, n) => {
      box(w * 0.7 + n * 6.6 * u, h * 0.115, 6 * u, 7.6 * u, 0.5 * u, "#f6f2e4");
      text(digit, w * 0.7 + (n * 6.6 + 3) * u, h * 0.115 + 4.1 * u, 6.6 * u, 850, "#17150f");
    });
    text("Words", w * 0.8, h * 0.265, 2 * u, 700, "#e9e4d3");
    text("StreamSplice", w * 0.08, h * 0.185, 3.7 * u, 850, "#ffc800", "left", w * 0.3);

    // lamps
    const [top, step] = [h * 0.315, Math.min((84 * u) / COLS, (h * 0.37) / ROWS)];
    const left = (w - step * (COLS - 1)) / 2;
    for (let n = 0; n < LAMPS; n++) {
      const [x, y] = [left + (n % COLS) * step, top + Math.floor(n / COLS) * step];
      if (lamps[n] >= 0) dot(x, y, step * 0.5, LIT[lamps[n]] + "55");
      dot(x, y, step * 0.33, lamps[n] >= 0 ? LIT[lamps[n]] : "#3a342e");
    }

    // shelf
    box(4 * u, h * SHELF - 1.2 * u, 92 * u, 3 * u, 1 * u, "#1b1a19");
    HOLES.forEach((at, i) => {
      const x = w * at;
      dot(x, h * SHELF, 2.6 * u, "#e8bd52");
      dot(x, h * SHELF, 1.9 * u, "#050505");
      box(x + 4 * u, h * 0.785, 20.5 * u, 7.4 * u, 0.4 * u, "#171615");
      box(x + 4 * u, h * 0.785, 6.6 * u, 7.4 * u, 0.4 * u, COLORS[i]);
      text("ABC"[i], x + 7.3 * u, h * 0.785 + 4 * u, 5.8 * u, 900, "#fff");
      text(labels[i], x + 11.4 * u, h * 0.785 + 3.9 * u, 2.2 * u, 680, "#fff", "left", 12.4 * u);
    });

    // cords
    const writing = states.indexOf("writing");
    const first = states.findIndex((s) => s !== "dead");
    const waiting = writing < 0 && states.includes("waiting");
    plugs = HOLES.map((at, i) => {
      if (states[i] === "dead") return [w * at, h * SHELF + 12.5 * u];
      if (i === writing) return [jx, jy + 1 * u];
      if (waiting && i === first) return [jx - 2 * u, jy + 10 * u];
      return [w * at, h * SHELF - 4 * u];
    });
    plugs.forEach(([x, y], i) => {
      const hx = w * HOLES[i], hy = h * SHELF;
      const out = y < h * 0.5;
      if (out || states[i] === "dead") {
        for (const [width, color] of [[2.7 * u, "rgb(0 0 0 / .4)"], [2.1 * u, COLORS[i]]]) {
          g.strokeStyle = color;
          g.lineWidth = width;
          g.lineCap = "round";
          g.beginPath();
          g.moveTo(hx, hy);
          if (out) g.bezierCurveTo(hx + 4 * u, hy + 3 * u, x, y + 26 * u, x, y);
          else g.lineTo(x, y);
          g.stroke();
        }
      }
      const down = states[i] === "dead" ? 1 : -1; // which way the tip points
      box(x - 0.8 * u, down > 0 ? y + 2 * u : y - 6 * u, 1.6 * u, 4.4 * u, 0.7 * u, "#e8bd52");
      box(x - 2.2 * u, y - 2.6 * u, 4.4 * u, 5.4 * u, 0.9 * u, COLORS[i]);
      g.fillStyle = "rgb(0 0 0 / .25)";
      for (let n = 0; n < 3; n++) g.fillRect(x - 2.2 * u, y - 1.7 * u + n * 1.5 * u, 4.4 * u, 0.5 * u);
    });
  }
  const redraw = () => { if (!queued) { queued = true; requestAnimationFrame(draw); } };

  fresh.addEventListener("click", (e) => {
    const r = fresh.getBoundingClientRect();
    const near = plugs.map(([x, y]) => Math.hypot(x - (e.clientX - r.left), y - (e.clientY - r.top)));
    const line = near.indexOf(Math.min(...near));
    if (near[line] < r.width * 0.09) onPull(line);
  });
  new ResizeObserver(redraw).observe(fresh.parentElement);
  document.fonts?.ready.then(redraw);
  return {
    state(next) {
      next.forEach((s, i) => { if (s === "dead" && states.length && states[i] !== "dead") sound?.plugOut(states[i] === "writing"); });
      if (next.includes("writing") && next.indexOf("writing") !== states.indexOf("writing")) sound?.plugIn();
      states = next;
      redraw();
    },
    begin() { lamps.fill(-1); cursor = count = 0; redraw(); },
    word(line, words) {
      while (cursor < Math.min(words, LAMPS)) lamps[cursor++] = line;
      count = words;
      redraw();
    },
    end() {},
    names(next) { labels = next; redraw(); },
  };
}
