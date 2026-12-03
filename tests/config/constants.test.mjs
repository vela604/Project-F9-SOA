import * as C from '../../src/config/constants.js';
import { assert, test } from '../harness.mjs';
import { importConstants } from '../helpers.mjs';

const close = (a, b, rel = 1e-9) =>
  assert.ok(Math.abs(a - b) <= rel * Math.abs(b), `${a} not within ${rel} of ${b}`);

test('time values are derived from the primaries', () => {
  assert.equal(C.SIM_HZ, 80);
  assert.equal(C.GUIDANCE_HZ, 80);
  assert.equal(C.DT, 1 / C.SIM_HZ);
  assert.equal(C.GUIDANCE_EVERY_N_TICKS, 1);
  assert.equal(C.GUIDANCE_EVERY_N_TICKS, C.SIM_HZ / C.GUIDANCE_HZ);
  assert.ok(Number.isFinite(C.GUIDANCE_EVERY_N_TICKS));
});

test('TICKS gives whole ticks, rounded to the nearest', () => {
  assert.equal(C.TICKS(0), 0);
  assert.equal(C.TICKS(1), C.SIM_HZ);
  assert.equal(C.TICKS(600), 600 * C.SIM_HZ);
  assert.equal(C.TICKS(C.DT * 2.4), 2);
  assert.equal(C.TICKS(C.DT * 2.6), 3);
  for (const bad of [-1, NaN, Infinity, '1', undefined]) {
    assert.throws(() => C.TICKS(bad), RangeError);
  }
});

test('SECONDS is tick * DT and TICKS inverts it', () => {
  for (const tick of [0, 1, 7, 12345, 10_000_000]) {
    assert.equal(C.SECONDS(tick), tick * C.DT);
    assert.equal(C.TICKS(C.SECONDS(tick)), tick);
  }
  assert.throws(() => C.SECONDS(1.5), RangeError);
});

test('isGuidanceTick fires every tick at the locked 80/80 rate', () => {
  const fired = [...Array(100).keys()].filter(C.isGuidanceTick);
  assert.equal(fired.length, 100);
  assert.deepEqual(fired.slice(0, 3), [0, 1, 2]);
  assert.throws(() => C.isGuidanceTick(0.5), RangeError);
  assert.throws(() => C.isGuidanceTick(-1), RangeError);
});

test('100/80 rational schedule produces exactly 80 evenly distributed updates', async () => {
  const fast = await importConstants({ SIM_HZ: 100 });
  const fired = [...Array(100).keys()].filter(fast.isGuidanceTick);
  assert.equal(fired.length, 80);
  assert.equal(fired[0], 1);
  assert.equal(fired.at(-1), 99);
  const gaps = fired.slice(1).map((tick, i) => tick - fired[i]);
  assert.ok(gaps.every((gap) => gap === 1 || gap === 2));
  assert.equal(gaps.filter((gap) => gap === 2).length, 19);
});

test('changing SIM_HZ from 80 to 100 changes SIM_HZ, DT, GUIDANCE_EVERY_N_TICKS only', async () => {
  const slow = await importConstants({ SIM_HZ: 80 });
  const fast = await importConstants({ SIM_HZ: 100 });
  assert.deepEqual(Object.keys(fast), Object.keys(slow));
  const changed = Object.keys(slow).filter(
    (key) => typeof slow[key] !== 'function' && JSON.stringify(slow[key]) !== JSON.stringify(fast[key]),
  );
  assert.deepEqual(changed.sort(), ['DT', 'GUIDANCE_EVERY_N_TICKS', 'SIM_HZ']);
  assert.equal(fast.DT, 0.01);
  assert.equal(fast.GUIDANCE_EVERY_N_TICKS, 1.25);
  assert.equal(slow.GUIDANCE_EVERY_N_TICKS, 1);
  assert.equal(fast.TICKS(2), 200);
  assert.equal(slow.TICKS(2), 160);
});

test('invalid simulation and guidance rates are rejected at load', async () => {
  await assert.rejects(importConstants({ SIM_HZ: 0 }), /positive integer rates/);
  await assert.rejects(importConstants({ SIM_HZ: 80.5 }), /positive integer rates/);
  await assert.rejects(importConstants({ SIM_HZ: 40 }), /GUIDANCE_HZ <= SIM_HZ/);
  await assert.rejects(importConstants({ GUIDANCE_HZ: 0 }), /positive integer rates/);
  await assert.rejects(importConstants({ GUIDANCE_HZ: 81 }), /GUIDANCE_HZ <= SIM_HZ/);
});

test('G0 and WGS84 values match the published standards', () => {
  assert.equal(C.G0, 9.80665);
  assert.equal(C.EARTH.a, 6378137);
  assert.equal(C.EARTH.invF, 298.257223563);
  assert.equal(C.EARTH.omega, 7.292115e-5);
  assert.equal(C.EARTH.GM, 3.986004418e14);
  close(C.EARTH.J2, 1.08262982e-3, 1e-8);
  close(C.EARTH.b, 6356752.314245, 1e-12);
  close(C.EARTH.meanRadius, 6371008.7714, 1e-10);
});

test('solar, gas and air values are consistent', () => {
  assert.equal(C.R_GAS, 8.314462618);
  assert.equal(C.SOLAR.AU, 149597870700);
  close(C.SOLAR.radiationPressure1AU, 4.5398e-6, 1e-4);
  close(C.AIR.R, 287.05307, 1e-7); // 8.31432 / 0.0289644
  const { seaLevelPressure: p, seaLevelTemperature: t, seaLevelDensity: rho, R, gamma } = C.AIR;
  close(p / (R * t), rho, 1e-4); // ideal gas law
  close(Math.sqrt(gamma * R * t), 340.294, 1e-5); // speed of sound
});

test('exported objects are deeply frozen', () => {
  const frozen = (obj) =>
    Object.isFrozen(obj) && Object.values(obj).every((v) => typeof v !== 'object' || frozen(v));
  for (const name of ['EARTH', 'SOLAR', 'AIR', 'DEFAULTS']) assert.ok(frozen(C[name]), name);
  assert.throws(() => {
    C.DEFAULTS.ui.refreshHz = 1;
  }, TypeError);
});

test('defaults cover tolerances, recorder, UI, trails and dev server', () => {
  assert.deepEqual(Object.keys(C.DEFAULTS), ['tolerance', 'angles', 'recorder', 'ui', 'trail', 'devServer']);
  const leaves = (v) => (typeof v === 'object' ? Object.values(v).flatMap(leaves) : [v]);
  for (const v of leaves(C.DEFAULTS)) {
    if (typeof v === 'number') assert.ok(v > 0);
  }
});
