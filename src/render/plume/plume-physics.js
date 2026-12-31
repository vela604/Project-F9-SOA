// ZADS-6C: quasi-1D compressible plume flow and cluster event state. Pure; no three, no wall clock.
import { SIM_HZ, AIR } from '../../config/constants.js';

const P0 = AIR.seaLevelPressure;
const T_AMB = AIR.seaLevelTemperature;
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const num = (x, d) => (Number.isFinite(x) ? x : d);
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

const preset = (p) => Object.freeze({ ...p, coreRgb: Object.freeze(p.coreRgb), shearRgb: Object.freeze(p.shearRgb) });
export const ENGINE_PLUME_PRESETS = Object.freeze({
  merlin1d: preset({ pc0Pa: 9.7e6, areaRatio: 16, exitRadiusM: 0.46, gamma: 1.2, coreRgb: [1.0, 0.92, 0.72], shearRgb: [1.0, 0.42, 0.12], sootExt: 0.08, teaTebFlashS: 0.3 }),
  mvac: preset({ pc0Pa: 9.7e6, areaRatio: 165, exitRadiusM: 1.65, gamma: 1.2, coreRgb: [0.85, 0.72, 0.65], shearRgb: [0.55, 0.35, 0.25], sootExt: 0.005, teaTebFlashS: 0.3, bellThermal: true }),
  // Artistic tuning: blue-violet core, faint pink diamonds, near-zero soot.
  raptor: preset({ pc0Pa: 30e6, areaRatio: 35, exitRadiusM: 0.65, gamma: 1.2, coreRgb: [0.42, 0.56, 1.0], shearRgb: [0.95, 0.58, 0.82], sootExt: 0.002, teaTebFlashS: 0.0 }),
});

/** Isentropic A/A* at Mach M. */
export function areaMach(M, g = 1.2) {
  const m = Math.max(M, 1e-6);
  return Math.pow((2 / (g + 1)) * (1 + 0.5 * (g - 1) * m * m), (g + 1) / (2 * (g - 1))) / m;
}

/** Prandtl-Meyer angle [rad]; 0 for M <= 1. */
export function prandtlMeyer(M, g = 1.2) {
  const b = Math.sqrt(Math.max(M * M - 1, 0));
  const k = Math.sqrt((g + 1) / (g - 1));
  return k * Math.atan(b / k) - Math.atan(b);
}

