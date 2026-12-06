// Two-body osculating orbit (S17, Plan §9.2).
//
// Kepler elements from an ECI state vector (r, v) in a point-mass gravity field, plus the
// in-plane path sampler and the ground/atmosphere intersection markers the planet view needs.
// Point mass only: no drag, J2, third bodies or Earth rotation. This is a display/analysis
// product, not a propagator; the simulation state stays authoritative.
//
// Conventions: ECI positions [m], velocities [m/s], angles [rad], mu [m^3/s^2]. True anomaly is
// measured from periapsis in the direction of motion and lies in (-pi, pi]. A circular orbit has
// no periapsis, so `argPeriapsis` is 0 and the anomaly is the argument of latitude (for an
// equatorial circular orbit it is the true longitude). All functions are pure and
// allocation-light so the planet view can call them every frame.

import { EARTH } from '../config/constants.js';

const TAU = Math.PI * 2;
const CIRCULAR_E = 1e-9;
const NODE_TOL = 1e-9;
const ENERGY_TOL = 1e-12;

export class OrbitError extends Error {
  constructor(code, message) {
    super(`orbit: ${message}`);
    this.name = 'OrbitError';
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new OrbitError(code, message);
};

const isVec3 = (v) =>
  (Array.isArray(v) || ArrayBuffer.isView(v)) &&
  v.length === 3 &&
  Array.from(v).every((x) => typeof x === 'number' && Number.isFinite(x));

const clampUnit = (x) => Math.min(1, Math.max(-1, x));
const wrapPositive = (angle) => ((angle % TAU) + TAU) % TAU;

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

/**
 * Kepler elements of the osculating two-body orbit through (r, v).
 *
 * @param {ArrayLike<number>} r  ECI position [m]
 * @param {ArrayLike<number>} v  ECI velocity [m/s]
 * @param {{mu?: number}} [options]
 * @returns {object} frozen element set (see the properties below)
 */
export function orbitElements(r, v, { mu = EARTH.GM } = {}) {
  if (!isVec3(r)) fail('bad_state', 'r must be 3 finite numbers [m]');
  if (!isVec3(v)) fail('bad_state', 'v must be 3 finite numbers [m/s]');
  if (typeof mu !== 'number' || !Number.isFinite(mu) || mu <= 0) fail('bad_mu', 'mu must be a finite number > 0');
  const rMag = Math.hypot(r[0], r[1], r[2]);
  if (!(rMag > 0)) fail('bad_state', 'the state vector has zero radius');
  const v2 = v[0] * v[0] + v[1] * v[1] + v[2] * v[2];

  // h = r x v; a radial state has no orbital plane.
  const h = [r[1] * v[2] - r[2] * v[1], r[2] * v[0] - r[0] * v[2], r[0] * v[1] - r[1] * v[0]];
  const hMag = Math.hypot(h[0], h[1], h[2]);
  if (!(hMag > 0)) fail('degenerate', 'radial motion has no orbital plane (h = 0)');

  const rv = dot3(r, v);
  const energy = v2 / 2 - mu / rMag;
  const energyTol = ENERGY_TOL * (mu / rMag);
  const c = v2 - mu / rMag;
  const eVec = [(c * r[0] - rv * v[0]) / mu, (c * r[1] - rv * v[1]) / mu, (c * r[2] - rv * v[2]) / mu];
  const e = Math.hypot(eVec[0], eVec[1], eVec[2]);
  const p = (hMag * hMag) / mu;

  let type;
  if (e < CIRCULAR_E) type = 'circular';
  else if (energy < -energyTol) type = 'ellipse';
  else if (energy > energyTol) type = 'hyperbola';
  else type = 'parabola';
  const closed = type === 'circular' || type === 'ellipse';
  const a = closed ? (e < CIRCULAR_E ? rMag : -mu / (2 * energy)) : Infinity;

  const inclination = Math.acos(clampUnit(h[2] / hMag));
  const node = [-h[1], h[0], 0];
  const nMag = Math.hypot(node[0], node[1]);
  const equatorial = nMag <= hMag * NODE_TOL;
  const raan = equatorial ? 0 : wrapPositive(Math.atan2(node[1], node[0]));

  let argPeriapsis = 0;
  if (e >= CIRCULAR_E) {
    if (!equatorial) {
      const cosW = dot3(node, eVec) / (nMag * e);
      const crossNE = [
        node[1] * eVec[2] - node[2] * eVec[1],
        node[2] * eVec[0] - node[0] * eVec[2],
        node[0] * eVec[1] - node[1] * eVec[0],
      ];
      const sinW = dot3(crossNE, h) / (hMag * nMag * e);
      argPeriapsis = wrapPositive(Math.atan2(sinW, cosW));
    } else {
      argPeriapsis = wrapPositive(Math.atan2(eVec[1], eVec[0]));
    }
  }

  let trueAnomaly;
  if (e >= CIRCULAR_E) {
    const crossER = [
      eVec[1] * r[2] - eVec[2] * r[1],
      eVec[2] * r[0] - eVec[0] * r[2],
      eVec[0] * r[1] - eVec[1] * r[0],
    ];
    trueAnomaly = Math.atan2(dot3(crossER, h) / (hMag * e * rMag), dot3(eVec, r) / (e * rMag));
  } else if (!equatorial) {
    const crossNR = [
      node[1] * r[2] - node[2] * r[1],
      node[2] * r[0] - node[0] * r[2],
      node[0] * r[1] - node[1] * r[0],
    ];
    trueAnomaly = Math.atan2(dot3(crossNR, h) / (hMag * nMag * rMag), dot3(node, r) / (nMag * rMag));
  } else {
    trueAnomaly = Math.atan2(r[1], r[0]);
  }
  if (trueAnomaly <= -Math.PI) trueAnomaly += TAU;

  return Object.freeze({
    mu,
    type,
    closed,
    radiusM: rMag,
    speedMps: Math.sqrt(v2),
    energy,
    semiMajorAxisM: a,
    semiLatusRectumM: p,
    eccentricity: e,
    eccentricityVector: Object.freeze(eVec),
    inclinationRad: inclination,
    raanRad: raan,
    argPeriapsisRad: argPeriapsis,
    trueAnomalyRad: trueAnomaly,
    periapsisRadiusM: p / (1 + e),
    apoapsisRadiusM: closed ? p / (1 - e) : Infinity,
    periodS: closed ? TAU * Math.sqrt((a * a * a) / mu) : null,
    angularMomentum: Object.freeze(h),
  });
}

/** Perifocal basis (periapsis P, in-plane Q) of an element set, ECI unit vectors. */
function perifocalBasis(elements) {
  const cw = Math.cos(elements.argPeriapsisRad);
  const sw = Math.sin(elements.argPeriapsisRad);
  const co = Math.cos(elements.raanRad);
  const so = Math.sin(elements.raanRad);
  const ci = Math.cos(elements.inclinationRad);
  const si = Math.sin(elements.inclinationRad);
  return {
    p: [
      co * cw - so * sw * ci,
      so * cw + co * sw * ci,
      sw * si,
    ],
    q: [
      -co * sw - so * cw * ci,
      -so * sw + co * cw * ci,
      cw * si,
    ],
  };
}

/** Radius [m] on the two-body path at true anomaly `f`, or Infinity where the path has no point. */
export function radiusAtTrueAnomaly(elements, trueAnomaly) {
  if (!elements || typeof elements.semiLatusRectumM !== 'number') fail('bad_elements', 'needs orbitElements output');
  if (typeof trueAnomaly !== 'number' || !Number.isFinite(trueAnomaly)) fail('bad_anomaly', 'true anomaly must be finite');
  const denominator = 1 + elements.eccentricity * Math.cos(trueAnomaly);
  return denominator > 0 ? elements.semiLatusRectumM / denominator : Infinity;
}

/**
 * ECI position [m] on the path at true anomaly `f` into `out`.
 * Throws outside the physically reachable branch (e.g. beyond a hyperbola's asymptote).
 */
export function orbitPointAtTrueAnomaly(out, elements, trueAnomaly) {
  if (!out || out.length !== 3) fail('bad_out', 'out must have length 3');
  const radius = radiusAtTrueAnomaly(elements, trueAnomaly);
  if (!Number.isFinite(radius)) fail('invalid_anomaly', `true anomaly ${trueAnomaly} rad is outside the orbit branch`);
  const basis = perifocalBasis(elements);
  const cf = Math.cos(trueAnomaly);
  const sf = Math.sin(trueAnomaly);
  for (let i = 0; i < 3; i += 1) out[i] = radius * (cf * basis.p[i] + sf * basis.q[i]);
  return out;
}

/**
 * True anomalies at which the path has radius `radius` (0, 1 tangent or 2 points).
 * A circular orbit whose radius equals `radius` has no distinct crossing; it returns [].
 */
export function trueAnomalyAtRadius(elements, radius) {
  if (!elements || typeof elements.semiLatusRectumM !== 'number') fail('bad_elements', 'needs orbitElements output');
  if (typeof radius !== 'number' || !Number.isFinite(radius) || radius <= 0) fail('bad_radius', 'radius must be a finite number > 0');
  if (elements.eccentricity < CIRCULAR_E) return [];
  const cosF = (elements.semiLatusRectumM / radius - 1) / elements.eccentricity;
  if (cosF < -1 || cosF > 1) return [];
  const f = Math.acos(clampUnit(cosF));
  if (f <= 1e-12) return [0];
  if (f >= Math.PI - 1e-12) return [Math.PI];
  return [f, -f];
}

/**
 * Points where the path crosses the sphere of `radius` [m].
 * `outbound` says whether the radial speed is positive at that crossing (moving away from the
 * centre), which lets a view label entry and exit markers.
 *
 * @returns {{trueAnomaly: number, position: number[], outbound: boolean}[]}
 */
export function sphereIntersections(elements, radius) {
  return trueAnomalyAtRadius(elements, radius).map((trueAnomaly) => {
    const position = Array.from(orbitPointAtTrueAnomaly(new Float64Array(3), elements, trueAnomaly));
    return Object.freeze({ trueAnomaly, position: Object.freeze(position), outbound: Math.sin(trueAnomaly) > 0 });
  });
}

/**
 * In-plane path samples for drawing. A closed orbit runs from true anomaly 0 to 2*pi (the first
 * and last point coincide); an open orbit is clipped at the asymptote and at `maxRadius`.
 *
 * @returns {{points: Float64Array, anomalies: Float64Array, count: number, closed: boolean, samples: number}}
 */
export function sampleOrbitPath(elements, { samples = 128, maxRadius = 1e9 } = {}) {
  if (!elements || typeof elements.semiLatusRectumM !== 'number') fail('bad_elements', 'needs orbitElements output');
  if (!Number.isSafeInteger(samples) || samples < 8) fail('bad_samples', 'samples must be an integer >= 8');
  if (typeof maxRadius !== 'number' || !Number.isFinite(maxRadius) || maxRadius <= 0) {
    fail('bad_radius', 'maxRadius must be a finite number > 0');
  }
  let start;
  let end;
  if (elements.closed) {
    start = 0;
    end = TAU;
  } else {
    const asymptote = elements.eccentricity > 1 ? Math.acos(-1 / elements.eccentricity) : Math.PI;
    const cosLimit = (elements.semiLatusRectumM / maxRadius - 1) / elements.eccentricity;
    let limit = asymptote;
    if (cosLimit > -1 && cosLimit < 1) limit = Math.min(limit, Math.acos(cosLimit));
    limit = Math.max(1e-4, Math.min(limit, asymptote - 1e-4));
    start = -limit;
    end = limit;
  }
  const count = samples + 1;
  const points = new Float64Array(count * 3);
  const anomalies = new Float64Array(count);
  const step = (end - start) / samples;
  for (let i = 0; i < count; i += 1) {
    const f = i === samples ? end : start + step * i;
    anomalies[i] = f;
    orbitPointAtTrueAnomaly(points.subarray(i * 3, i * 3 + 3), elements, f);
  }
  return Object.freeze({ points, anomalies, count, closed: elements.closed, samples });
}
