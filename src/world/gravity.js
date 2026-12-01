// Earth gravitation: central term plus the J2 (oblateness) perturbation.
//
// FRAME AND MEANING
//   * Positions are ECI [m] (Plan D05). The simulator's ECI +Z is the Earth's rotation axis,
//     so the J2 symmetry axis is exactly +Z; no rotation is needed for the Earth's spin.
//   * The result is GRAVITATION: the acceleration of a test mass due to Earth's mass
//     distribution, in an inertial frame [m/s^2]. It does NOT include centrifugal
//     acceleration. (Weight on the rotating ground = gravitation - w x (w x r); ECI
//     dynamics get that automatically from the inertial motion.)
//   * Model: gravitational potential per unit mass
//         Phi = -GM/r [ 1 - J2 (a/r)^2 (3 z^2/r^2 - 1) / 2 ]        a = -grad Phi
//     with GM, J2 and a from EARTH. Valid for r >= a (outside the Earth); the formulas are
//     finite inside but are not a model of the interior. Higher harmonics (J3, J4, ...) and
//     tidal terms are not modelled.
//
// Allocation-free; `out` may alias `r`. Throws RangeError on a non-finite or zero position.

import { EARTH } from '../config/constants.js';

const { GM, J2, a: AE } = EARTH;
const HALF = 0.5;
const THREE_HALVES = 1.5;

function radiusSquared(r, who) {
  const r2 = r[0] * r[0] + r[1] * r[1] + r[2] * r[2];
  if (!(r2 > 0) || !Number.isFinite(r2)) {
    throw new RangeError(`${who}: position must be finite and non-zero, got [${r[0]}, ${r[1]}, ${r[2]}]`);
  }
  return r2;
}

/** Central (point-mass) gravitation, -GM r / |r|^3 [m/s^2]. */
export function gravityCentral(out, r) {
  const r2 = radiusSquared(r, 'gravityCentral');
  const k = -GM / (r2 * Math.sqrt(r2));
  out[0] = k * r[0];
  out[1] = k * r[1];
  out[2] = k * r[2];
  return out;
}

/**
 * J2 perturbation only (add to the central term):
 *   a_xy = -GM r_xy / r^3 * (3/2) J2 (a/r)^2 (1 - 5 z^2/r^2)
 *   a_z  = -GM z    / r^3 * (3/2) J2 (a/r)^2 (3 - 5 z^2/r^2)
 */
export function gravityJ2(out, r) {
  const r2 = radiusSquared(r, 'gravityJ2');
  const x = r[0], y = r[1], z = r[2];
  const zr2 = (z * z) / r2;
  const k = (-GM / (r2 * Math.sqrt(r2))) * THREE_HALVES * J2 * ((AE * AE) / r2);
  out[0] = k * x * (1 - 5 * zr2);
  out[1] = k * y * (1 - 5 * zr2);
  out[2] = k * z * (3 - 5 * zr2);
  return out;
}

/**
 * Total gravitation, central + J2 [m/s^2]. The acceleration API for the simulation core.
 * Pass { j2: false } for the point-mass model (e.g. analytic-orbit comparisons).
 */
export function gravityAcceleration(out, r, { j2 = true } = {}) {
  const r2 = radiusSquared(r, 'gravityAcceleration');
  const x = r[0], y = r[1], z = r[2];
  const inv = 1 / (r2 * Math.sqrt(r2));
  let fxy = 1;
  let fz = 1;
  if (j2) {
    const zr2 = (z * z) / r2;
    const q = THREE_HALVES * J2 * ((AE * AE) / r2);
    fxy += q * (1 - 5 * zr2);
    fz += q * (3 - 5 * zr2);
  }
  out[0] = -GM * inv * x * fxy;
  out[1] = -GM * inv * y * fxy;
  out[2] = -GM * inv * z * fz;
  return out;
}

/** Potential energy per unit mass Phi(r) [J/kg] (zero at infinity); a = -grad Phi. */
export function gravityPotential(r, { j2 = true } = {}) {
  const r2 = radiusSquared(r, 'gravityPotential');
  const rr = Math.sqrt(r2);
  const j2Term = j2 ? HALF * J2 * (AE * AE / r2) * (3 * (r[2] * r[2]) / r2 - 1) : 0;
  return (-GM / rr) * (1 - j2Term);
}
