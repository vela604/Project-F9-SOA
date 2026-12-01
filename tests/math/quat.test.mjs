import * as m3 from '../../src/math/mat3.js';
import * as q from '../../src/math/quat.js';
import * as v from '../../src/math/vec3.js';
import { createPrng } from '../../src/math/prng.js';
import { assert, test } from '../harness.mjs';
import { near, quatSame, vecNear } from './approx.mjs';

const axisAngle = (axis, angle) => q.fromAxisAngle(q.create(), v.create(...axis), angle);
const SQRT_HALF = Math.SQRT1_2;

test('identity, copy, clone, set, norm, isUnit', () => {
  const a = q.identity(q.create(0, 0, 0, 0));
  assert.deepEqual([...a], [1, 0, 0, 0]);
  const b = q.clone(a);
  b[0] = 5;
  assert.equal(a[0], 1);
  q.set(b, 1, 2, 3, 4);
  assert.deepEqual([...q.copy(q.create(), b)], [1, 2, 3, 4]);
  near(q.norm(b), Math.sqrt(30));
  assert.ok(q.isUnit(a));
  assert.ok(!q.isUnit(b));
});

test('normalize and renormalize; zero and non-finite throw', () => {
  const a = q.normalize(q.create(), q.create(2, 0, 0, 0));
  assert.deepEqual([...a], [1, 0, 0, 0]);
  const b = q.create(1, 1, 1, 1);
  q.renormalize(b, b);
  near(q.norm(b), 1);
  assert.throws(() => q.normalize(q.create(), q.create(0, 0, 0, 0)), RangeError);
  assert.throws(() => q.normalize(q.create(), q.create(NaN, 0, 0, 0)), RangeError);
  assert.throws(() => q.normalize(q.create(), q.create(Infinity, 0, 0, 0)), RangeError);
});

test('Hamilton product: i*j = k, identity, conjugate and invert', () => {
  const i = q.create(0, 1, 0, 0);
  const j = q.create(0, 0, 1, 0);
  assert.deepEqual([...q.multiply(q.create(), i, j)], [0, 0, 0, 1]);
  assert.deepEqual([...q.multiply(q.create(), j, i)], [0, 0, 0, -1]);
  const a = q.normalize(q.create(), q.create(0.3, -0.5, 0.7, 0.2));
  const prod = q.multiply(q.create(), a, q.conjugate(q.create(), a));
  quatSame(prod, q.create(), 1e-15);
  const general = q.create(2, 1, -3, 0.5);
  const inv = q.invert(q.create(), general);
  quatSame(q.multiply(q.create(), general, inv), q.create(), 1e-15);
  assert.throws(() => q.invert(q.create(), q.create(0, 0, 0, 0)), RangeError);
  const x = q.clone(a);
  q.multiply(x, x, a); // aliasing
  quatSame(x, q.multiply(q.create(), a, a), 1e-15);
});

test('rotate: 90 degrees about each axis, composition order, inverse', () => {
  const quarter = Math.PI / 2;
  vecNear(q.rotate(v.create(), axisAngle([0, 0, 1], quarter), v.create(1, 0, 0)), [0, 1, 0]);
  vecNear(q.rotate(v.create(), axisAngle([1, 0, 0], quarter), v.create(0, 1, 0)), [0, 0, 1]);
  vecNear(q.rotate(v.create(), axisAngle([0, 1, 0], quarter), v.create(0, 0, 1)), [1, 0, 0]);
  // (a*b) applies b first.
  const a = axisAngle([0, 0, 1], quarter);
  const b = axisAngle([1, 0, 0], quarter);
  const ab = q.multiply(q.create(), a, b);
  const viaProduct = q.rotate(v.create(), ab, v.create(0, 1, 0));
  const viaSteps = q.rotate(v.create(), a, q.rotate(v.create(), b, v.create(0, 1, 0)));
  vecNear(viaProduct, viaSteps);
  // rotateInverse undoes rotate; rotation preserves length; in place.
  const r = axisAngle([1, 2, 3], 0.9);
  const x = v.create(3, -1, 2);
  const y = q.rotate(v.create(), r, x);
  near(v.length(y), v.length(x));
  vecNear(q.rotateInverse(v.create(), r, y), x);
  q.rotate(y, r, y);
  q.rotateInverse(y, r, y);
  q.rotateInverse(y, r, y);
  q.rotate(y, r, y);
  vecNear(y, q.rotate(v.create(), r, x), 1e-12);
});

