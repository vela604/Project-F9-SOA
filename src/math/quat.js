// Unit quaternions as Float64Array(4) in [w, x, y, z] order, Hamilton convention.
// A quaternion q rotates vectors: v' = q v q*. In the simulator q maps body -> ECI.
// Every function writes into `out` (first argument) and returns it; `out` may alias inputs.
// Functions that "assume unit" do not check; use normalize() / renormalize() to keep q unit.

import { DEFAULTS } from '../config/constants.js';

const EPS = DEFAULTS.tolerance.absolute;
const SMALL_ANGLE = Math.sqrt(EPS);

export function create(w = 1, x = 0, y = 0, z = 0) {
  const q = new Float64Array(4);
  q[0] = w;
  q[1] = x;
  q[2] = y;
  q[3] = z;
  return q;
}

export function identity(out) {
  out[0] = 1;
  out[1] = 0;
  out[2] = 0;
  out[3] = 0;
  return out;
}

export function clone(q) {
  return create(q[0], q[1], q[2], q[3]);
}

export function set(out, w, x, y, z) {
  out[0] = w;
  out[1] = x;
  out[2] = y;
  out[3] = z;
  return out;
}

export function copy(out, q) {
  out[0] = q[0];
  out[1] = q[1];
  out[2] = q[2];
  out[3] = q[3];
  return out;
}

export function dot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
}

export function normSq(q) {
  return dot(q, q);
}

export function norm(q) {
  return Math.sqrt(dot(q, q));
}

/** Scale to unit length. Throws on a zero or non-finite quaternion. */
export function normalize(out, q) {
  const n = norm(q);
  if (!(n > 0) || !Number.isFinite(n)) {
    throw new RangeError(`quat.normalize: cannot normalise [${q[0]}, ${q[1]}, ${q[2]}, ${q[3]}]`);
  }
  const k = 1 / n;
  out[0] = q[0] * k;
  out[1] = q[1] * k;
  out[2] = q[2] * k;
  out[3] = q[3] * k;
  return out;
}

/** Alias of normalize(), named for the per-step drift-control use in integrators. */
export function renormalize(out, q) {
  return normalize(out, q);
}

export function isUnit(q, tol = DEFAULTS.tolerance.quatNorm) {
  return Math.abs(norm(q) - 1) <= tol;
}

export function conjugate(out, q) {
  out[0] = q[0];
  out[1] = -q[1];
  out[2] = -q[2];
  out[3] = -q[3];
  return out;
}

/** General inverse (works for non-unit quaternions). */
export function invert(out, q) {
  const n2 = normSq(q);
  if (!(n2 > 0) || !Number.isFinite(n2)) throw new RangeError('quat.invert: zero or non-finite');
  const k = 1 / n2;
  out[0] = q[0] * k;
  out[1] = -q[1] * k;
  out[2] = -q[2] * k;
  out[3] = -q[3] * k;
  return out;
}

/** Hamilton product a * b: apply b first, then a. */
export function multiply(out, a, b) {
  const aw = a[0], ax = a[1], ay = a[2], az = a[3];
  const bw = b[0], bx = b[1], by = b[2], bz = b[3];
  out[0] = aw * bw - ax * bx - ay * by - az * bz;
  out[1] = aw * bx + ax * bw + ay * bz - az * by;
  out[2] = aw * by - ax * bz + ay * bw + az * bx;
  out[3] = aw * bz + ax * by - ay * bx + az * bw;
  return out;
}

/** Rotate vector v by unit q. `out` may alias v. */
export function rotate(out, q, v) {
  const w = q[0], x = q[1], y = q[2], z = q[3];
  const vx = v[0], vy = v[1], vz = v[2];
  // t = 2 u x v ; v' = v + w t + u x t
  const tx = 2 * (y * vz - z * vy);
  const ty = 2 * (z * vx - x * vz);
  const tz = 2 * (x * vy - y * vx);
  out[0] = vx + w * tx + (y * tz - z * ty);
  out[1] = vy + w * ty + (z * tx - x * tz);
  out[2] = vz + w * tz + (x * ty - y * tx);
  return out;
}

