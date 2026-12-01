import * as S from '../../src/math/stats.js';
import { createPrng } from '../../src/math/prng.js';
import { assert, test } from '../harness.mjs';
import { near } from './approx.mjs';

test('sum is compensated: 1 + 1e-16 repeated, and cancellation', () => {
  const xs = [1, ...new Array(10_000).fill(1e-16)];
  near(S.sum(xs), 1 + 1e-12, 1e-15);
  assert.equal(S.sum([1e100, 1, -1e100]), 1);
  assert.equal(S.sum([]), 0);
  assert.equal(S.sum(Float64Array.of(1, 2, 3)), 6);
});

test('mean, variance, stddev, rms with known values', () => {
  const xs = [2, 4, 4, 4, 5, 5, 7, 9];
  assert.equal(S.mean(xs), 5);
  assert.equal(S.variance(xs, false), 4);
  assert.equal(S.stddev(xs, false), 2);
  near(S.variance(xs), 32 / 7, 1e-15);
  near(S.rms([3, 4]), Math.sqrt(12.5), 1e-15);
  assert.equal(S.variance([5], false), 0);
});

test('variance is accurate with a huge offset (two-pass)', () => {
  const xs = [1e9 + 4, 1e9 + 7, 1e9 + 13, 1e9 + 16];
  near(S.variance(xs), 30, 1e-6);
});

test('min, max, median, quantile (R-7); input is not modified', () => {
  const xs = [5, 1, 4, 2, 3];
  const copy = [...xs];
  assert.equal(S.min(xs), 1);
  assert.equal(S.max(xs), 5);
  assert.equal(S.median(xs), 3);
  assert.equal(S.median([1, 2, 3, 4]), 2.5);
  assert.equal(S.quantile(xs, 0), 1);
  assert.equal(S.quantile(xs, 1), 5);
  assert.equal(S.quantile(xs, 0.25), 2);
  near(S.quantile([10, 20], 0.9), 19, 1e-14);
  assert.equal(S.quantile([7], 0.33), 7);
  assert.deepEqual(xs, copy);
  // Numeric (not lexicographic) ordering.
  assert.equal(S.median([10, 9, 100]), 10);
});

test('empty and invalid inputs throw instead of returning NaN', () => {
  for (const fn of [S.mean, S.min, S.max, S.rms, S.median]) assert.throws(() => fn([]), RangeError);
  assert.throws(() => S.variance([1]), RangeError);
  assert.throws(() => S.stddev([]), RangeError);
  assert.throws(() => S.quantile([1], 1.01), RangeError);
  assert.throws(() => S.quantile([1], -0.01), RangeError);
  assert.throws(() => S.quantile([1], NaN), RangeError);
  assert.throws(() => S.covariance([1, 2], [1]), RangeError);
});

test('covariance and correlation', () => {
  const xs = [1, 2, 3, 4, 5];
  near(S.correlation(xs, xs.map((x) => 2 * x + 1)), 1, 1e-14);
  near(S.correlation(xs, xs.map((x) => -x)), -1, 1e-14);
  near(S.covariance(xs, xs), S.variance(xs), 1e-14);
  assert.ok(Number.isNaN(S.correlation(xs, [3, 3, 3, 3, 3])));
});

test('histogram: edges, upper bound in last bin, outside ignored, invalid args', () => {
  assert.deepEqual(S.histogram([0, 0.5, 1, 1.5, 2, -1, 3], 2, 0, 2), [2, 3]);
  assert.deepEqual(S.histogram([], 3, 0, 1), [0, 0, 0]);
  assert.throws(() => S.histogram([1], 0, 0, 1), RangeError);
  assert.throws(() => S.histogram([1], 2, 1, 1), RangeError);
});

test('RunningStats matches the batch functions', () => {
  const rng = createPrng(8);
  const xs = Array.from({ length: 5000 }, () => rng.gaussian(100, 7));
  const r = new S.RunningStats();
  for (const x of xs) r.push(x);
  assert.equal(r.n, xs.length);
  near(r.mean, S.mean(xs), 1e-10);
  near(r.variance(), S.variance(xs), 1e-8);
  near(r.stddev(), S.stddev(xs), 1e-9);
  assert.equal(r.min, S.min(xs));
  assert.equal(r.max, S.max(xs));
  r.reset();
  assert.equal(r.n, 0);
});

test('RunningStats: n < 2 variance is NaN; merge equals pushing everything', () => {
  const r = new S.RunningStats();
  assert.ok(Number.isNaN(r.variance()));
  r.push(3);
  assert.ok(Number.isNaN(r.variance()));
  const rng = createPrng(21);
  const xs = Array.from({ length: 1000 }, () => rng.gaussian(-4, 2));
  const a = new S.RunningStats();
  const b = new S.RunningStats();
  const all = new S.RunningStats();
  xs.forEach((x, i) => {
    (i < 300 ? a : b).push(x);
    all.push(x);
  });
  a.merge(b);
  assert.equal(a.n, all.n);
  near(a.mean, all.mean, 1e-12);
  near(a.variance(), all.variance(), 1e-10);
  assert.equal(a.min, all.min);
  assert.equal(a.max, all.max);
  const empty = new S.RunningStats();
  empty.merge(all);
  near(empty.variance(), all.variance(), 1e-12);
  a.merge(new S.RunningStats());
  assert.equal(a.n, all.n);
});

// ---- NaN / Infinity handling (found by audit) ----

test('min and max return NaN if any value is NaN, wherever it sits', () => {
  for (const xs of [[NaN, 1, 2], [1, NaN, 2], [1, 2, NaN], [NaN]]) {
    assert.ok(Number.isNaN(S.min(xs)), `min ${xs}`);
    assert.ok(Number.isNaN(S.max(xs)), `max ${xs}`);
    assert.ok(Number.isNaN(S.median(xs)), `median ${xs}`);
    assert.ok(Number.isNaN(S.mean(xs)), `mean ${xs}`);
  }
  assert.equal(S.min([3, -Infinity, 2]), -Infinity);
  assert.equal(S.max([3, Infinity, 2]), Infinity);
});

test('sum with Infinity is Infinity (not NaN); opposite infinities and NaN stay NaN', () => {
  assert.equal(S.sum([Infinity]), Infinity);
  assert.equal(S.sum([1, Infinity, 2]), Infinity);
  assert.equal(S.sum([1, -Infinity]), -Infinity);
  assert.ok(Number.isNaN(S.sum([Infinity, -Infinity])));
  assert.ok(Number.isNaN(S.sum([1, NaN])));
});

test('histogram does not count NaN and never adds stray properties', () => {
  const h = S.histogram([NaN, 0.25, 0.75, NaN, Infinity, -Infinity], 2, 0, 1);
  assert.deepEqual(h, [1, 1]);
  assert.deepEqual(Object.keys(h), ['0', '1']);
});

test('RunningStats: one NaN poisons mean, variance, min and max consistently', () => {
  const r = new S.RunningStats();
  r.push(1);
  r.push(NaN);
  r.push(2);
  assert.ok(Number.isNaN(r.mean) && Number.isNaN(r.min) && Number.isNaN(r.max));
  assert.ok(Number.isNaN(r.variance()));
});
