import { WIND } from '../../src/config/constants.js';
import { DEG } from '../../src/config/units.js';
import { earthAngularVelocity, ecefToEci, geodeticToEcef } from '../../src/frames/frames.js';
import { createPrng } from '../../src/math/prng.js';
import {
  WIND_MODES,
  airVelocityEci,
  createWind,
  defaultWindProfile,
  windAt,
  windComponents,
  windEnuToEcef,
} from '../../src/world/wind.js';
import { near, vecNear } from '../math/approx.mjs';
import { assert, test } from '../harness.mjs';

const v3 = () => new Float64Array(3);

test('modes are exactly none, steady, profile, stochastic; unknown mode rejected', () => {
  assert.deepEqual([...WIND_MODES], ['none', 'steady', 'profile', 'stochastic']);
  assert.throws(() => createWind({ mode: 'gale' }), RangeError);
  assert.equal(createWind().mode, 'none');
});

test('compass convention: a westerly blows east, a northerly blows south', () => {
  vecNear(windComponents(v3(), 10, 270 * DEG), [10, 0, 0], 1e-12);
  vecNear(windComponents(v3(), 10, 0), [0, -10, 0], 1e-12);
  vecNear(windComponents(v3(), 10, 90 * DEG), [-10, 0, 0], 1e-12);
  vecNear(windComponents(v3(), 10, 180 * DEG), [0, 10, 0], 1e-12);
});

test('none gives zero wind at any altitude and time', () => {
  const w = createWind({ mode: 'none' });
  for (const [z, t] of [[0, 0], [12345, 99], [-50, 1e5]]) vecNear(windAt(v3(), w, z, t), [0, 0, 0], 0);
});

test('steady is constant in altitude and time', () => {
  const w = createWind({ mode: 'steady', steady: { speed: 7, from: 225 * DEG } });
  const a = windAt(v3(), w, 0, 0);
  const b = windAt(v3(), w, 40000, 777);
  vecNear(a, b, 0);
  near(Math.hypot(a[0], a[1]), 7, 1e-12);
  assert.ok(a[0] > 0 && a[1] > 0); // from the south-west: blows north-east
  assert.throws(() => createWind({ mode: 'steady', steady: { speed: -1, from: 0 } }), RangeError);
  assert.throws(() => createWind({ mode: 'steady' }), RangeError);
});

test('steady rejects non-finite speeds (Infinity, -Infinity, NaN) with a RangeError', () => {
  for (const speed of [Infinity, -Infinity, NaN]) {
    assert.throws(
      () => createWind({ mode: 'steady', steady: { speed, from: 0 } }),
      (error) => error instanceof RangeError && /steady\.speed/.test(error.message),
      `speed ${speed}`,
    );
  }
  // a large finite speed is still accepted
  assert.equal(createWind({ mode: 'steady', steady: { speed: 1e6, from: 0 } }).mode, 'steady');
});

test('profile reproduces the table at its nodes and interpolates linearly between', () => {
  const p = defaultWindProfile();
  const w = createWind({ mode: 'profile' });
  const out = v3();
  for (let i = 0; i < p.altitudes.length; i += 1) {
    windAt(out, w, p.altitudes[i], 0);
    near(Math.hypot(out[0], out[1]), p.speeds[i], 1e-9, `speed node ${i}`);
    const expected = windComponents(v3(), p.speeds[i], p.from[i]);
    vecNear(out, expected, 1e-9, `node ${i}`);
  }
  const mid = (p.altitudes[3] + p.altitudes[4]) / 2;
  const a = windComponents(v3(), p.speeds[3], p.from[3]);
  const b = windComponents(v3(), p.speeds[4], p.from[4]);
  windAt(out, w, mid, 0);
  near(out[0], (a[0] + b[0]) / 2, 1e-9);
  near(out[1], (a[1] + b[1]) / 2, 1e-9);
  // held constant beyond the ends; no vertical wind; time-independent
  vecNear(windAt(v3(), w, -500, 0), windAt(v3(), w, p.altitudes[0], 0), 0);
  vecNear(windAt(v3(), w, 9e5, 0), windAt(v3(), w, p.altitudes.at(-1), 0), 0);
  assert.equal(windAt(out, w, 5000, 3)[2], 0);
  vecNear(windAt(v3(), w, 5000, 0), windAt(v3(), w, 5000, 1e4), 0);
});