/** Rotate vector v by the inverse of unit q (ECI -> body when q is body -> ECI). */
export function rotateInverse(out, q, v) {
  const w = q[0], x = -q[1], y = -q[2], z = -q[3];
  const vx = v[0], vy = v[1], vz = v[2];
  const tx = 2 * (y * vz - z * vy);
  const ty = 2 * (z * vx - x * vz);
  const tz = 2 * (x * vy - y * vx);
  out[0] = vx + w * tx + (y * tz - z * ty);
  out[1] = vy + w * ty + (z * tx - x * tz);
  out[2] = vz + w * tz + (x * ty - y * tx);
  return out;
}

/** Rotation of `angle` [rad] about `axis` (any non-zero length). */
export function fromAxisAngle(out, axis, angle) {
  const len = Math.sqrt(axis[0] * axis[0] + axis[1] * axis[1] + axis[2] * axis[2]);
  if (!(len > 0) || !Number.isFinite(len)) {
    throw new RangeError('quat.fromAxisAngle: axis has zero or non-finite length');
  }
  const half = angle / 2;
  const s = Math.sin(half) / len;
  out[0] = Math.cos(half);
  out[1] = axis[0] * s;
  out[2] = axis[1] * s;
  out[3] = axis[2] * s;
  return out;
}

/**
 * Axis (written to outAxis, unit) and angle in [0, pi] of unit q.
 * The identity has no axis: outAxis becomes +X and the angle is 0.
 */
export function toAxisAngle(outAxis, q) {
  const sign = q[0] < 0 ? -1 : 1; // pick the shorter rotation
  const x = q[1] * sign, y = q[2] * sign, z = q[3] * sign;
  const vn = Math.sqrt(x * x + y * y + z * z);
  if (vn < EPS) {
    outAxis[0] = 1;
    outAxis[1] = 0;
    outAxis[2] = 0;
    return 0;
  }
  outAxis[0] = x / vn;
  outAxis[1] = y / vn;
  outAxis[2] = z / vn;
  return 2 * Math.atan2(vn, q[0] * sign);
}

/** Exponential map: rotation vector rv (axis * angle, rad) -> unit quaternion. Series near 0. */
export function fromRotationVector(out, rv) {
  const x = rv[0], y = rv[1], z = rv[2];
  const angle = Math.sqrt(x * x + y * y + z * z);
  let w;
  let k; // sin(angle/2) / angle
  if (angle < SMALL_ANGLE) {
    const a2 = angle * angle;
    w = 1 - a2 / 8;
    k = 0.5 - a2 / 48;
  } else {
    const half = angle / 2;
    w = Math.cos(half);
    k = Math.sin(half) / angle;
  }
  out[0] = w;
  out[1] = x * k;
  out[2] = y * k;
  out[3] = z * k;
  return out;
}

/** Logarithm map: unit q -> rotation vector (3 numbers into `out`), |rv| in [0, pi]. */
export function toRotationVector(out, q) {
  const sign = q[0] < 0 ? -1 : 1;
  const w = q[0] * sign;
  const x = q[1] * sign, y = q[2] * sign, z = q[3] * sign;
  const vn = Math.sqrt(x * x + y * y + z * z);
  const k = vn < EPS ? 2 / w : (2 * Math.atan2(vn, w)) / vn;
  out[0] = x * k;
  out[1] = y * k;
  out[2] = z * k;
  return out;
}

/**
 * Attitude update for a body-frame angular rate (exact for constant rate over dt):
 *   out = q * exp(omega_body * dt / 2). Result is unit if q is unit (up to round-off);
 * call renormalize() every step for long runs.
 */
export function integrateBodyRates(out, q, omegaBody, dt) {
  const rx = omegaBody[0] * dt, ry = omegaBody[1] * dt, rz = omegaBody[2] * dt;
  const angle = Math.sqrt(rx * rx + ry * ry + rz * rz);
  let dw, k;
  if (angle < SMALL_ANGLE) {
    const a2 = angle * angle;
    dw = 1 - a2 / 8;
    k = 0.5 - a2 / 48;
  } else {
    const half = angle / 2;
    dw = Math.cos(half);
    k = Math.sin(half) / angle;
  }
  const dx = rx * k, dy = ry * k, dz = rz * k;
  const qw = q[0], qx = q[1], qy = q[2], qz = q[3];
  out[0] = qw * dw - qx * dx - qy * dy - qz * dz;
  out[1] = qw * dx + qx * dw + qy * dz - qz * dy;
  out[2] = qw * dy - qx * dz + qy * dw + qz * dx;
  out[3] = qw * dz + qx * dy - qy * dx + qz * dw;
  return out;
}