test('q and -q are the same rotation', () => {
  const r = axisAngle([1, 1, 0], 2.2);
  const neg = q.create(-r[0], -r[1], -r[2], -r[3]);
  const x = v.create(1, 2, 3);
  vecNear(q.rotate(v.create(), r, x), q.rotate(v.create(), neg, x));
  near(q.angleBetween(r, neg), 0, 1e-15);
});

test('fromAxisAngle: non-unit axis ok, zero axis throws, angle 0 is identity, 2*pi is -identity', () => {
  quatSame(axisAngle([0, 0, 5], 1), axisAngle([0, 0, 1], 1), 1e-15);
  assert.throws(() => axisAngle([0, 0, 0], 1), RangeError);
  assert.deepEqual([...axisAngle([1, 0, 0], 0)], [1, 0, 0, 0]);
  const full = axisAngle([0, 1, 0], 2 * Math.PI);
  near(full[0], -1, 1e-15);
  const x = v.create(1, 2, 3);
  vecNear(q.rotate(v.create(), full, x), x);
});

test('toAxisAngle round trip, shortest path, identity has no axis', () => {
  const out = v.create();
  const ang = q.toAxisAngle(out, axisAngle([0, 3, 4], 1.2));
  near(ang, 1.2);
  vecNear(out, [0, 0.6, 0.8]);
  // Angle above pi comes back as the equivalent shorter rotation.
  const big = q.toAxisAngle(out, axisAngle([0, 0, 1], 4));
  near(big, 2 * Math.PI - 4);
  vecNear(out, [0, 0, -1]);
  assert.equal(q.toAxisAngle(out, q.identity(q.create())), 0);
  vecNear(out, [1, 0, 0]);
  // Negative-w representation of a rotation gives the same answer.
  const r = axisAngle([1, 0, 0], 0.5);
  const neg = q.create(-r[0], -r[1], -r[2], -r[3]);
  near(q.toAxisAngle(out, neg), 0.5);
});

test('rotation vector exp/log round trip, small angles, half turn', () => {
  for (const rv of [[0.3, -0.2, 0.5], [1e-12, 0, 0], [0, 1e-6, 2e-6], [0, 0, 3], [2, 1, -1]]) {
    const r = q.fromRotationVector(q.create(), v.create(...rv));
    near(q.norm(r), 1, 1e-15);
    vecNear(q.toRotationVector(v.create(), r), rv, 1e-14);
  }
  const zero = q.fromRotationVector(q.create(), v.create());
  assert.deepEqual([...zero], [1, 0, 0, 0]);
  const half = q.fromRotationVector(q.create(), v.create(Math.PI, 0, 0));
  near(half[0], 0, 1e-15);
  near(half[1], 1, 1e-15);
  // Series branch and closed form both match sin(a/2) on either side of the switch-over.
  for (const a of [3e-5, 3.3e-5]) {
    const r = q.fromRotationVector(q.create(), v.create(a, 0, 0));
    near(r[1], Math.sin(a / 2), 1e-18);
    near(r[0], Math.cos(a / 2), 1e-16);
  }
});

