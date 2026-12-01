import * as v from '../../src/math/vec3.js';
import { assert, test } from '../harness.mjs';
import { near, vecNear } from './approx.mjs';

test('create, set, copy, clone, zero', () => {
  const a = v.create(1, 2, 3);
  assert.ok(a instanceof Float64Array);
  assert.deepEqual([...v.create()], [0, 0, 0]);
  const b = v.clone(a);
  b[0] = 9;
  assert.equal(a[0], 1);
  v.set(b, 4, 5, 6);
  v.copy(a, b);
  assert.deepEqual([...a], [4, 5, 6]);
  assert.deepEqual([...v.zero(a)], [0, 0, 0]);
});

test('arithmetic, returning out', () => {
  const a = v.create(1, 2, 3);
  const b = v.create(4, 5, 6);
  const out = v.create();
  assert.equal(v.add(out, a, b), out);
  assert.deepEqual([...out], [5, 7, 9]);
  assert.deepEqual([...v.sub(out, b, a)], [3, 3, 3]);
  assert.deepEqual([...v.mul(out, a, b)], [4, 10, 18]);
  assert.deepEqual([...v.scale(out, a, 2)], [2, 4, 6]);
  assert.deepEqual([...v.madd(out, a, b, 2)], [9, 12, 15]);
  assert.deepEqual([...v.negate(out, a)], [-1, -2, -3]);
  assert.deepEqual([...v.lerp(out, a, b, 0.5)], [2.5, 3.5, 4.5]);
});

test('in-place aliasing is safe for every binary function', () => {
  const x = v.create(1, 2, 3);
  const y = v.create(4, 5, 6);
  v.cross(x, x, y);
  assert.deepEqual([...x], [-3, 6, -3]);
  const p = v.create(1, 2, 3);
  v.add(p, p, p);
  assert.deepEqual([...p], [2, 4, 6]);
  const q = v.create(1, 2, 3);
  v.cross(q, y, q); // out aliases the second input
  assert.deepEqual([...q], [3, -6, 3]);
  const r = v.create(3, 4, 0);
  v.normalize(r, r);
  vecNear(r, [0.6, 0.8, 0]);
});

test('dot, cross, lengths, distance', () => {
  const x = v.create(1, 0, 0);
  const y = v.create(0, 1, 0);
  const out = v.create();
  assert.equal(v.dot(x, y), 0);
  assert.deepEqual([...v.cross(out, x, y)], [0, 0, 1]);
  assert.equal(v.lengthSq(v.create(1, 2, 2)), 9);
  assert.equal(v.length(v.create(1, 2, 2)), 3);
  assert.equal(v.distance(v.create(1, 1, 1), v.create(1, 4, 5)), 5);
  const a = v.create(1.3, -2.1, 0.7);
  const b = v.create(-0.4, 5, 2);
  v.cross(out, a, b);
  near(v.dot(out, a), 0);
  near(v.dot(out, b), 0);
});

test('normalize throws on zero and non-finite, normalizeOr falls back', () => {
  const out = v.create();
  assert.throws(() => v.normalize(out, v.create()), RangeError);
  assert.throws(() => v.normalize(out, v.create(NaN, 0, 0)), RangeError);
  assert.throws(() => v.normalize(out, v.create(Infinity, 0, 0)), RangeError);
  const fb = v.create(0, 0, 1);
  assert.deepEqual([...v.normalizeOr(out, v.create(), fb)], [0, 0, 1]);
  near(v.length(v.normalize(out, v.create(1e-200, 0, 0))), 1, 1e-12);
});

test('project and reject split a vector', () => {
  const a = v.create(3, 4, 5);
  const axis = v.create(0, 0, 2);
  const par = v.create();
  const perp = v.create();
  v.project(par, a, axis);
  v.reject(perp, a, axis);
  vecNear(par, [0, 0, 5]);
  vecNear(perp, [3, 4, 0]);
  assert.throws(() => v.project(par, a, v.create()), RangeError);
  assert.throws(() => v.reject(perp, a, v.create()), RangeError);
});

test('angleBetween is accurate near 0 and pi', () => {
  const x = v.create(1, 0, 0);
  near(v.angleBetween(x, v.create(0, 1, 0)), Math.PI / 2);
  near(v.angleBetween(x, v.create(-1, 0, 0)), Math.PI);
  near(v.angleBetween(x, x), 0);
  const tiny = 1e-9;
  near(v.angleBetween(x, v.create(1, tiny, 0)), tiny, 1e-18);
  near(v.angleBetween(x, v.create(-1, tiny, 0)), Math.PI - tiny, 1e-15);
});

test('perpendicular returns a unit vector orthogonal to the input', () => {
  const out = v.create();
  for (const a of [[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 2, 3], [-3, 0.1, 0.1], [0, 0, -5]]) {
    v.perpendicular(out, v.create(...a));
    near(v.length(out), 1);
    near(v.dot(out, a), 0);
  }
  assert.throws(() => v.perpendicular(out, v.create()), RangeError);
});

test('isFinite3 and equalsApprox', () => {
  assert.ok(v.isFinite3(v.create(1, 2, 3)));
  assert.ok(!v.isFinite3(v.create(1, NaN, 3)));
  assert.ok(!v.isFinite3(v.create(1, 2, Infinity)));
  assert.ok(v.equalsApprox(v.create(1, 2, 3), v.create(1, 2, 3 + 1e-12)));
  assert.ok(!v.equalsApprox(v.create(1, 2, 3), v.create(1, 2, 3.1)));
  assert.ok(v.equalsApprox(v.create(1, 2, 3), v.create(1, 2, 3.1), 0.2));
});

test('angleBetween with a zero vector is NaN, not a silent 0', () => {
  assert.ok(Number.isNaN(v.angleBetween(v.create(), v.create(1, 0, 0))));
  assert.ok(Number.isNaN(v.angleBetween(v.create(1, 0, 0), v.create())));
  assert.ok(Number.isNaN(v.angleBetween(v.create(), v.create())));
});

test('normalize: fast path and extreme-magnitude path agree and stay unit', () => {
  const out = v.create();
  for (const scale of [1e-300, 1e-200, 1e-150, 1e-100, 1, 1e100, 1e150, 1e200, 1e300]) {
    v.normalize(out, v.create(3 * scale, 4 * scale, 12 * scale));
    near(v.length(out), 1, 1e-15, `scale ${scale}`);
    vecNear(out, [3 / 13, 4 / 13, 12 / 13], 1e-15, `scale ${scale}`);
  }
});
