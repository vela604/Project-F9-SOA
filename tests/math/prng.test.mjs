import { createPrng, hashString, Prng } from '../../src/math/prng.js';
import * as stats from '../../src/math/stats.js';
import * as v from '../../src/math/vec3.js';
import { assert, test } from '../harness.mjs';
import { near } from './approx.mjs';

const take = (rng, n, fn = 'next') => Array.from({ length: n }, () => rng[fn]());

// The published mulberry32 one-liner, kept independent of src/ as the reference.
function referenceMulberry32(seed) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
}

test('mulberry32 matches the published algorithm and a pinned stream (changes break replays)', () => {
  assert.deepEqual(take(createPrng(1), 4, 'nextUint32'), [2693262067, 11749833, 2265367787, 4213581821]);
  for (const seed of [1, 42, 0xdeadbeef]) {
    const ref = referenceMulberry32(seed);
    const rng = createPrng(seed);
    for (let i = 0; i < 10_000; i += 1) assert.equal(rng.nextUint32(), ref());
  }
});

test('same seed -> identical stream; different seed -> different; string seeds work', () => {
  assert.deepEqual(take(createPrng(42), 50), take(createPrng(42), 50));
  assert.notDeepEqual(take(createPrng(42), 5), take(createPrng(43), 5));
  assert.deepEqual(take(createPrng('abc'), 10), take(createPrng('abc'), 10));
  assert.notDeepEqual(take(createPrng('abc'), 5), take(createPrng('abd'), 5));
  assert.deepEqual(take(createPrng(-1), 3), take(createPrng(0xffffffff), 3));
  for (const bad of [1.5, NaN, Infinity, undefined, null, 2 ** 60]) {
    assert.throws(() => createPrng(bad), RangeError, String(bad));
  }
});

test('hashString is FNV-1a (known vectors)', () => {
  assert.equal(hashString(''), 0x811c9dc5);
  assert.equal(hashString('a'), 0xe40c292c);
  assert.equal(hashString('foobar'), 0xbf9cf968);
});

test('next() is in [0, 1) and roughly uniform', () => {
  const xs = take(createPrng(7), 100_000);
  assert.ok(stats.min(xs) >= 0 && stats.max(xs) < 1);
  near(stats.mean(xs), 0.5, 0.005);
  near(stats.variance(xs), 1 / 12, 0.002);
  const counts = stats.histogram(xs, 10, 0, 1);
  for (const c of counts) assert.ok(Math.abs(c - 10_000) < 400, `bin ${c}`);
});

test('uniform, int, bool respect their ranges', () => {
  const rng = createPrng(3);
  for (let i = 0; i < 2000; i += 1) {
    const u = rng.uniform(-5, 5);
    assert.ok(u >= -5 && u < 5);
    const k = rng.int(6);
    assert.ok(Number.isInteger(k) && k >= 0 && k < 6);
  }
  const seen = new Set(take(rng, 500, 'next').map((x) => Math.floor(x * 3)));
  assert.equal(seen.size, 3);
  for (const bad of [0, -1, 2.5, NaN, 2 ** 33]) assert.throws(() => rng.int(bad), RangeError);
  const heads = Array.from({ length: 20_000 }, () => rng.bool(0.25)).filter(Boolean).length;
  near(heads / 20_000, 0.25, 0.01);
  assert.equal(rng.bool(0), false);
  assert.equal(rng.bool(1), true);
});

test('gaussian has the requested mean, sd, symmetry and tails', () => {
  const rng = createPrng(2024);
  const xs = take(rng, 200_000, 'gaussian');
  near(stats.mean(xs), 0, 0.01);
  near(stats.stddev(xs), 1, 0.01);
  const within = (k) => xs.filter((x) => Math.abs(x) < k).length / xs.length;
  near(within(1), 0.6827, 0.005);
  near(within(2), 0.9545, 0.003);
  near(within(3), 0.9973, 0.001);
  const ys = Array.from({ length: 100_000 }, () => rng.gaussian(10, 3));
  near(stats.mean(ys), 10, 0.05);
  near(stats.stddev(ys), 3, 0.05);
  assert.ok(xs.every(Number.isFinite));
});

test('gaussian never returns infinity even when the uniform source returns 0', () => {
  const rng = createPrng(1);
  rng.next = () => 0; // worst case for log(u1)
  assert.ok(Number.isFinite(rng.gaussian()));
});

test('gaussianVec3 and unitVec3', () => {
  const rng = createPrng(5);
  const out = v.create();
  assert.equal(rng.gaussianVec3(out, 2), out);
  assert.ok(v.isFinite3(out));
  const sum = v.create();
  for (let i = 0; i < 5000; i += 1) {
    rng.unitVec3(out);
    near(v.length(out), 1, 1e-14);
    v.add(sum, sum, out);
  }
  assert.ok(v.length(sum) / 5000 < 0.05); // isotropic: mean direction ~ 0
});

test('getState / setState resume the stream exactly, including a cached Gaussian', () => {
  const rng = createPrng(99);
  take(rng, 7);
  rng.gaussian(); // leaves a spare sample cached
  const snap = JSON.parse(JSON.stringify(rng.getState()));
  const a = [...take(rng, 5), ...take(rng, 5, 'gaussian')];
  const other = createPrng(1234);
  other.setState(snap);
  const b = [...take(other, 5), ...take(other, 5, 'gaussian')];
  assert.deepEqual(a, b);
  assert.throws(() => other.setState({}), RangeError);
  assert.throws(() => other.setState(null), RangeError);
});

test('split: reproducible, independent of draws on the parent, distinct per label', () => {
  const a = createPrng(10);
  const b = createPrng(10);
  take(b, 1000); // advancing the parent must not change children
  assert.deepEqual(take(a.split('imu'), 8), take(b.split('imu'), 8));
  assert.notDeepEqual(take(a.split('imu'), 8), take(a.split('gps'), 8));
  assert.notDeepEqual(take(a.split('imu'), 8), take(createPrng(11).split('imu'), 8));
  assert.ok(a.split('x') instanceof Prng);
});

test('seeds wider than 32 bits are rejected instead of silently colliding', () => {
  for (const bad of [2 ** 32, 2 ** 32 + 5, 2 ** 40, -(2 ** 31) - 1]) {
    assert.throws(() => createPrng(bad), RangeError, String(bad));
  }
  for (const ok of [0, 5, 2 ** 31, 2 ** 32 - 1, -(2 ** 31), -1]) assert.doesNotThrow(() => createPrng(ok));
  assert.notDeepEqual(take(createPrng(5), 4), take(createPrng('5'), 4)); // string seeds are hashed
});
