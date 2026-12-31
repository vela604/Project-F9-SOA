// Wind: altitude profile plus seeded gusts and shear layers.
//
// Frame and sign conventions
//   Wind is the velocity of the AIR relative to the rotating ground, expressed in the local
//   East-North-Up basis at the query point: out = [east, north, up] [m/s]. The vertical
//   component is always 0 (no updrafts are modelled). The atmosphere co-rotates with the
//   Earth, so the inertial air velocity is  w x r + R(theta) * wind_ecef  (see airVelocityEci).
//   Compass convention for input directions: `from` is the bearing the wind blows FROM,
//   clockwise from north [rad]. A westerly (from = 270 deg) blows toward the east: east > 0.
//
// Modes
//   'none'       zero wind everywhere.
//   'steady'     one constant horizontal vector at every altitude.
//   'profile'    wind from an altitude table (east/north components interpolated linearly,
//                held constant above and below the table).
//   'stochastic' profile + seeded shear layers + seeded gusts.
//
// Determinism
//   The wind is a PURE FUNCTION of (altitude, time): no state advances between calls, so
//   querying several times per tick (RK4 stages), out of order, or after a snapshot restore
//   gives identical values. All randomness is drawn once in createWind from the seed.
//   Gusts: per horizontal axis a sum of N sinusoids cos(2 pi t / period + 2 pi z / wavelength
//   + phase) with random period, wavelength and phase, scaled to rms sigma(z) =
//   sigmaFloor + sigmaFraction * |mean wind at z|. Shear layers: smoothstep steps in altitude
//   with random centre, thickness and (east, north) jump. Time `t` is simulation time [s].

import { DEFAULTS, WIND } from '../config/constants.js';
import { DEG, RAD, REV } from '../config/units.js';
import { createTable1D, interp1D, smoothstep } from '../math/interp.js';
import * as mat3 from '../math/mat3.js';
import { createPrng } from '../math/prng.js';
import { ecefToEciVelocity, enuFromEcefMatrix } from '../frames/frames.js';

export const WIND_MODES = Object.freeze(['none', 'steady', 'profile', 'stochastic']);

const _m = mat3.create();

function checkFinite(name, v) {
  if (!Number.isFinite(v)) throw new RangeError(`wind: ${name} must be finite, got ${v}`);
}

/** East/north components [m/s] of a wind of `speed` blowing from bearing `from` [rad]. */
export function windComponents(out, speed, from) {
  out[0] = -speed * Math.sin(from);
  out[1] = -speed * Math.cos(from);
  out[2] = 0;
  return out;
}

/**
 * Profile description from the default data block in constants (WIND.defaultProfile), in SI.
 * @returns {{altitudes:number[], speeds:number[], from:number[]}} from in radians.
 */
export function defaultWindProfile() {
  const p = WIND.defaultProfile;
  return {
    altitudes: [...p.altitudes],
    speeds: [...p.speeds],
    from: p.fromDeg.map((d) => d * DEG),
  };
}

function buildProfile(profile) {
  const { altitudes, speeds, from } = profile;
  if (!altitudes || !speeds || !from || altitudes.length !== speeds.length || altitudes.length !== from.length) {
    throw new RangeError('wind: profile needs altitudes, speeds and from arrays of equal length');
  }
  const east = [];
  const north = [];
  const tmp = new Float64Array(3);
  for (let i = 0; i < altitudes.length; i += 1) {
    if (!(speeds[i] >= 0)) throw new RangeError(`wind: profile speed ${i} must be >= 0`);
    checkFinite(`profile from[${i}]`, from[i]);
    windComponents(tmp, speeds[i], from[i]);
    east.push(tmp[0]);
    north.push(tmp[1]);
  }
  return { east: createTable1D(altitudes, east), north: createTable1D(altitudes, north) };
}

function randomIn(rng, lo, hi) {
  return rng.uniform(lo, hi);
}

function buildGusts(rng, cfg) {
  const n = cfg.components;
  if (!Number.isInteger(n) || n < 1) throw new RangeError('wind: gust.components must be an integer >= 1');
  if (!(cfg.periodMin > 0 && cfg.periodMax >= cfg.periodMin)) throw new RangeError('wind: bad gust period range');
  if (!(cfg.wavelengthMin > 0 && cfg.wavelengthMax >= cfg.wavelengthMin)) {
    throw new RangeError('wind: bad gust wavelength range');
  }
  const omega = new Float64Array(2 * n);
  const kz = new Float64Array(2 * n);
  const phase = new Float64Array(2 * n);
  // Log-uniform periods and wavelengths: equal weight per octave.
  const lnP0 = Math.log(cfg.periodMin);
  const lnP1 = Math.log(cfg.periodMax);
  const lnW0 = Math.log(cfg.wavelengthMin);
  const lnW1 = Math.log(cfg.wavelengthMax);
  for (let i = 0; i < 2 * n; i += 1) {
    omega[i] = REV / Math.exp(randomIn(rng, lnP0, lnP1));
    kz[i] = REV / Math.exp(randomIn(rng, lnW0, lnW1));
    phase[i] = randomIn(rng, 0, REV);
  }
  return { n, omega, kz, phase, sigmaFloor: cfg.sigmaFloor, sigmaFraction: cfg.sigmaFraction };
}