test('custom profile validated', () => {
  assert.throws(() => createWind({ mode: 'profile', profile: { altitudes: [0, 1], speeds: [1], from: [0, 0] } }), RangeError);
  assert.throws(() => createWind({ mode: 'profile', profile: { altitudes: [1, 0], speeds: [1, 1], from: [0, 0] } }), RangeError);
  const w = createWind({ mode: 'profile', profile: { altitudes: [0, 1000], speeds: [0, 10], from: [270 * DEG, 270 * DEG] } });
  near(windAt(v3(), w, 500, 0)[0], 5, 1e-9);
});

test('stochastic is a pure function of (altitude, time): order-independent, repeatable', () => {
  const a = createWind({ mode: 'stochastic', seed: 42 });
  const b = createWind({ mode: 'stochastic', seed: 42 });
  const queries = [[3000, 1], [12000, 40.5], [500, 3], [3000, 1], [60000, 7]];
  const forward = queries.map(([z, t]) => [...windAt(v3(), a, z, t)]);
  const backward = [...queries].reverse().map(([z, t]) => [...windAt(v3(), b, z, t)]).reverse();
  assert.deepEqual(forward, backward);
  assert.deepEqual(forward[0], forward[3]);
});

test('stochastic: different seeds differ; seed 0 default; string seeds work', () => {
  const a = windAt(v3(), createWind({ mode: 'stochastic', seed: 1 }), 8000, 10);
  const b = windAt(v3(), createWind({ mode: 'stochastic', seed: 2 }), 8000, 10);
  assert.notDeepEqual([...a], [...b]);
  const c = windAt(v3(), createWind({ mode: 'stochastic' }), 8000, 10);
  const d = windAt(v3(), createWind({ mode: 'stochastic', seed: 0 }), 8000, 10);
  assert.deepEqual([...c], [...d]);
  const s1 = windAt(v3(), createWind({ mode: 'stochastic', seed: 'case-a' }), 8000, 10);
  const s2 = windAt(v3(), createWind({ mode: 'stochastic', seed: 'case-a' }), 8000, 10);
  assert.deepEqual([...s1], [...s2]);
});

test('stochastic gust statistics: zero mean and rms close to sigma(z) at a fixed altitude', () => {
  const z = 500; // below every shear layer (altitudeMin - thickness/2 > z), so only gusts act
  const mean = windAt(v3(), createWind({ mode: 'profile' }), z, 0);
  const meanSpeed = Math.hypot(mean[0], mean[1]);
  const sigma = WIND.gust.sigmaFloor + WIND.gust.sigmaFraction * meanSpeed;
  let sumSq = 0;
  let sum = 0;
  let n = 0;
  const out = v3();
  // Several independent seeds: a single realisation has few effective samples.
  for (let seed = 0; seed < 40; seed += 1) {
    const w = createWind({ mode: 'stochastic', seed });
    for (let t = 0; t < 3000; t += 7.3) {
      windAt(out, w, z, t);
      const dE = out[0] - mean[0];
      const dN = out[1] - mean[1];
      sum += dE + dN;
      sumSq += dE * dE + dN * dN;
      n += 2;
    }
  }
  const rms = Math.sqrt(sumSq / n);
  assert.ok(Math.abs(rms - sigma) < 0.15 * sigma, `rms ${rms} vs sigma ${sigma}`);
  assert.ok(Math.abs(sum / n) < 0.1 * sigma, `mean ${sum / n}`);
});

