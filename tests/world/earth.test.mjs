import { EARTH } from '../../src/config/constants.js';
import { DEG } from '../../src/config/units.js';
import { geodeticToEcef } from '../../src/frames/frames.js';
import * as E from '../../src/world/earth.js';
import { assert, test } from '../harness.mjs';
import { near } from '../math/approx.mjs';

const { a: A, b: B, omega: W, GM } = EARTH;

test('ellipsoid constants are derived from EARTH and mutually consistent', () => {
  near(E.E2, 1 - (B * B) / (A * A), 1e-15);
  near(E.E2, 0.00669437999014, 1e-13); // WGS84 published e^2
  near(E.EP2, 0.00673949674228, 1e-13); // WGS84 published e'^2
  near(E.ONE_MINUS_E2, (B / A) ** 2, 1e-15);
  near(E.E * E.E, E.E2, 1e-18);
  near((1 + E.EP2) * (1 - E.E2), 1, 1e-14);
});

test('radii of curvature and geocentric radius at known latitudes', () => {
  near(E.primeVerticalRadius(0), A, 1e-9);
  near(E.meridionalRadius(0), 6335439.327, 1e-3); // a (1 - e^2)
  near(E.primeVerticalRadius(Math.PI / 2), 6399593.626, 1e-3); // a^2 / b
  near(E.meridionalRadius(Math.PI / 2), 6399593.626, 1e-3);
  near(E.geocentricRadius(0), A, 1e-6);
  near(E.geocentricRadius(Math.PI / 2), B, 1e-6);
  near(E.geocentricRadius(-Math.PI / 2), B, 1e-6);
  near(E.geocentricRadius(45 * DEG), 6367489.544, 1e-2);
  // geocentric latitude is smaller in magnitude than geodetic, equal at 0 and the poles
  near(E.geocentricLatitude(0), 0, 0);
  near(E.geocentricLatitude(Math.PI / 2), Math.PI / 2, 1e-12);
  assert.ok(E.geocentricLatitude(45 * DEG) < 45 * DEG);
  near(E.geocentricLatitude(45 * DEG) / DEG, 44.8076, 1e-3);
});

test('sidereal day and geostationary radius follow from omega and GM', () => {
  near(E.SIDEREAL_DAY, 86164.1, 0.05); // 86164.0905 s for the IERS rate; omega here is rounded
  near(E.SIDEREAL_DAY * W, 2 * Math.PI, 1e-9);
  near(E.GEOSTATIONARY_RADIUS, 42164172.9, 1);
  near(E.circularPeriod(E.GEOSTATIONARY_RADIUS), E.SIDEREAL_DAY, 1e-6);
});

test('equatorial circular orbit speed and period (central gravity)', () => {
  near(E.circularSpeed(A), 7905.366, 1e-3); // "first cosmic velocity" at the equatorial radius
  near(E.circularPeriod(A), 5069.34, 0.01); // 2 pi sqrt(a^3 / GM)
  const leo = A + 400e3;
  near(E.circularSpeed(leo), 7668.558, 1e-3);
  near(E.circularPeriod(leo), 5553.62, 0.01);
  // Kepler: v T = 2 pi r
  near(E.circularSpeed(leo) * E.circularPeriod(leo), 2 * Math.PI * leo, 1e-3);
  // v^2 r = GM; escape = sqrt(2) circular
  near(E.circularSpeed(leo) ** 2 * leo / GM, 1, 1e-14);
  near(E.escapeSpeed(leo), Math.SQRT2 * E.circularSpeed(leo), 1e-9);
  for (const bad of [0, -1, NaN, Infinity]) {
    assert.throws(() => E.circularSpeed(bad), RangeError);
    assert.throws(() => E.circularPeriod(bad), RangeError);
    assert.throws(() => E.escapeSpeed(bad), RangeError);
  }
});

test('inertial speed of the ground: equator, Cape latitude, pole', () => {
  near(E.groundSpeedInertial(0), W * A, 1e-9);
  near(E.groundSpeedInertial(0), 465.1, 0.05);
  // independent route: omega times the distance from the spin axis of the ECEF point
  const cape = geodeticToEcef(new Float64Array(3), 28.5 * DEG, 0.3, 0);
  near(E.groundSpeedInertial(28.5 * DEG), W * Math.hypot(cape[0], cape[1]), 1e-9);
  near(E.groundSpeedInertial(28.5 * DEG), 409.05, 0.01);
  near(E.groundSpeedInertial(Math.PI / 2), 0, 1e-9);
  near(E.groundSpeedInertial(0, 1000), W * (A + 1000), 1e-9);
});