function buildShear(rng, cfg) {
  const n = cfg.layers;
  if (!Number.isInteger(n) || n < 0) throw new RangeError('wind: shear.layers must be an integer >= 0');
  const centre = new Float64Array(n);
  const halfThickness = new Float64Array(n);
  const dEast = new Float64Array(n);
  const dNorth = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    centre[i] = randomIn(rng, cfg.altitudeMin, cfg.altitudeMax);
    halfThickness[i] = 0.5 * randomIn(rng, cfg.thicknessMin, cfg.thicknessMax);
    dEast[i] = rng.gaussian(0, cfg.sigma);
    dNorth[i] = rng.gaussian(0, cfg.sigma);
  }
  return { n, centre, halfThickness, dEast, dNorth };
}

/**
 * Create a wind model.
 * @param {object} [config]
 * @param {'none'|'steady'|'profile'|'stochastic'} [config.mode='none']
 * @param {number|string} [config.seed=0] Seed for 'stochastic' (see createPrng).
 * @param {{speed:number, from:number}} [config.steady] Speed [m/s], bearing-from [rad]; mode 'steady'.
 * @param {{altitudes:number[], speeds:number[], from:number[]}} [config.profile] Default: defaultWindProfile().
 * @param {object} [config.gust] Overrides of WIND.gust.
 * @param {object} [config.shear] Overrides of WIND.shear.
 * @returns {object} frozen wind model; pass it to windAt.
 */
export function createWind(config = {}) {
  const mode = config.mode ?? 'none';
  if (!WIND_MODES.includes(mode)) {
    throw new RangeError(`wind: mode must be one of ${WIND_MODES.join(', ')}, got '${mode}'`);
  }
  const model = { mode, steadyEast: 0, steadyNorth: 0, profile: null, gusts: null, shear: null };
  if (mode === 'steady') {
    const { speed, from } = config.steady ?? {};
    if (!(Number.isFinite(speed) && speed >= 0)) {
      throw new RangeError('wind: steady.speed must be a finite number >= 0');
    }
    checkFinite('steady.from', from);
    const v = windComponents(new Float64Array(3), speed, from);
    model.steadyEast = v[0];
    model.steadyNorth = v[1];
  }
  if (mode === 'profile' || mode === 'stochastic') {
    model.profile = buildProfile(config.profile ?? defaultWindProfile());
  }
  if (mode === 'stochastic') {
    const root = createPrng(config.seed ?? 0);
    model.gusts = buildGusts(root.split('wind-gust'), { ...WIND.gust, ...config.gust });
    model.shear = buildShear(root.split('wind-shear'), { ...WIND.shear, ...config.shear });
  }
  return Object.freeze(model);
}

/**
 * Wind at geometric altitude `altitude` [m] and simulation time `t` [s].
 * Writes [east, north, up=0] [m/s] into `out` and returns it. Allocation-free.
 */
export function windAt(out, wind, altitude, t) {
  out[2] = 0;
  switch (wind.mode) {
    case 'none':
      out[0] = 0;
      out[1] = 0;
      return out;
    case 'steady':
      out[0] = wind.steadyEast;
      out[1] = wind.steadyNorth;
      return out;
    default:
      break;
  }
  let east = interp1D(wind.profile.east, altitude);
  let north = interp1D(wind.profile.north, altitude);
  if (wind.mode === 'stochastic') {
    const mean = Math.hypot(east, north);
    const s = wind.shear;
    for (let i = 0; i < s.n; i += 1) {
      const step = smoothstep(s.centre[i] - s.halfThickness[i], s.centre[i] + s.halfThickness[i], altitude);
      east += s.dEast[i] * step;
      north += s.dNorth[i] * step;
    }
    const g = wind.gusts;
    const amp = (g.sigmaFloor + g.sigmaFraction * mean) * Math.sqrt(2 / g.n);
    let ge = 0;
    let gn = 0;
    for (let i = 0; i < g.n; i += 1) {
      ge += Math.cos(g.omega[i] * t + g.kz[i] * altitude + g.phase[i]);
      gn += Math.cos(g.omega[g.n + i] * t + g.kz[g.n + i] * altitude + g.phase[g.n + i]);
    }
    east += amp * ge;
    north += amp * gn;
  }
  out[0] = east;
  out[1] = north;
  return out;
}

