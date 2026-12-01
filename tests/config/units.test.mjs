import { AIR, G0 } from '../../src/config/constants.js';
import * as U from '../../src/config/units.js';
import { assert, test } from '../harness.mjs';

const close = (a, b, rel = 1e-9) =>
  assert.ok(Math.abs(a - b) <= rel * Math.abs(b), `${a} not within ${rel} of ${b}`);

test('angle factors', () => {
  close(U.toSI(180, U.DEG), Math.PI);
  close(U.fromSI(Math.PI / 2, U.DEG), 90);
  close(U.toSI(1, U.REV), 2 * Math.PI);
});

test('length, mass, time and speed factors', () => {
  assert.equal(U.toSI(1.5, U.KM), 1500);
  assert.equal(U.toSI(2, U.TONNE), 2000);
  assert.equal(U.DAY, 86400);
  close(U.fromSI(1, U.FT), 3.280839895, 1e-9);
  close(U.toSI(1, U.KNOT), 0.514444444, 1e-9);
});

test('force and pressure factors', () => {
  assert.equal(U.LBF, U.LB * G0);
  close(U.LBF, 4.4482216152605, 1e-12);
  close(U.PSI, 6894.757293168, 1e-12);
  assert.equal(U.ATM, AIR.seaLevelPressure);
  assert.equal(U.toSI(845, U.KN), 845000);
});

test('toSI and fromSI are inverses for every factor', () => {
  for (const [name, factor] of Object.entries(U)) {
    if (typeof factor !== 'number') continue;
    assert.ok(factor > 0, name);
    close(U.fromSI(U.toSI(123.456, factor), factor), 123.456, 1e-12);
  }
});

test('temperature conversions', () => {
  assert.equal(U.celsiusToKelvin(0), 273.15);
  close(U.celsiusToKelvin(15), AIR.seaLevelTemperature, 1e-12);
  close(U.kelvinToCelsius(U.celsiusToKelvin(-183)), -183, 1e-12);
});
