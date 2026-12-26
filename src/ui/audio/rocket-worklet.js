// Procedural rocket synth. No imports: loads as an AudioWorklet module and in Node.
const CEILING = 0.7079; // -3 dBFS
const TAU = 2 * Math.PI;

const clamp = (x, lo, hi) => Math.min(Math.max(x, lo), hi);
const param = (x, d, lo, hi) => (Number.isFinite(x) ? clamp(x, lo, hi) : d);

export function createPrng(seed = 1337) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const biquad = () => ({ b0: 0, a1: 0, a2: 0, x1: 0, x2: 0, y1: 0, y2: 0 });
// Constant-peak-gain bandpass.
function tune(f, hz, q, sr) {
  const w = TAU * clamp(hz, 20, sr * 0.45) / sr;
  const alpha = Math.sin(w) / (2 * q);
  f.b0 = alpha / (1 + alpha);
  f.a1 = -2 * Math.cos(w) / (1 + alpha);
  f.a2 = (1 - alpha) / (1 + alpha);
}
function run(f, x) {
  const y = f.b0 * (x - f.x2) - f.a1 * f.y1 - f.a2 * f.y2;
  f.x2 = f.x1; f.x1 = x; f.y2 = f.y1; f.y1 = y;
  return y;
}
const pole = (hz, sr) => 1 - Math.exp(-TAU * Math.min(hz, sr * 0.45) / sr);

// Smooth random walk in [-1, 1].
const wander = () => ({ value: 0, mid: 0, target: 0, left: 0 });
function step(w, hz, sr, rand) {
  if (w.left <= 0) {
    w.target = rand() * 2 - 1;
    w.left = Math.floor(sr / hz);
  }
  w.left -= 1;
  const k = pole(hz, sr);
  w.mid += (w.target - w.mid) * k;
  w.value += (w.mid - w.value) * k;
  return w.value;
}

export function createRocketSynthState({ sampleRate = 48000, seed = 1337 } = {}) {
  return {
    sr: sampleRate, rand: createPrng(seed),
    brown: 0, pink: 0, band1: biquad(), band2: biquad(), bass: biquad(), am: wander(), flutter: wander(),
    env: 0, tail: 0, decay: 0, c1: 0, c2: 0, low1: 0, low2: 0, air1: 0, air2: 0,
    rum1: 0, rum2: 0, phase: 0, gain: 0, rumble: 0, fc: 0,
    boomArmed: true, boomLeft: 0, boomT: -1, boomGain: 0,
  };
}

