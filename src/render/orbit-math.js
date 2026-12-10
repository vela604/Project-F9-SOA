/**
 * S17 osculating two-body orbit solver.
 *
 * Turns an instantaneous ECI position/velocity pair into classical Kepler elements and samples the
 * resulting conic for the planet-view orbit lines. The solver is pure Float64 arithmetic and never
 * touches Three.js, so it can be unit-tested with zero dependencies.
 *
 * Conventions match `src/sim`: right-handed ECI, `+Z` is the North Pole, `mu = EARTH.GM`. Every
 * geometric quantity is returned in metres/radians; render-space transforms are the caller's job.
 *
 * Degenerate states (a body at rest on the pad, or in pure vertical flight) have an angular momentum
 * below `RADIAL_H_MIN`. Those return `valid: false, kind: 'radial'` with no NaNs anywhere so the
 * view layer can simply skip drawing an orbit.
 */

import { EARTH } from '../config/constants.js';

/** Default top of the sensible atmosphere used for the entry/exit markers [m]. */
export const DEFAULT_ATMOSPHERE_TOP_M = 100000;

const RADIAL_H_MIN = 1e-3;
const ELLIPTIC_TOLERANCE = 1e-6;
const ECC_MIN = 1e-8;
const ASYMPTOTE_MARGIN = 0.04;

const isFinite3 = (v) => (Array.isArray(v) || ArrayBuffer.isView(v))
  && v.length === 3
  && Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const clamp = (x, lo, hi) => (x < lo ? lo : (x > hi ? hi : x));

function cross(out, a, b) {
  out[0] = a[1] * b[2] - a[2] * b[1];
  out[1] = a[2] * b[0] - a[0] * b[2];
  out[2] = a[0] * b[1] - a[1] * b[0];
  return out;
}

function scale(out, a, s) {
  out[0] = a[0] * s;
  out[1] = a[1] * s;
  out[2] = a[2] * s;
  return out;
}

function normalize(out, a) {
  const length = Math.hypot(a[0], a[1], a[2]);
  if (!(length > 0)) return scale(out, a, 0);
  return scale(out, a, 1 / length);
}

function radialResult(r, v, h, earthRadiusM) {
  return {
    valid: false,
    kind: 'radial',
    r,
    v,
    h,
    altitudeM: r - earthRadiusM,
    e: 0,
    a: Infinity,
    p: 0,
    energy: 0,
    inclinationRad: 0,
    raanRad: 0,
    argPeRad: 0,
    trueAnomalyRad: 0,
    periodS: Infinity,
    periapsis: null,
    apoapsis: null,
    atmosphereIntersections: null,
    groundIntersections: null,
    markers: {},
  };
}

/**
 * Compute classical osculating elements from an ECI state vector.
 *
 * @param {ArrayLike<number>} rEci  ECI position [m]
 * @param {ArrayLike<number>} vEci  ECI velocity [m/s]
 * @param {object} [options]
 * @param {number} [options.mu=EARTH.GM]
 * @param {number} [options.earthRadiusM=EARTH.a]
 * @param {number} [options.atmosphereTopM=DEFAULT_ATMOSPHERE_TOP_M]
 * @returns {object} element record (see the module docs)
 */