/** Time derivative for ODE integration: qdot = 0.5 * q * (0, omega_body). */
export function derivative(out, q, omegaBody) {
  const qw = q[0], qx = q[1], qy = q[2], qz = q[3];
  const wx = omegaBody[0], wy = omegaBody[1], wz = omegaBody[2];
  out[0] = 0.5 * (-qx * wx - qy * wy - qz * wz);
  out[1] = 0.5 * (qw * wx + qy * wz - qz * wy);
  out[2] = 0.5 * (qw * wy - qx * wz + qz * wx);
  out[3] = 0.5 * (qw * wz + qx * wy - qy * wx);
  return out;
}

/** Rotation matrix (row-major, length 9) of unit q: v' = R v. */
export function toMat3(out, q) {
  const w = q[0], x = q[1], y = q[2], z = q[3];
  const xx = x * x, yy = y * y, zz = z * z;
  out[0] = 1 - 2 * (yy + zz);
  out[1] = 2 * (x * y - w * z);
  out[2] = 2 * (x * z + w * y);
  out[3] = 2 * (x * y + w * z);
  out[4] = 1 - 2 * (xx + zz);
  out[5] = 2 * (y * z - w * x);
  out[6] = 2 * (x * z - w * y);
  out[7] = 2 * (y * z + w * x);
  out[8] = 1 - 2 * (xx + yy);
  return out;
}

/** Unit quaternion from a proper rotation matrix (Shepperd: numerically stable in all branches). */
export function fromMat3(out, m) {
  const t = m[0] + m[4] + m[8];
  let w, x, y, z;
  if (t > 0) {
    const s = Math.sqrt(t + 1) * 2;
    w = s / 4;
    x = (m[7] - m[5]) / s;
    y = (m[2] - m[6]) / s;
    z = (m[3] - m[1]) / s;
  } else if (m[0] > m[4] && m[0] > m[8]) {
    const s = Math.sqrt(1 + m[0] - m[4] - m[8]) * 2;
    w = (m[7] - m[5]) / s;
    x = s / 4;
    y = (m[1] + m[3]) / s;
    z = (m[2] + m[6]) / s;
  } else if (m[4] > m[8]) {
    const s = Math.sqrt(1 + m[4] - m[0] - m[8]) * 2;
    w = (m[2] - m[6]) / s;
    x = (m[1] + m[3]) / s;
    y = s / 4;
    z = (m[5] + m[7]) / s;
  } else {
    const s = Math.sqrt(1 + m[8] - m[0] - m[4]) * 2;
    w = (m[3] - m[1]) / s;
    x = (m[2] + m[6]) / s;
    y = (m[5] + m[7]) / s;
    z = s / 4;
  }
  out[0] = w;
  out[1] = x;
  out[2] = y;
  out[3] = z;
  return normalize(out, out);
}

/**
 * Shortest rotation taking direction `from` onto direction `to` (neither needs to be unit).
 * Antiparallel vectors give a half turn about a deterministic perpendicular axis.
 */
export function fromTwoVectors(out, from, to) {
  const lf = Math.sqrt(from[0] * from[0] + from[1] * from[1] + from[2] * from[2]);
  const lt = Math.sqrt(to[0] * to[0] + to[1] * to[1] + to[2] * to[2]);
  if (!(lf > 0) || !(lt > 0)) throw new RangeError('quat.fromTwoVectors: zero-length vector');
  const ux = from[0] / lf, uy = from[1] / lf, uz = from[2] / lf;
  const vx = to[0] / lt, vy = to[1] / lt, vz = to[2] / lt;
  const d = ux * vx + uy * vy + uz * vz;
  if (d < -1 + EPS) {
    // Half turn about any axis perpendicular to u.
    const ax = Math.abs(ux), ay = Math.abs(uy), az = Math.abs(uz);
    let px, py, pz;
    if (ax <= ay && ax <= az) { px = 0; py = -uz; pz = uy; }
    else if (ay <= az) { px = -uz; py = 0; pz = ux; }
    else { px = -uy; py = ux; pz = 0; }
    const pl = Math.sqrt(px * px + py * py + pz * pz);
    out[0] = 0;
    out[1] = px / pl;
    out[2] = py / pl;
    out[3] = pz / pl;
    return out;
  }
  out[0] = 1 + d;
  out[1] = uy * vz - uz * vy;
  out[2] = uz * vx - ux * vz;
  out[3] = ux * vy - uy * vx;
  return normalize(out, out);
}

