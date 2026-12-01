// 3-vectors as Float64Array(3). Every function writes into `out` (first argument) and returns it;
// `out` may alias any input. Functions that return a number take no `out`.
//
//   const v = vec3.create(1, 2, 3);
//   vec3.add(v, v, w);            // in place
//   vec3.cross(tmp, a, b);        // no allocation

import { DEFAULTS } from '../config/constants.js';

const EPS = DEFAULTS.tolerance.absolute;

export function create(x = 0, y = 0, z = 0) {
  const v = new Float64Array(3);
  v[0] = x;
  v[1] = y;
  v[2] = z;
  return v;
}

export function clone(a) {
  return create(a[0], a[1], a[2]);
}

export function set(out, x, y, z) {
  out[0] = x;
  out[1] = y;
  out[2] = z;
  return out;
}

export function copy(out, a) {
  out[0] = a[0];
  out[1] = a[1];
  out[2] = a[2];
  return out;
}

export function zero(out) {
  return set(out, 0, 0, 0);
}

export function add(out, a, b) {
  out[0] = a[0] + b[0];
  out[1] = a[1] + b[1];
  out[2] = a[2] + b[2];
  return out;
}

export function sub(out, a, b) {
  out[0] = a[0] - b[0];
  out[1] = a[1] - b[1];
  out[2] = a[2] - b[2];
  return out;
}

/** Component-wise product. */
export function mul(out, a, b) {
  out[0] = a[0] * b[0];
  out[1] = a[1] * b[1];
  out[2] = a[2] * b[2];
  return out;
}

export function scale(out, a, s) {
  out[0] = a[0] * s;
  out[1] = a[1] * s;
  out[2] = a[2] * s;
  return out;
}

/** out = a + b * s  (fused multiply-add form used by integrators). */
export function madd(out, a, b, s) {
  out[0] = a[0] + b[0] * s;
  out[1] = a[1] + b[1] * s;
  out[2] = a[2] + b[2] * s;
  return out;
}

export function negate(out, a) {
  out[0] = -a[0];
  out[1] = -a[1];
  out[2] = -a[2];
  return out;
}

export function lerp(out, a, b, t) {
  out[0] = a[0] + (b[0] - a[0]) * t;
  out[1] = a[1] + (b[1] - a[1]) * t;
  out[2] = a[2] + (b[2] - a[2]) * t;
  return out;
}

export function dot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function cross(out, a, b) {
  const x = a[1] * b[2] - a[2] * b[1];
  const y = a[2] * b[0] - a[0] * b[2];
  const z = a[0] * b[1] - a[1] * b[0];
  out[0] = x;
  out[1] = y;
  out[2] = z;
  return out;
}

export function lengthSq(a) {
  return a[0] * a[0] + a[1] * a[1] + a[2] * a[2];
}

export function length(a) {
  return Math.sqrt(lengthSq(a));
}

export function distanceSq(a, b) {
  const x = a[0] - b[0];
  const y = a[1] - b[1];
  const z = a[2] - b[2];
  return x * x + y * y + z * z;
}

export function distance(a, b) {
  return Math.sqrt(distanceSq(a, b));
}

// Lengths inside (SAFE_MIN, SAFE_MAX) can be squared without underflow or overflow.
const SAFE_MIN = 1e-150;
const SAFE_MAX = 1e150;

/**
 * Writes the unit vector into out and returns true; returns false (out untouched) for a zero or
 * non-finite vector. Fast path for ordinary lengths; otherwise pre-scales by the largest
 * component so 1e-200 or 1e200 vectors survive (squaring them would underflow to 0 or overflow).
 */
function tryNormalize(out, a) {
  const x = a[0], y = a[1], z = a[2];
  const n = Math.sqrt(x * x + y * y + z * z);
  if (n > SAFE_MIN && n < SAFE_MAX) {
    const k = 1 / n;
    out[0] = x * k;
    out[1] = y * k;
    out[2] = z * k;
    return true;
  }
  const big = Math.max(Math.abs(x), Math.abs(y), Math.abs(z));
  if (!(big > 0) || !Number.isFinite(big)) return false;
  const sx = x / big, sy = y / big, sz = z / big;
  const len = Math.sqrt(sx * sx + sy * sy + sz * sz);
  out[0] = sx / len;
  out[1] = sy / len;
  out[2] = sz / len;
  return true;
}

/** Unit vector. Throws on a zero or non-finite vector rather than producing NaN. */
export function normalize(out, a) {
  const x = a[0], y = a[1], z = a[2];
  if (!tryNormalize(out, a)) {
    throw new RangeError(`vec3.normalize: cannot normalise [${x}, ${y}, ${z}]`);
  }
  return out;
}

/** Unit vector, or a copy of `fallback` when `a` has zero or non-finite length. */
export function normalizeOr(out, a, fallback) {
  return tryNormalize(out, a) ? out : copy(out, fallback);
}

/** Component of `a` along `onto` (onto need not be unit; must be non-zero). */
export function project(out, a, onto) {
  const d = lengthSq(onto);
  if (!(d > 0)) throw new RangeError('vec3.project: onto vector has zero length');
  return scale(out, onto, dot(a, onto) / d);
}

/** Component of `a` perpendicular to `from`. */
export function reject(out, a, from) {
  const d = lengthSq(from);
  if (!(d > 0)) throw new RangeError('vec3.reject: from vector has zero length');
  const k = dot(a, from) / d;
  out[0] = a[0] - from[0] * k;
  out[1] = a[1] - from[1] * k;
  out[2] = a[2] - from[2] * k;
  return out;
}

/**
 * Angle between two vectors [rad], 0..pi. Accurate near 0 and pi (atan2 form).
 * NaN when either vector is zero (the angle is undefined; 0 would hide the bug).
 */
export function angleBetween(a, b) {
  const cx = a[1] * b[2] - a[2] * b[1];
  const cy = a[2] * b[0] - a[0] * b[2];
  const cz = a[0] * b[1] - a[1] * b[0];
  const c = Math.sqrt(cx * cx + cy * cy + cz * cz);
  const d = dot(a, b);
  if (c === 0 && d === 0) return NaN;
  return Math.atan2(c, d);
}

/** Some unit vector perpendicular to `a` (deterministic). */
export function perpendicular(out, a) {
  const ax = Math.abs(a[0]);
  const ay = Math.abs(a[1]);
  const az = Math.abs(a[2]);
  // Cross with the axis the vector is least aligned with.
  if (ax <= ay && ax <= az) set(out, 0, -a[2], a[1]);
  else if (ay <= az) set(out, -a[2], 0, a[0]);
  else set(out, -a[1], a[0], 0);
  return normalize(out, out);
}

export function isFinite3(a) {
  return Number.isFinite(a[0]) && Number.isFinite(a[1]) && Number.isFinite(a[2]);
}

export function equalsApprox(a, b, tol = EPS) {
  return (
    Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol && Math.abs(a[2] - b[2]) <= tol
  );
}
