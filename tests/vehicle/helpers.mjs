// Shared helpers for the vehicle tests: point-cloud ground truth for mass properties.
// A "cloud" is [{ m, p:[x,y,z] }]; its tensor is computed straight from the definition
// I = sum m (|r|^2 E - r r^T), independent of the library's R I R^T / parallel-axis code.
import { assert } from '../harness.mjs';
import * as quat from '../../src/math/quat.js';

export function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Asymmetric deterministic cloud (non-zero products of inertia). */
export function randomCloud(n, seed, size = 1) {
  const r = lcg(seed);
  return Array.from({ length: n }, () => ({ m: 0.5 + r(), p: [(r() * 2 - 0.3) * size, (r() - 0.7) * 3 * size, (r() * 4 - 1) * size] }));
}

export function cloudProps(cloud) {
  let mass = 0;
  const c = [0, 0, 0];
  for (const { m, p } of cloud) {
    mass += m;
    for (let i = 0; i < 3; i += 1) c[i] += m * p[i];
  }
  for (let i = 0; i < 3; i += 1) c[i] /= mass;
  const I = new Float64Array(9);
  for (const { m, p } of cloud) {
    const r = [p[0] - c[0], p[1] - c[1], p[2] - c[2]];
    const rr = r[0] * r[0] + r[1] * r[1] + r[2] * r[2];
    for (let i = 0; i < 3; i += 1) for (let j = 0; j < 3; j += 1) I[3 * i + j] += m * ((i === j ? rr : 0) - r[i] * r[j]);
  }
  return { mass, centroid: c, inertiaMatrix: Array.from(I) };
}

export function moveCloud(cloud, q, t) {
  return cloud.map(({ m, p }) => {
    const v = quat.rotate(new Float64Array(3), q, p);
    return { m, p: [v[0] + t[0], v[1] + t[1], v[2] + t[2]] };
  });
}

export const axisQuat = (axis, angle) => quat.fromAxisAngle(new Float64Array(4), axis, angle);

export function closeTo(a, b, rel = 1e-9, label = '') {
  assert.ok(Math.abs(a - b) <= rel * Math.max(1, Math.abs(a), Math.abs(b)), `${label} ${a} vs ${b}`);
}

export function closeArr(a, b, rel = 1e-9, label = '') {
  assert.equal(a.length, b.length, label);
  const scale = Math.max(1, ...Array.from(a, Math.abs), ...Array.from(b, Math.abs));
  for (let i = 0; i < a.length; i += 1) assert.ok(Math.abs(a[i] - b[i]) <= rel * scale, `${label}[${i}] ${a[i]} vs ${b[i]}`);
}