test('integrateBodyRates: exact for constant rate, identity for zero rate, any dt', () => {
  const start = axisAngle([1, 2, 3], 0.4);
  const out = q.create();
  q.integrateBodyRates(out, start, v.create(0, 0, 0), 0.0125);
  quatSame(out, start, 1e-16);
  // Rotating about the body Z axis by w*dt equals q * qz(w dt), and 100 small steps = one big step.
  const omega = v.create(0.2, -0.4, 0.1);
  const one = q.integrateBodyRates(q.create(), start, omega, 1);
  const many = q.clone(start);
  for (let k = 0; k < 100; k += 1) q.integrateBodyRates(many, many, omega, 0.01);
  quatSame(many, one, 1e-14);
  // Matches the closed form q * exp(omega dt / 2).
  const expected = q.multiply(q.create(), start, q.fromRotationVector(q.create(), omega));
  quatSame(one, expected, 1e-15);
  // Large step (above pi per step) still yields a unit quaternion.
  q.integrateBodyRates(out, start, v.create(50, 0, 0), 1);
  near(q.norm(out), 1, 1e-14);
});

test('derivative agrees with a finite difference of integrateBodyRates', () => {
  const start = axisAngle([1, -1, 2], 0.8);
  const omega = v.create(0.3, 0.1, -0.2);
  const dq = q.derivative(q.create(), start, omega);
  const h = 1e-7;
  const next = q.integrateBodyRates(q.create(), start, omega, h);
  for (let i = 0; i < 4; i += 1) near((next[i] - start[i]) / h, dq[i], 1e-6, `dq[${i}]`);
});

test('toMat3 / fromMat3 round trip through all four Shepperd branches', () => {
  const cases = [
    axisAngle([1, 2, 3], 0.3), //   trace > 0
    axisAngle([1, 0, 0], Math.PI), // largest diagonal: x
    axisAngle([0, 1, 0], Math.PI), // y
    axisAngle([0, 0, 1], Math.PI), // z
    axisAngle([1, 1, 0], 3), //      near half turn
    axisAngle([0.2, 0.3, -1], 2.9),
  ];
  for (const r of cases) {
    const rot = q.toMat3(m3.create(), r);
    near(m3.determinant(rot), 1, 1e-14);
    const back = q.fromMat3(q.create(), rot);
    quatSame(back, r, 1e-14);
  }
  // The matrix acts like the quaternion.
  const r = axisAngle([1, 2, -1], 1.7);
  const x = v.create(0.5, -2, 3);
  vecNear(m3.mulVec(v.create(), q.toMat3(m3.create(), r), x), q.rotate(v.create(), r, x), 1e-14);
});

test('fromTwoVectors: generic, parallel, antiparallel, non-unit inputs, zero throws', () => {
  const a = v.create(1, 2, 3);
  const b = v.create(-2, 0.5, 4);
  const r = q.fromTwoVectors(q.create(), a, b);
  const rotated = q.rotate(v.create(), r, v.normalize(v.create(), a));
  vecNear(rotated, v.normalize(v.create(), b), 1e-14);
  quatSame(q.fromTwoVectors(q.create(), a, v.create(2, 4, 6)), q.create(), 1e-14);
  for (const dir of [[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 2, 3], [-1, 0.1, 0.2]]) {
    const u = v.create(...dir);
    const flip = q.fromTwoVectors(q.create(), u, v.scale(v.create(), u, -1));
    near(q.norm(flip), 1, 1e-15);
    vecNear(q.rotate(v.create(), flip, v.normalize(v.create(), u)),
      v.scale(v.create(), v.normalize(v.create(), u), -1), 1e-14);
  }
  // Nearly antiparallel: still unit and still accurate.
  const nearly = v.create(-1, 1e-8, 0);
  const rn = q.fromTwoVectors(q.create(), v.create(1, 0, 0), nearly);
  near(q.norm(rn), 1, 1e-15);
  vecNear(q.rotate(v.create(), rn, v.create(1, 0, 0)), v.normalize(v.create(), nearly), 1e-14);
  assert.throws(() => q.fromTwoVectors(q.create(), v.create(), a), RangeError);
});

