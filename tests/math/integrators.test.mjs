import * as I from '../../src/math/integrators.js';
import * as q from '../../src/math/quat.js';
import { assert, test } from '../harness.mjs';
import { near } from './approx.mjs';

// y' = -y  ->  y(t) = y0 exp(-t)
const decay = (t, y, d) => {
  d[0] = -y[0];
};
// Harmonic oscillator, omega = 2: x'' = -4 x
const OMEGA = 2;
const oscillator = (t, y, d) => {
  d[0] = y[1];
  d[1] = -OMEGA * OMEGA * y[0];
};

function integrate(step, f, y0, t1, n) {
  const y = Float64Array.from(y0);
  const h = t1 / n;
  for (let i = 0; i < n; i += 1) step(f, i * h, y, h);
  return y;
}

test('rk4 solves y\' = -y with 4th-order convergence', () => {
  const ws = I.createWorkspace(1);
  const err = (n) => {
    const y = integrate((f, t, s, h) => I.rk4(f, t, s, h, ws), decay, [1], 1, n);
    return Math.abs(y[0] - Math.exp(-1));
  };
  const e1 = err(10);
  const e2 = err(20);
  assert.ok(e1 < 1e-5);
  const order = Math.log2(e1 / e2);
  assert.ok(order > 3.9 && order < 4.1, `order ${order}`);
});

test('euler is first order (reference)', () => {
  const ws = I.createWorkspace(1);
  const err = (n) => {
    const y = integrate((f, t, s, h) => I.euler(f, t, s, h, ws), decay, [1], 1, n);
    return Math.abs(y[0] - Math.exp(-1));
  };
  const order = Math.log2(err(100) / err(200));
  assert.ok(order > 0.95 && order < 1.05, `order ${order}`);
});

test('rk4 is exact for polynomials up to degree 4, and uses time correctly', () => {
  const f = (t, y, d) => {
    d[0] = 4 * t ** 3; // y = t^4
  };
  const y = integrate((fn, t, s, h) => I.rk4(fn, t, s, h, I.createWorkspace(1)), f, [0], 2, 1);
  near(y[0], 16, 1e-12);
});

test('rk4 conserves oscillator energy to high accuracy', () => {
  const ws = I.createWorkspace(2);
  const y = integrate((f, t, s, h) => I.rk4(f, t, s, h, ws), oscillator, [1, 0], 10, 2000);
  const energy = 0.5 * y[1] * y[1] + 0.5 * OMEGA * OMEGA * y[0] * y[0];
  near(energy, 0.5 * OMEGA * OMEGA, 1e-9);
});

test('rk4 out parameter leaves y untouched; default writes in place; createRk4 binds', () => {
  const ws = I.createWorkspace(1);
  const y = Float64Array.of(1);
  const out = new Float64Array(1);
  I.rk4(decay, 0, y, 0.1, ws, out);
  assert.equal(y[0], 1);
  assert.ok(out[0] < 1);
  const step = I.createRk4(decay, 1);
  const z = Float64Array.of(1);
  step(0, z, 0.1);
  assert.equal(z[0], out[0]);
});

test('workspace and state length must match; bad length rejected', () => {
  assert.throws(() => I.rk4(decay, 0, new Float64Array(2), 0.1, I.createWorkspace(1)), RangeError);
  assert.throws(() => I.createWorkspace(0), RangeError);
  assert.throws(() => I.createWorkspace(1.5), RangeError);
});

test('rk4 does not allocate per step (state and workspace buffers are reused)', () => {
  const ws = I.createWorkspace(2);
  const bufs = [ws.k1, ws.k2, ws.k3, ws.k4, ws.tmp];
  const y = Float64Array.of(1, 0);
  for (let i = 0; i < 100; i += 1) I.rk4(oscillator, 0, y, 0.01, ws);
  assert.deepEqual([ws.k1, ws.k2, ws.k3, ws.k4, ws.tmp], bufs);
});

test('semiImplicitEuler uses the updated velocity; constant gravity matches by hand', () => {
  const x = Float64Array.of(0);
  const v = Float64Array.of(0);
  I.semiImplicitEuler(x, v, Float64Array.of(-10), 0.5);
  assert.equal(v[0], -5);
  assert.equal(x[0], -2.5); // old velocity would have given 0
});

