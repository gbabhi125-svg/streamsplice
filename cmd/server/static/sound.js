// The sounds of the desk, made on the spot. Off until the visitor asks for them.
let audio = null;
let hiss = null;
let on = false;

function start() {
  audio ||= new AudioContext();
  audio.resume();
  if (hiss) return;
  hiss = audio.createBuffer(1, audio.sampleRate / 2, audio.sampleRate);
  const data = hiss.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
}

function burst(frequency, seconds, volume, after = 0, q = 1.2) {
  const at = audio.currentTime + after;
  const source = audio.createBufferSource();
  source.buffer = hiss;
  const filter = audio.createBiquadFilter();
  filter.type = "bandpass";
  filter.frequency.value = frequency;
  filter.Q.value = q;
  const gain = audio.createGain();
  gain.gain.setValueAtTime(volume, at);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + seconds);
  source.connect(filter).connect(gain).connect(audio.destination);
  source.start(at, Math.random() * 0.2, seconds + 0.02);
}

function tone(from, to, seconds, volume, after = 0, type = "sine") {
  const at = audio.currentTime + after;
  const source = audio.createOscillator();
  source.type = type;
  source.frequency.setValueAtTime(from, at);
  source.frequency.exponentialRampToValueAtTime(to, at + seconds);
  const gain = audio.createGain();
  gain.gain.setValueAtTime(volume, at);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + seconds);
  source.connect(gain).connect(audio.destination);
  source.start(at);
  source.stop(at + seconds + 0.02);
}

const play = (make) => (...args) => { if (on && audio) make(...args); };

export const sound = {
  toggle() {
    on = !on;
    if (on) start();
    return on;
  },
  plugIn: play(() => {
    burst(3400, 0.018, 0.5);
    tone(210, 70, 0.11, 0.5, 0.012);
    burst(900, 0.05, 0.35, 0.02);
  }),
  plugOut: play((live) => {
    burst(2100, 0.03, 0.55);
    tone(330, 120, 0.07, 0.35);
    if (!live) return;
    for (let i = 0; i < 9; i++) burst(3000 + Math.random() * 4000, 0.02 + Math.random() * 0.04, 0.3 * Math.random(), 0.02 + Math.random() * 0.28, 3);
    tone(95, 45, 0.3, 0.4, 0.38);
  }),
  key: play(() => {
    burst(1700 + Math.random() * 1300, 0.018, 0.11, 0, 2.5);
    tone(190, 120, 0.02, 0.05);
  }),
  bell: play(() => {
    for (const [f, v] of [[1568, 0.14], [3140, 0.06], [4710, 0.03]]) tone(f, f * 0.998, 1.1, v);
  }),
};
