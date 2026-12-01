// 3x3 matrices as Float64Array(9), ROW-MAJOR: m[3*row + col].
// Every function writes into `out` (first argument) and returns it; `out` may alias inputs.
// Rotation matrices act on column vectors: v' = R v.

import { DEFAULTS } from '../config/constants.js';

const EPS = DEFAULTS.tolerance.absolute;

export function create() {
  return new Float64Array(9);
}

export function identity(out) {
  out.fill(0);
  out[0] = 1;
  out[4] = 1;
  out[8] = 1;
  return out;
}

export function clone(a) {
  return Float64Array.from(a);
}

export function copy(out, a) {
  for (let i = 0; i < 9; i += 1) out[i] = a[i];
  return out;
}

/** Arguments in row order: m00 m01 m02 / m10 m11 m12 / m20 m21 m22. */
export function set(out, m00, m01, m02, m10, m11, m12, m20, m21, m22) {
  out[0] = m00;
  out[1] = m01;
  out[2] = m02;
  out[3] = m10;
  out[4] = m11;
  out[5] = m12;
  out[6] = m20;
  out[7] = m21;
  out[8] = m22;
  return out;
}

/** Matrix whose rows are the vectors r0, r1, r2. */
export function fromRows(out, r0, r1, r2) {
  return set(out, r0[0], r0[1], r0[2], r1[0], r1[1], r1[2], r2[0], r2[1], r2[2]);
}

/** Matrix whose columns are the vectors c0, c1, c2. */
export function fromColumns(out, c0, c1, c2) {
  return set(out, c0[0], c1[0], c2[0], c0[1], c1[1], c2[1], c0[2], c1[2], c2[2]);
}

export function diag(out, x, y, z) {
  out.fill(0);
  out[0] = x;
  out[4] = y;
  out[8] = z;
  return out;
}

export function add(out, a, b) {
  for (let i = 0; i < 9; i += 1) out[i] = a[i] + b[i];
  return out;
}

export function sub(out, a, b) {
  for (let i = 0; i < 9; i += 1) out[i] = a[i] - b[i];
  return out;
}

export function scale(out, a, s) {
  for (let i = 0; i < 9; i += 1) out[i] = a[i] * s;
  return out;
}

/** out = a + b * s */
export function madd(out, a, b, s) {
  for (let i = 0; i < 9; i += 1) out[i] = a[i] + b[i] * s;
  return out;
}

export function multiply(out, a, b) {
  const a0 = a[0], a1 = a[1], a2 = a[2], a3 = a[3], a4 = a[4], a5 = a[5], a6 = a[6], a7 = a[7], a8 = a[8];
  const b0 = b[0], b1 = b[1], b2 = b[2], b3 = b[3], b4 = b[4], b5 = b[5], b6 = b[6], b7 = b[7], b8 = b[8];
  out[0] = a0 * b0 + a1 * b3 + a2 * b6;
  out[1] = a0 * b1 + a1 * b4 + a2 * b7;
  out[2] = a0 * b2 + a1 * b5 + a2 * b8;
  out[3] = a3 * b0 + a4 * b3 + a5 * b6;
  out[4] = a3 * b1 + a4 * b4 + a5 * b7;
  out[5] = a3 * b2 + a4 * b5 + a5 * b8;
  out[6] = a6 * b0 + a7 * b3 + a8 * b6;
  out[7] = a6 * b1 + a7 * b4 + a8 * b7;
  out[8] = a6 * b2 + a7 * b5 + a8 * b8;
  return out;
}

export function transpose(out, a) {
  const a1 = a[1], a2 = a[2], a3 = a[3], a5 = a[5], a6 = a[6], a7 = a[7];
  out[0] = a[0];
  out[4] = a[4];
  out[8] = a[8];
  out[1] = a3;
  out[2] = a6;
  out[3] = a1;
  out[5] = a7;
  out[6] = a2;
  out[7] = a5;
  return out;
}

export function trace(a) {
  return a[0] + a[4] + a[8];
}

export function determinant(a) {
  return (
    a[0] * (a[4] * a[8] - a[5] * a[7]) -
    a[1] * (a[3] * a[8] - a[5] * a[6]) +
    a[2] * (a[3] * a[7] - a[4] * a[6])
  );
}

export function maxAbs(a) {
  let m = 0;
  for (let i = 0; i < 9; i += 1) m = Math.max(m, Math.abs(a[i]));
  return m;
}

// The determinant of a matrix whose entries carry round-off is only known to within about
// eps * (sum of the absolute values of its six product terms). A determinant inside that band
// is noise: the matrix is numerically singular and any "inverse" would be garbage that merely
// looks plausible (its cofactors are noise too, so a condition estimate taken from it would be
// meaningless). Scale-aware, unlike a bound on |det| alone: diag(1e6, 1, 1e-6) is accepted.
const DET_NOISE = 16 * Number.EPSILON;

/**
 * Inverse by adjugate. Throws (leaving `out` untouched, also when it aliases `a`) when the matrix
 * is singular, non-finite, or its determinant is within round-off of zero (|det| <= 16 eps times
 * the sum of the absolute values of the determinant's six terms). Badly scaled but exactly
 * invertible matrices, e.g. diag(1e6, 1, 1e-6), are accepted.
 */
