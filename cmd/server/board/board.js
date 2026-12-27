// The switchboard: an operator's desk in the colour of the page. Three models
// each hold a cord, and whichever cord is in the jack is writing your answer.
// Every word lights one lamp in the colour of its writer.
// Rebuild static/board.js with: npm install && npm run build
import * as THREE from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";

const COLORS = ["#1862e6", "#ff6d00", "#0c9a4a"];
const GLOW = ["#0a55ff", "#ff4a00", "#00b84a"];
const YELLOW = "#ffc800";
const COLS = 25, ROWS = 8, LAMPS = COLS * ROWS;
const STATIONS = [-3.9, 0, 3.9];
const HOLES = STATIONS.map((x) => x - 1.3);
const HZ = 1.75;      // where the plugs stand on the shelf
const EDGE = 3.0;     // front of the shelf
const FOOT = -2.05;   // bottom of the desk
const JACK = [0, 4.75];
const REACH = 3.3;    // how far in front of the panel a plug travels
const S = 0.84;       // plug size
const TAIL = 1.76 * S;
const STAND = 1.3 * S;
const POINTS = 24, RINGS = 90, SIDES = 12;
const HANG = 2.05;    // cord a dead plug hangs from
const UP = new THREE.Vector3(0, 1, 0);
const PHASE = Math.PI / 10; // brings a digit to the middle of its window

