import * as T from '../../src/math/interp.js';
import { createPrng } from '../../src/math/prng.js';
import { assert, test } from '../harness.mjs';
import { near } from './approx.mjs';

test('clamp, lerp, inverseLerp, smoothstep', () => {
  assert.equal(T.clamp(5, 0, 1), 1);
  assert.equal(T.clamp(-5, 0, 1), 0);
  assert.equal(T.clamp(0.3, 0, 1), 0.3);
  assert.ok(Number.isNaN(T.clamp(NaN, 0, 1)));
  assert.equal(T.lerp(10, 20, 0.25), 12.5);
  assert.equal(T.inverseLerp(10, 20, 15), 0.5);
  assert.equal(T.smoothstep(0, 1, -1), 0);
  assert.equal(T.smoothstep(0, 1, 2), 1);
  assert.equal(T.smoothstep(0, 1, 0.5), 0.5);
});

test('findInterval: inside, on breakpoints, outside, single point', () => {
  const xs = [0, 1, 3, 6];
  assert.equal(T.findInterval(xs, -5), 0);
  assert.equal(T.findInterval(xs, 0), 0);
  assert.equal(T.findInterval(xs, 0.5), 0);
  assert.equal(T.findInterval(xs, 1), 1);
  assert.equal(T.findInterval(xs, 2.9), 1);
  assert.equal(T.findInterval(xs, 3), 2);
  assert.equal(T.findInterval(xs, 6), 2);
  assert.equal(T.findInterval(xs, 99), 2);
  assert.equal(T.findInterval([4], 1), 0);
});

test('1D: exact at nodes, linear between, clamp outside', () => {
  const t = T.createTable1D([0, 1, 3], [0, 10, 14]);
  assert.equal(T.interp1D(t, 0), 0);
  assert.equal(T.interp1D(t, 1), 10);
  assert.equal(T.interp1D(t, 3), 14);
  assert.equal(T.interp1D(t, 0.5), 5);
  assert.equal(T.interp1D(t, 2), 12);
  assert.equal(T.interp1D(t, -4), 0);
  assert.equal(T.interp1D(t, 40), 14);
});

test('1D linear mode extrapolates the end segments', () => {
  const t = T.createTable1D([0, 1, 3], [0, 10, 14]);
  assert.equal(T.interp1D(t, -1, 'linear'), -10);
  assert.equal(T.interp1D(t, 5, 'linear'), 18);
  assert.equal(T.interp1D(t, 2, 'linear'), 12);
});

test('1D: slope, single-point table, NaN in gives NaN out', () => {
  const t = T.createTable1D([0, 1, 3], [0, 10, 14]);
  assert.equal(T.slope1D(t, 0.5), 10);
  assert.equal(T.slope1D(t, 2), 2);
  assert.equal(T.slope1D(t, 9), 0);
  assert.equal(T.slope1D(t, 9, 'linear'), 2);
  const one = T.createTable1D([5], [7]);
  assert.equal(T.interp1D(one, -100), 7);
  assert.equal(T.interp1D(one, 100, 'linear'), 7);
  assert.equal(T.slope1D(one, 1), 0);
  assert.ok(Number.isNaN(T.interp1D(t, NaN)));
});

test('1D: invalid tables are rejected, and the table is a copy', () => {
  assert.throws(() => T.createTable1D([], []), RangeError);
  assert.throws(() => T.createTable1D([0, 1], [0]), RangeError);
  assert.throws(() => T.createTable1D([0, 0], [1, 2]), RangeError);
  assert.throws(() => T.createTable1D([1, 0], [1, 2]), RangeError);
  assert.throws(() => T.createTable1D([0, NaN], [1, 2]), RangeError);
  assert.throws(() => T.createTable1D([0, 1], [1, Infinity]), RangeError);
  const xs = [0, 1];
  const t = T.createTable1D(xs, [0, 1]);
  xs[1] = 100;
  assert.equal(T.interp1D(t, 1), 1);
  assert.ok(Object.isFrozen(t));
});

test('1D: many nodes (binary search) agrees with a linear scan', () => {
  const n = 500;
  const xs = Array.from({ length: n }, (_, i) => i * i);
  const ys = xs.map((x) => Math.sqrt(x) * 3 + 1);
  const t = T.createTable1D(xs, ys);
  for (let probe = 0; probe <= xs[n - 1]; probe += 997) {
    let i = 0;
    while (i < n - 2 && xs[i + 1] <= probe) i += 1;
    const expected = ys[i] + ((ys[i + 1] - ys[i]) * (probe - xs[i])) / (xs[i + 1] - xs[i]);
    near(T.interp1D(t, probe), expected, 1e-12);
  }
});

const grid = () =>
  T.createTable2D([0, 1, 2], [0, 10], [
    [0, 10],
    [1, 11],
    [4, 14],
  ]);