test('slerp: endpoints, midpoint, shorter arc, near-identical inputs', () => {
  const a = axisAngle([0, 0, 1], 0.2);
  const b = axisAngle([0, 0, 1], 1.0);
  quatSame(q.slerp(q.create(), a, b, 0), a);
  quatSame(q.slerp(q.create(), a, b, 1), b);
  quatSame(q.slerp(q.create(), a, b, 0.5), axisAngle([0, 0, 1], 0.6), 1e-14);
  // Opposite-sign representation of b takes the same short path.
  const negB = q.create(-b[0], -b[1], -b[2], -b[3]);
  quatSame(q.slerp(q.create(), a, negB, 0.5), axisAngle([0, 0, 1], 0.6), 1e-14);
  // Constant angular speed.
  const m1 = q.slerp(q.create(), a, b, 0.25);
  near(q.angleBetween(a, m1), 0.2, 1e-14);
  // Identical and near-identical inputs do not blow up.
  const same = q.slerp(q.create(), a, a, 0.7);
  quatSame(same, a, 1e-15);
  const tiny = q.slerp(q.create(), a, axisAngle([0, 0, 1], 0.2 + 1e-10), 0.5);
  near(q.norm(tiny), 1, 1e-15);
  // Aliasing.
  const x = q.clone(a);
  q.slerp(x, x, b, 0.5);
  quatSame(x, axisAngle([0, 0, 1], 0.6), 1e-14);
});

test('angleBetween: identity, half turn, sign-insensitive, tiny angle', () => {
  const id = q.create();
  near(q.angleBetween(id, id), 0);
  near(q.angleBetween(id, axisAngle([1, 0, 0], Math.PI)), Math.PI, 1e-15);
  near(q.angleBetween(id, axisAngle([0, 1, 0], 0.7)), 0.7, 1e-15);
  near(q.angleBetween(id, axisAngle([0, 1, 0], 1e-10)), 1e-10, 1e-24);
  const r = axisAngle([1, 2, 3], 5); // > pi: shortest equivalent is 2 pi - 5
  near(q.angleBetween(id, r), 2 * Math.PI - 5, 1e-14);
});

test('Euler ZYX: round trip, known case, gimbal lock', () => {
  const out = v.create();
  for (const [yaw, pitch, roll] of [[0.3, 0.2, -0.4], [-2, 1.2, 3], [3, -1.5, 0.1], [0, 0, 0]]) {
    const r = q.fromEulerZYX(q.create(), yaw, pitch, roll);
    near(q.norm(r), 1, 1e-15);
    q.toEulerZYX(out, r);
    vecNear(out, [yaw, pitch, roll], 1e-13);
  }
  // Pure yaw of 90 deg turns +X into +Y.
  vecNear(q.rotate(v.create(), q.fromEulerZYX(q.create(), Math.PI / 2, 0, 0), v.create(1, 0, 0)),
    [0, 1, 0]);
  // Equals the composition qz * qy * qx.
  const comp = q.multiply(q.create(),
    axisAngle([0, 0, 1], 0.5),
    q.multiply(q.create(), axisAngle([0, 1, 0], -0.3), axisAngle([1, 0, 0], 0.9)));
  quatSame(q.fromEulerZYX(q.create(), 0.5, -0.3, 0.9), comp, 1e-15);
  // At pitch = +-90 deg the angles are ambiguous; the rotation must still be reproduced.
  for (const pitch of [Math.PI / 2, -Math.PI / 2]) {
    const r = q.fromEulerZYX(q.create(), 0.4, pitch, 0.9);
    q.toEulerZYX(out, r);
    near(out[1], pitch, 1e-12);
    assert.equal(out[2], 0);
    const back = q.fromEulerZYX(q.create(), out[0], out[1], out[2]);
    for (const probe of [[1, 0, 0], [0, 1, 0], [0, 0, 1]]) {
      vecNear(q.rotate(v.create(), back, v.create(...probe)),
        q.rotate(v.create(), r, v.create(...probe)), 1e-12);
    }
  }
});

test('edge cases: NaN input propagates and fails isUnit; non-unit rotate scales', () => {
  const bad = q.create(NaN, 0, 0, 0);
  assert.ok(!q.isUnit(bad));
  assert.throws(() => q.normalize(q.create(), bad), RangeError);
  const half = q.create(SQRT_HALF, 0, 0, SQRT_HALF);
  vecNear(q.rotate(v.create(), half, v.create(1, 0, 0)), [0, 1, 0], 1e-15);
});

