// Shared helpers for the S11 simulation tests (not a *.test.mjs file, so the runner skips it).

/** Isotropic inertia about the COM for a synthetic body, from a solid sphere I = 2/5 m r^2. */
export function sphereProps(mass, radius = 1) {
  const i = 0.4 * mass * radius * radius;
  return { mass, centerOfMass: [0, 0, 0], inertia: [i, 0, 0, 0, i, 0, 0, 0, i] };
}

/** A general diagonal inertia tensor about the COM. */
export function diagonalProps(mass, ixx, iyy, izz) {
  return { mass, centerOfMass: [0, 0, 0], inertia: [ixx, 0, 0, 0, iyy, 0, 0, 0, izz] };
}

export const v3 = () => new Float64Array(3);

export function relDiff(a, b) {
  return Math.abs(a - b) / Math.max(1, Math.abs(a), Math.abs(b));
}

/** Specific orbital energy relative to `mu` [J/kg]. */
export function specificEnergy(r, v, mu) {
  let v2 = 0;
  let rr = 0;
  for (let i = 0; i < 3; i += 1) {
    v2 += v[i] * v[i];
    rr += r[i] * r[i];
  }
  return 0.5 * v2 - mu / Math.sqrt(rr);
}

/** Specific angular momentum r x v [m^2/s]. */
export function angularMomentum(r, v) {
  return Float64Array.of(r[1] * v[2] - r[2] * v[1], r[2] * v[0] - r[0] * v[2], r[0] * v[1] - r[1] * v[0]);
}

export function norm(a) {
  return Math.hypot(...Array.from(a));
}

/** Relative difference between two vectors: |a - b| / max(1, |a|, |b|). */
export function vecRelDiff(a, b) {
  const d = [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  return norm(d) / Math.max(1, norm(a), norm(b));
}
