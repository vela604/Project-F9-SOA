// Spectator placement and long-lens camera math. Pure; no three, no DOM.
import { EARTH } from '../config/constants.js';
import { siteToEcef, ecefToGeodetic } from '../frames/frames.js';

const R = EARTH.a;
const DEG = Math.PI / 180;
const SHAKE_FRACTION = 0.006;

const clamp = (x, lo, hi) => Math.min(Math.max(x, lo), hi);
const finite = (x, d) => (Number.isFinite(x) ? x : d);

const NUMBERS = ['rangeM', 'bearingDeg', 'heightM', 'minFovDeg', 'maxFovDeg', 'fill'];

export function resolveViewpoints(viewpointsData, sitesRegistry) {
  if (viewpointsData?.schema !== 1 || !Array.isArray(viewpointsData.viewpoints)) {
    throw new TypeError('viewpoints: expected { schema: 1, viewpoints: [] }');
  }
  const seen = new Set();
  const out = [];
  for (const v of viewpointsData.viewpoints) {
    if (typeof v?.id !== 'string' || seen.has(v.id)) throw new TypeError(`viewpoints: missing or duplicate id ${v?.id}`);
    seen.add(v.id);
    if (!sitesRegistry.has(v.siteId)) continue;
    const bad = NUMBERS.find((key) => !Number.isFinite(v[key]));
    if (bad) throw new TypeError(`viewpoints: ${v.id}.${bad} must be a number`);
    if (!(v.rangeM > 0 && v.minFovDeg > 0 && v.maxFovDeg >= v.minFovDeg && v.fill > 0)) {
      throw new TypeError(`viewpoints: ${v.id} has an out-of-range value`);
    }
    const beta = v.bearingDeg * DEG;
    // Tangent-plane ENU; the ground falls away by r^2 / 2R.
    const enu = [v.rangeM * Math.sin(beta), v.rangeM * Math.cos(beta), v.heightM - (v.rangeM * v.rangeM) / (2 * R)];
    const posEcef = siteToEcef([0, 0, 0], sitesRegistry.get(v.siteId).frame, enu);
    const altM = ecefToGeodetic([0, 0, 0], posEcef)[2];
    out.push(Object.freeze({ ...v, enu: Object.freeze(enu), posEcef: Object.freeze(posEcef), altM }));
  }
  return Object.freeze(out);
}

export function checkHorizonVisibility({ camHeightM, targetAltAboveCamGroundM, rangeM, refractionK = 7 / 6 }) {
  const horizonDistM = Math.sqrt(2 * refractionK * R * Math.max(camHeightM, 0));
  const hiddenHeightM = rangeM > horizonDistM ? ((rangeM - horizonDistM) ** 2) / (2 * refractionK * R) : 0;
  // Inside the horizon even a target on the ground is visible.
  const visible = hiddenHeightM > 0 ? targetAltAboveCamGroundM > hiddenHeightM : targetAltAboveCamGroundM >= 0;
  return { visible, horizonDistM, hiddenHeightM };
}

// axisScreenAngleRad (optional) is the vehicle axis measured from screen vertical. Without it
// the length must fit both ways; with it, an upright rocket still fills a portrait screen.
export function computeAutoZoomFovDeg({
  distanceM, vehicleLengthM = 70, vehicleDiameterM = 3.7, axisSinView = 1, fill = 0.6,
  aspect = 16 / 9, minFovDeg = 0.5, maxFovDeg = 55, axisScreenAngleRad = null,
}) {
  const length = Math.max(vehicleLengthM * Math.abs(axisSinView), vehicleDiameterM, 12);
  const known = Number.isFinite(axisScreenAngleRad);
  const tall = known ? Math.max(length * Math.abs(Math.cos(axisScreenAngleRad)), vehicleDiameterM) : length;
  const wide = known ? Math.max(length * Math.abs(Math.sin(axisScreenAngleRad)), vehicleDiameterM) : length;
  const extent = Math.max(tall, wide / Math.max(finite(aspect, 1), 0.1));
  const fov = (2 * Math.atan(extent / (2 * fill * Math.max(finite(distanceM, 1), 1)))) / DEG;
  return clamp(fov, minFovDeg, maxFovDeg);
}

const toLogTan = (fovDeg) => Math.log(Math.tan(clamp(fovDeg, 0.01, 170) * DEG * 0.5));
const fromLogTan = (z) => (2 * Math.atan(Math.exp(z))) / DEG;