export function invert(out, a) {
  const a0 = a[0], a1 = a[1], a2 = a[2], a3 = a[3], a4 = a[4], a5 = a[5], a6 = a[6], a7 = a[7], a8 = a[8];
  const c0 = a4 * a8 - a5 * a7;
  const c1 = a5 * a6 - a3 * a8;
  const c2 = a3 * a7 - a4 * a6;
  const det = a0 * c0 + a1 * c1 + a2 * c2;
  const terms =
    Math.abs(a0) * (Math.abs(a4 * a8) + Math.abs(a5 * a7)) +
    Math.abs(a1) * (Math.abs(a3 * a8) + Math.abs(a5 * a6)) +
    Math.abs(a2) * (Math.abs(a3 * a7) + Math.abs(a4 * a6));
  if (!(Math.abs(det) > DET_NOISE * terms) || !Number.isFinite(det)) {
    throw new RangeError('mat3.invert: matrix is singular or numerically singular');
  }
  const k = 1 / det;
  const i1 = (a2 * a7 - a1 * a8) * k, i2 = (a1 * a5 - a2 * a4) * k;
  const i4 = (a0 * a8 - a2 * a6) * k, i5 = (a2 * a3 - a0 * a5) * k;
  const i7 = (a1 * a6 - a0 * a7) * k, i8 = (a0 * a4 - a1 * a3) * k;
  out[0] = c0 * k;
  out[1] = i1;
  out[2] = i2;
  out[3] = c1 * k;
  out[4] = i4;
  out[5] = i5;
  out[6] = c2 * k;
  out[7] = i7;
  out[8] = i8;
  return out;
}

/** out = m v  (out may alias v). */
export function mulVec(out, m, v) {
  const x = v[0], y = v[1], z = v[2];
  out[0] = m[0] * x + m[1] * y + m[2] * z;
  out[1] = m[3] * x + m[4] * y + m[5] * z;
  out[2] = m[6] * x + m[7] * y + m[8] * z;
  return out;
}

/** out = m^T v  (inverse rotation when m is a rotation matrix). */
export function mulVecTranspose(out, m, v) {
  const x = v[0], y = v[1], z = v[2];
  out[0] = m[0] * x + m[3] * y + m[6] * z;
  out[1] = m[1] * x + m[4] * y + m[7] * z;
  out[2] = m[2] * x + m[5] * y + m[8] * z;
  return out;
}

/** Cross-product matrix: skew(v) w = v x w. */
export function skew(out, v) {
  return set(out, 0, -v[2], v[1], v[2], 0, -v[0], -v[1], v[0], 0);
}

/** Outer product a b^T. */
export function outer(out, a, b) {
  return set(
    out,
    a[0] * b[0], a[0] * b[1], a[0] * b[2],
    a[1] * b[0], a[1] * b[1], a[1] * b[2],
    a[2] * b[0], a[2] * b[1], a[2] * b[2],
  );
}

/**
 * Parallel-axis theorem: inertia about a point offset by `d` from the centre of mass.
 *   out = I + mass * (|d|^2 E - d d^T)
 * `out` may alias `inertia`.
 */
export function parallelAxis(out, inertia, mass, d) {
  const dx = d[0], dy = d[1], dz = d[2];
  const dd = dx * dx + dy * dy + dz * dz;
  out[0] = inertia[0] + mass * (dd - dx * dx);
  out[1] = inertia[1] - mass * dx * dy;
  out[2] = inertia[2] - mass * dx * dz;
  out[3] = inertia[3] - mass * dy * dx;
  out[4] = inertia[4] + mass * (dd - dy * dy);
  out[5] = inertia[5] - mass * dy * dz;
  out[6] = inertia[6] - mass * dz * dx;
  out[7] = inertia[7] - mass * dz * dy;
  out[8] = inertia[8] + mass * (dd - dz * dz);
  return out;
}

/** Right-handed rotation about +X by `angle` [rad], acting on column vectors. */
export function rotationX(out, angle) {
  const c = Math.cos(angle), s = Math.sin(angle);
  return set(out, 1, 0, 0, 0, c, -s, 0, s, c);
}

export function rotationY(out, angle) {
  const c = Math.cos(angle), s = Math.sin(angle);
  return set(out, c, 0, s, 0, 1, 0, -s, 0, c);
}

export function rotationZ(out, angle) {
  const c = Math.cos(angle), s = Math.sin(angle);
  return set(out, c, -s, 0, s, c, 0, 0, 0, 1);
}

/** |a[i][j] - a[j][i]| <= tol (absolute). NaN -> false. */
export function isSymmetric(a, tol = EPS) {
  return (
    Math.abs(a[1] - a[3]) <= tol && Math.abs(a[2] - a[6]) <= tol && Math.abs(a[5] - a[7]) <= tol
  );
}

/**
 * True when every |a[i] - b[i]| <= tol (ABSOLUTE tolerance: scale `tol` for large-magnitude
 * data such as inertia tensors). NaN or Infinity anywhere -> false, so an invalid matrix can
 * never pass as "equal", even to another invalid one. Written as !(diff <= tol) because
 * `diff > tol` is false for NaN.
 */
export function equalsApprox(a, b, tol = EPS) {
  for (let i = 0; i < 9; i += 1) if (!(Math.abs(a[i] - b[i]) <= tol)) return false;
  return true;
}