export function computeOsculatingOrbit(rEci, vEci, options = {}) {
  if (!isFinite3(rEci)) throw new TypeError('computeOsculatingOrbit: rEci must be 3 finite numbers');
  if (!isFinite3(vEci)) throw new TypeError('computeOsculatingOrbit: vEci must be 3 finite numbers');
  const mu = options.mu ?? EARTH.GM;
  const earthRadiusM = options.earthRadiusM ?? EARTH.a;
  const atmosphereTopM = options.atmosphereTopM ?? DEFAULT_ATMOSPHERE_TOP_M;
  if (!(mu > 0)) throw new RangeError('computeOsculatingOrbit: mu must be > 0');
  if (!(earthRadiusM > 0)) throw new RangeError('computeOsculatingOrbit: earthRadiusM must be > 0');

  const r = Math.hypot(rEci[0], rEci[1], rEci[2]);
  const v2 = vEci[0] * vEci[0] + vEci[1] * vEci[1] + vEci[2] * vEci[2];
  if (!(r > 0)) throw new RangeError('computeOsculatingOrbit: rEci must not be the zero vector');

  const hVec = cross(new Float64Array(3), rEci, vEci);
  const h = Math.hypot(hVec[0], hVec[1], hVec[2]);
  const v = Math.sqrt(v2);

  // Radial / degenerate guard: no useful orbital plane. Never divide by h here.
  if (h < RADIAL_H_MIN) return radialResult(r, v, h, earthRadiusM);

  const rv = dot(rEci, vEci);
  const energy = v2 / 2 - mu / r;

  // Eccentricity vector e = ((v^2 - mu/r) r - (r.v) v) / mu.
  const eVec = new Float64Array(3);
  const v2Minus = v2 - mu / r;
  eVec[0] = (v2Minus * rEci[0] - rv * vEci[0]) / mu;
  eVec[1] = (v2Minus * rEci[1] - rv * vEci[1]) / mu;
  eVec[2] = (v2Minus * rEci[2] - rv * vEci[2]) / mu;
  const e = Math.hypot(eVec[0], eVec[1], eVec[2]);

  const p = (h * h) / mu;
  const a = energy === 0 ? Infinity : -mu / (2 * energy);

  let kind;
  if (e < 1 - ELLIPTIC_TOLERANCE) kind = 'elliptic';
  else if (e > 1 + ELLIPTIC_TOLERANCE) kind = 'hyperbolic';
  else kind = 'parabolic';

  const rp = p / (1 + e);
  const ra = kind === 'elliptic' ? p / (1 - e) : Infinity;
  const periodS = kind === 'elliptic' && a > 0 ? 2 * Math.PI * Math.sqrt((a * a * a) / mu) : Infinity;

  // Orbit-plane basis: W along h, P toward periapsis, Q completing the right-handed triad.
  const W = normalize(new Float64Array(3), hVec);
  const P = new Float64Array(3);
  if (e > ECC_MIN) normalize(P, eVec);
  else normalize(P, rEci);
  const Q = normalize(new Float64Array(3), cross(new Float64Array(3), W, P));
  // Re-orthogonalise P so a slightly eccentric orbit still yields a clean orthonormal basis.
  normalize(P, cross(new Float64Array(3), Q, W));

  const trueAnomalyRad = Math.atan2(dot(rEci, Q), dot(rEci, P));
  const inclinationRad = Math.acos(clamp(hVec[2] / h, -1, 1));

  // Ascending node n = (-h_y, h_x, 0).
  const nVec = Float64Array.of(-hVec[1], hVec[0], 0);
  const n = Math.hypot(nVec[0], nVec[1], nVec[2]);
  const raanRad = n > ECC_MIN ? Math.atan2(nVec[1], nVec[0]) : 0;
  let argPeRad = 0;
  if (n > ECC_MIN && e > ECC_MIN) {
    const cosOmega = clamp(dot(nVec, eVec) / (n * e), -1, 1);
    const crossNe = cross(new Float64Array(3), nVec, eVec);
    const sinOmega = dot(crossNe, hVec) / (n * e * h);
    argPeRad = Math.atan2(sinOmega, cosOmega);
  } else if (e > ECC_MIN) {
    argPeRad = Math.atan2(eVec[1], eVec[0]);
  }

  const eciAtTrueAnomaly = (nu) => {
    const rNu = p / (1 + e * Math.cos(nu));
    const cosNu = Math.cos(nu);
    const sinNu = Math.sin(nu);
    return Float64Array.of(
      rNu * (cosNu * P[0] + sinNu * Q[0]),
      rNu * (cosNu * P[1] + sinNu * Q[1]),
      rNu * (cosNu * P[2] + sinNu * Q[2]),
    );
  };

  const periapsis = {
    nu: 0,
    radiusM: rp,
    altitudeM: rp - earthRadiusM,
    rEci: eciAtTrueAnomaly(0),
  };
  const apoapsis = kind === 'elliptic'
    ? { nu: Math.PI, radiusM: ra, altitudeM: ra - earthRadiusM, rEci: eciAtTrueAnomaly(Math.PI) }
    : null;

  // Where the conic pierces a sphere of `targetRadiusM` (entry/exit or ground impact), if it does.
  const sphereIntersections = (targetRadiusM) => {
    if (!(targetRadiusM > 0) || !(e > ECC_MIN)) return null;
    const cosNu = (p / targetRadiusM - 1) / e;
    if (!(Math.abs(cosNu) <= 1)) return null;
    const nu = Math.acos(clamp(cosNu, -1, 1));
    return {
      ascending: { nu: nu, rEci: eciAtTrueAnomaly(nu) },
      descending: { nu: -nu, rEci: eciAtTrueAnomaly(-nu) },
    };
  };

  const atmosphereIntersections = sphereIntersections(earthRadiusM + atmosphereTopM);
  const groundIntersections = sphereIntersections(earthRadiusM);

  const markers = {
    apoapsis,
    periapsis,
    atmosphereEntry: atmosphereIntersections?.descending ?? null,
    atmosphereExit: atmosphereIntersections?.ascending ?? null,
    groundImpact: groundIntersections?.descending ?? null,
  };

  return {
    valid: true,
    kind,
    r,
    v,
    h,
    altitudeM: r - earthRadiusM,
    mu,
    energy,
    e,
    a,
    p,
    rp,
    ra,
    periodS,
    inclinationRad,
    raanRad,
    argPeRad,
    trueAnomalyRad,
    basis: { P, Q, W },
    periapsis,
    apoapsis,
    atmosphereIntersections,
    groundIntersections,
    markers,
    eciAtTrueAnomaly,
  };
}