test('renormalise drift over 1e6 steps stays below 1e-12', () => {
  const steps = 1_000_000;
  const dt = 1e-3;
  const omega = v.create(0.7, -0.3, 1.1);
  const a = axisAngle([1, 2, 3], 0.5);
  let worst = 0;
  for (let k = 0; k < steps; k += 1) {
    q.integrateBodyRates(a, a, omega, dt);
    q.renormalize(a, a);
    worst = Math.max(worst, Math.abs(q.norm(a) - 1));
  }
  assert.ok(worst < 1e-12, `max |norm - 1| = ${worst}`);
  // The attitude is also still right: 1e6 steps = 1000 s of constant body rate.
  const expected = q.multiply(q.create(), axisAngle([1, 2, 3], 0.5),
    q.fromRotationVector(q.create(), v.scale(v.create(), omega, steps * dt)));
  quatSame(a, expected, 1e-8);
});

test('without renormalising, round-off drift is small but real (why the core renormalises)', () => {
  const a = axisAngle([0, 1, 0], 0.1);
  const omega = v.create(0.5, 0.5, 0.5);
  for (let k = 0; k < 1_000_000; k += 1) q.integrateBodyRates(a, a, omega, 1e-3);
  const drift = Math.abs(q.norm(a) - 1);
  assert.ok(drift < 1e-10, `norm error ${drift}`); // measured ~7e-12: above the 1e-12 target
});

// ---- fromTwoVectors near antiparallel (independent review, concern 1) ----

/** Unit vector at angle `delta` from -u, in a direction chosen by `phase` around u. */
function nearAntiparallel(u, delta, phase) {
  const p1 = v.perpendicular(v.create(), u);
  const p2 = v.cross(v.create(), u, p1);
  const dir = v.add(v.create(), v.scale(v.create(), p1, Math.cos(phase)), v.scale(v.create(), p2, Math.sin(phase)));
  return v.add(v.create(), v.scale(v.create(), u, -Math.cos(delta)), v.scale(v.create(), dir, Math.sin(delta)));
}
const mapError = (from, to) => {
  const r = q.fromTwoVectors(q.create(), from, to);
  near(q.norm(r), 1, 1e-15, '|q|');
  const u = v.normalize(v.create(), from);
  return v.angleBetween(q.rotate(v.create(), r, u), v.normalize(v.create(), to));
};

test('fromTwoVectors keeps a 1e-5 / 3e-5 rad offset from antiparallel (reviewer counterexample)', () => {
  for (const delta of [1e-5, 3e-5]) {
    for (const from of [[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 2, 3], [-0.3, 0.2, 5]]) {
      const u = v.normalize(v.create(), v.create(...from));
      const to = nearAntiparallel(u, delta, 0.7);
      // The old half-turn fallback was off by exactly delta (1e-5 / 3e-5); now ~1e-16.
      assert.ok(mapError(v.create(...from), to) < 1e-14, `delta ${delta} from ${from}`);
    }
  }
  // Literally the reviewer's input.
  assert.ok(mapError(v.create(1, 0, 0), v.create(-Math.cos(1e-5), Math.sin(1e-5), 0)) < 1e-14);
});

test('fromTwoVectors is accurate for every offset from 1e-15 to 1 rad, any direction and length', () => {
  const rng = createPrng('antiparallel-sweep');
  for (const exponent of [-15, -14, -12, -10, -9, -8, -7, -6, -5, -4.35, -4, -3, -2, -1, 0]) {
    let worst = 0;
    for (let i = 0; i < 300; i += 1) {
      const scaleA = 10 ** rng.uniform(-3, 3);
      const from = v.create(rng.gaussian() * scaleA, rng.gaussian() * scaleA, rng.gaussian() * scaleA);
      const u = v.normalize(v.create(), from);
      const delta = 10 ** exponent * rng.uniform(0.5, 1.5);
      const to = v.scale(v.create(), nearAntiparallel(u, delta, rng.uniform(0, 2 * Math.PI)), 10 ** rng.uniform(-3, 3));
      worst = Math.max(worst, mapError(from, to));
    }
    // Round-off level everywhere; the tolerance is far below every tested offset >= 1e-12.
    assert.ok(worst < 5e-15, `offset 1e${exponent}: worst error ${worst}`);
  }
});