test('stochastic: gusts change with time and altitude; shear layers add altitude structure', () => {
  const w = createWind({ mode: 'stochastic', seed: 7 });
  assert.notDeepEqual([...windAt(v3(), w, 9000, 0)], [...windAt(v3(), w, 9000, 20)]);
  assert.notDeepEqual([...windAt(v3(), w, 9000, 0)], [...windAt(v3(), w, 9300, 0)]);
  const noGust = createWind({ mode: 'stochastic', seed: 7, gust: { sigmaFloor: 0, sigmaFraction: 0 } });
  const plain = createWind({ mode: 'profile' });
  // far below the shear layers (>= 3000 m - 1000 m): identical to the profile
  vecNear(windAt(v3(), noGust, 100, 5), windAt(v3(), plain, 100, 5), 1e-12);
  // above every layer: the profile plus a constant offset (sum of all jumps), no gusts
  const hi1 = windAt(v3(), noGust, 30000, 0);
  const hi2 = windAt(v3(), noGust, 30000, 500);
  vecNear(hi1, hi2, 1e-12);
  const lo = windAt(v3(), noGust, 100, 0);
  const pLo = windAt(v3(), plain, 100, 0);
  const pHi = windAt(v3(), plain, 30000, 0);
  const shearTotal = [hi1[0] - pHi[0], hi1[1] - pHi[1]];
  assert.ok(Math.hypot(...shearTotal) > 0);
  vecNear(lo, pLo, 1e-12);
});

test('stochastic config overrides are honoured and validated', () => {
  const calm = createWind({ mode: 'stochastic', seed: 3, gust: { sigmaFloor: 0, sigmaFraction: 0 }, shear: { layers: 0 } });
  vecNear(windAt(v3(), calm, 8000, 12), windAt(v3(), createWind({ mode: 'profile' }), 8000, 12), 1e-12);
  assert.throws(() => createWind({ mode: 'stochastic', gust: { components: 0 } }), RangeError);
  assert.throws(() => createWind({ mode: 'stochastic', shear: { layers: -1 } }), RangeError);
});

test('seeded generator is not disturbed: creating wind does not consume a caller PRNG', () => {
  const rng = createPrng(5);
  const first = rng.next();
  const rng2 = createPrng(5);
  createWind({ mode: 'stochastic', seed: 5 });
  assert.equal(rng2.next(), first);
});

test('ENU wind -> ECEF -> inertial air velocity (co-rotating atmosphere)', () => {
  const lat = 28.5 * DEG;
  const lon = -80.6 * DEG;
  const r = geodeticToEcef(v3(), lat, lon, 2000);
  const theta = 1.234;
  const w = earthAngularVelocity(v3());
  const rEci = ecefToEci(v3(), r, theta);
  const spin = new Float64Array([w[1] * rEci[2] - w[2] * rEci[1], w[2] * rEci[0] - w[0] * rEci[2], 0]);
  // zero wind: the air moves with the ground, v = w x r
  vecNear(airVelocityEci(v3(), r, v3(), theta), spin, 1e-9);
  // a 10 m/s westerly adds 10 m/s toward local east (ENU basis rotated into ECI)
  const eastEcef = windEnuToEcef(v3(), new Float64Array([10, 0, 0]), lat, lon);
  near(Math.hypot(...eastEcef), 10, 1e-12);
  const withWind = airVelocityEci(v3(), r, eastEcef, theta);
  const delta = [withWind[0] - spin[0], withWind[1] - spin[1], withWind[2] - spin[2]];
  near(Math.hypot(...delta), 10, 1e-9);
  // east at lat has no z component
  near(delta[2], 0, 1e-12);
  // aliasing allowed
  const alias = new Float64Array(eastEcef);
  airVelocityEci(alias, r, alias, theta);
  vecNear(alias, withWind, 1e-12);
});
