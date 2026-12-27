"use strict";

// The light. Three glass fibres run down from the providers into a glass
// gateway, and one beam leaves it. Everything that moves here was caused by
// the stream: a pulse is a word that arrived, a snapped fibre is a connection
// that dropped. One fragment shader draws it all, so it stays cheap on phones.
window.createScene = function createScene(canvas) {
  const gl = canvas.getContext("webgl2", { alpha: true, antialias: false, powerPreference: "low-power" });
  if (!gl) return null;

  const PULSES = 20;
  const SPARKS = 26;
  const COLORS = [[0.3, 0.66, 1.0], [1.0, 0.6, 0.18], [0.24, 0.88, 0.56]];

  const vertex = `#version 300 es
in vec2 at; void main() { gl_Position = vec4(at, 0., 1.); }`;

  const fragment = `#version 300 es
precision highp float;
uniform vec2 size;            // CSS pixels
uniform float scale, time;
uniform vec3 top;             // where each fibre starts, x
uniform vec4 lens;            // centre x, centre y, half width, half height
uniform vec3 power;           // how brightly each fibre is lit
uniform vec3 cut;             // 0 whole, 1 fully apart
uniform float cutAt;
uniform vec4 beam;            // colour and brightness of the light going out
uniform vec3 pulses[${PULSES}];  // fibre (3 is the beam), y, strength
uniform vec4 sparks[${SPARKS}];  // x, y, life, fibre
uniform float sparking;
out vec4 color;

const vec3 A = vec3(${COLORS[0]}), B = vec3(${COLORS[1]}), C = vec3(${COLORS[2]});
vec3 tint(int i) { return i == 0 ? A : i == 1 ? B : C; }

float path(int i, float y) {
  float k = float(i) - 1.;
  float t = clamp(y / lens.y, 0., 1.);
  float s = t * t * (3. - 2. * t);
  float x = mix(top[i], lens.x + k * 9., s);
  x += sin(t * 13. + k * 2.09) * 9. * smoothstep(.45, .95, t);
  x += sin(time * .8 + k * 2. + t * 3.) * 3. * t * (1. - t) * 4.;
  return x;
}

vec3 fibres(vec2 p) {
  vec3 sum = vec3(0.);
  float inside = 1. - smoothstep(lens.y - 2., lens.y + lens.w, p.y);
  for (int i = 0; i < 3; i++) {
    float gone = cut[i];
    float from = p.y - cutAt;
    float x = path(i, p.y) + gone * sign(from) * 13. * exp(-abs(from) / 24.) * (float(i) - .5);
    float slope = (path(i, p.y + 2.) - path(i, p.y - 2.)) / 4.;
    float d = abs(p.x - x) / sqrt(1. + slope * slope);
    float there = mix(1., smoothstep(gone * 17. - 1.5, gone * 17. + 1.5, abs(from)), step(.001, gone));
    float lit = power[i] * mix(1., from > 0. ? 1. - gone : 1. - gone * .82, step(.001, gone));
    vec3 c = tint(i);
    // The glass itself: a thin tube with a highlight down one side.
    float tube = 1. - smoothstep(3.6, 5., d);
    float shine = exp(-pow((p.x - x + 1.6) / 1.1, 2.));
    vec3 glass = tube * (c * .16 + vec3(.1, .15, .16)) + tube * shine * vec3(.42);
    // The light in it.
    float run = .72 + .28 * sin(p.y * .085 - time * 8. + float(i) * 2.);
    vec3 light = lit * run * (mix(c, vec3(1.), .55) * exp(-d * d / 5.) * 1.15 + c * 9. / (d * d * .5 + 22.));
    for (int j = 0; j < ${PULSES}; j++) {
      if (int(pulses[j].x) != i) continue;
      float dy = (p.y - pulses[j].y) / 13.;
      light += pulses[j].z * mix(c, vec3(1.), .5) * exp(-dy * dy) * (exp(-d * d / 26.) * 1.3 + 7. / (d * d + 36.));
    }
    sum += (glass + light) * there * inside;
  }
  // One beam leaves the gateway.
  float out_ = smoothstep(lens.y, lens.y + lens.w * .8, p.y);
  float d = abs(p.x - lens.x);
  sum += out_ * (1. - smoothstep(3.6, 5., d)) * (vec3(.1, .15, .16) + .32 * exp(-pow((p.x - lens.x + 1.6) / 1.1, 2.)));
  sum += out_ * beam.a * (mix(beam.rgb, vec3(1.), .55) * exp(-d * d / 7.) * 1.2 + beam.rgb * 13. / (d * d * .4 + 26.));
  for (int j = 0; j < ${PULSES}; j++) {
    if (pulses[j].x < 2.5 || pulses[j].z <= 0.) continue;
    float dy = (p.y - pulses[j].y) / 14.;
    sum += out_ * pulses[j].z * mix(beam.rgb, vec3(1.), .5) * exp(-dy * dy) * (exp(-d * d / 34.) * 1.3 + 9. / (d * d + 36.));
  }
  return sum;
}

float capsule(vec2 p) {
  return length(max(vec2(abs(p.x - lens.x) - (lens.z - lens.w), abs(p.y - lens.y)), 0.)) - lens.w;
}

void main() {
  vec2 p = vec2(gl_FragCoord.x, size.y * scale - gl_FragCoord.y) / scale;
  float edge = capsule(p);
  float body = smoothstep(.7, -.7, edge);
  vec3 c = vec3(0.);
  float alpha = 0.;

  if (body < 1.) {
    // Light that passed through curved glass splits into its colours, and
    // comes together again further down.
    float below = p.y - lens.y - lens.w;
    float split = below > 0. ? 2.6 * exp(-below / 34.) : 0.;
    if (split > .15) {
      c.r = fibres(p + vec2(split, 0.)).r;
      c.g = fibres(p).g;
      c.b = fibres(p - vec2(split, 0.)).b;
      // Caustics: thin bright lines that drift like light on the floor of a pool.
      vec2 q = vec2(p.x * .035, below * .06);
      q += .55 * vec2(sin(q.y * 1.9 + time * .7), sin(q.x * 1.7 - time * .55));
      q += .35 * vec2(sin(q.y * 3.1 - time * .9), sin(q.x * 2.9 + time * .8));
      float web = min(abs(sin(q.x * 2.1 + q.y)), abs(sin(q.x * 1.3 - q.y * 1.8 + 1.)));
      float pool = exp(-pow((p.x - lens.x) / (lens.z * .62), 2.)) * exp(-below / 30.);
      c += beam.rgb * beam.a * pool * (.1 + .5 * pow(1. - web, 14.));
    } else {
      c = fibres(p);
    }
    alpha = clamp(max(c.r, max(c.g, c.b)), 0., 1.);
  }

  if (body > 0.) {
    vec2 e = vec2(.75, 0.);
    vec2 n = normalize(vec2(capsule(p + e) - capsule(p - e), capsule(p + e.yx) - capsule(p - e.yx)) + 1e-5);
    float deep = clamp(-edge / lens.w, 0., 1.);
    float bend = pow(1. - deep, 1.7) * lens.w * 1.35;
    vec3 seen;
    seen.r = fibres(p - n * bend * .88).r;
    seen.g = fibres(p - n * bend).g;
    seen.b = fibres(p - n * bend * 1.12).b;
    float rim = pow(1. - deep, 5.);
    float key = pow(max(dot(n, normalize(vec2(-.45, -1.))), 0.), 2.);
    float kick = pow(max(dot(n, normalize(vec2(.5, 1.))), 0.), 4.);
    vec3 g = vec3(.035, .155, .18) + vec3(.05, .09, .1) * (1. - (p.y - lens.y + lens.w) / (2. * lens.w));
    g += seen * .62;
    g += rim * (key * vec3(.95, 1., 1.) + kick * mix(vec3(.5), beam.rgb, beam.a) * 1.1 + .1);
    g += beam.rgb * beam.a * .13 * (1. - deep * .4);
    g += smoothstep(.12, 0., abs(deep - .62 + (p.x - lens.x) * .0008)) * step(p.y, lens.y) * .07;
    c = mix(c, g, body);
    alpha = mix(alpha, .94, body);
  }

  if (sparking > 0.) {
    for (int j = 0; j < ${SPARKS}; j++) {
      vec4 s = sparks[j];
      if (s.z <= 0.) continue;
      vec2 q = p - s.xy;
      float hot = s.z * s.z * 5. / (dot(q, q) + 2.2);
      c += hot * mix(tint(int(s.w)), vec3(1., .96, .9), s.z);
    }
    alpha = max(alpha, clamp(max(c.r, max(c.g, c.b)), 0., 1.));
  }
  c = 1. - exp(-c * 1.25);
  color = vec4(min(c, vec3(alpha)), alpha);
}`;

  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    console.warn("The light is off: " + (gl.getProgramInfoLog(program) || "shader error"));
    return null;
  }
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const at = gl.getAttribLocation(program, "at");
  gl.enableVertexAttribArray(at);
  gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
  const u = Object.fromEntries(
    ["size", "scale", "time", "top", "lens", "power", "cut", "cutAt", "beam", "pulses", "sparks", "sparking"]
      .map((name) => [name, gl.getUniformLocation(program, name)]),
  );

  const still = matchMedia("(prefers-reduced-motion: reduce)");
  let width = 0;
  let height = 0;
  let detail = 1; // drops on slow devices
  let tops = [0, 0, 0];
  let lens = [0, 0, 0, 0];
  let cutAt = 0;
  const power = [0.4, 0.4, 0.4];
  const goal = [0.4, 0.4, 0.4];
  const cut = [0, 0, 0];
  const dead = [false, false, false];
  const beam = [...COLORS[0], 0];
  let speaker = -1;
  const pulses = Array.from({ length: PULSES }, () => ({ line: -1, y: 0, power: 0 }));
  const sparks = Array.from({ length: SPARKS }, () => ({ x: 0, y: 0, vx: 0, vy: 0, life: 0, line: 0 }));
  const pulseData = new Float32Array(PULSES * 3);
  const sparkData = new Float32Array(SPARKS * 4);
  let visible = true;
  let frame = 0;
  let last = 0;
  let slow = 0;

  function resize() {
    const box = canvas.getBoundingClientRect();
    width = box.width;
    height = box.height;
    const ratio = Math.min(devicePixelRatio || 1, 2) * detail;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(u.size, width, height);
    gl.uniform1f(u.scale, canvas.height / height);
    wake();
  }

  function step(dt) {
    const ease = 1 - Math.exp(-dt * 7);
    for (let i = 0; i < 3; i++) {
      power[i] += (goal[i] - power[i]) * ease;
      cut[i] += ((dead[i] ? 1 : 0) - cut[i]) * (1 - Math.exp(-dt * (dead[i] ? 16 : 6)));
      if (cut[i] < 0.002) cut[i] = 0;
    }
    beam[3] += ((speaker >= 0 ? 1 : 0) - beam[3]) * ease;
    if (speaker >= 0) for (let i = 0; i < 3; i++) beam[i] += (COLORS[speaker][i] - beam[i]) * ease;
    for (const p of pulses) {
      if (p.power <= 0) continue;
      p.y += dt * height * 2.1;
      if (p.line < 3 && p.y > lens[1]) p.line = 3;
      if (p.y > height + 30 || (p.line < 3 && dead[p.line] && p.y > cutAt)) p.power = 0;
    }
    for (const s of sparks) {
      if (s.life <= 0) continue;
      s.life -= dt * 1.25;
      s.vy += dt * 620;
      s.x += s.vx * dt;
      s.y += s.vy * dt;
    }
  }

  function draw(now) {
    pulses.forEach((p, i) => pulseData.set([p.power > 0 ? p.line : -1, p.y, p.power], i * 3));
    sparks.forEach((s, i) => sparkData.set([s.x, s.y, Math.max(0, s.life), s.line], i * 4));
    gl.uniform1f(u.time, still.matches ? 0 : now / 1000 % 1000);
    gl.uniform3fv(u.top, tops);
    gl.uniform4fv(u.lens, lens);
    gl.uniform3fv(u.power, power);
    gl.uniform3fv(u.cut, cut);
    gl.uniform1f(u.cutAt, cutAt);
    gl.uniform4fv(u.beam, beam);
    gl.uniform3fv(u.pulses, pulseData);
    gl.uniform4fv(u.sparks, sparkData);
    gl.uniform1f(u.sparking, sparks.some((s) => s.life > 0) ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function tick(now) {
    frame = 0;
    if (!visible || document.hidden) return;
    const gap = now - last;
    last = now;
    step(still.matches ? 1 : Math.min(gap / 1000, 0.05));
    draw(now);
    // Ten slow frames in a row: draw fewer pixels.
    slow = gap > 26 && gap < 200 ? slow + 1 : 0;
    if (slow > 10 && detail > 0.45) {
      detail *= 0.75;
      slow = 0;
      resize();
    }
    if (!still.matches) frame = requestAnimationFrame(tick);
  }

  function wake() {
    if (!frame) frame = requestAnimationFrame(tick);
  }

  new ResizeObserver(resize).observe(canvas);
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    if (visible) wake();
  }).observe(canvas);
  document.addEventListener("visibilitychange", wake);
  canvas.addEventListener("webglcontextlost", () => canvas.remove());

  return {
    // place tells the light where the page put the providers and the lens.
    place(newTops, newLens) {
      tops = newTops;
      lens = newLens;
      cutAt = newLens[1] * 0.36;
      wake();
    },
    // state takes "ready", "waiting", "writing" or "dead" for each fibre.
    state(states) {
      speaker = states.indexOf("writing");
      states.forEach((s, i) => {
        goal[i] = { ready: 0.4, waiting: 0.2, writing: 1, dead: 0.25 }[s];
        if (s === "dead" && !dead[i]) burst(i);
        dead[i] = s === "dead";
      });
      wake();
    },
    // word sends one pulse down a fibre.
    word(line) {
      const free = pulses.find((p) => p.power <= 0);
      if (free && !still.matches) Object.assign(free, { line, y: -10, power: 1 });
    },
  };

  function burst(line) {
    if (still.matches) return;
    const t = 0.36;
    const x = tops[line] + (lens[0] + (line - 1) * 9 - tops[line]) * t * t * (3 - 2 * t);
    for (const s of sparks) {
      const angle = Math.random() * Math.PI * 2;
      const speed = 60 + Math.random() * 250;
      Object.assign(s, {
        x, y: cutAt, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed - 90,
        life: 0.55 + Math.random() * 0.45, line,
      });
    }
  }
};