test('fromTwoVectors: below round-off it returns a unit half turn perpendicular to the input', () => {
  for (const to of [[-1, 0, 0], [-1, 1e-17, 0], [-1, 1e-16, 1e-16]]) {
    const r = q.fromTwoVectors(q.create(), v.create(1, 0, 0), v.create(...to));
    near(q.norm(r), 1, 1e-15);
    near(r[0], 0, 1e-15);
    near(r[1], 0, 1e-15); // axis perpendicular to +X, so +X goes to -X
  }
  const exact = q.fromTwoVectors(q.create(), v.create(1, 2, 3), v.create(-1, -2, -3));
  vecNear(q.rotate(v.create(), exact, v.normalize(v.create(), v.create(1, 2, 3))),
    v.normalize(v.create(), v.create(-1, -2, -3)), 1e-15);
});

test('fromTwoVectors handles extreme magnitudes and still rejects zero / non-finite input', () => {
  assert.ok(mapError(v.create(1e-200, 0, 0), v.create(-1e-200, 1e-210, 0)) < 1e-14);
  assert.ok(mapError(v.create(1e200, 0, 0), v.create(0, 1e200, 0)) < 1e-14);
  assert.throws(() => q.fromTwoVectors(q.create(), v.create(), v.create(1, 0, 0)), RangeError);
  assert.throws(() => q.fromTwoVectors(q.create(), v.create(1, 0, 0), v.create(NaN, 0, 0)), RangeError);
  assert.throws(() => q.fromTwoVectors(q.create(), v.create(Infinity, 0, 0), v.create(1, 0, 0)), RangeError);
});

test('fromTwoVectors is accurate for generic random pairs', () => {
  const rng = createPrng('generic-pairs');
  let worst = 0;
  for (let i = 0; i < 5000; i += 1) {
    const a = v.create(rng.gaussian(), rng.gaussian(), rng.gaussian());
    const b = v.create(rng.gaussian(), rng.gaussian(), rng.gaussian());
    worst = Math.max(worst, mapError(a, b));
  }
  assert.ok(worst < 5e-15, `worst ${worst}`);
});

// ---- magnitude robustness (found by audit) ----

test('normalize, invert and fromAxisAngle survive extreme magnitudes', () => {
  vecNear(q.normalize(q.create(), q.create(1e-200, 0, 0, 0)), [1, 0, 0, 0], 1e-15);
  vecNear(q.normalize(q.create(), q.create(1e200, 1e200, 0, 0)), [SQRT_HALF, SQRT_HALF, 0, 0], 1e-15);
  const tiny = q.create(1e-200, 2e-200, 0, 0);
  const inv = q.invert(q.create(), tiny);
  quatSame(q.multiply(q.create(), tiny, inv), q.create(), 1e-14);
  const huge = q.create(1e200, -2e200, 3e200, 0);
  quatSame(q.multiply(q.create(), huge, q.invert(q.create(), huge)), q.create(), 1e-14);
  quatSame(axisAngle([1e-200, 0, 0], 1), axisAngle([1, 0, 0], 1), 1e-15);
  quatSame(axisAngle([1e200, 1e200, 0], 1), axisAngle([1, 1, 0], 1), 1e-15);
  assert.throws(() => q.invert(q.create(), q.create(0, 0, 0, 0)), RangeError);
  assert.throws(() => q.invert(q.create(), q.create(Infinity, 0, 0, 0)), RangeError);
  assert.throws(() => axisAngle([NaN, 0, 0], 1), RangeError);
});
