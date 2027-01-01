/**
 * ZADS-5E (B7): deterministic sensor noise models.
 *
 * Pure, dependency-free (only config/math are permitted in the sensor layer). PRNG streams are
 * seedable and splittable so per-body/per-sensor noise is reproducible and order-independent.
 */

import { DT } from '../config/constants.js';

const UINT32 = 4294967296;
const NORMAL_SPARE_MAX = 64;

function hashTag(text) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/**
 * Deterministic Mulberry32 PRNG with normal() (Box-Muller) and split(tag) independent streams.
 * @param {number} seed  integer seed
 */
export function createPrng(seed = 0) {
  let state = (Number.isFinite(seed) ? Math.trunc(seed) : 0) >>> 0;
  let spare = null;
  let spareCount = 0;

  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / UINT32;
  };

  const normal = () => {
    if (spare !== null) {
      const value = spare;
      spare = null;
      return value;
    }
    let u1 = next();
    if (u1 < 1e-12) u1 = 1e-12;
    const u2 = next();
    const mag = Math.sqrt(-2 * Math.log(u1));
    spare = mag * Math.sin(2 * Math.PI * u2);
    spareCount += 1;
    return mag * Math.cos(2 * Math.PI * u2);
  };

  const split = (tag = '') => {
    const mixed = (state ^ hashTag(String(tag)) ^ Math.imul(spareCount + 1, 0x9e3779b1)) >>> 0;
    return createPrng(mixed);
  };

  return {
    get seed() { return state >>> 0; },
    next,
    normal,
    split,
    getState: () => [state, spare, spareCount],
    setState: (saved) => { [state, spare, spareCount] = saved; },
  };
}

function clonePlain(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(clonePlain);
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = clonePlain(v);
  return out;
}

function perturb3(arr, sigma, rng) {
  if (!Array.isArray(arr) || !(sigma > 0)) return arr;
  return arr.map((v) => v + rng.normal() * sigma);
}

/**
 * Create a sensor-model callback `(observation, bodyId) => observation`.
 * mode 'ideal' leaves values unchanged and sets nav.source='ideal';
 * mode 'estimated' adds deterministic per-body Gaussian noise and sets nav.source='estimated'.
 */
export function createSensorModel({
  mode = 'ideal',
  seed = 0,
  imuAccelSigma = 0,
  imuGyroSigma = 0,
  navPosSigma = 0,
  navVelSigma = 0,
} = {}) {
  if (mode !== 'ideal' && mode !== 'estimated') {
    throw new RangeError(`createSensorModel: mode must be 'ideal' or 'estimated', got "${String(mode)}"`);
  }
  const streams = new Map();
  const streamFor = (bodyId) => {
    let s = streams.get(bodyId);
    if (!s) {
      s = {
        imu: createPrng(seed >>> 0).split(`body:${bodyId}:imu`),
        navPos: createPrng(seed >>> 0).split(`body:${bodyId}:navPos`),
        navVel: createPrng(seed >>> 0).split(`body:${bodyId}:navVel`),
      };
      streams.set(bodyId, s);
    }
    return s;
  };

  const model = function sensorModel(obs, bodyId = obs?.bodyId ?? '') {
    if (!obs || typeof obs !== 'object') return obs;
    if (mode === 'ideal') {
      const out = clonePlain(obs);
      if (out.nav && typeof out.nav === 'object') out.nav.source = 'ideal';
      return out;
    }
    const out = clonePlain(obs);
    const streamsForBody = streamFor(bodyId);
    if (out.imu && typeof out.imu === 'object') {
      const samples = Number.isFinite(out.imu.samples) && out.imu.samples > 0 ? out.imu.samples : 1;
      const periodS = samples * DT;
      if (out.imu.specificForceBody) {
        out.imu.specificForceBody = perturb3(out.imu.specificForceBody, imuAccelSigma, streamsForBody.imu);
        // Specific-force noise [m/s^2] integrates to a velocity increment [m/s] over the sample period.
        out.imu.dvBody = out.imu.specificForceBody.map((a) => a * periodS);
      }
      if (out.imu.gyroBody) {
        out.imu.gyroBody = perturb3(out.imu.gyroBody, imuGyroSigma, streamsForBody.imu);
        // Gyro noise [rad/s] integrates to an angle increment [rad] over the sample period.
        out.imu.dthetaBody = out.imu.gyroBody.map((w) => w * periodS);
      }
    }
    if (out.nav && typeof out.nav === 'object') {
      out.nav.source = 'estimated';
      if (out.nav.positionEci) out.nav.positionEci = perturb3(out.nav.positionEci, navPosSigma, streamsForBody.navPos);
      if (out.nav.velocityEci) out.nav.velocityEci = perturb3(out.nav.velocityEci, navVelSigma, streamsForBody.navVel);
    }
    return out;
  };
  model.mode = mode;
  model.seed = seed;
  model.reset = () => streams.clear();
  /** Noise stream positions, so a restored snapshot replays identical noise. */
  model.exportState = () => Object.fromEntries([...streams].map(([id, s]) => [
    id, { imu: s.imu.getState(), navPos: s.navPos.getState(), navVel: s.navVel.getState() },
  ]));
  model.importState = (saved) => {
    if (!saved) return;
    streams.clear();
    for (const [id, snap] of Object.entries(saved)) {
      const s = streamFor(id);
      s.imu.setState(snap.imu);
      s.navPos.setState(snap.navPos);
      s.navVel.setState(snap.navVel);
    }
  };
  return model;
}