export function createZoomSpring({ omega = 4.0, maxVel = 8.0 } = {}) {
  let z = null;
  let v = 0;
  return {
    reset(fovDeg) {
      z = toLogTan(fovDeg);
      v = 0;
      return fovDeg;
    },
    step(targetFovDeg, dtS) {
      if (!Number.isFinite(targetFovDeg)) return z === null ? NaN : fromLogTan(z);
      const zt = toLogTan(targetFovDeg);
      if (z === null) z = zt;
      const dt = Math.max(finite(dtS, 0), 0);
      const x = z - zt;
      const y = v + omega * x;
      const e = Math.exp(-omega * dt);
      z = zt + (x + y * dt) * e;
      v = clamp((v - omega * y * dt) * e, -maxVel, maxVel);
      return fromLogTan(z);
    },
  };
}

// One axis per state ({ offsetRad }). Add the returned offset to the exact aim angle.
export function computeOperatorAimOffset({ targetAngleDeltaRad, maxErrorRad, dtS, state, tauS = 0.25 }) {
  const dt = Math.max(finite(dtS, 0), 0);
  let offset = finite(state.offsetRad, 0);
  if (dt > 0) {
    const raw = finite(targetAngleDeltaRad, 0);
    const delta = Math.atan2(Math.sin(raw), Math.cos(raw));
    const e = Math.exp(-dt / tauS);
    // Exact for a constant angular rate over the step.
    offset = offset * e - (delta / dt) * tauS * (1 - e);
  }
  const limit = Math.max(finite(maxErrorRad, 0), 0);
  state.offsetRad = clamp(offset, -limit, limit);
  return state.offsetRad;
}

const phase = (n) => {
  const x = Math.sin(n * 12.9898) * 43758.5453;
  return (x - Math.floor(x)) * 2 * Math.PI;
};
// Smooth noise in [-1, 1].
const wobble = (t, seed, axis) => (
  0.5 * Math.sin(2 * Math.PI * 5.3 * t + phase(seed + axis))
  + 0.3 * Math.sin(2 * Math.PI * 8.9 * t + phase(seed + axis + 0.37))
  + 0.2 * Math.sin(2 * Math.PI * 12.7 * t + phase(seed + axis + 0.71))
);

// Bounds total screen motion, corners included, to 0.6% of frame height (16:9).
export function computeAcousticShakeRad({
  timeS, fovDeg, shakeLevel = 0, seed = 42, reducedMotion = false,
}, out = { pitchRad: 0, yawRad: 0, rollRad: 0 }) {
  out.pitchRad = 0;
  out.yawRad = 0;
  out.rollRad = 0;
  const level = clamp(finite(shakeLevel, 0), 0, 1);
  if (reducedMotion || !(level > 0) || !(fovDeg > 0) || !Number.isFinite(timeS)) return out;
  const budget = SHAKE_FRACTION * fovDeg * DEG * level;
  out.pitchRad = 0.55 * budget * wobble(timeS, seed, 1);
  out.yawRad = 0.55 * budget * wobble(timeS, seed, 2);
  // Roll moves the corners by a fixed angle, whatever the lens.
  out.rollRad = Math.min(0.1 * budget, 0.0009 * level) * wobble(timeS, seed, 3);
  return out;
}

// Pushes the near plane out on long lenses for depth precision, never past half the range.
export function computeTelephotoNearPlane(fovDeg, distanceM) {
  const magnification = Math.tan(25 * DEG) / Math.tan(clamp(finite(fovDeg, 50), 0.05, 170) * DEG * 0.5);
  return clamp(0.5 * magnification, 0.5, Math.max(0.5, 0.5 * finite(distanceM, 1)));
}

// Multiplier in [0.35, 1] for plume ray-march steps once the plume fills over half the frame.
export function plumeStepScaleForCoverage(fovDeg, distanceM, plumeLenM) {
  const frame = 2 * Math.max(finite(distanceM, 1), 1) * Math.tan(clamp(finite(fovDeg, 50), 0.05, 170) * DEG * 0.5);
  const coverage = Math.max(finite(plumeLenM, 0), 0) / frame;
  return coverage <= 0.5 ? 1 : Math.max(Math.sqrt(0.5 / coverage), 0.35);
}
