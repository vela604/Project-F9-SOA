// Retarded-time acoustic solver, entirely in ECEF (z is the polar axis). No DOM, no Web Audio.
// Emitter: { bodyId, posEcef, axisEcef (unit, exhaust direction), thrustN, veMps,
//   exitDiameterM, activeEngines, rhoSrc, engineFamily, altM? }
import { densityAt, speedOfSoundAt } from '../../world/atmosphere-us76.js';
import { EARTH, SIM_HZ } from '../../config/constants.js';

const SEA_LEVEL_DENSITY = densityAt(0);
const JUMP_S = 10;
const C_FLOOR = 200;
const DIRECTIVITY = [[0, -6], [30, -2], [55, 0], [90, -6], [135, -12], [180, -15]];

const clamp = (x, lo, hi) => Math.min(Math.max(x, lo), hi);
const num = (x, d = 0) => (Number.isFinite(x) ? x : d);

export const acousticPowerW = (thrustN, veMps) => 0.005 * 0.5 * Math.max(num(thrustN), 0) * Math.max(num(veMps), 0);

export function directivityDb(angleRad) {
  const deg = clamp(num(angleRad) * 180 / Math.PI, 0, 180);
  let i = 1;
  while (i < DIRECTIVITY.length - 1 && deg > DIRECTIVITY[i][0]) i += 1;
  const [x0, y0] = DIRECTIVITY[i - 1];
  const [x1, y1] = DIRECTIVITY[i];
  return y0 + (y1 - y0) * (deg - x0) / (x1 - x0);
}

export function airGain(rhoSrc) {
  const x = clamp((num(rhoSrc) / SEA_LEVEL_DENSITY - 1e-5) / (0.05 - 1e-5), 0, 1);
  return Math.sqrt(x * x * (3 - 2 * x));
}

export const cutoffHz = (distanceM) => clamp(2600 * (Math.max(num(distanceM), 20) / 1000) ** -0.9, 120, 16000);

export const peakFreqHz = (veMps, exitDiameterM, activeEngines) => (
  0.02 * num(veMps) / Math.max(num(exitDiameterM) * Math.sqrt(Math.max(num(activeEngines, 1), 1)), 0.1)
);

export const levelToDbfs = (lpDb) => Math.min(-14 + 0.5 * (lpDb - 130), -3);

export function effectiveSoundSpeed(altSrcM, altDstM) {
  const a = num(altSrcM);
  const b = num(altDstM);
  let sum = 0;
  for (let i = 0; i < 5; i += 1) sum += 1 / Math.max(speedOfSoundAt(a + (b - a) * (i / 4)), C_FLOOR);
  return 5 / sum;
}

// Height above the ellipsoid along the geocentric radius.
function altitudeOf(p) {
  const r = Math.hypot(p[0], p[1], p[2]);
  if (!(r > 0)) return 0;
  const s = p[2] / r;
  return r - 1 / Math.sqrt((1 - s * s) / (EARTH.a * EARTH.a) + (s * s) / (EARTH.b * EARTH.b));
}

const newSlot = () => ({
  tau: 0, posEcef: [0, 0, 0], axisEcef: [0, 0, 0], powerW: 0, thrustN: 0, veMps: 0,
  exitDiameterM: 0, activeEngines: 0, rhoSrc: 0, engineFamily: '', altM: 0, c: 0, cAlt: NaN,
});

const isFiring = (e) => e.thrustN > 0 && e.veMps > 0 && e.activeEngines !== 0;

function fill(slot, e, tau) {
  const firing = isFiring(e);
  slot.tau = tau;
  for (let i = 0; i < 3; i += 1) {
    slot.posEcef[i] = num(e.posEcef[i]);
    slot.axisEcef[i] = num(e.axisEcef?.[i]);
  }
  slot.thrustN = firing ? e.thrustN : 0;
  slot.veMps = num(e.veMps);
  slot.powerW = acousticPowerW(slot.thrustN, slot.veMps);
  slot.exitDiameterM = num(e.exitDiameterM);
  slot.activeEngines = firing ? num(e.activeEngines, 1) : 0;
  slot.rhoSrc = num(e.rhoSrc);
  slot.engineFamily = e.engineFamily ?? '';
  slot.altM = Number.isFinite(e.altM) ? e.altM : altitudeOf(slot.posEcef);
  slot.cAlt = NaN;
}