export function renderRocketAudioBlock(state, outFloat32, params = {}) {
  const s = state;
  const { sr, rand } = s;
  const level = param(params.level, 0, 0, 1);
  const doppler = param(params.doppler, 1, 0.25, 4);
  const fPeak = param(params.fPeakHz, 60, 5, 2000) * doppler;
  const distanceM = param(params.distanceM, 200, 0, 1e7);
  const fc = param(params.cutoffHz,
    clamp(2600 * (Math.max(distanceM, 20) / 1000) ** -0.9, 120, 16000), 20, 20000);
  const crackle = param(params.crackle, 1, 0, 1);
  const rumbleTarget = param(params.structureRumble, 0, 0, 1);
  const boom = param(params.boomTrigger, 0, 0, 1);
  const lowTier = params.lowTier === true;

  if (boom > 0 && s.boomArmed) {
    s.boomLeft = Math.round(param(params.boomCount, 1, 1, 3));
    s.boomGain = 0.6 * boom;
    s.boomT = 0;
  }
  s.boomArmed = !(boom > 0);

  tune(s.band1, fPeak, 0.9, sr);
  tune(s.band2, fPeak * 2.7, 0.9, sr);
  tune(s.bass, 220, 0.8, sr);
  if (!(s.fc > 0)) s.fc = fc;
  const smooth = 1 - Math.exp(-1 / (0.02 * sr));
  const rate = clamp(120 * doppler, 50, 300 * doppler);
  const kTail = pole(120, sr);
  const kLow = pole(120, sr);
  const kRum = pole(90, sr);
  const depth = clamp(distanceM / 2000, 0, 1);
  const boomLen = Math.round(0.1 * sr);
  const boomGap = Math.round(0.16 * sr);

  for (let i = 0; i < outFloat32.length; i += 1) {
    s.gain += (level - s.gain) * smooth;
    s.rumble += (rumbleTarget - s.rumble) * smooth;
    s.fc += (fc - s.fc) * smooth;

    // Layer 1: roar.
    const white = rand() * 2 - 1;
    s.brown = 0.996 * s.brown + 0.05 * white;
    s.pink = 0.9 * s.pink + 0.2 * white;
    const source = s.brown + 0.5 * s.pink;
    const am = 1 + 0.35 * step(s.am, 5, sr, rand);
    const res = run(s.band1, source) + 0.7 * run(s.band2, source);
    let body = (1.6 * res + 0.25 * source) * am;

    // Layer 3: harmonics a phone speaker can play.
    if (!lowTier) {
      s.low1 += (s.brown - s.low1) * kLow;
      s.low2 += (s.low1 - s.low2) * kLow;
      body += 0.8 * run(s.bass, Math.tanh(3 * s.low2 + 0.6) - Math.tanh(0.6));
    }

    // Layer 2: skewed crackle, clustered on roar crests.
    if (rand() < (rate * (res > 0 ? 1.7 : 0.3)) / sr) {
      s.env = Math.max(s.env, Math.min((1 - rand()) ** -0.5, 7) * 0.9);
      s.decay = Math.exp(-1 / ((0.002 + 0.002 * rand()) * sr));
    }
    s.env *= s.decay;
    s.tail += (s.env - s.tail) * kTail;
    const kC = pole(2 * s.fc, sr);
    s.c1 += (s.env - 0.9 * s.tail - s.c1) * kC;
    s.c2 += (s.c1 - s.c2) * kC;

    // Air absorption.
    const kAir = pole(s.fc, sr);
    s.air1 += (body - s.air1) * kAir;
    s.air2 += (s.air1 - s.air2) * kAir;
    let mix = s.air2 + crackle * s.c2;

    // Layer 4: distance turbulence flutter.
    if (!lowTier) mix *= 10 ** ((3 * depth * step(s.flutter, 1, sr, rand)) / 20);
    let x = mix * s.gain;

    // Structure-borne rumble: not airborne, so no level or air filter.
    s.rum1 += (white - s.rum1) * kRum;
    s.rum2 += (s.rum1 - s.rum2) * kRum;
    s.phase = (s.phase + (TAU * 38) / sr) % TAU;
    x += s.rumble * (3 * s.rum2 + 0.3 * Math.sin(s.phase));

    // N-wave: fast rise, linear fall through zero, fast recovery.
    if (s.boomLeft > 0) {
      if (s.boomT < boomLen) {
        const u = s.boomT / boomLen;
        const edge = Math.min(1, u / 0.02, (1 - u) / 0.02);
        x += s.boomGain * (1 - 2 * u) * edge;
      }
      s.boomT += 1;
      if (s.boomT >= boomGap) { s.boomT = 0; s.boomLeft -= 1; }
    }

    const y = CEILING * Math.tanh(x / CEILING);
    outFloat32[i] = Number.isFinite(y) ? clamp(y, -CEILING, CEILING) : 0;
  }
  return outFloat32;
}

if (typeof AudioWorkletProcessor !== 'undefined' && typeof registerProcessor === 'function') {
  class RocketAudioProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super();
      const opts = options?.processorOptions ?? {};
      this.state = createRocketSynthState({ sampleRate: globalThis.sampleRate, seed: opts.seed });
      this.params = { lowTier: opts.lowTier === true, level: 0 };
      this.alive = true;
      this.port.onmessage = ({ data }) => {
        if (data?.type === 'dispose') this.alive = false;
        else Object.assign(this.params, data);
      };
    }

    process(inputs, outputs) {
      const channels = outputs[0];
      if (channels?.length) {
        renderRocketAudioBlock(this.state, channels[0], this.params);
        for (let c = 1; c < channels.length; c += 1) channels[c].set(channels[0]);
        this.params.boomTrigger = 0;
      }
      return this.alive;
    }
  }
  registerProcessor('rocket-audio-processor', RocketAudioProcessor);
}