/** Local ENU wind vector -> ECEF free vector at geodetic (lat, lon) [rad]. `out` may alias `enu`. */
export function windEnuToEcef(out, enu, lat, lon) {
  enuFromEcefMatrix(_m, lat, lon);
  return mat3.mulVecTranspose(out, _m, enu);
}

/**
 * Inertial velocity of the air at a point: v_air_eci = Rz(theta) (wind_ecef + w x r_ecef).
 * With zero wind this is the co-rotating atmosphere, w x r. `out` may alias `windEcef`.
 * @param {Float64Array} rEcef Point in ECEF [m].
 * @param {Float64Array} windEcef Wind relative to the ground, ECEF components [m/s].
 * @param {number} theta Earth rotation angle [rad].
 */
export function airVelocityEci(out, rEcef, windEcef, theta) {
  return ecefToEciVelocity(out, windEcef, rEcef, theta);
}

const FULL_TURN_DEG = DEFAULTS.angles.fullTurnDeg;
const COMPASS_16 = Object.freeze([
  'N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
  'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW',
]);
const COMPASS_STEP_DEG = FULL_TURN_DEG / COMPASS_16.length;

/** Meteorological bearing the wind blows FROM [deg, 0..360) for horizontal [east, north]. */
export function windBearingFromDeg(east, north) {
  if (!(Math.hypot(east, north) > DEFAULTS.tolerance.absolute)) return 0;
  return (((Math.atan2(-east, -north) * RAD) % FULL_TURN_DEG) + FULL_TURN_DEG) % FULL_TURN_DEG;
}

/** 16-point compass abbreviation (e.g. 270 -> "W", 200 -> "SSW"). */
export function windCompassLabel(deg) {
  if (!Number.isFinite(deg)) return 'N';
  const norm = ((deg % FULL_TURN_DEG) + FULL_TURN_DEG) % FULL_TURN_DEG;
  return COMPASS_16[Math.round(norm / COMPASS_STEP_DEG) % COMPASS_16.length];
}

/**
 * Statistical altitude wind range at altitudeM [m] for the given wind model.
 * Uses ONLY public profile & statistical parameters (never peeks at random seed/realization).
 */
export function windForecastAt(wind, altitudeM, windScale = 1) {
  const scale = Number.isFinite(windScale) && windScale >= 0 ? windScale : 1;
  const mode = wind?.mode ?? 'none';
  if (mode === 'none') {
    return { mode, altitudeM, meanSpeedMps: 0, meanFromDeg: 0, minSpeedMps: 0, maxSpeedMps: 0, sigmaMps: 0 };
  }
  if (mode === 'steady') {
    const e = (wind.steadyEast ?? 0) * scale;
    const n = (wind.steadyNorth ?? 0) * scale;
    const spd = Math.hypot(e, n);
    const fromDeg = windBearingFromDeg(e, n);
    return { mode, altitudeM, meanSpeedMps: spd, meanFromDeg: fromDeg, minSpeedMps: spd, maxSpeedMps: spd, sigmaMps: 0 };
  }
  const east = interp1D(wind.profile.east, altitudeM);
  const north = interp1D(wind.profile.north, altitudeM);
  const mean = Math.hypot(east, north);
  const fromDeg = windBearingFromDeg(east, north);
  if (mode !== 'stochastic') {
    const spd = mean * scale;
    return { mode, altitudeM, meanSpeedMps: spd, meanFromDeg: fromDeg, minSpeedMps: spd, maxSpeedMps: spd, sigmaMps: 0 };
  }
  const g = wind.gusts ?? WIND.gust;
  const gustSigma = (g.sigmaFloor ?? WIND.gust.sigmaFloor) + (g.sigmaFraction ?? WIND.gust.sigmaFraction) * mean;
  const span = Math.max(1, WIND.shear.altitudeMax - WIND.shear.altitudeMin);
  const frac = Math.min(1, Math.max(0, (altitudeM - WIND.shear.altitudeMin) / span));
  const layers = wind.shear?.n ?? WIND.shear.layers;
  const shearSigma = WIND.shear.sigma * Math.sqrt(layers * frac);
  const sigma = Math.hypot(gustSigma, shearSigma);
  return {
    mode,
    altitudeM,
    meanSpeedMps: mean * scale,
    meanFromDeg: fromDeg,
    minSpeedMps: Math.max(0, (mean - 2 * sigma) * scale),
    maxSpeedMps: (mean + 2 * sigma) * scale,
    sigmaMps: sigma * scale,
  };
}