export function createAcousticPropagator({ sampleHz = 20, historySeconds = 300, maxBranches = 3 } = {}) {
  const capacity = Math.ceil(sampleHz * historySeconds);
  const rings = new Map();
  let lastTick = null;
  let lastT = 0;
  let lastEvalT = null;

  // The result object and its voices are reused by every evaluate() call.
  const out = { muted: false, voices: [], booms: [], totalLevelLinear: 0, shakeLevel: 0 };
  const voicePool = [];
  const boomPool = [];
  const branches = [];

  const at = (ring, i) => ring.slots[(ring.start + i) % capacity];
  function push(ring, e, tau) {
    let slot;
    if (ring.count > 0 && tau <= at(ring, ring.count - 1).tau) slot = at(ring, ring.count - 1);
    else if (ring.count < capacity) { slot = at(ring, ring.count); ring.count += 1; }
    else { slot = ring.slots[ring.start]; ring.start = (ring.start + 1) % capacity; }
    fill(slot, e, tau);
  }

  function recordSample({ tick, emitters = [] }) {
    const t = tick / SIM_HZ;
    const jumped = lastTick !== null && (tick < lastTick || t - lastT > JUMP_S);
    if (jumped) {
      rings.clear();
      lastEvalT = null;
    }
    lastTick = tick;
    lastT = t;
    for (const e of emitters) {
      let ring = rings.get(e.bodyId);
      if (!ring) {
        ring = { slots: Array.from({ length: capacity }, newSlot), start: 0, count: 0 };
        rings.set(e.bodyId, ring);
        if (jumped && isFiring(e)) {
          for (let k = capacity - 1; k > 0; k -= 1) push(ring, e, t - k / sampleHz);
        }
      }
      const prev = ring.count > 0 ? at(ring, ring.count - 1) : null;
      if (!prev || t - prev.tau >= 1 / sampleHz - 1e-9 || isFiring(e) !== prev.thrustN > 0) push(ring, e, t);
    }
    for (const [id, ring] of rings) {
      if (t - at(ring, ring.count - 1).tau > historySeconds) rings.delete(id);
    }
  }

  const angleFromAxis = (s, listener, d) => Math.acos(clamp((
    s.axisEcef[0] * (listener[0] - s.posEcef[0])
    + s.axisEcef[1] * (listener[1] - s.posEcef[1])
    + s.axisEcef[2] * (listener[2] - s.posEcef[2])) / Math.max(d, 1e-6), -1, 1));

  const distance = (s, p) => Math.hypot(s.posEcef[0] - p[0], s.posEcef[1] - p[1], s.posEcef[2] - p[2]);

  const soundDb = (s, d, angle) => (s.powerW > 0
    ? 10 * Math.log10(s.powerW / (4 * Math.PI * Math.max(d, 20) ** 2) / 1e-12) + directivityDb(angle)
    : 0);

  function arrival(s, listener, listenerAltM) {
    // Re-integrate the path only when the listener height has really changed.
    if (!(Math.abs(s.cAlt - listenerAltM) <= 50)) {
      s.c = effectiveSoundSpeed(s.altM, listenerAltM);
      s.cAlt = listenerAltM;
    }
    return s.tau + Math.max(distance(s, listener), 20) / s.c;
  }

  function addVoice(v) {
    const n = out.voices.length;
    const voice = voicePool[n] ?? (voicePool[n] = {});
    Object.assign(voice, v);
    out.voices.push(voice);
    out.totalLevelLinear += voice.levelLinear + 0.5 * voice.structureRumble;
  }

  function addBoom(bodyId, s, d, descending) {
    const strength = clamp(airGain(s.rhoSrc) * Math.sqrt(2000 / Math.max(d, 200)), 0, 1);
    if (!(strength > 0)) return;
    const n = out.booms.length;
    const boom = boomPool[n] ?? (boomPool[n] = {});
    // A returning booster is heard as three N-waves.
    Object.assign(boom, { bodyId, strength, distanceM: d, tauS: s.tau, count: descending ? 3 : 1 });
    out.booms.push(boom);
    out.shakeLevel = Math.max(out.shakeLevel, strength);
  }

  function ground(bodyId, ring, now, since, listener, listenerAltM, limit) {
    branches.length = 0;
    if (ring.count < 2) return;
    let s0 = at(ring, 0);
    let a0 = arrival(s0, listener, listenerAltM);
    let slope0 = 0;
    for (let i = 1; i < ring.count; i += 1) {
      const s1 = at(ring, i);
      const a1 = arrival(s1, listener, listenerAltM);
      const dtau = s1.tau - s0.tau;
      const slope = dtau > 0 ? (a1 - a0) / dtau : 0;
      // Fold in the arrival curve: a caustic, reaching the listener at time a0.
      if (slope0 < 0 && slope >= 0 && a0 > since && a0 <= now) {
        const descending = Math.hypot(...s1.posEcef) < Math.hypot(...s0.posEcef);
        addBoom(bodyId, s0, distance(s0, listener), descending);
      }
      const crosses = (a0 <= now && now < a1) || (a1 < now && now <= a0)
        || (i === ring.count - 1 && a1 === now);
      if (crosses && (s0.powerW > 0 || s1.powerW > 0)) {
        const f = a1 === a0 ? 0.5 : (now - a0) / (a1 - a0);
        const mix = (x, y) => x + (y - x) * f;
        const s = f < 0.5 ? (s0.powerW > 0 ? s0 : s1) : (s1.powerW > 0 ? s1 : s0);
        const d = mix(distance(s0, listener), distance(s1, listener));
        const power = mix(s0.powerW, s1.powerW);
        const rho = mix(s0.rhoSrc, s1.rhoSrc);
        const lpDb = soundDb({ axisEcef: s.axisEcef, powerW: power }, d, angleFromAxis(s, listener, d));
        const gAir = airGain(rho);
        const tau = mix(s0.tau, s1.tau);
        branches.push({
          bodyId, tauS: tau, delayS: now - tau, distanceM: d, levelDb: lpDb,
          levelLinear: power > 0 ? gAir * 10 ** (levelToDbfs(lpDb) / 20) : 0,
          doppler: clamp(1 / Math.max(Math.abs(slope), 1e-3), 0.25, 4),
          cutoffHz: cutoffHz(d), fPeakHz: peakFreqHz(s.veMps, s.exitDiameterM, s.activeEngines),
          gAir, structureRumble: 0, activeEngines: s.activeEngines, engineFamily: s.engineFamily,
        });
      }
      s0 = s1;
      a0 = a1;
      slope0 = slope;
    }
    branches.sort((a, b) => b.levelLinear - a.levelLinear);
    for (let i = 0; i < Math.min(branches.length, limit); i += 1) {
      const v = branches[i];
      addVoice(v);
      if (v.levelLinear > 0) out.shakeLevel = Math.max(out.shakeLevel, clamp((v.levelDb - 90) / 50, 0, 1) * v.gAir);
    }
  }

  // Onboard and cinematic: the latest state, no delay.
  function direct(bodyId, ring, listener, onboard) {
    const s = at(ring, ring.count - 1);
    if (!(s.powerW > 0)) return;
    const d = onboard ? 0 : distance(s, listener);
    const gAir = airGain(s.rhoSrc);
    const lpDb = soundDb(s, 50, onboard ? Math.PI / 2 : angleFromAxis(s, listener, distance(s, listener)));
    const levelLinear = 10 ** (levelToDbfs(lpDb) / 20) * (onboard ? gAir : 1 / (1 + d / 2000));
    const structureRumble = onboard ? 0.25 * clamp(Math.sqrt(s.thrustN / 8e6), 0.2, 1) : 0;
    addVoice({
      bodyId, tauS: s.tau, delayS: 0, distanceM: d, levelDb: lpDb, levelLinear, doppler: 1,
      cutoffHz: cutoffHz(Math.min(d, 1000)), fPeakHz: peakFreqHz(s.veMps, s.exitDiameterM, s.activeEngines),
      gAir, structureRumble, activeEngines: s.activeEngines, engineFamily: s.engineFamily,
    });
    out.shakeLevel = Math.max(out.shakeLevel, onboard ? clamp(s.thrustN / 8e6, 0.1, 1) : levelLinear);
  }

  function evaluate({
    simTimeS, listenerEcef, listenerAltM = 0, mode = 'ground', onboardBodyId = null,
    cinematicFx = 'high', warp = 1, paused = false,
  }) {
    out.muted = paused || warp > 1;
    out.voices.length = 0;
    out.booms.length = 0;
    out.totalLevelLinear = 0;
    out.shakeLevel = 0;
    const gap = lastEvalT === null ? NaN : simTimeS - lastEvalT;
    const since = gap >= 0 && gap <= JUMP_S ? lastEvalT : simTimeS - 0.05;
    lastEvalT = simTimeS;
    const limit = cinematicFx === 'low' ? 1 : maxBranches;
    for (const [id, ring] of rings) {
      if (mode === 'ground') ground(id, ring, simTimeS, since, listenerEcef, listenerAltM, limit);
      else if (mode !== 'onboard' || id === onboardBodyId) direct(id, ring, listenerEcef, mode === 'onboard');
    }
    return out;
  }

  return { recordSample, evaluate, bodyIds: () => [...rings.keys()], sampleCount: (id) => rings.get(id)?.count ?? 0 };
}