/** Spherical interpolation, always along the shorter arc. Falls back to nlerp for tiny angles. */
export function slerp(out, a, b, t) {
  const aw = a[0], ax = a[1], ay = a[2], az = a[3];
  let bw = b[0], bx = b[1], by = b[2], bz = b[3];
  let d = aw * bw + ax * bx + ay * by + az * bz;
  if (d < 0) {
    d = -d;
    bw = -bw; bx = -bx; by = -by; bz = -bz;
  }
  let ka, kb;
  if (d > 1 - EPS) {
    ka = 1 - t;
    kb = t;
  } else {
    const theta = Math.acos(d);
    const s = Math.sin(theta);
    ka = Math.sin((1 - t) * theta) / s;
    kb = Math.sin(t * theta) / s;
  }
  out[0] = ka * aw + kb * bw;
  out[1] = ka * ax + kb * bx;
  out[2] = ka * ay + kb * by;
  out[3] = ka * az + kb * bz;
  return normalize(out, out);
}

/** Angle [rad, 0..pi] of the rotation taking unit a to unit b. */
export function angleBetween(a, b) {
  // relative = conj(a) * b ; angle = 2 atan2(|vec|, |w|)
  const w = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  const x = a[0] * b[1] - a[1] * b[0] - a[2] * b[3] + a[3] * b[2];
  const y = a[0] * b[2] + a[1] * b[3] - a[2] * b[0] - a[3] * b[1];
  const z = a[0] * b[3] - a[1] * b[2] + a[2] * b[1] - a[3] * b[0];
  return 2 * Math.atan2(Math.sqrt(x * x + y * y + z * z), Math.abs(w));
}

/** Aerospace Z-Y-X (yaw, pitch, roll) -> q = qz(yaw) * qy(pitch) * qx(roll). Angles in rad. */
export function fromEulerZYX(out, yaw, pitch, roll) {
  const cy = Math.cos(yaw / 2), sy = Math.sin(yaw / 2);
  const cp = Math.cos(pitch / 2), sp = Math.sin(pitch / 2);
  const cr = Math.cos(roll / 2), sr = Math.sin(roll / 2);
  out[0] = cr * cp * cy + sr * sp * sy;
  out[1] = sr * cp * cy - cr * sp * sy;
  out[2] = cr * sp * cy + sr * cp * sy;
  out[3] = cr * cp * sy - sr * sp * cy;
  return out;
}

/**
 * Unit q -> [yaw, pitch, roll] (rad) into `out`. Pitch in [-pi/2, pi/2].
 * At gimbal lock (|pitch| = pi/2) roll is set to 0 and yaw carries the whole rotation.
 */
export function toEulerZYX(out, q) {
  const w = q[0], x = q[1], y = q[2], z = q[3];
  // Rotation-matrix elements: m00, m10 give yaw and cos(pitch); m20 = -sin(pitch).
  const m00 = 1 - 2 * (y * y + z * z);
  const m10 = 2 * (x * y + w * z);
  const sinp = 2 * (w * y - z * x);
  const cosp = Math.sqrt(m00 * m00 + m10 * m10);
  // atan2 (not asin) keeps full accuracy as |pitch| approaches 90 deg.
  out[1] = Math.atan2(sinp, cosp);
  if (cosp < EPS) {
    // Gimbal lock: yaw and roll are not separable. Put the whole rotation in yaw, roll = 0.
    out[0] = Math.atan2(-2 * (x * y - w * z), 1 - 2 * (x * x + z * z));
    out[2] = 0;
    return out;
  }
  out[0] = Math.atan2(m10, m00);
  out[2] = Math.atan2(2 * (w * x + y * z), 1 - 2 * (x * x + y * y));
  return out;
}