test('2D: exact at nodes, bilinear inside', () => {
  const t = grid();
  assert.equal(T.interp2D(t, 0, 0), 0);
  assert.equal(T.interp2D(t, 1, 10), 11);
  assert.equal(T.interp2D(t, 2, 0), 4);
  assert.equal(T.interp2D(t, 0.5, 0), 0.5);
  assert.equal(T.interp2D(t, 1.5, 5), 7.5);
  assert.equal(T.interp2D(t, 0.5, 5), 5.5);
});

test('2D: z = a + b x + c y + d x y is reproduced exactly', () => {
  const f = (x, y) => 2 + 3 * x - 0.5 * y + 0.25 * x * y;
  const xs = [-1, 0, 2, 5];
  const ys = [0, 4, 5];
  const t = T.createTable2D(xs, ys, xs.map((x) => ys.map((y) => f(x, y))));
  for (const [x, y] of [[-0.5, 1], [1, 4.5], [3.3, 0.1], [4.99, 4.99]]) {
    near(T.interp2D(t, x, y), f(x, y), 1e-12);
  }
});

test('2D: clamps on both axes independently; NaN propagates', () => {
  const t = grid();
  assert.equal(T.interp2D(t, -9, -9), 0);
  assert.equal(T.interp2D(t, 99, 99), 14);
  assert.equal(T.interp2D(t, 99, 0), 4);
  assert.equal(T.interp2D(t, 1, 99), 11);
  assert.equal(T.interp2D(t, 1.5, -3), 2.5);
  assert.ok(Number.isNaN(T.interp2D(t, NaN, 1)));
  assert.ok(Number.isNaN(T.interp2D(t, 1, NaN)));
});

test('2D: degenerate single-row and single-column tables', () => {
  const row = T.createTable2D([0], [0, 10], [[1, 3]]);
  assert.equal(T.interp2D(row, 5, 5), 2);
  const col = T.createTable2D([0, 4], [7], [[1], [5]]);
  assert.equal(T.interp2D(col, 2, 100), 3);
  const one = T.createTable2D([0], [0], [[9]]);
  assert.equal(T.interp2D(one, 3, 3), 9);
});

test('2D: invalid tables are rejected', () => {
  assert.throws(() => T.createTable2D([0, 1], [0, 1], [[1, 2]]), RangeError);
  assert.throws(() => T.createTable2D([0, 1], [0, 1], [[1, 2], [3]]), RangeError);
  assert.throws(() => T.createTable2D([1, 0], [0, 1], [[1, 2], [3, 4]]), RangeError);
  assert.throws(() => T.createTable2D([0, 1], [0, 1], [[1, 2], [3, NaN]]), RangeError);
  assert.throws(() => T.createTable2D([0, 1], [], [[], []]), RangeError);
});

test('NaN input gives NaN even on one-point tables and degenerate axes (found by audit)', () => {
  assert.ok(Number.isNaN(T.interp1D(T.createTable1D([0], [7]), NaN)));
  assert.ok(Number.isNaN(T.slope1D(T.createTable1D([0], [7]), NaN)));
  assert.ok(Number.isNaN(T.interp2D(T.createTable2D([0], [0], [[9]]), NaN, 0)));
  assert.ok(Number.isNaN(T.interp2D(T.createTable2D([0], [0], [[9]]), 0, NaN)));
  assert.ok(Number.isNaN(T.interp2D(T.createTable2D([0, 1], [0], [[1], [2]]), 0.5, NaN)));
});

test('an unknown lookup mode is rejected instead of silently extrapolating', () => {
  const t = T.createTable1D([0, 1], [0, 1]);
  assert.throws(() => T.interp1D(t, 5, 'clamped'), RangeError);
  assert.throws(() => T.interp1D(t, 5, 'Clamp'), RangeError);
  assert.throws(() => T.slope1D(t, 5, 'extrapolate'), RangeError);
  assert.equal(T.interp1D(t, 5, 'clamp'), 1);
  assert.equal(T.interp1D(t, 5, 'linear'), 5);
});

test('table values are reproduced exactly at every node, for arbitrary floats', () => {
  const rng = createPrng(3);
  for (let k = 0; k < 300; k += 1) {
    const xs = [0, rng.uniform(0.1, 1), rng.uniform(1.1, 3)];
    const ys = xs.map(() => rng.uniform(-1, 1));
    const yAxis = [0, 0.5, 2];
    const t = T.createTable1D(xs, ys);
    for (const mode of ['clamp', 'linear']) xs.forEach((x, i) => assert.equal(T.interp1D(t, x, mode), ys[i]));
    const z = xs.map(() => yAxis.map(() => rng.uniform(-1, 1)));
    const t2 = T.createTable2D(xs, yAxis, z);
    xs.forEach((x, i) => yAxis.forEach((y, j) => assert.equal(T.interp2D(t2, x, y), z[i][j])));
  }
});