/** Supersonic root of areaMach(M) = areaRatio, by bisection. */
export function solveNozzleExitMach(areaRatio, g = 1.2) {
  const target = Math.max(num(areaRatio, 1), 1);
  let lo = 1;
  let hi = 2;
  while (areaMach(hi, g) < target && hi < 1e3) hi *= 2;
  for (let i = 0; i < 60; i += 1) {
    const mid = 0.5 * (lo + hi);
    if (areaMach(mid, g) < target) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

const exitCache = new WeakMap();

/**
 * Flow state of one nozzle. boundR covers ONE nozzle: for a cluster add the outer ring radius.
 * The caller hides the plume at zero throttle (pc is floored at the 40 % throttle value).
 */
export function computePlumeFlow({ throttle = 1, paPa = P0, preset: p = ENGINE_PLUME_PRESETS.merlin1d, out = {} } = {}) {
  const g = p.gamma ?? 1.2;
  const re = p.exitRadiusM;
  const pa = Math.max(num(paPa, P0), 100);
  const pc = p.pc0Pa * clamp(num(throttle, 0), 0.4, 1);
  let Me = exitCache.get(p);
  if (Me === undefined) {
    Me = solveNozzleExitMach(p.areaRatio, g);
    exitCache.set(p, Me);
  }
  const Mj = Math.sqrt(Math.max((2 / (g - 1)) * (Math.pow(pc / pa, (g - 1) / g) - 1), 0));
  const pePa = pc * Math.pow(1 + 0.5 * (g - 1) * Me * Me, -g / (g - 1));
  const rj = Math.min(re * Math.sqrt(areaMach(Mj, g) / areaMach(Me, g)), 8 * re);
  const sM = Math.sqrt(Math.max(Mj * Mj - 1, 0.01));
  const L = 1.306 * 2 * rj * sM;
  const shock = Math.tanh(0.5 * Math.abs(Math.log(Math.max(pePa, 1) / pa)));
  const uAB = 0.88 * Math.pow(pa / P0, 0.35);
  const theta = clamp(prandtlMeyer(Mj, g) - prandtlMeyer(Me, g), 0, 1.0);
  const tanTheta = Math.tan(theta);
  const vac = 1 - Math.min(pa / P0, 1);
  const len = re * (110 + 40 * vac);
  const spread = 0.045 + 0.075 * vac;
  const expK = Math.max(tanTheta, 0.15) / Math.max(Math.abs(rj - re), 1e-3);
  const endR = re + (rj - re) * (1 - Math.exp(-len * expK)) + spread * len;
  const boundR = 1.4 * Math.max(endR, rj, re) + re;
  return Object.assign(out, { re, pa, pc, Me, Mj, pePa, peOverPa: pePa / pa, rj, sM, L, shock, uAB, theta, tanTheta, spread, expK, len, boundR });
}

/** Rewind-deterministic shader time. */
export function deterministicPlumeTimeS(tick, alpha = 0) {
  return (tick + alpha) / SIM_HZ;
}

/** 1 at ignition, 0 before it and from durationS on. Pure function of ticks. */
export function teaTebFlashIntensity(currentTick, ignitionTick, durationS = 0.3) {
  if (!Number.isFinite(currentTick) || !Number.isFinite(ignitionTick) || !(durationS > 0)) return 0;
  const t = (currentTick - ignitionTick) / SIM_HZ;
  if (t < 0 || t >= durationS) return 0;
  return 1 - (t / durationS) ** 2;
}

/** Exponential heat-up (tau 6 s) and slower cool-down (tau 20 s) of the radiative bell [K]. */
export function updateBellEmissiveTemp(currentTempK, throttle, dtS) {
  const cur = num(currentTempK, T_AMB);
  const th = clamp(num(throttle, 0), 0, 1);
  const target = th > 0 ? 1200 + 350 * th : T_AMB;
  const tau = target > cur ? 6 : 20;
  return target + (cur - target) * Math.exp(-Math.max(num(dtS, 0), 0) / tau);
}

/** Artistic emissive colour: black below 700 K, dull red, then bright orange near 1500 K. */
export function bellTempToEmissiveRgb(tempK, out = [0, 0, 0]) {
  const t = num(tempK, T_AMB);
  const glow = smooth(700, 1000, t);
  const hot = smooth(950, 1500, t);
  out[0] = glow * (0.35 + 0.65 * hot);
  out[1] = glow * (0.03 + 0.42 * hot);
  out[2] = glow * 0.08 * hot;
  return out;
}

const tier = (t) => Object.freeze(t);
export const CINEMATIC_FX_TIERS = Object.freeze({
  low: tier({ raymarchSteps: 0, instancedShells: true, resScale: 1, msaa: 0, bloomMips: 0, heatHaze: false, groundParticles: 150 }),
  medium: tier({ raymarchSteps: 16, instancedShells: false, resScale: 0.4, msaa: 0, bloomMips: 3, heatHaze: false, groundParticles: 400 }),
  high: tier({ raymarchSteps: 28, instancedShells: false, resScale: 0.5, msaa: 2, bloomMips: 5, heatHaze: false, groundParticles: 1000 }),
  ultra: tier({ raymarchSteps: 48, instancedShells: false, resScale: 0.5, msaa: 4, bloomMips: 6, heatHaze: true, groundParticles: 2000 }),
});

/** Steps for this frame: fewer when the plume fills the screen or the frame is slow. */
export function adaptiveStepCount(baseSteps, screenCoverage = 0, frameMs = 16) {
  const base = Math.max(Math.floor(num(baseSteps, 0)), 0);
  if (base === 0) return 0;
  let scale = 1 - 0.5 * clamp((num(screenCoverage, 0) - 0.35) / 0.65, 0, 1);
  if (frameMs > 20) scale *= 20 / frameMs;
  return clamp(Math.round(base * scale), Math.min(8, base), base);
}