export async function createBoard(canvas, { names, onPull, onPlug, onTooSlow, sound }) {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
  } catch {
    return null;
  }
  await Promise.all(["900 60px Archivo", "600 60px Archivo"].map((f) => document.fonts.load(f))).catch(() => {});

  const frame = canvas.parentElement;
  const hands = canvas.closest(".hero") || frame; // cords leave the frame, so listen wider
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = 1;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;

  const scene = new THREE.Scene();
  scene.environment = studio(renderer);
  scene.environmentIntensity = 0.72;
  const camera = new THREE.PerspectiveCamera(24, 1, 5, 90);
  const sun = new THREE.DirectionalLight("#ffffff", 2.1);
  sun.position.set(-8, 13, 14);
  sun.target.position.set(0, 2, 0);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.radius = 7;
  sun.shadow.bias = -0.0005;
  sun.shadow.normalBias = 0.025;
  Object.assign(sun.shadow.camera, { left: -10, right: 10, top: 9, bottom: -9, near: 2, far: 42 });
  const flash = new THREE.PointLight("#ffe2a8", 0, 14, 1.6);
  flash.position.set(JACK[0], JACK[1], 1.4);

  const rig = new THREE.Group();
  scene.add(sun, sun.target, flash, rig);

  const add = (geometry, material, x = 0, y = 0, z = 0, parent = rig) => {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(x, y, z);
    mesh.castShadow = mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  };
  const std = (color, roughness, metalness = 0, more = {}) =>
    new THREE.MeshStandardMaterial({ color, roughness, metalness, ...more });
  const painted = (width, height, draw, scale = 160) => {
    const c = document.createElement("canvas");
    c.width = Math.round(width * scale);
    c.height = Math.round(height * scale);
    const texture = new THREE.CanvasTexture(c);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 8;
    const paint = () => {
      const g = c.getContext("2d");
      g.setTransform(scale, 0, 0, scale, 0, 0);
      draw(g, width, height);
      texture.needsUpdate = true;
    };
    paint();
    return { texture, paint };
  };

  const grain = noise();
  const enamel = new THREE.MeshPhysicalMaterial({ color: YELLOW, roughness: 0.42, clearcoat: 1, clearcoatRoughness: 0.16 });
  const steel = std("#d5d8db", 0.2, 1);
  const brass = std("#e8bd52", 0.2, 1);
  const rubber = std("#191919", 0.5);
  const bakelite = new THREE.MeshPhysicalMaterial({ color: "#161514", roughness: 0.3, clearcoat: 0.8, clearcoatRoughness: 0.12 });
  const hole = std("#030303", 1);

  // ---- the desk
  add(new RoundedBoxGeometry(12.5, 8.75, 1.9, 6, 0.42), enamel, 0, 2.32, -0.98);          // back
  add(new RoundedBoxGeometry(12.5, 2.05, 4.2, 6, 0.36), enamel, 0, FOOT / 2, EDGE - 2.1); // shelf
  // The boxes above do not cast shadows. Slightly smaller, invisible ones do, or
  // the wall right behind an edge would be dark and show as a dotted line.
  for (const box of rig.children) box.castShadow = false;
  const ghost = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false });
  add(new THREE.BoxGeometry(12.1, 8.35, 1.5), ghost, 0, 2.32, -1);
  add(new THREE.BoxGeometry(12.1, 1.7, 3.7), ghost, 0, FOOT / 2, EDGE - 2.1);
  const wall = new THREE.Mesh(new THREE.PlaneGeometry(60, 40), new THREE.ShadowMaterial({ opacity: 0.2 }));
  wall.position.z = -2;
  wall.receiveShadow = true;
  rig.add(wall);

  const FACE = { w: 11.4, h: 6.2, y: 3.22 };
  const lampAt = (n) => [(n % COLS - (COLS - 1) / 2) * 0.42, 3.24 - Math.floor(n / COLS) * 0.38];
  const face = painted(FACE.w, FACE.h, (g, w, h) => {
    const X = (x) => x + w / 2, Y = (y) => FACE.y + h / 2 - y;
    g.fillStyle = "#1a1918";
    g.fillRect(0, 0, w, h);
    g.strokeStyle = "#e9e4d3";
    g.lineWidth = 0.028;
    g.beginPath();
    g.roundRect(X(-5.35), Y(3.56), 10.7, 3.3, 0.16);
    g.stroke();
    g.fillStyle = "#e9e4d3";
    g.textBaseline = "middle";
    g.textAlign = "center";
    g.font = "700 .25px Archivo, sans-serif";
    g.fillText("Your answer", X(0), Y(5.92));
    g.fillText("Words", X(3.7), Y(3.86));
    g.fillText("Characters a second", X(-3.7), Y(3.86));
  });
  add(new RoundedBoxGeometry(FACE.w, FACE.h, 0.2, 3, 0.07), bakelite, 0, FACE.y, -0.08);
  const skin = add(new THREE.PlaneGeometry(FACE.w - 0.14, FACE.h - 0.14),
    std("#fff", 0.62, 0.1, { map: face.texture, bumpMap: grain, bumpScale: 1.1 }), 0, FACE.y, 0.024);
  skin.castShadow = false;
  const screw = (x, y, z, turn, flat = false) => {
    const head = add(new THREE.CylinderGeometry(0.13, 0.14, 0.09, 20), steel, x, y, z);
    if (!flat) head.rotation.x = Math.PI / 2;
    const slot = add(new THREE.BoxGeometry(0.2, 0.03, 0.02), rubber, 0, 0.046, 0, head);
    slot.rotation.set(-Math.PI / 2, 0, turn);
  };
  for (const [x, y, t] of [[-5.42, 6.02, 0.4], [5.42, 6.02, 1.3], [-5.5, 0.42, 2.2], [5.5, 0.42, 0.9]]) screw(x, y, 0.06, t);

  const round = (r, depth, material, x, y, z, sides = 48) => {
    const mesh = add(new THREE.CylinderGeometry(r, r, depth, sides), material, x, y, z);
    mesh.rotation.x = Math.PI / 2;
    return mesh;
  };
  const ring = (r, tube, material, x, y, z) => add(new THREE.TorusGeometry(r, tube, 18, 56), material, x, y, z);

  // the jack
  ring(0.88, 0.1, brass, ...JACK, 0.06);
  round(0.86, 0.14, bakelite, ...JACK, 0.06);
  round(0.62, 0.3, steel, ...JACK, 0.12, 6);
  ring(0.4, 0.12, brass, ...JACK, 0.28);
  round(0.33, 0.1, hole, ...JACK, 0.24);

  // the meter
  const METER = [-3.7, 4.92];
  add(new RoundedBoxGeometry(3.1, 1.72, 0.3, 4, 0.12), bakelite, ...METER, 0.1);
  const dial = painted(2.8, 1.42, (g, w, h) => {
    const back = g.createRadialGradient(w / 2, h, 0.2, w / 2, h, w * 0.7);
    back.addColorStop(0, "#fff6d8");
    back.addColorStop(1, "#f4dfa0");
    g.fillStyle = back;
    g.fillRect(0, 0, w, h);
    g.translate(w / 2, h + 0.35);
    g.textAlign = "center";
    g.strokeStyle = g.fillStyle = "#17150f";
    for (let n = 0; n <= 24; n++) {
      const a = needleAngle(n * 5);
      g.save();
      g.rotate(-a);
      g.lineWidth = n % 4 ? 0.018 : 0.036;
      g.beginPath();
      g.moveTo(0, -1.36);
      g.lineTo(0, n % 4 ? -1.45 : -1.52);
      g.stroke();
      if (n % 8 === 0) {
        g.font = "800 .2px Archivo, sans-serif";
        g.fillText(String(n * 5), 0, -1.12);
      }
      g.restore();
    }
    g.lineWidth = 0.02;
    g.beginPath();
    g.arc(0, 0, 1.36, -Math.PI / 2 - needleAngle(0), -Math.PI / 2 - needleAngle(120));
    g.stroke();
  }, 220);
  const dialFace = add(new THREE.PlaneGeometry(2.8, 1.42), std("#fff", 0.6, 0, { map: dial.texture }), ...METER, 0.26);
  dialFace.castShadow = false;
  const needle = new THREE.Group();
  needle.position.set(METER[0], METER[1] - 0.71 - 0.35, 0.33);
  rig.add(needle);
  add(new THREE.BoxGeometry(0.035, 1.12, 0.02), std("#d3200c", 0.4), 0, 0.9, 0, needle);
  add(new RoundedBoxGeometry(2.86, 0.3, 0.16, 3, 0.05), bakelite, METER[0], METER[1] - 0.66, 0.33);
  const glass = add(new THREE.PlaneGeometry(2.86, 1.46),
    new THREE.MeshPhysicalMaterial({ transparent: true, opacity: 0.12, roughness: 0.02, metalness: 0, color: "#fff" }), ...METER, 0.42);
  glass.castShadow = glass.receiveShadow = false;

  // the counter
  const COUNTER = [3.7, 4.92];
  add(new RoundedBoxGeometry(3.1, 1.72, 0.3, 4, 0.12), bakelite, ...COUNTER, 0.1);
  add(new RoundedBoxGeometry(2.64, 1.24, 0.1, 3, 0.04), hole, ...COUNTER, 0.22);
  const digits = document.createElement("canvas");
  digits.width = 2048;
  digits.height = 256;
  {
    const g = digits.getContext("2d");
    g.fillStyle = "#f6f2e4";
    g.fillRect(0, 0, 2048, 256);
    g.fillStyle = "#17150f";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.font = "850 215px Archivo, sans-serif";
    for (let n = 0; n < 10; n++) {
      g.save();
      g.translate((n + 0.5) * 204.8, 128);
      g.rotate(Math.PI / 2);
      g.fillText(String(n), 0, 12);
      g.restore();
    }
  }
  const digitMap = new THREE.CanvasTexture(digits);
  digitMap.colorSpace = THREE.SRGBColorSpace;
  digitMap.anisotropy = 8;
  const drums = [0, 1, 2].map((n) => {
    const drum = new THREE.Group();
    drum.position.set(COUNTER[0] + (1 - n) * 0.84, COUNTER[1], -0.28);
    rig.add(drum);
    const barrel = add(new THREE.CylinderGeometry(0.88, 0.88, 0.78, 60, 1, true), std("#fff", 0.5, 0, { map: digitMap }), 0, 0, 0, drum);
    barrel.rotation.z = Math.PI / 2;
    return { drum, turn: 0 };
  });

  // the lamps
  const lamps = new THREE.InstancedMesh(new THREE.SphereGeometry(0.13, 18, 12), std("#fff", 0.16, 0), LAMPS);
  lamps.material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace("#include <emissivemap_fragment>",
      "float lit = max(vColor.r, max(vColor.g, vColor.b)); totalEmissiveRadiance += vColor * smoothstep(.12, .7, lit) * .62;");
  };
  const collars = new THREE.InstancedMesh(new THREE.TorusGeometry(0.145, 0.026, 8, 22), steel, LAMPS);
  const halo = painted(1, 1, (g) => {
    const r = g.createRadialGradient(0.5, 0.5, 0.05, 0.5, 0.5, 0.5);
    r.addColorStop(0, "rgb(255 255 255 / .75)");
    r.addColorStop(0.3, "rgb(255 255 255 / .28)");
    r.addColorStop(1, "rgb(255 255 255 / 0)");
    g.fillStyle = r;
    g.fillRect(0, 0, 1, 1);
  }, 64);
  const halos = new THREE.InstancedMesh(new THREE.PlaneGeometry(0.95, 0.95),
    new THREE.MeshBasicMaterial({ map: halo.texture, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }), LAMPS);
  const place = new THREE.Matrix4();
  const tint = new THREE.Color();
  for (let n = 0; n < LAMPS; n++) {
    const [x, y] = lampAt(n);
    lamps.setMatrixAt(n, place.makeTranslation(x, y, 0.07));
    collars.setMatrixAt(n, place.makeTranslation(x, y, 0.05));
    halos.setMatrixAt(n, place.makeTranslation(x, y, 0.24));
    lamps.setColorAt(n, tint.set("#000"));
    halos.setColorAt(n, tint);
  }
  lamps.receiveShadow = collars.receiveShadow = true;
  rig.add(collars, lamps, halos);
  const OFF = new THREE.Color("#2c2723");
  const HOT = GLOW.map((c) => new THREE.Color(c)).concat(new THREE.Color("#fff4cf"));
  const wanted = new Int8Array(LAMPS).fill(-1); // -1 off, 0 to 2 a writer, 3 a join
  const heat = new Float32Array(LAMPS);
  const hue = new Int8Array(LAMPS);

  // the shelf
  add(new RoundedBoxGeometry(11.9, 0.1, 2.2, 3, 0.04), std("#1b1a19", 0.6, 0.1, { bumpMap: grain, bumpScale: 1 }), 0, 0.02, 1.62);
  let labels = names;
  const jewels = [];
  const plates = STATIONS.map((x, i) => {
    const p = painted(2.66, 1.02, (g, w, h) => {
      g.fillStyle = "#171615";
      g.fillRect(0, 0, w, h);
      g.fillStyle = COLORS[i];
      g.fillRect(0, 0, 0.86, h);
      g.fillStyle = "#fff";
      g.textBaseline = "middle";
      g.textAlign = "center";
      g.font = "900 .8px Archivo, sans-serif";
      g.fillText("ABC"[i], 0.43, h * 0.54);
      g.textAlign = "left";
      const at = labels[i].indexOf(" ");
      const rows = at > 0 ? [labels[i].slice(0, at), labels[i].slice(at + 1)] : [labels[i]];
      g.font = "680 .33px Archivo, sans-serif";
      rows.forEach((row, n) => g.fillText(row, 1, h * (rows.length > 1 ? 0.31 + n * 0.4 : 0.53)));
    }, 200);
    const front = std("#fff", 0.42, 0, { map: p.texture });
    add(new THREE.BoxGeometry(2.66, 1.02, 0.08), [rubber, rubber, rubber, rubber, front, rubber], x + 0.42, FOOT / 2 - 0.02, EDGE + 0.03);
    const [hx] = [HOLES[i]];
    const rim = ring(0.4, 0.09, brass, hx, 0.09, HZ);
    rim.rotation.x = Math.PI / 2;
    add(new THREE.CylinderGeometry(0.36, 0.36, 0.05, 40), hole, hx, 0.07, HZ);
    const jewel = new THREE.MeshPhysicalMaterial({ color: COLORS[i], roughness: 0.08, clearcoat: 1, emissive: GLOW[i], emissiveIntensity: 0 });
    add(new THREE.SphereGeometry(0.24, 28, 18), jewel, x + 0.42, 0.13, 2.2);
    const collar = ring(0.26, 0.06, steel, x + 0.42, 0.09, 2.2);
    collar.rotation.x = Math.PI / 2;
    jewels.push(jewel);
    return p;
  });

  // ---- cords
  const lathe = (points) => new THREE.LatheGeometry(points.map(([r, y]) => new THREE.Vector2(r * S, y * S)), 40);
  const grip = [[0.001, 0], [0.4, 0], [0.42, 0.05]];
  for (let y = 0.12; y < 1.02; y += 0.15) grip.push([0.42, y], [0.42, y + 0.07], [0.375, y + 0.095], [0.375, y + 0.13]);
  grip.push([0.4, 1.1], [0.32, 1.26], [0.2, 1.3], [0.001, 1.3]);
  const gripShape = lathe(grip);
  const shaftShape = lathe([[0.001, -1.35], [0.1, -1.3], [0.18, -1.16], [0.1, -1.02], [0.18, -0.94], [0.18, -0.58], [0.15, -0.56], [0.15, -0.5], [0.18, -0.48], [0.18, -0.12], [0.31, -0.12], [0.31, 0], [0.001, 0]]);
  const reliefShape = lathe([[0.001, 1.28], [0.25, 1.28], [0.21, 1.5], [0.16, 1.76], [0.001, 1.76]]);

  const cords = COLORS.map((color, i) => {
    const plug = new THREE.Group();
    rig.add(plug);
    add(gripShape, new THREE.MeshPhysicalMaterial({ color, roughness: 0.32, clearcoat: 0.7, clearcoatRoughness: 0.2 }), 0, 0, 0, plug);
    add(shaftShape, brass, 0, 0, 0, plug);
    add(reliefShape, rubber, 0, 0, 0, plug);
    const hit = new THREE.Mesh(new THREE.SphereGeometry(1.05), new THREE.MeshBasicMaterial({ visible: false }));
    hit.position.y = 0.35;
    hit.userData.line = i;
    plug.add(hit);

    const geometry = new THREE.BufferGeometry();
    const count = (RINGS + 1) * (SIDES + 1);
    geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(count * 3), 3));
    geometry.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(count * 3), 3));
    const uv = new Float32Array(count * 2);
    const index = [];
    for (let r = 0; r <= RINGS; r++) {
      for (let s = 0; s <= SIDES; s++) {
        const at = r * (SIDES + 1) + s;
        uv.set([r / RINGS, s / SIDES], at * 2);
        if (r < RINGS && s < SIDES) index.push(at, at + SIDES + 1, at + 1, at + 1, at + SIDES + 1, at + SIDES + 2);
      }
    }
    geometry.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
    geometry.setIndex(index);
    const [map, bumpMap] = braid(color);
    const mesh = add(geometry, new THREE.MeshStandardMaterial({ map, bumpMap, bumpScale: 2.2, roughness: 0.7 }));
    mesh.frustumCulled = false;

    const pos = new THREE.Vector3(HOLES[i], STAND, HZ);
    const points = Array.from({ length: POINTS }, () => new THREE.Vector3(HOLES[i], 0, HZ));
    return {
      plug, hit, mesh, geometry, points, pos, map, bumpMap,
      old: points.map((p) => p.clone()),
      vel: new THREE.Vector3(),
      up: new THREE.Vector3(0, -1, 0),
      goal: "park", length: 0.5, bulges: [], landed: true, loose: false,
    };
  });

  const v = Array.from({ length: 8 }, () => new THREE.Vector3());
  let held = null; // { line, x, y, moved, from }
  let jolt = 0;

  const over = (cord, i) => Math.abs(cord.pos.x - HOLES[i]) < 0.28 && Math.abs(cord.pos.z - HZ) < 0.3;

  function aim(cord, i) {
    const { pos } = cord;
    if (held?.line === i && held.moved) {
      v[0].set(held.x, held.y, REACH);
      v[1].set(0, -0.6, 0.75).normalize();
      return;
    }
    if (pos.y < 0.7 && pos.z > EDGE - 0.2) { // it hangs in front of the desk
      v[0].set(pos.x, 2.2, EDGE + 1);
      v[1].set(0, -1, 0.2).normalize();
      return;
    }
    if (cord.goal === "park") {
      v[0].set(HOLES[i], over(cord, i) ? STAND : 3.1, HZ);
      v[1].set(0, -1, 0);
      return;
    }
    if (over(cord, i) && pos.y < 2.1) { // lift it out of its hole first
      v[0].set(HOLES[i], 2.9, HZ + 0.25);
      v[1].set(0, -1, 0.15).normalize();
      return;
    }
    const near = Math.hypot(pos.x - JACK[0], pos.y - JACK[1]) < 0.3 && cord.up.z > 0.8;
    v[0].set(...JACK, cord.goal === "hover" || !near ? 2.1 : 0.42);
    v[1].set(0, -0.14, 1).normalize();
  }

  function simulate(dt) {
    let motion = 0;
    cords.forEach((cord, i) => {
      const { points, old } = cord;
      const last = POINTS - 1;
      const free = cord.goal === "dead" && held?.line !== i;
      if (!free) {
        aim(cord, i);
        const stiff = held?.line === i ? 420 : 120;
        v[2].copy(v[0]).sub(cord.pos).multiplyScalar(stiff).addScaledVector(cord.vel, -2 * Math.sqrt(stiff) * 0.8);
        cord.vel.addScaledVector(v[2], dt);
        cord.pos.addScaledVector(cord.vel, dt);
        if (cord.goal === "jack" && cord.pos.z < 0.42) {
          if (!cord.landed) land(cord);
          cord.pos.z = 0.42;
          cord.vel.z *= -0.15;
        }
        if (cord.goal === "park" && over(cord, i) && cord.pos.y < STAND) { cord.pos.y = STAND; cord.vel.y *= -0.18; }
        cord.up.lerp(v[1], Math.min(1, dt * 9)).normalize();
        motion = Math.max(motion, cord.vel.length());
        cord.loose = false;
      }
      const parked = cord.goal === "park" && over(cord, i) && cord.pos.y < STAND + 0.5;
      cord.mesh.visible = !(parked && cord.pos.y < STAND + 0.02 && !free);

      v[4].set(HOLES[i], 0, HZ);
      v[5].copy(cord.pos).addScaledVector(cord.up, TAIL);
      const span = v[5].distanceTo(v[4]);
      const want = free ? HANG : parked ? 0.6 : span * 1.13 + 0.5;
      cord.length += (want - cord.length) * Math.min(1, dt * (free ? 4.2 : 9));
      if (!free) cord.length = Math.max(cord.length, span * 1.02);
      const seg = cord.length / last;

      for (let n = 2; n <= last; n++) {
        const p = points[n];
        v[3].copy(p).sub(old[n]).multiplyScalar(free ? 0.985 : 0.98);
        old[n].copy(p);
        p.add(v[3]);
        p.y -= 24 * dt * dt * (free && n > last - 3 ? 1.5 : 1);
        // The weight of a dead plug drags it over the edge of the shelf.
        if (free && n > last - 9 && p.z < EDGE + 0.35 && p.y < 1.6) p.z += 11 * dt * dt;
        motion = Math.max(motion, (v[3].length() / dt) * 0.6);
      }
      points[0].set(HOLES[i], -0.35, HZ);
      points[1].set(HOLES[i], 0.02, HZ);
      for (let k = 0; k < 18; k++) {
        if (!free) {
          points[last].copy(cord.pos).addScaledVector(cord.up, TAIL);
          points[last - 1].copy(points[last]).addScaledVector(cord.up, seg);
        }
        for (let n = 1; n < last; n++) {
          const a = points[n], b = points[n + 1];
          v[4].copy(b).sub(a);
          const d = v[4].length() || 1e-4;
          v[4].multiplyScalar((d - seg) / d);
          const aFixed = n === 1 || (!free && n >= last - 1);
          const bFixed = !free && n + 1 >= last - 1;
          if (!aFixed) a.addScaledVector(v[4], bFixed ? 1 : 0.5);
          if (!bFixed) b.addScaledVector(v[4], aFixed ? -1 : -0.5);
        }
        if (parked) continue;
        for (let n = 2; n <= last; n++) {
          const p = points[n];
          if (p.z < 0.4) p.z = 0.4;
          if (p.y < 0.19 && p.z < EDGE + 0.15) {
            if (0.19 - p.y < EDGE + 0.15 - p.z) p.y = 0.19;
            else p.z = EDGE + 0.15;
          }
        }
      }
      if (free) {
        // The plug hangs from the end of its cord.
        v[5].copy(points[last - 2]).sub(points[last]).normalize();
        cord.up.lerp(v[5], Math.min(1, dt * 11)).normalize();
        cord.pos.copy(points[last]).addScaledVector(cord.up, -TAIL);
        if (cord.pos.y < 0 && cord.pos.z < EDGE + 0.42) cord.pos.z = EDGE + 0.42;
        if (cord.pos.z < 0.5) cord.pos.z = 0.5;
        cord.vel.set(0, 0, 0);
      }
      cord.bulges = cord.bulges.filter((b) => (b.at += dt * 1.5) < 1.05);
      if (cord.bulges.length) motion = Math.max(motion, 1);
    });

    // sparks
    for (const s of sparks) {
      if (s.life <= 0) continue;
      s.life -= dt;
      s.vel.y -= 16 * dt;
      s.pos.addScaledVector(s.vel, dt);
      if (s.pos.y < 0.1 && s.pos.z < EDGE) { s.pos.y = 0.1; s.vel.y *= -0.35; }
      motion = Math.max(motion, 1);
    }
    flash.intensity *= Math.exp(-dt * 11);
    jolt *= Math.exp(-dt * 7);

    // meter: the needle has weight, so it swings past and settles
    rate *= Math.exp(-dt * 2.2);
    swing += ((needleAngle(Math.min(rate, 124)) - lean) * 60 - swing * 9) * dt;
    lean += swing * dt;
    motion = Math.max(motion, Math.abs(swing) * 2);
    drums.forEach((d, n) => {
      const target = Math.floor(count / 10 ** n) * ((Math.PI * 2) / 10);
      d.turn += (target - d.turn) * Math.min(1, dt * 13);
      motion = Math.max(motion, Math.abs(target - d.turn) * 3);
    });
    return motion + Math.abs(jolt) * 20;
  }

  let rate = 0, lean = needleAngle(0), swing = 0;
  let count = 0;

  const sparkMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.05, 0.05, 0.16),
    new THREE.MeshBasicMaterial({ color: "#fff3c4", toneMapped: false }), 34);
  sparkMesh.frustumCulled = false;
  rig.add(sparkMesh);
  const sparks = Array.from({ length: 34 }, () => ({ life: 0, pos: new THREE.Vector3(), vel: new THREE.Vector3() }));
  const helper = new THREE.Object3D();
  function drawSparks() {
    sparks.forEach((s, n) => {
      helper.position.copy(s.pos);
      helper.scale.setScalar(s.life > 0 ? Math.min(1, s.life * 3) : 0);
      helper.lookAt(s.pos.x + s.vel.x, s.pos.y + s.vel.y, s.pos.z + s.vel.z);
      helper.updateMatrix();
      sparkMesh.setMatrixAt(n, helper.matrix);
    });
    sparkMesh.instanceMatrix.needsUpdate = true;
  }
  function burst() {
    if (still) return;
    for (const s of sparks) {
      const a = Math.random() * Math.PI * 2, f = 2 + Math.random() * 6;
      s.life = 0.35 + Math.random() * 0.75;
      s.pos.set(JACK[0], JACK[1], 0.5);
      s.vel.set(Math.cos(a) * f, Math.sin(a) * f + 2.5, 2 + Math.random() * 6);
    }
    flash.intensity = 130;
  }
  function land(cord) {
    cord.landed = true;
    jolt = -0.03;
    sound?.plugIn();
  }

  const lampClock = { test: still ? 9 : -0.4 };
  function drawLamps(dt, now) {
    let busy = false;
    const testing = lampClock.test < 1.9;
    if (testing) { lampClock.test += dt; busy = true; }
    for (let n = 0; n < LAMPS; n++) {
      let want = wanted[n];
      if (testing) {
        // Like a real desk, it tests its lamps when it is switched on.
        const at = lampClock.test * 26 - (n % COLS) - Math.floor(n / COLS) * 0.7;
        want = at > 0 && at < 9 ? Math.floor(at / 3) : -1;
      } else if (n === cursor && running && !still) {
        want = Math.floor(now / 260) % 2 ? Math.max(0, lit) : -1;
        busy = true;
      }
      if (want >= 0) hue[n] = want;
      const goal = want >= 0 ? 1 : 0;
      if (heat[n] === goal && !lampClock.all) continue;
      heat[n] += (goal - heat[n]) * Math.min(1, dt * (goal ? 26 : 9));
      if (Math.abs(goal - heat[n]) < 0.004) heat[n] = goal;
      else busy = true;
      lamps.setColorAt(n, tint.copy(OFF).lerp(HOT[hue[n]], heat[n]));
      halos.setColorAt(n, tint.copy(HOT[hue[n]]).multiplyScalar(heat[n] * 0.5));
      lamps.instanceColor.needsUpdate = halos.instanceColor.needsUpdate = true;
    }
    lampClock.all = false;
    return busy;
  }
  lampClock.all = true;

  const curve = new THREE.CatmullRomCurve3([], false, "centripetal");
  function drawCord(cord) {
    cord.plug.position.copy(cord.pos);
    cord.plug.quaternion.setFromUnitVectors(UP, cord.up);
    if (!cord.mesh.visible) return;
    curve.points = cord.points;
    cord.map.repeat.x = cord.bumpMap.repeat.x = Math.max(2, cord.length * 5);
    const position = cord.geometry.attributes.position;
    const normal = cord.geometry.attributes.normal;
    v[6].set(1, 0, 0);
    for (let r = 0; r <= RINGS; r++) {
      const t = r / RINGS;
      curve.getPoint(t, v[0]);
      curve.getTangent(t, v[1]);
      v[6].addScaledVector(v[1], -v[6].dot(v[1])).normalize();
      v[7].crossVectors(v[1], v[6]);
      let radius = 0.14;
      for (const b of cord.bulges) radius += 0.12 * Math.exp(-(((t - b.at) / 0.02) ** 2));
      for (let s = 0; s <= SIDES; s++) {
        const angle = (s / SIDES) * Math.PI * 2;
        v[2].copy(v[6]).multiplyScalar(Math.cos(angle)).addScaledVector(v[7], Math.sin(angle));
        const at = r * (SIDES + 1) + s;
        normal.setXYZ(at, v[2].x, v[2].y, v[2].z);
        position.setXYZ(at, v[0].x + v[2].x * radius, v[0].y + v[2].y * radius, v[0].z + v[2].z * radius);
      }
    }
    position.needsUpdate = normal.needsUpdate = true;
  }

  // ---- camera. The desk is fitted to its place in the page, and the canvas is
  // larger than that place, so that a cord can swing out over the page.
  const look = { x: 0, y: 0, tx: 0, ty: 0, near: 0 };
  const CORNERS = [[-6.25, 6.7, 0], [6.25, 6.7, 0], [-6.25, FOOT, EDGE], [6.25, FOOT, EDGE], [6.25, 6.7, -1.9]].map((c) => new THREE.Vector3(...c));
  let distance = 34, detail = 1;
  function stand(d) {
    camera.position.set((0.16 + look.x * 0.07) * d, 2.3 + (0.27 + look.y * 0.05) * d, 0.94 * d);
    camera.lookAt(look.near * 0.25, 2.12 + look.near * 0.6, 0.6);
  }
  function resize() {
    const box = frame.getBoundingClientRect();
    const own = canvas.getBoundingClientRect();
    if (!box.width || !own.width) return;
    const ratio = Math.min(devicePixelRatio || 1, 2, Math.sqrt(3.4e6 / (own.width * own.height)));
    renderer.setPixelRatio(ratio * detail);
    renderer.setSize(own.width, own.height, false);
    camera.clearViewOffset();
    camera.aspect = box.width / box.height;
    camera.updateProjectionMatrix();
    const saved = { ...look };
    look.x = look.y = look.near = 0;
    let lo = 14, hi = 90;
    for (let n = 0; n < 22; n++) {
      const mid = (lo + hi) / 2;
      stand(mid);
      camera.updateMatrixWorld();
      const fits = CORNERS.every((c) => { v[0].copy(c).project(camera); return Math.abs(v[0].x) < 0.985 && Math.abs(v[0].y) < 0.985; });
      if (fits) hi = mid; else lo = mid;
    }
    distance = hi;
    Object.assign(look, saved);
    camera.setViewOffset(box.width, box.height, own.left - box.left, own.top - box.top, own.width, own.height);
    wake();
  }

  const clock = { last: 0, rest: 0, slow: 0, crawl: 0, frame: 0 };
  let stopped = false, visible = true;
  let lit = -1, running = false, cursor = -1;
  function render() {
    stand(distance * (1 - look.near * 0.055));
    rig.rotation.set(jolt * 0.4, 0, jolt * 0.22);
    jewels.forEach((jewel, i) => { jewel.emissiveIntensity = i === lit ? 0.8 : 0; });
    needle.rotation.z = lean;
    drums.forEach((d) => { d.drum.rotation.x = d.turn + PHASE; });
    cords.forEach(drawCord);
    drawSparks();
    renderer.render(scene, camera);
  }
  function tick(now) {
    clock.frame = 0;
    if (!visible || document.hidden) return;
    const gap = Math.min(now - clock.last, 100);
    clock.last = now;
    let motion = 0;
    if (still) {
      for (let n = 0; n < 700; n++) motion = simulate(1 / 120);
      for (let n = 0; n < 60; n++) drawLamps(1 / 20, now);
      render();
      return;
    }
    const steps = Math.max(1, Math.min(6, Math.round(gap / 8.33)));
    for (let n = 0; n < steps; n++) motion = Math.max(motion, simulate(1 / 120));
    if (drawLamps(gap / 1000, now)) motion = Math.max(motion, 1);
    look.x += (look.tx - look.x) * 0.06;
    look.y += (look.ty - look.y) * 0.06;
    look.near += ((running ? 1 : 0) - look.near) * 0.035;
    motion += Math.abs(look.tx - look.x) * 4 + Math.abs(look.ty - look.y) * 4 + Math.abs((running ? 1 : 0) - look.near) * 6;
    render();
    clock.slow = gap > 30 ? clock.slow + 1 : 0;
    // No graphics card, or nearly none: hand over to the flat drawing.
    clock.crawl = gap > 95 ? clock.crawl + 1 : 0;
    if (clock.crawl > 8) {
      stopped = true;
      renderer.dispose();
      onTooSlow();
      return;
    }
    if (clock.slow > 12 && detail > 0.5) {
      detail *= 0.8;
      clock.slow = 0;
      if (detail < 0.7) { sun.shadow.mapSize.set(1024, 1024); sun.shadow.map?.dispose(); sun.shadow.map = null; }
      resize();
    }
    // When nothing moves, stop drawing and let the phone rest.
    clock.rest = motion < 0.12 ? clock.rest + 1 : 0;
    if (clock.rest < 40) clock.frame = requestAnimationFrame(tick);
  }
  function wake() {
    clock.rest = 0;
    if (clock.frame || stopped) return;
    clock.last = performance.now() - 8;
    clock.frame = requestAnimationFrame(tick);
  }
  new ResizeObserver(resize).observe(frame);
  new IntersectionObserver(([e]) => { visible = e.isIntersecting; if (visible) wake(); }).observe(canvas);
  document.addEventListener("visibilitychange", wake);
  canvas.addEventListener("webglcontextlost", (e) => e.preventDefault());

  // ---- hands
  const ray = new THREE.Raycaster();
  const mouse = new THREE.Vector2();
  const desk = new THREE.Plane(new THREE.Vector3(0, 0, 1), -REACH);
  function pick(e) {
    const box = canvas.getBoundingClientRect();
    mouse.set(((e.clientX - box.left) / box.width) * 2 - 1, -((e.clientY - box.top) / box.height) * 2 + 1);
    ray.setFromCamera(mouse, camera);
    if (e.target?.closest?.("button, input, textarea, label, a")) return -1;
    return ray.intersectObjects(cords.map((c) => c.hit))[0]?.object.userData.line ?? -1;
  }
  const nearJack = () => Math.hypot(held.x - JACK[0], held.y - JACK[1]) < 1.7;
  // A finger on a plug moves the plug. Anywhere else it scrolls the page.
  hands.addEventListener("touchstart", (e) => {
    const t = e.touches[0];
    if (!stopped && pick({ clientX: t.clientX, clientY: t.clientY, target: e.target }) >= 0) e.preventDefault();
  }, { passive: false });
  hands.addEventListener("pointerdown", (e) => {
    const line = stopped || e.button ? -1 : pick(e);
    if (line < 0) return;
    e.preventDefault();
    hands.setPointerCapture(e.pointerId);
    held = { line, x: cords[line].pos.x, y: cords[line].pos.y, moved: false, from: [e.clientX, e.clientY] };
    hands.style.cursor = "grabbing";
    wake();
  });
  hands.addEventListener("pointermove", (e) => {
    if (stopped) return;
    if (!held) {
      if (e.pointerType === "mouse") {
        hands.style.cursor = pick(e) >= 0 ? "grab" : "";
        look.tx = THREE.MathUtils.clamp(mouse.x, -1, 1);
        look.ty = THREE.MathUtils.clamp(mouse.y, -1, 1);
        wake();
      }
      return;
    }
    if (Math.hypot(e.clientX - held.from[0], e.clientY - held.from[1]) > 7) held.moved = true;
    pick(e);
    if (ray.ray.intersectPlane(desk, v[0])) {
      held.x = THREE.MathUtils.clamp(v[0].x, -8, 6.5);
      held.y = THREE.MathUtils.clamp(v[0].y, -1.5, 7);
    }
    const cord = cords[held.line];
    if (cord.goal === "jack" && held.moved && !nearJack()) {
      const { line } = held;
      cord.goal = "pulled";
      onPull(line);
    }
    wake();
  });
  const drop = (e) => {
    if (!held) return;
    const { line, moved } = held;
    const plugged = moved && !running && nearJack() && e.type === "pointerup";
    held = null;
    hands.style.cursor = "";
    if (e.type === "pointerup" && !moved) onPull(line);
    else if (plugged) onPlug(line);
    else if (cords[line].goal === "pulled") cords[line].goal = "dead";
    wake();
  };
  hands.addEventListener("pointerup", drop);
  hands.addEventListener("pointercancel", drop);
  hands.addEventListener("pointerleave", () => { if (!held) { look.tx = look.ty = 0; wake(); } });

  resize();
  return {
    // state takes "ready", "waiting", "writing" or "dead" for each line.
    state(next) {
      const writing = next.indexOf("writing");
      const first = next.findIndex((s) => s !== "dead");
      running = next.includes("waiting") || writing >= 0;
      next.forEach((s, i) => {
        const cord = cords[i];
        const before = cord.goal;
        if (s === "dead") cord.goal = "dead";
        else if (i === writing) cord.goal = "jack";
        else if (running && writing < 0 && i === first) cord.goal = "hover";
        else cord.goal = "park";
        if (cord.goal === "jack" && before !== "jack") cord.landed = false;
        if (cord.goal === "dead" && before !== "dead") {
          const inJack = before === "jack" || before === "pulled";
          cord.old.forEach((p, n) => {
            const f = n / (POINTS - 1);
            p.copy(cord.points[n]);
            p.x -= (i - 1 || 0.4) * 0.012 * f;
            p.y -= 0.02 * f;
            p.z -= (inJack ? 0.075 : 0.05) * f;
          });
          if (!inJack) { // it was standing in its hole, so pay out some cord
            cord.points.forEach((p, n) => { p.lerpVectors(v[0].set(HOLES[i], 0.2, HZ), v[1].copy(cord.pos).addScaledVector(cord.up, TAIL).setY(1.2).setZ(EDGE), n / (POINTS - 1)); cord.old[n].copy(p); });
            cord.length = 1.4;
          }
          cord.bulges = [];
          if (inJack) { jolt = 0.075; burst(); }
          sound?.plugOut(inJack);
        }
      });
      lit = writing;
      wake();
    },
    // begin clears the lamps for a new answer.
    begin() {
      wanted.fill(-1);
      lampClock.test = 9;
      count = 0;
      cursor = 0;
      wake();
    },
    // word reports how many words there are now, and who wrote the newest.
    word(line, words, characters) {
      while (cursor < Math.min(words, LAMPS)) wanted[cursor++] = line;
      count = words;
      rate += characters * 2.2;
      const { bulges } = cords[line];
      if (!still && bulges.length < 9 && !(bulges.at(-1)?.at < 0.06)) bulges.push({ at: 0 });
      wake();
    },
    end() { cursor = -1; wake(); },
    names(next) {
      labels = next;
      plates.forEach((p) => p.paint());
      wake();
    },
  };
}

