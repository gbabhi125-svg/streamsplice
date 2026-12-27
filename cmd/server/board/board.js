// The switchboard. Three models each hold a cord. Whichever cord is in the
// jack is writing your answer, and pulling it out kills that model for real.
// Rebuild static/board.js with: npm install && npm run build
import * as THREE from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";

const COLORS = ["#1f6be0", "#f26a0a", "#12964f"];
const FACE = 0.45; // front of the board
const SOCKETS = [[-3.35, 2.35], [0, 2.35], [3.35, 2.35]];
const PARKS = [[-3.9, -1.9], [2.05, -1.9], [3.95, -1.9]];
const JACK = [0, -2.15];
const POINTS = 22;
const RINGS = 72;
const SIDES = 10;
const LONG = 7.1;
const SHORT = 3.0; // a dead cord winds itself in
const TAIL = 1.75; // where the cord leaves the plug
const UP = new THREE.Vector3(0, 1, 0);

export async function createBoard(canvas, { names, onPull, onTooSlow }) {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
  } catch {
    return null;
  }
  await Promise.all(["900 60px Archivo", "600 60px Archivo"].map((f) => document.fonts.load(f))).catch(() => {});

  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const scene = new THREE.Scene();
  const env = new THREE.PMREMGenerator(renderer);
  scene.environment = env.fromScene(new RoomEnvironment(), 0.03).texture;
  scene.environmentIntensity = 0.62;
  const camera = new THREE.PerspectiveCamera(27, 1, 1, 80);
  const sun = new THREE.DirectionalLight("#fff6e4", 2.7);
  sun.position.set(-6, 9, 13);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.radius = 5;
  sun.shadow.bias = -0.0006;
  sun.shadow.normalBias = 0.02;
  Object.assign(sun.shadow.camera, { left: -8, right: 8, top: 8, bottom: -8, near: 2, far: 34 });
  scene.add(sun);

  const rig = new THREE.Group();
  scene.add(rig);
  const add = (geometry, material, x = 0, y = 0, z = 0, parent = rig) => {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(x, y, z);
    mesh.castShadow = mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  };
  const std = (color, roughness, metalness = 0, more = {}) =>
    new THREE.MeshStandardMaterial({ color, roughness, metalness, ...more });
  const steel = std("#d9dcdf", 0.22, 1);
  const brass = std("#d9a93a", 0.26, 1);
  const black = std("#1a1a1a", 0.42);
  const hole = std("#050505", 0.95);

  // ---- the board
  const enamel = new THREE.MeshPhysicalMaterial({ color: "#f3f4ef", roughness: 0.38, clearcoat: 0.7, clearcoatRoughness: 0.22 });
  add(new RoundedBoxGeometry(10.9, 8.9, 0.8, 5, 0.4), black, 0, 0, -0.18);
  add(new RoundedBoxGeometry(10.4, 8.4, 0.9, 5, 0.3), enamel, 0, 0, 0);
  const wall = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), new THREE.ShadowMaterial({ opacity: 0.24 }));
  wall.position.z = -0.75;
  wall.receiveShadow = true;
  rig.add(wall);
  for (const [x, y, turn] of [[-4.8, 3.8, 0.4], [4.8, 3.8, 1.3], [-4.8, -3.8, 2.2], [4.8, -3.8, 0.9]]) {
    const screw = add(new THREE.CylinderGeometry(0.17, 0.19, 0.1, 24), steel, x, y, FACE + 0.02);
    screw.rotation.x = Math.PI / 2;
    const slot = add(new THREE.BoxGeometry(0.26, 0.035, 0.03), black, x, y, FACE + 0.07);
    slot.rotation.z = turn;
  }

  const ring = (x, y, r, tube, material, z = FACE) => add(new THREE.TorusGeometry(r, tube, 16, 44), material, x, y, z);
  const disc = (x, y, r, depth, material, z = FACE) => {
    const mesh = add(new THREE.CylinderGeometry(r, r, depth, 44), material, x, y, z);
    mesh.rotation.x = Math.PI / 2;
    return mesh;
  };

  function plate(width, height, draw) {
    const c = document.createElement("canvas");
    c.width = width * 200;
    c.height = height * 200;
    const texture = new THREE.CanvasTexture(c);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 8;
    const side = black;
    const mesh = add(new THREE.BoxGeometry(width, height, 0.07),
      [side, side, side, side, new THREE.MeshStandardMaterial({ map: texture, roughness: 0.45 }), side]);
    const paint = () => {
      const g = c.getContext("2d");
      g.fillStyle = "#161616";
      g.fillRect(0, 0, c.width, c.height);
      draw(g, c.width, c.height);
      texture.needsUpdate = true;
    };
    paint();
    return { mesh, paint };
  }

  let labels = names;
  const lamps = [];
  const plates = SOCKETS.map(([x, y], i) => {
    const p = plate(2.95, 0.86, (g, w, h) => {
      g.fillStyle = COLORS[i];
      g.fillRect(0, 0, h * 0.86, h);
      g.fillStyle = "#fff";
      g.textBaseline = "middle";
      g.textAlign = "center";
      g.font = `900 ${h * 0.72}px Archivo, sans-serif`;
      g.fillText("ABC"[i], h * 0.43, h * 0.54);
      g.textAlign = "left";
      let size = h * 0.36;
      const words = labels[i].split(" ");
      const rows = words.length > 1 ? [words[0], words.slice(1).join(" ")] : [labels[i]];
      g.font = `600 ${size}px Archivo, sans-serif`;
      rows.forEach((row, n) => g.fillText(row, h * 1.02, h * (rows.length > 1 ? 0.31 + n * 0.42 : 0.53)));
    });
    p.mesh.position.set(x, y + 1.18, FACE + 0.03);
    disc(x, y, 0.5, 0.14, black, FACE + 0.02);
    ring(x, y, 0.42, 0.1, std(COLORS[i], 0.35), FACE + 0.1);
    disc(x, y, 0.3, 0.1, hole, FACE + 0.08);
    const lamp = new THREE.MeshPhysicalMaterial({ color: "#7d2017", roughness: 0.12, clearcoat: 1, emissive: "#ff2a12", emissiveIntensity: 0 });
    add(new THREE.SphereGeometry(0.19, 24, 16), lamp, x + 1.12, y + 0.1, FACE + 0.06);
    ring(x + 1.12, y + 0.1, 0.2, 0.045, steel, FACE + 0.03);
    lamps.push(lamp);
    return p;
  });

  disc(...JACK, 1.02, 0.16, black, FACE + 0.03);
  disc(...JACK, 0.7, 0.26, steel, FACE + 0.06).geometry = new THREE.CylinderGeometry(0.7, 0.7, 0.26, 6);
  ring(...JACK, 0.42, 0.11, brass, FACE + 0.2);
  disc(...JACK, 0.34, 0.12, hole, FACE + 0.15);
  plate(3.1, 0.56, (g, w, h) => {
    g.fillStyle = "#fff";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.font = `800 ${h * 0.62}px Archivo, sans-serif`;
    g.fillText("Your answer", w / 2, h * 0.54);
  }).mesh.position.set(0, -3.62, FACE + 0.03);
  for (const [x, y] of PARKS) {
    ring(x, y, 0.32, 0.07, steel, FACE + 0.02);
    disc(x, y, 0.28, 0.06, hole, FACE + 0.01);
  }

  // ---- cords
  function braid(color) {
    const c = document.createElement("canvas");
    c.width = c.height = 64;
    const g = c.getContext("2d");
    g.fillStyle = color;
    g.fillRect(0, 0, 64, 64);
    g.lineWidth = 7;
    for (const [tone, lean] of [["rgb(0 0 0 / .26)", 1], ["rgb(255 255 255 / .22)", -1]]) {
      g.strokeStyle = tone;
      for (let i = -64; i <= 128; i += 32) {
        g.beginPath();
        g.moveTo(i, lean > 0 ? 0 : 64);
        g.lineTo(i + 64, lean > 0 ? 64 : 0);
        g.stroke();
      }
    }
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(34, 2);
    return t;
  }

  const lathe = (points) => new THREE.LatheGeometry(points.map(([r, y]) => new THREE.Vector2(r, y)), 36);
  const grip = [[0.001, 0], [0.38, 0], [0.4, 0.05]];
  for (let y = 0.12; y < 1.02; y += 0.15) grip.push([0.4, y], [0.4, y + 0.07], [0.365, y + 0.095], [0.365, y + 0.13]);
  grip.push([0.38, 1.1], [0.3, 1.26], [0.2, 1.3], [0.001, 1.3]);
  const gripShape = lathe(grip);
  const shaftShape = lathe([[0.001, -1.35], [0.1, -1.3], [0.17, -1.16], [0.1, -1.02], [0.17, -0.94], [0.17, -0.12], [0.3, -0.12], [0.3, 0], [0.001, 0]]);
  const reliefShape = lathe([[0.001, 1.28], [0.24, 1.28], [0.2, 1.5], [0.16, 1.76], [0.001, 1.76]]);

  const cords = COLORS.map((color, i) => {
    const plug = new THREE.Group();
    rig.add(plug);
    add(gripShape, std(color, 0.34), 0, 0, 0, plug);
    add(shaftShape, brass, 0, 0, 0, plug);
    add(reliefShape, black, 0, 0, 0, plug);
    const hit = new THREE.Mesh(new THREE.SphereGeometry(1.05), new THREE.MeshBasicMaterial({ visible: false }));
    hit.position.y = 0.6;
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
    const texture = braid(color);
    const mesh = add(geometry, new THREE.MeshStandardMaterial({ map: texture, roughness: 0.72 }));
    mesh.frustumCulled = false;

    const [sx, sy] = SOCKETS[i];
    const pos = new THREE.Vector3(PARKS[i][0], PARKS[i][1], FACE + 0.1);
    const points = Array.from({ length: POINTS }, (_, n) => {
      const p = new THREE.Vector3(sx, sy, FACE + 0.5).lerp(pos, n / (POINTS - 1));
      p.z += Math.sin((n / (POINTS - 1)) * Math.PI) * 1.6;
      return p;
    });
    return {
      plug, hit, geometry, points, pos,
      old: points.map((p) => p.clone()),
      vel: new THREE.Vector3(),
      up: new THREE.Vector3(0, 0.25, 1).normalize(),
      goal: "park", length: LONG, bulges: [], lane: 0.75 + i * 0.34,
    };
  });

  const v = Array.from({ length: 8 }, () => new THREE.Vector3());
  let held = null; // { line, x, y, moved, from }
  let jolt = 0;

  function aim(cord, i) {
    if (held?.line === i && held.moved) {
      v[0].set(held.x, held.y, FACE + 2.3);
      v[1].set(0.1, 0.75, 0.75).normalize();
      return;
    }
    const [x, y] = cord.goal === "park" ? PARKS[i] : JACK;
    const near = Math.hypot(cord.pos.x - x, cord.pos.y - y) < 0.3;
    // Go round in front of the board, line up, and only then push in.
    const out = cord.goal === "hover" || !near ? 1.9 : 0.12 + (cord.goal === "jack" ? 0.16 : 0);
    v[0].set(x, y, FACE + out);
    v[1].set(cord.goal === "park" ? 0 : (SOCKETS[i][0] - x) * 0.03, 0.2, 1).normalize();
  }

  function simulate(dt) {
    let motion = 0;
    cords.forEach((cord, i) => {
      const { points, old } = cord;
      const free = cord.goal === "dead" && !(held?.line === i);
      cord.length += ((cord.goal === "dead" ? SHORT : LONG) - cord.length) * Math.min(1, dt * 3.2);
      if (!free) {
        aim(cord, i);
        const stiff = held?.line === i ? 420 : 150;
        v[2].copy(v[0]).sub(cord.pos).multiplyScalar(stiff).addScaledVector(cord.vel, -2 * Math.sqrt(stiff) * 0.82);
        cord.vel.addScaledVector(v[2], dt);
        cord.pos.addScaledVector(cord.vel, dt);
        if (cord.pos.z < FACE + 0.1) { cord.pos.z = FACE + 0.1; cord.vel.z *= -0.2; }
        cord.up.lerp(v[1], Math.min(1, dt * 12)).normalize();
        motion = Math.max(motion, cord.vel.length());
      }
      const last = POINTS - 1;
      const seg = cord.length / last;
      for (let n = 2; n <= last; n++) {
        const p = points[n];
        v[3].copy(p).sub(old[n]).multiplyScalar(free ? 0.972 : 0.985);
        old[n].copy(p);
        p.add(v[3]);
        p.y -= 26 * dt * dt * (free && n > last - 3 ? 1.5 : 1);
        motion = Math.max(motion, v[3].length() / dt * 0.6);
      }
      points[0].set(SOCKETS[i][0], SOCKETS[i][1], FACE);
      points[1].set(SOCKETS[i][0], SOCKETS[i][1] - 0.05, FACE + seg);
      for (let k = 0; k < 16; k++) {
        if (!free) {
          points[last].copy(cord.pos).addScaledVector(cord.up, TAIL);
          points[last - 1].copy(points[last]).addScaledVector(cord.up, seg);
        }
        for (let n = 1; n < last; n++) {
          const a = points[n];
          const b = points[n + 1];
          v[4].copy(b).sub(a);
          const d = v[4].length() || 1e-4;
          v[4].multiplyScalar((d - seg) / d);
          const aFixed = n === 1 || (!free && n >= last - 1);
          const bFixed = !free && n + 1 >= last - 1;
          if (!aFixed) a.addScaledVector(v[4], bFixed ? 1 : 0.5);
          if (!bFixed) b.addScaledVector(v[4], aFixed ? -1 : -0.5);
        }
        for (let n = 2; n <= last; n++) {
          const floor = FACE + 0.16 + cord.lane * Math.sin((n / last) * Math.PI) * 0.6;
          if (points[n].z < floor) points[n].z = floor;
        }
      }
      if (free) {
        // The plug hangs from the end of its cord.
        v[5].copy(points[last - 2]).sub(points[last]).normalize();
        cord.up.lerp(v[5], Math.min(1, dt * 14)).normalize();
        cord.pos.copy(points[last]).addScaledVector(cord.up, -TAIL);
        if (cord.pos.z < FACE + 0.42) cord.pos.z = FACE + 0.42;
        cord.vel.set(0, 0, 0);
      }
      cord.bulges = cord.bulges.filter((b) => (b.at += dt * 1.5) < 1.05);
      if (cord.bulges.length) motion = Math.max(motion, 1);
    });
    jolt *= Math.exp(-dt * 7);
    return motion + Math.abs(jolt) * 20;
  }

  const curve = new THREE.CatmullRomCurve3([], false, "centripetal");
  function drawCord(cord) {
    curve.points = cord.points;
    const position = cord.geometry.attributes.position;
    const normal = cord.geometry.attributes.normal;
    v[6].set(1, 0, 0);
    for (let r = 0; r <= RINGS; r++) {
      const t = r / RINGS;
      curve.getPoint(t, v[0]);
      curve.getTangent(t, v[1]);
      v[6].addScaledVector(v[1], -v[6].dot(v[1])).normalize();
      v[7].crossVectors(v[1], v[6]);
      let radius = 0.135;
      for (const b of cord.bulges) radius += 0.13 * Math.exp(-(((t - b.at) / 0.022) ** 2));
      for (let s = 0; s <= SIDES; s++) {
        const angle = (s / SIDES) * Math.PI * 2;
        v[2].copy(v[6]).multiplyScalar(Math.cos(angle)).addScaledVector(v[7], Math.sin(angle));
        const at = r * (SIDES + 1) + s;
        normal.setXYZ(at, v[2].x, v[2].y, v[2].z);
        position.setXYZ(at, v[0].x + v[2].x * radius, v[0].y + v[2].y * radius, v[0].z + v[2].z * radius);
      }
    }
    position.needsUpdate = normal.needsUpdate = true;
    cord.plug.position.copy(cord.pos);
    cord.plug.quaternion.setFromUnitVectors(UP, cord.up);
  }

  // ---- camera, loop
  const look = { x: 0, y: 0, tx: 0, ty: 0 };
  let distance = 24;
  let detail = 1;
  let width = 0;
  let height = 0;
  function resize() {
    const box = canvas.parentElement.getBoundingClientRect();
    if (!box.width) return;
    width = box.width;
    height = box.height;
    renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2) * detail);
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    const half = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    distance = Math.max(11.3 / 2 / (half * camera.aspect), 9.7 / 2 / half) + 1.2;
    camera.updateProjectionMatrix();
    wake();
  }

  const clock = { last: 0, rest: 0, slow: 0, crawl: 0, frame: 0 };
  let stopped = false;
  let visible = true;
  let lit = -1;
  function render(now) {
    camera.position.set(look.x * 2.4 + 1.5, look.y * 1.4 + 4.6, Math.sqrt(distance * distance - 21));
    camera.lookAt(0, 0.02, 0.2);
    rig.rotation.set(jolt * 0.5, 0, jolt * 0.25);
    lamps.forEach((lamp, i) => {
      lamp.emissiveIntensity = i === lit ? 0.95 : 0;
      lamp.color.set(i === lit ? "#e01800" : "#7d2017");
    });
    cords.forEach(drawCord);
    renderer.render(scene, camera);
  }
  function tick(now) {
    clock.frame = 0;
    if (!visible || document.hidden) return;
    const gap = Math.min(now - clock.last, 100);
    clock.last = now;
    let motion = 0;
    if (still) {
      for (let n = 0; n < 500; n++) motion = simulate(1 / 120);
      render(now);
      return;
    }
    const steps = Math.max(1, Math.min(6, Math.round(gap / 8.33)));
    for (let n = 0; n < steps; n++) motion = Math.max(motion, simulate(1 / 120));
    look.x += (look.tx - look.x) * 0.07;
    look.y += (look.ty - look.y) * 0.07;
    motion += Math.abs(look.tx - look.x) * 4 + Math.abs(look.ty - look.y) * 4;
    render(now);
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
      if (detail < 0.7) sun.shadow.map?.setSize(1024, 1024);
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
  new ResizeObserver(resize).observe(canvas.parentElement);
  new IntersectionObserver(([e]) => { visible = e.isIntersecting; if (visible) wake(); }).observe(canvas);
  document.addEventListener("visibilitychange", wake);
  canvas.addEventListener("webglcontextlost", (e) => e.preventDefault());

  // ---- hands
  const ray = new THREE.Raycaster();
  const mouse = new THREE.Vector2();
  const desk = new THREE.Plane(new THREE.Vector3(0, 0, 1), -(FACE + 2.3));
  function pick(e) {
    const box = canvas.getBoundingClientRect();
    mouse.set(((e.clientX - box.left) / box.width) * 2 - 1, -((e.clientY - box.top) / box.height) * 2 + 1);
    ray.setFromCamera(mouse, camera);
    return ray.intersectObjects(cords.map((c) => c.hit))[0]?.object.userData.line ?? -1;
  }
  // A finger on a plug moves the plug. Anywhere else it scrolls the page.
  canvas.addEventListener("touchstart", (e) => { if (pick(e.touches[0]) >= 0) e.preventDefault(); }, { passive: false });
  canvas.addEventListener("pointerdown", (e) => {
    const line = pick(e);
    if (line < 0) return;
    canvas.setPointerCapture(e.pointerId);
    held = { line, x: cords[line].pos.x, y: cords[line].pos.y, moved: false, from: [e.clientX, e.clientY] };
    canvas.style.cursor = "grabbing";
    wake();
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!held) {
      if (e.pointerType === "mouse") {
        canvas.style.cursor = pick(e) >= 0 ? "grab" : "";
        look.tx = mouse.x;
        look.ty = mouse.y;
        wake();
      }
      return;
    }
    if (Math.hypot(e.clientX - held.from[0], e.clientY - held.from[1]) > 7) held.moved = true;
    pick(e);
    if (ray.ray.intersectPlane(desk, v[0])) {
      held.x = THREE.MathUtils.clamp(v[0].x, -5, 5);
      held.y = THREE.MathUtils.clamp(v[0].y, -4, 4);
    }
    const cord = cords[held.line];
    if (cord.goal === "jack" && held.moved && Math.hypot(held.x - JACK[0], held.y - JACK[1]) > 1.5) {
      const { line } = held;
      cord.goal = "pulled";
      onPull(line);
    }
    wake();
  });
  const drop = (e) => {
    if (!held) return;
    const { line, moved } = held;
    held = null;
    canvas.style.cursor = "";
    if (!moved && e.type === "pointerup") onPull(line);
    wake();
  };
  canvas.addEventListener("pointerup", drop);
  canvas.addEventListener("pointercancel", drop);
  canvas.addEventListener("pointerleave", () => { if (!held) { look.tx = look.ty = 0; wake(); } });

  let states = [];
  return {
    // state takes "ready", "waiting", "writing" or "dead" for each line.
    state(next) {
      const writing = next.indexOf("writing");
      const first = next.findIndex((s) => s !== "dead");
      const running = next.includes("waiting") || writing >= 0;
      next.forEach((s, i) => {
        const cord = cords[i];
        const before = cord.goal;
        if (s === "dead") cord.goal = "dead";
        else if (i === writing || (!running && i === first)) cord.goal = "jack";
        else if (writing < 0 && i === first) cord.goal = "hover";
        else cord.goal = "park";
        if (cord.goal === "dead" && before !== "dead") {
          jolt = 0.09;
          const side = i === 0 ? -1 : i === 2 ? 1 : 0.6;
          cord.old.forEach((p, n) => { if (n > 8) p.set(cord.points[n].x - side * 0.012, cord.points[n].y, cord.points[n].z - 0.09); });
          cord.bulges = [];
        }
        if (cord.goal === "jack" && before !== "jack" && states.length) jolt = -0.035;
      });
      lit = writing;
      states = next;
      wake();
    },
    // word sends one bulge down the cord that is writing.
    word(line) {
      const { bulges } = cords[line];
      if (!still && bulges.length < 9 && !(bulges.at(-1)?.at < 0.05)) bulges.push({ at: 0 });
      wake();
    },
    names(next) {
      labels = next;
      plates.forEach((p) => p.paint());
      wake();
    },
  };
}
