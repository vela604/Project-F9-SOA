import * as m3 from '../../src/math/mat3.js';
import * as v from '../../src/math/vec3.js';
import { assert, test } from '../harness.mjs';
import { near, vecNear } from './approx.mjs';

const M = (...a) => Float64Array.from(a);

test('identity, set is row-major, copy, clone, diag', () => {
  const m = m3.set(m3.create(), 1, 2, 3, 4, 5, 6, 7, 8, 9);
  assert.deepEqual([...m], [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(m[3 * 1 + 2], 6); // row 1, col 2
  assert.deepEqual([...m3.identity(m3.create())], [1, 0, 0, 0, 1, 0, 0, 0, 1]);
  const c = m3.clone(m);
  c[0] = 99;
  assert.equal(m[0], 1);
  assert.deepEqual([...m3.copy(m3.create(), m)], [...m]);
  assert.deepEqual([...m3.diag(m3.create(), 1, 2, 3)], [1, 0, 0, 0, 2, 0, 0, 0, 3]);
});

test('fromRows and fromColumns are transposes of each other', () => {
  const a = v.create(1, 2, 3);
  const b = v.create(4, 5, 6);
  const c = v.create(7, 8, 9);
  const rows = m3.fromRows(m3.create(), a, b, c);
  const cols = m3.fromColumns(m3.create(), a, b, c);
  assert.deepEqual([...rows], [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual([...m3.transpose(m3.create(), cols)], [...rows]);
});

test('add, sub, scale, madd, trace', () => {
  const a = M(1, 2, 3, 4, 5, 6, 7, 8, 9);
  const out = m3.create();
  assert.deepEqual([...m3.add(out, a, a)], [2, 4, 6, 8, 10, 12, 14, 16, 18]);
  assert.deepEqual([...m3.sub(out, a, a)], new Array(9).fill(0));
  assert.deepEqual([...m3.scale(out, a, 2)], [2, 4, 6, 8, 10, 12, 14, 16, 18]);
  assert.deepEqual([...m3.madd(out, a, a, 2)], [3, 6, 9, 12, 15, 18, 21, 24, 27]);
  assert.equal(m3.trace(a), 15);
});

test('multiply: known product, identity, associativity, aliasing', () => {
  const a = M(1, 2, 3, 4, 5, 6, 7, 8, 10);
  const b = M(2, 0, 1, 1, 3, 2, 0, 1, 4);
  const out = m3.create();
  m3.multiply(out, a, b);
  assert.deepEqual([...out], [4, 9, 17, 13, 21, 38, 22, 34, 63]);
  const id = m3.identity(m3.create());
  assert.deepEqual([...m3.multiply(m3.create(), a, id)], [...a]);
  const c = M(1, 1, 0, 0, 1, 1, 1, 0, 1);
  const ab_c = m3.multiply(m3.create(), m3.multiply(m3.create(), a, b), c);
  const a_bc = m3.multiply(m3.create(), a, m3.multiply(m3.create(), b, c));
  assert.ok(m3.equalsApprox(ab_c, a_bc, 1e-12));
  const x = m3.clone(a);
  m3.multiply(x, x, b);
  assert.deepEqual([...x], [...out]);
  const y = m3.clone(b);
  m3.multiply(y, a, y);
  assert.deepEqual([...y], [...out]);
});

test('transpose, in place too; determinant', () => {
  const a = M(1, 2, 3, 4, 5, 6, 7, 8, 10);
  assert.deepEqual([...m3.transpose(m3.create(), a)], [1, 4, 7, 2, 5, 8, 3, 6, 10]);
  const b = m3.clone(a);
  m3.transpose(b, b);
  assert.deepEqual([...b], [1, 4, 7, 2, 5, 8, 3, 6, 10]);
  assert.equal(m3.determinant(a), -3);
  assert.equal(m3.determinant(m3.identity(m3.create())), 1);
});

test('invert: A * inv(A) = I, aliasing, singular and non-finite throw', () => {
  const a = M(2, 1, 0, 1, 3, 1, 0, 1, 4);
  const inv = m3.invert(m3.create(), a);
  assert.ok(m3.equalsApprox(m3.multiply(m3.create(), a, inv), m3.identity(m3.create()), 1e-12));
  const c = m3.clone(a);
  m3.invert(c, c);
  assert.ok(m3.equalsApprox(c, inv, 1e-15));
  assert.throws(() => m3.invert(m3.create(), M(1, 2, 3, 2, 4, 6, 1, 1, 1)), RangeError);
  assert.throws(() => m3.invert(m3.create(), m3.create()), RangeError);
  assert.throws(() => m3.invert(m3.create(), M(NaN, 0, 0, 0, 1, 0, 0, 0, 1)), RangeError);
  // Scale invariance: an inertia-sized matrix inverts fine.
  const big = m3.diag(m3.create(), 5e6, 5e6, 1e4);
  vecNear(m3.invert(m3.create(), big), [2e-7, 0, 0, 0, 2e-7, 0, 0, 0, 1e-4], 1e-18);
});

test('mulVec and mulVecTranspose, aliasing', () => {
  const a = M(1, 2, 3, 4, 5, 6, 7, 8, 9);
  const x = v.create(1, 0, -1);
  assert.deepEqual([...m3.mulVec(v.create(), a, x)], [-2, -2, -2]);
  assert.deepEqual([...m3.mulVecTranspose(v.create(), a, x)], [-6, -6, -6]);
  const y = v.clone(x);
  m3.mulVec(y, a, y);
  assert.deepEqual([...y], [-2, -2, -2]);
  const z = v.clone(x);
  m3.mulVecTranspose(z, a, z);
  assert.deepEqual([...z], [-6, -6, -6]);
});

test('skew(v) w = v x w; outer product', () => {
  const a = v.create(1, 2, 3);
  const b = v.create(-2, 0.5, 4);
  const expected = v.cross(v.create(), a, b);
  vecNear(m3.mulVec(v.create(), m3.skew(m3.create(), a), b), expected);
  assert.deepEqual([...m3.outer(m3.create(), v.create(1, 2, 3), v.create(4, 5, 6))],
    [4, 5, 6, 8, 10, 12, 12, 15, 18]);
});

test('rotationX/Y/Z are right-handed, orthonormal, det 1', () => {
  const x = v.create(1, 0, 0);
  const y = v.create(0, 1, 0);
  const z = v.create(0, 0, 1);
  const q = Math.PI / 2;
  vecNear(m3.mulVec(v.create(), m3.rotationZ(m3.create(), q), x), [0, 1, 0]);
  vecNear(m3.mulVec(v.create(), m3.rotationX(m3.create(), q), y), [0, 0, 1]);
  vecNear(m3.mulVec(v.create(), m3.rotationY(m3.create(), q), z), [1, 0, 0]);
  const r = m3.multiply(m3.create(), m3.rotationZ(m3.create(), 0.7), m3.rotationX(m3.create(), -1.1));
  near(m3.determinant(r), 1);
  assert.ok(m3.equalsApprox(m3.multiply(m3.create(), r, m3.transpose(m3.create(), r)),
    m3.identity(m3.create()), 1e-12));
});

test('parallelAxis: solid sphere offset, point mass, aliasing', () => {
  const mass = 10;
  const radius = 0.5;
  const inertia = m3.diag(m3.create(), 0.4 * mass * radius ** 2, 0.4 * mass * radius ** 2,
    0.4 * mass * radius ** 2);
  const d = v.create(3, 0, 0);
  const out = m3.parallelAxis(m3.create(), inertia, mass, d);
  vecNear(out, [1, 0, 0, 0, 1 + 90, 0, 0, 0, 1 + 90]);
  // Point mass at d: I = m (|d|^2 E - d d^T).
  const pm = m3.parallelAxis(m3.create(), m3.create(), 2, v.create(1, 2, 3));
  const e = m3.identity(m3.create());
  const expected = m3.madd(m3.create(), m3.scale(m3.create(), e, 2 * 14),
    m3.outer(m3.create(), v.create(1, 2, 3), v.create(1, 2, 3)), -2);
  assert.ok(m3.equalsApprox(pm, expected, 1e-12));
  assert.ok(m3.isSymmetric(pm));
  const al = m3.clone(inertia);
  m3.parallelAxis(al, al, mass, d);
  assert.deepEqual([...al], [...out]);
});

test('isSymmetric, equalsApprox', () => {
  assert.ok(m3.isSymmetric(M(1, 2, 3, 2, 5, 6, 3, 6, 9)));
  assert.ok(!m3.isSymmetric(M(1, 2, 3, 0, 5, 6, 3, 6, 9)));
  assert.ok(!m3.equalsApprox(m3.create(), m3.identity(m3.create())));
});

// ---- equalsApprox must reject NaN / Infinity (independent review, concern 2) ----

test('equalsApprox is false whenever either matrix holds NaN', () => {
  const id = m3.identity(m3.create());
  const allNaN = m3.create().fill(NaN);
  assert.equal(m3.equalsApprox(allNaN, id), false);
  assert.equal(m3.equalsApprox(id, allNaN), false);
  assert.equal(m3.equalsApprox(allNaN, allNaN), false);
  for (let i = 0; i < 9; i += 1) {
    const one = m3.clone(id);
    one[i] = NaN;
    assert.equal(m3.equalsApprox(one, id), false, `NaN at ${i} in a`);
    assert.equal(m3.equalsApprox(id, one), false, `NaN at ${i} in b`);
  }
});

test('equalsApprox is false for Infinity, even Infinity vs Infinity (matches vec3)', () => {
  const id = m3.identity(m3.create());
  const inf = m3.create().fill(Infinity);
  assert.equal(m3.equalsApprox(inf, inf), false); // Inf - Inf is NaN
  assert.equal(m3.equalsApprox(inf, m3.scale(m3.create(), inf, -1)), false);
  assert.equal(m3.equalsApprox(inf, id), false);
  assert.equal(v.equalsApprox(v.create(Infinity, 0, 0), v.create(Infinity, 0, 0)), false);
});

test('equalsApprox: a NaN tolerance never matches; finite cases unchanged', () => {
  const id = m3.identity(m3.create());
  assert.equal(m3.equalsApprox(id, id, NaN), false);
  assert.equal(m3.equalsApprox(id, id, 0), true);
  assert.equal(m3.equalsApprox(id, m3.scale(m3.create(), id, 1 + 1e-10), 1e-9), true);
  assert.equal(m3.equalsApprox(id, m3.scale(m3.create(), id, 1 + 1e-8), 1e-9), false);
});

test('a NaN produced upstream cannot satisfy the identity / symmetry checks', () => {
  const a = M(2, 1, 0, 1, 3, 1, 0, 1, 4);
  const poisoned = m3.invert(m3.create(), a);
  poisoned[0] = NaN;
  assert.equal(m3.equalsApprox(m3.multiply(m3.create(), a, poisoned), m3.identity(m3.create()), 1e-12), false);
  assert.equal(m3.isSymmetric(m3.create().fill(NaN)), false);
  assert.equal(v.equalsApprox(v.create(NaN, 0, 0), v.create(0, 0, 0)), false);
});

// ---- invert conditioning (found by audit) ----

test('invert accepts badly scaled but exactly invertible matrices', () => {
  vecNear(m3.invert(m3.create(), m3.diag(m3.create(), 1, 1, 1e-10)), [1, 0, 0, 0, 1, 0, 0, 0, 1e10], 1e-3);
  vecNear(m3.invert(m3.create(), m3.diag(m3.create(), 1e6, 1, 1e-6)), [1e-6, 0, 0, 0, 1, 0, 0, 0, 1e6], 1e-9);
  vecNear(m3.invert(m3.create(), m3.diag(m3.create(), 1, 1, 1e-17)), [1, 0, 0, 0, 1, 0, 0, 0, 1e17], 1e5);
  // Inertia-like tensor with a large axial/lateral disparity.
  const inertia = m3.diag(m3.create(), 5e6, 5e6, 1e4);
  assert.ok(m3.equalsApprox(m3.multiply(m3.create(), inertia, m3.invert(m3.create(), inertia)),
    m3.identity(m3.create()), 1e-12));
});

test('invert rejects matrices that are singular only through round-off', () => {
  // Rank 1 (outer product): its computed determinant is ~2e-21 of pure round-off. A condition
  // estimate taken from the garbage adjugate would accept it; the determinant-noise bound does not.
  const rank1 = m3.outer(m3.create(), v.create(0.1, 0.2, 0.3), v.create(0.7, 0.11, 0.13));
  assert.notEqual(m3.determinant(rank1), 0);
  assert.throws(() => m3.invert(m3.create(), rank1), RangeError);
  // Rotated rank-2 matrix R diag(1, 1, 0) R^T built by multiplication.
  const r = m3.multiply(m3.create(), m3.rotationZ(m3.create(), 0.7), m3.rotationX(m3.create(), -1.1));
  const flat = m3.multiply(m3.create(), m3.multiply(m3.create(), r, m3.diag(m3.create(), 1, 1, 0)),
    m3.transpose(m3.create(), r));
  assert.throws(() => m3.invert(m3.create(), flat), RangeError);
  // The same matrix made full rank is fine.
  const full = m3.multiply(m3.create(), m3.multiply(m3.create(), r, m3.diag(m3.create(), 1, 1, 1e-3)),
    m3.transpose(m3.create(), r));
  assert.ok(m3.equalsApprox(m3.multiply(m3.create(), full, m3.invert(m3.create(), full)),
    m3.identity(m3.create()), 1e-9));
});

test('a failed invert leaves out untouched, even when out aliases the input', () => {
  const singular = M(1, 2, 3, 2, 4, 6, 1, 1, 1);
  const copy = Float64Array.from(singular);
  assert.throws(() => m3.invert(singular, singular), RangeError);
  assert.deepEqual([...singular], [...copy]);
});