// The same picture without WebGL: drawn once whenever something changes.
window.createFlatScene = function createFlatScene(old) {
  const canvas = old.cloneNode();
  old.replaceWith(canvas);
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const COLORS = ["#7cc4ff", "#ffb962", "#6ce8ae"];
  let tops = [0, 0, 0];
  let lens = [0, 0, 0, 0];
  let states = ["ready", "ready", "ready"];

  function line(color, width, glow, draw) {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.shadowColor = color;
    ctx.shadowBlur = glow;
    ctx.beginPath();
    draw();
    ctx.stroke();
  }

  function draw() {
    const box = canvas.getBoundingClientRect();
    const ratio = Math.min(devicePixelRatio || 1, 2);
    canvas.width = box.width * ratio;
    canvas.height = box.height * ratio;
    ctx.scale(ratio, ratio);
    ctx.lineCap = "round";
    const [cx, cy, half, r] = lens;
    const speaker = states.indexOf("writing");
    states.forEach((state, i) => {
      const x = cx + (i - 1) * 9;
      ctx.globalAlpha = { ready: 0.6, waiting: 0.4, writing: 1, dead: 0.35 }[state];
      ctx.setLineDash(state === "dead" ? [cy * 0.3, cy * 0.28, 999] : []);
      line(COLORS[i], state === "writing" ? 5 : 3.5, state === "writing" ? 22 : 0, () => {
        ctx.moveTo(tops[i], 0);
        ctx.bezierCurveTo(tops[i], cy * 0.55, x, cy * 0.45, x, cy - r);
      });
    });
    ctx.setLineDash([]);
    ctx.globalAlpha = speaker < 0 ? 0.35 : 1;
    const out = speaker < 0 ? "#a9c7c4" : COLORS[speaker];
    line(out, speaker < 0 ? 3.5 : 5, speaker < 0 ? 0 : 22, () => {
      ctx.moveTo(cx, cy + r);
      ctx.lineTo(cx, box.height);
    });
    ctx.globalAlpha = 1;
    const glass = ctx.createLinearGradient(0, cy - r, 0, cy + r);
    glass.addColorStop(0, "#4b767d");
    glass.addColorStop(0.35, "#17464f");
    glass.addColorStop(1, "#0f3a43");
    ctx.shadowColor = out;
    ctx.shadowBlur = speaker < 0 ? 0 : 18;
    ctx.fillStyle = glass;
    ctx.beginPath();
    ctx.roundRect(cx - half, cy - r, half * 2, r * 2, r);
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.lineWidth = 1.25;
    ctx.strokeStyle = "rgb(234 246 243 / .45)";
    ctx.stroke();
  }

  return {
    place(newTops, newLens) { tops = newTops; lens = newLens; draw(); },
    state(next) { states = next; draw(); },
    word() {},
  };
};
