// The switchboard for browsers without WebGL: the same parts, drawn flat.
const COLORS = ["#1f6be0", "#f26a0a", "#12964f"];
const TOPS = [[0.17, 0.24], [0.5, 0.24], [0.83, 0.24]];
const PARKS = [[0.12, 0.72], [0.71, 0.72], [0.89, 0.72]];
const JACK = [0.5, 0.74];

export function createFlatBoard(canvas, { names, onPull }) {
  const fresh = canvas.cloneNode();
  canvas.replaceWith(fresh);
  const g = fresh.getContext("2d");
  let states = [];
  let labels = names;
  let ends = [];

  function draw() {
    const { width: w, height: h } = fresh.parentElement.getBoundingClientRect();
    const ratio = Math.min(devicePixelRatio || 1, 2);
    fresh.width = w * ratio;
    fresh.height = h * ratio;
    g.scale(ratio, ratio);
    const dot = (x, y, r, color) => { g.fillStyle = color; g.beginPath(); g.arc(x, y, r, 0, 7); g.fill(); };
    const box = (x, y, bw, bh, r, color) => { g.fillStyle = color; g.beginPath(); g.roundRect(x, y, bw, bh, r); g.fill(); };
    box(w * 0.01, h * 0.02, w * 0.98, h * 0.95, 18, "#1a1a1a");
    box(w * 0.025, h * 0.035, w * 0.95, h * 0.92, 13, "#f6f7f2");
    const u = w / 100;
    const writing = states.indexOf("writing");
    const running = writing >= 0 || states.includes("waiting");
    const first = states.findIndex((s) => s !== "dead");
    TOPS.forEach(([x, y], i) => {
      box(w * x - 13.5 * u, h * y - 17 * u, 27 * u, 7.6 * u, 2, "#161616");
      box(w * x - 13.5 * u, h * y - 17 * u, 6.6 * u, 7.6 * u, 2, COLORS[i]);
      g.fillStyle = "#fff";
      g.textBaseline = "middle";
      g.textAlign = "center";
      g.font = `900 ${5.4 * u}px Archivo, sans-serif`;
      g.fillText("ABC"[i], w * x - 10.2 * u, h * y - 13 * u);
      g.textAlign = "left";
      g.font = `600 ${2.5 * u}px Archivo, sans-serif`;
      g.fillText(labels[i], w * x - 5.6 * u, h * y - 13 * u, 18 * u);
      dot(w * x, h * y, 4.6 * u, "#1a1a1a");
      dot(w * x, h * y, 3.8 * u, COLORS[i]);
      dot(w * x, h * y, 2.6 * u, "#050505");
      dot(w * x + 10 * u, h * y - 1 * u, 1.8 * u, i === writing ? "#ff4a2a" : "#7d2017");
    });
    dot(w * JACK[0], h * JACK[1], 9 * u, "#1a1a1a");
    dot(w * JACK[0], h * JACK[1], 5.8 * u, "#cfd3d6");
    dot(w * JACK[0], h * JACK[1], 3.6 * u, "#050505");
    PARKS.forEach(([x, y]) => dot(w * x, h * y, 3 * u, "#cfd3d6"));
    ends = states.map((s, i) => {
      if (s === "dead") return [TOPS[i][0] + 0.02, TOPS[i][1] + 0.26];
      return i === writing || (!running && i === first) ? JACK : PARKS[i];
    });
    ends.forEach(([ex, ey], i) => {
      const [x, y] = [w * TOPS[i][0], h * TOPS[i][1]];
      const [px, py] = [w * ex, h * ey];
      const drop = states[i] === "dead" ? 0 : h * 0.16;
      for (const [width, color] of [[3.4 * u, "rgb(0 0 0 / .22)"], [2.8 * u, COLORS[i]]]) {
        g.strokeStyle = color;
        g.lineWidth = width;
        g.lineCap = "round";
        g.beginPath();
        g.moveTo(x, y);
        g.bezierCurveTo(x, y + h * 0.34, px, py - h * 0.1 + drop, px, py);
        g.stroke();
      }
      dot(px, py, 4.5 * u, "#1a1a1a");
      dot(px, py, 3.7 * u, COLORS[i]);
    });
  }

  fresh.addEventListener("click", (e) => {
    const r = fresh.getBoundingClientRect();
    const [x, y] = [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
    const near = ends.map(([ex, ey]) => Math.hypot(ex - x, (ey - y) * (r.height / r.width)));
    const line = near.indexOf(Math.min(...near));
    if (near[line] < 0.09) onPull(line);
  });
  new ResizeObserver(draw).observe(fresh.parentElement);
  document.fonts?.ready.then(draw);
  return {
    state(next) { states = next; draw(); },
    word() {},
    names(next) { labels = next; draw(); },
  };
}