/**
 * Sample the osculating conic for drawing.
 *
 * Ellipses are sampled uniformly in eccentric anomaly (crisp high-eccentricity arcs), open orbits
 * uniformly in true anomaly between the asymptote and an optional radial cap.
 *
 * @param {object} elements  result of `computeOsculatingOrbit`
 * @param {object} [options]
 * @param {number} [options.samples=180]
 * @param {number} [options.maxRadiusM=8e7]
 * @returns {{points: Float64Array[], closed: boolean}}
 */
export function sampleOsculatingOrbit(elements, options = {}) {
  const samples = Math.max(8, Math.floor(options.samples ?? 180));
  const maxRadiusM = options.maxRadiusM ?? 8e7;
  if (!elements || !elements.valid) return { points: [], closed: false };
  if (elements.kind === 'radial') return { points: [], closed: false };
  const { a, e, p, basis } = elements;
  if (!basis) return { points: [], closed: false };
  const { P, Q } = basis;
  const points = [];

  if (elements.kind === 'elliptic') {
    if (!(a > 0) || !(e < 1)) return { points: [], closed: false };
    const b = a * Math.sqrt(1 - e * e);
    for (let i = 0; i <= samples; i += 1) {
      const E = (Math.PI * 2 * i) / samples;
      const x = a * (Math.cos(E) - e);
      const y = b * Math.sin(E);
      points.push(Float64Array.of(
        x * P[0] + y * Q[0],
        x * P[1] + y * Q[1],
        x * P[2] + y * Q[2],
      ));
    }
    return { points, closed: true };
  }

  // Hyperbolic / parabolic: stay just inside the asymptote and inside the radial cap.
  if (!(e > 0) || !(p > 0)) return { points: [], closed: false };
  const asymptote = e > 1 ? Math.acos(-1 / e) - ASYMPTOTE_MARGIN : Math.PI - ASYMPTOTE_MARGIN;
  const cosCap = (p / maxRadiusM - 1) / e;
  const capNu = Math.abs(cosCap) <= 1 ? Math.acos(clamp(cosCap, -1, 1)) : asymptote;
  const nuMax = Math.max(1e-4, Math.min(asymptote, capNu));
  for (let i = 0; i <= samples; i += 1) {
    const nu = -nuMax + (2 * nuMax * i) / samples;
    const rNu = p / (1 + e * Math.cos(nu));
    if (!Number.isFinite(rNu) || rNu > maxRadiusM * 1.001) continue;
    const cosNu = Math.cos(nu);
    const sinNu = Math.sin(nu);
    points.push(Float64Array.of(
      rNu * (cosNu * P[0] + sinNu * Q[0]),
      rNu * (cosNu * P[1] + sinNu * Q[1]),
      rNu * (cosNu * P[2] + sinNu * Q[2]),
    ));
  }
  return { points, closed: false };
}