function needleAngle(rate) { return 0.82 - (rate / 120) * 1.64; }

// studio is what the metal reflects: a warm room with three large soft lights.
function studio(renderer) {
  const room = new THREE.Scene();
  const panel = (w, h, power, color, x, y, z) => {
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(color).multiplyScalar(power), side: THREE.DoubleSide }));
    mesh.position.set(x, y, z);
    mesh.lookAt(0, 0, 0);
    room.add(mesh);
  };
  room.add(new THREE.Mesh(new THREE.BoxGeometry(40, 30, 40),
    new THREE.MeshBasicMaterial({ color: new THREE.Color("#d9d4c4").multiplyScalar(0.5), side: THREE.BackSide })));
  panel(40, 40, 0.6, "#ffd34a", 0, -14.5, 0);
  panel(17, 9, 7, "#ffffff", -7, 13, 8);
  panel(3, 17, 6, "#ffffff", 17, 4, 9);
  panel(4, 12, 4, "#eaf1ff", -18, 3, 5);
  panel(22, 2.2, 5, "#ffffff", 0, 6, 18);
  const maker = new THREE.PMREMGenerator(renderer);
  return maker.fromScene(room, 0.02).texture;
}

// noise is the crinkle in the black paint.
function noise() {
  const c = document.createElement("canvas");
  c.width = c.height = 256;
  const g = c.getContext("2d");
  g.fillStyle = "#808080";
  g.fillRect(0, 0, 256, 256);
  for (let n = 0; n < 5200; n++) {
    const tone = Math.random() < 0.5 ? 40 : 215;
    g.fillStyle = `rgb(${tone} ${tone} ${tone} / .33)`;
    g.beginPath();
    g.arc(Math.random() * 256, Math.random() * 256, 0.6 + Math.random() * 1.5, 0, 7);
    g.fill();
  }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(5, 3);
  return t;
}

// braid draws the woven cotton of a cord: its colours, and how it stands up.
function braid(color) {
  return [false, true].map((bump) => {
    const c = document.createElement("canvas");
    c.width = c.height = 64;
    const g = c.getContext("2d");
    g.fillStyle = bump ? "#555" : color;
    g.fillRect(0, 0, 64, 64);
    g.lineWidth = 9;
    const tones = bump ? ["#fff", "#aaa"] : ["rgb(255 255 255 / .2)", "rgb(0 0 0 / .3)"];
    tones.forEach((tone, k) => {
      g.strokeStyle = tone;
      for (let i = -64; i <= 128; i += 32) {
        g.beginPath();
        g.moveTo(i, k ? 0 : 64);
        g.lineTo(i + 64, k ? 64 : 0);
        g.stroke();
      }
    });
    const t = new THREE.CanvasTexture(c);
    if (!bump) t.colorSpace = THREE.SRGBColorSpace;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(30, 2);
    return t;
  });
}
