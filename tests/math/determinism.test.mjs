// Plan §2.6: same inputs => bit-identical outputs. Each scenario runs twice from scratch and
// the raw bytes of the results are hashed; the hashes must match. A fixed expected hash is
// not asserted because transcendental functions may differ between JS engines.

import * as I from '../../src/math/integrators.js';
import * as m3 from '../../src/math/mat3.js';
import { createPrng } from '../../src/math/prng.js';
import * as q from '../../src/math/quat.js';
import * as S from '../../src/math/stats.js';
import { createTable2D, interp2D } from '../../src/math/interp.js';
import * as v from '../../src/math/vec3.js';
import { assert, test } from '../harness.mjs';
import { hashNumbers } from './approx.mjs';

function attitudeScenario(seed) {
  const rng = createPrng(seed);
  const att = q.create();
  const omega = v.create();
  const rot = m3.create();
  const probe = v.create(1, 2, 3);
  const trace = [];
  for (let k = 0; k < 20_000; k += 1) {
    rng.gaussianVec3(omega, 0.5);
    q.integrateBodyRates(att, att, omega, 0.0125);
    q.renormalize(att, att);
    if (k % 100 === 0) {
      q.toMat3(rot, att);
      m3.mulVec(probe, rot, probe);
      v.normalize(probe, probe);
      trace.push(...att, ...probe);
    }
  }
  return trace;
}

function rk4Scenario() {
  const f = (t, y, d) => {
    d[0] = y[1];
    d[1] = -4 * y[0] + Math.sin(t);
  };
  const ws = I.createWorkspace(2);
  const y = Float64Array.of(1, 0);
  const trace = [];
  for (let k = 0; k < 20_000; k += 1) {
    I.rk4(f, k * 0.0125, y, 0.0125, ws);
    if (k % 50 === 0) trace.push(y[0], y[1]);
  }
  return trace;
}

function tableAndStatsScenario(seed) {
  const rng = createPrng(seed);
  const xs = [0, 0.5, 1, 2, 5];
  const ys = [-0.2, 0, 0.3];
  const table = createTable2D(xs, ys, xs.map(() => ys.map(() => rng.uniform(0, 2))));
  const samples = Array.from({ length: 5000 }, () => interp2D(table, rng.uniform(-1, 6), rng.gaussian()));
  const run = new S.RunningStats();
  samples.forEach((s) => run.push(s));
  return [S.mean(samples), S.stddev(samples), S.median(samples), run.mean, run.variance(), run.max];
}

test('attitude propagation with seeded noise hashes identically twice', () => {
  const a = hashNumbers(attitudeScenario(2026));
  const b = hashNumbers(attitudeScenario(2026));
  assert.equal(a, b);
  assert.notEqual(a, hashNumbers(attitudeScenario(2027)));
});

test('rk4 integration hashes identically twice', () => {
  assert.equal(hashNumbers(rk4Scenario()), hashNumbers(rk4Scenario()));
});

test('tables + prng + stats hash identically twice', () => {
  const a = hashNumbers(tableAndStatsScenario(5));
  assert.equal(a, hashNumbers(tableAndStatsScenario(5)));
  assert.notEqual(a, hashNumbers(tableAndStatsScenario(6)));
});

test('a snapshot restored mid-run continues bit-identically', () => {
  const rng = createPrng(77);
  const att = q.create();
  const omega = v.create();
  const step = (r, a) => {
    r.gaussianVec3(omega, 0.4);
    q.integrateBodyRates(a, a, omega, 0.0125);
    q.renormalize(a, a);
  };
  for (let k = 0; k < 1000; k += 1) step(rng, att);
  const snapRng = JSON.parse(JSON.stringify(rng.getState()));
  const snapAtt = Array.from(att);
  for (let k = 0; k < 1000; k += 1) step(rng, att);
  const straight = hashNumbers(att);

  const rng2 = createPrng(0);
  rng2.setState(snapRng);
  const att2 = Float64Array.from(snapAtt);
  for (let k = 0; k < 1000; k += 1) step(rng2, att2);
  assert.equal(hashNumbers(att2), straight);
});

test('hashNumbers distinguishes 1 ulp and signed zero', () => {
  assert.notEqual(hashNumbers([1]), hashNumbers([1 + Number.EPSILON]));
  assert.notEqual(hashNumbers([0]), hashNumbers([-0]));
});
