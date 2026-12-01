// Helpers shared by the math tests.

import { assert } from '../harness.mjs';

export function near(a, b, tol = 1e-12, label = '') {
  assert.ok(Math.abs(a - b) <= tol, `${label} ${a} not within ${tol} of ${b}`);
}

export function vecNear(a, b, tol = 1e-12, label = '') {
  assert.equal(a.length, b.length, `${label} length`);
  for (let i = 0; i < a.length; i += 1) near(a[i], b[i], tol, `${label}[${i}]`);
}

/** Same rotation: q or -q. */
export function quatSame(a, b, tol = 1e-12) {
  const s = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3] < 0 ? -1 : 1;
  for (let i = 0; i < 4; i += 1) near(a[i], s * b[i], tol, `q[${i}]`);
}

/** FNV-1a over the raw bytes of numbers: bit-identical results give identical hashes. */
export function hashNumbers(values) {
  const bytes = new Uint8Array(Float64Array.from(values).buffer);
  let h = 0x811c9dc5;
  for (const b of bytes) {
    h ^= b;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