test('semiImplicitEuler keeps oscillator energy bounded for a long run', () => {
  const x = Float64Array.of(1);
  const v = Float64Array.of(0);
  const a = new Float64Array(1);
  const dt = 0.01;
  let worst = 0;
  for (let i = 0; i < 100_000; i += 1) {
    a[0] = -OMEGA * OMEGA * x[0];
    I.semiImplicitEuler(x, v, a, dt);
    const e = 0.5 * v[0] * v[0] + 0.5 * OMEGA * OMEGA * x[0] * x[0];
    worst = Math.max(worst, Math.abs(e - 0.5 * OMEGA * OMEGA));
  }
  assert.ok(worst < 0.05, `energy error ${worst}`); // symplectic: bounded, no secular growth
});

test('velocityVerlet is second order and time reversible', () => {
  const accel = (x, out) => {
    out[0] = -OMEGA * OMEGA * x[0];
  };
  const run = (n) => {
    const x = Float64Array.of(1);
    const v = Float64Array.of(0);
    const a = Float64Array.of(-OMEGA * OMEGA);
    const scratch = new Float64Array(1);
    const dt = 1 / n;
    for (let i = 0; i < n; i += 1) I.velocityVerlet(accel, x, v, a, dt, scratch);
    return Math.abs(x[0] - Math.cos(OMEGA));
  };
  const order = Math.log2(run(100) / run(200));
  assert.ok(order > 1.9 && order < 2.1, `order ${order}`);
  // Forward n steps, flip velocity, forward n steps: back at the start.
  const x = Float64Array.of(1);
  const v = Float64Array.of(0.3);
  const a = Float64Array.of(-OMEGA * OMEGA);
  const scratch = new Float64Array(1);
  for (let i = 0; i < 500; i += 1) I.velocityVerlet(accel, x, v, a, 0.01, scratch);
  v[0] = -v[0];
  for (let i = 0; i < 500; i += 1) I.velocityVerlet(accel, x, v, a, 0.01, scratch);
  near(x[0], 1, 1e-12);
  near(v[0], -0.3, 1e-12);
});

test('packed quaternion in an rk4 state: renormalizeQuats restores unit length', () => {
  // state = [q(4), omega(3)] with constant omega; qdot = 0.5 q (0, omega)
  const omega = [0.4, -0.7, 1.3];
  const f = (t, y, d) => {
    const dq = q.derivative(new Float64Array(4), y.subarray(0, 4), omega);
    d[0] = dq[0];
    d[1] = dq[1];
    d[2] = dq[2];
    d[3] = dq[3];
    d[4] = 0;
    d[5] = 0;
    d[6] = 0;
  };
  const ws = I.createWorkspace(7);
  const y = Float64Array.of(1, 0, 0, 0, ...omega);
  for (let i = 0; i < 10_000; i += 1) {
    I.rk4(f, 0, y, 0.01, ws);
    I.renormalizeQuats(y, [0]);
  }
  near(q.norm(y.subarray(0, 4)), 1, 1e-15);
  // Agrees with the exact exponential after 100 s.
  const exact = q.integrateBodyRates(q.create(), q.create(), Float64Array.from(omega), 100);
  const got = y.subarray(0, 4);
  const sign = q.dot(got, exact) < 0 ? -1 : 1;
  for (let i = 0; i < 4; i += 1) near(got[i], sign * exact[i], 1e-8);
  assert.throws(() => I.renormalizeQuats(new Float64Array(4), [0]), RangeError);
});

test('renormalizeQuats works in place, handles several quaternions, validates offsets', () => {
  const y = Float64Array.of(2, 0, 0, 0, 9, 0, 3, 0, 0, 4, 0, 0, 5);
  const same = I.renormalizeQuats(y, [0, 5]);
  assert.equal(same, y);
  assert.deepEqual([...y.subarray(0, 4)], [1, 0, 0, 0]);
  near(q.norm(y.subarray(5, 9)), 1, 1e-15);
  assert.equal(y[4], 9); // untouched element between the two quaternions
  assert.equal(y[12], 5);
  assert.throws(() => I.renormalizeQuats(y, [10]), RangeError); // would run past the end
  assert.throws(() => I.renormalizeQuats(y, [-1]), RangeError);
  assert.throws(() => I.renormalizeQuats(y, [1.5]), RangeError);
  assert.throws(() => I.renormalizeQuats(Float64Array.of(NaN, 0, 0, 0), [0]), RangeError);
});
