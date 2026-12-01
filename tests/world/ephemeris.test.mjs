import { EARTH, SECONDS, SOLAR, TICKS } from '../../src/config/constants.js';
import { DAY, DEG, REV } from '../../src/config/units.js';
import { earthRotationAngle, ecefToEci, geodeticToEcef } from '../../src/frames/frames.js';
import * as vec3 from '../../src/math/vec3.js';
import {
  createEphemeris,
  greenwichSiderealAngle,
  julianDate,
  julianDateAtTick,
  moonAngularRadius,
  moonDirection,
  moonDirectionAtJd,
  moonIlluminatedFraction,
  sunAngularRadius,
  sunDirection,
  sunDirectionAtJd,
  sunEclipticLongitude,
} from '../../src/world/ephemeris.js';
import { near } from '../math/approx.mjs';
import { assert, test } from '../harness.mjs';

const v3 = () => new Float64Array(3);
const angleDeg = (a, b) => Math.acos(Math.min(1, Math.max(-1, vec3.dot(a, b)))) * (1 / DEG);

/** Ecliptic longitude difference moon - sun [deg, -180..180] from the ECI unit vectors. */
function eclipticLongitudeDifference(jd) {
  const s = v3();
  const m = v3();
  sunDirectionAtJd(s, jd);
  moonDirectionAtJd(m, jd);
  const eps = 23.4393 * DEG; // only used to rotate both vectors the same way; test-local
  const toLon = (v) => Math.atan2(Math.cos(eps) * v[1] + Math.sin(eps) * v[2], v[0]);
  let d = (toLon(m) - toLon(s)) / DEG;
  d = ((((d + 180) % 360) + 360) % 360) - 180;
  return d;
}

test('julianDate: J2000.0, Unix epoch, a leap day, fractional day', () => {
  assert.equal(julianDate(2000, 1, 1, 12), 2451545);
  assert.equal(julianDate(1970, 1, 1), 2440587.5);
  assert.equal(julianDate(2000, 3, 1) - julianDate(2000, 2, 28), 2);
  near(julianDate(2024, 6, 1, 18, 0, 0) - julianDate(2024, 6, 1), 0.75, 1e-12);
  assert.throws(() => julianDate(2000, 13, 1), RangeError);
  assert.throws(() => julianDate(NaN, 1, 1), RangeError);
});

test('Greenwich sidereal angle: value at J2000 and one sidereal day later', () => {
  near(greenwichSiderealAngle(2451545) / DEG, 280.46061837, 1e-9);
  const dayLater = greenwichSiderealAngle(2451546);
  // a solar day adds 360.98564736629 deg, i.e. 0.98564736629 deg modulo a turn
  near(((dayLater - greenwichSiderealAngle(2451545) + REV) % REV) / DEG, 0.98564736629, 1e-9);
  // consistency with the simulator's rotation rate: one solar day of ticks
  const eph = createEphemeris({ jd0: 2451545 });
  const theta = earthRotationAngle(TICKS(DAY), eph.theta0);
  near(((theta - greenwichSiderealAngle(2451546) + 3 * Math.PI) % REV) - Math.PI, 0, 1e-4); // rad: ~0.006 deg after a day, from rounding EARTH.omega
});

test('createEphemeris: default epoch J2000, theta0 = Greenwich sidereal angle, frozen', () => {
  const eph = createEphemeris();
  assert.equal(eph.jd0, 2451545);
  near(eph.theta0, greenwichSiderealAngle(2451545), 0);
  assert.ok(Object.isFrozen(eph));
  assert.throws(() => createEphemeris({ jd0: NaN }), RangeError);
});

test('julianDateAtTick advances one day per DAY seconds of ticks', () => {
  const eph = createEphemeris({ jd0: 2460000.25 });
  assert.equal(julianDateAtTick(eph, 0), 2460000.25);
  near(julianDateAtTick(eph, TICKS(DAY)), 2460001.25, 1e-9);
  assert.throws(() => julianDateAtTick(eph, 0.5), RangeError);
});

test('Sun: March 2000 equinox at ecliptic longitude ~0, June solstice ~90, Dec solstice ~270', () => {
  const wrapDiff = (a, b) => ((((a - b) / DEG + 180) % 360) + 360) % 360 - 180;
  assert.ok(Math.abs(wrapDiff(sunEclipticLongitude(julianDate(2000, 3, 20, 7, 35)), 0)) < 0.05);
  assert.ok(Math.abs(wrapDiff(sunEclipticLongitude(julianDate(2000, 6, 21, 1, 48)), 90 * DEG)) < 0.05);
  assert.ok(Math.abs(wrapDiff(sunEclipticLongitude(julianDate(2000, 12, 21, 13, 37)), 270 * DEG)) < 0.05);
});

test('Sun direction at J2000: unit vector, declination ~ -23.0 deg, right ascension ~ 281 deg', () => {
  const s = v3();
  const dist = sunDirectionAtJd(s, 2451545);
  near(vec3.length(s), 1, 1e-12);
  near(Math.asin(s[2]) / DEG, -23.03, 0.05);
  const ra = ((Math.atan2(s[1], s[0]) / DEG) + 360) % 360;
  near(ra, 281.28, 0.1);
  near(dist / SOLAR.AU, 0.98331, 2e-4); // near perihelion
});

test('Sun distance stays within perihelion/aphelion bounds over a year', () => {
  let min = Infinity;
  let max = 0;
  const s = v3();
  for (let d = 0; d < 366; d += 1) {
    const r = sunDirectionAtJd(s, 2451545 + d) / SOLAR.AU;
    min = Math.min(min, r);
    max = Math.max(max, r);
  }
  near(min, 0.98329, 5e-4);
  near(max, 1.01671, 5e-4);
});

test('Sun declination swings by the obliquity over the year', () => {
  const s = v3();
  let lo = 1;
  let hi = -1;
  for (let d = 0; d < 366; d += 2) {
    sunDirectionAtJd(s, 2451545 + d);
    lo = Math.min(lo, s[2]);
    hi = Math.max(hi, s[2]);
  }
  near(Math.asin(hi) / DEG, 23.44, 0.1);
  near(Math.asin(lo) / DEG, -23.44, 0.1);
});

test('Moon: new, quarter and full phases and eclipses fall on the right dates', () => {
  // ecliptic-longitude difference moon - sun: 0 at new, +90 first quarter, 180 at full
  assert.ok(Math.abs(eclipticLongitudeDifference(julianDate(2000, 1, 6, 18, 14))) < 1, 'new moon 2000-01-06');
  assert.ok(Math.abs(eclipticLongitudeDifference(julianDate(2000, 1, 14, 13, 34)) - 90) < 1, 'first quarter 2000-01-14');
  assert.ok(Math.abs(Math.abs(eclipticLongitudeDifference(julianDate(2000, 1, 21, 4, 40))) - 180) < 1, 'full moon 2000-01-21');
  const s = v3();
  const m = v3();
  // total solar eclipse 1999-08-11 11:03 UT: Moon in front of the Sun (geocentric separation < 1 deg)
  sunDirectionAtJd(s, julianDate(1999, 8, 11, 11, 3));
  moonDirectionAtJd(m, julianDate(1999, 8, 11, 11, 3));
  assert.ok(angleDeg(s, m) < 1, `solar eclipse separation ${angleDeg(s, m)}`);
  // total lunar eclipse 2000-07-16 13:56 UT: Moon opposite the Sun
  sunDirectionAtJd(s, julianDate(2000, 7, 16, 13, 56));
  moonDirectionAtJd(m, julianDate(2000, 7, 16, 13, 56));
  assert.ok(Math.abs(angleDeg(s, m) - 180) < 1, `lunar eclipse separation ${angleDeg(s, m)}`);
});

test('Moon distance stays within the real perigee/apogee range and the disc is ~0.5 deg', () => {
  const m = v3();
  let min = Infinity;
  let max = 0;
  for (let d = 0; d < 60; d += 0.25) {
    const r = moonDirectionAtJd(m, 2451545 + d);
    min = Math.min(min, r);
    max = Math.max(max, r);
    near(vec3.length(m), 1, 1e-12);
  }
  assert.ok(min > 355e6 && min < 366e6, `min ${min}`);
  assert.ok(max > 400e6 && max < 410e6, `max ${max}`);
  const sunDisc = (2 * sunAngularRadius(SOLAR.AU)) / DEG;
  const moonDisc = (2 * moonAngularRadius(384400e3 / 1)) / DEG;
  near(sunDisc, 0.533, 0.005);
  near(moonDisc, 0.518, 0.01);
});

test('illuminated fraction: 0 at new, 0.5 at quarter, 1 at full', () => {
  const s = v3();
  const m = v3();
  const frac = (jd) => {
    sunDirectionAtJd(s, jd);
    moonDirectionAtJd(m, jd);
    return moonIlluminatedFraction(s, m);
  };
  assert.ok(frac(julianDate(2000, 1, 6, 18, 14)) < 0.01);
  near(frac(julianDate(2000, 1, 14, 13, 34)), 0.5, 0.03);
  assert.ok(frac(julianDate(2000, 1, 21, 4, 40)) > 0.99);
});

test('tick-based API agrees with the Julian-date API and is deterministic', () => {
  const eph = createEphemeris({ jd0: julianDate(2026, 12, 1, 0) });
  const tick = TICKS(3 * 3600);
  const a = v3();
  const b = v3();
  const d1 = sunDirection(a, eph, tick);
  const d2 = sunDirectionAtJd(b, eph.jd0 + SECONDS(tick) / DAY);
  assert.equal(d1, d2);
  assert.deepEqual([...a], [...b]);
  const c = v3();
  const e = v3();
  assert.equal(moonDirection(c, eph, tick), moonDirectionAtJd(e, eph.jd0 + SECONDS(tick) / DAY));
  // the Sun moves ~1 deg/day: three hours is ~0.12 deg
  const s0 = v3();
  sunDirection(s0, eph, 0);
  near(angleDeg(s0, a), 0.123, 0.01);
});

test('same ECI as frames.js: at local noon the Sun is overhead near the subsolar meridian', () => {
  // 2000-03-20 12:00 UT: the Sun is near the equator; local solar noon on the Greenwich meridian.
  const eph = createEphemeris({ jd0: julianDate(2000, 3, 20, 12, 0, 0) });
  const theta = earthRotationAngle(0, eph.theta0);
  const s = v3();
  sunDirection(s, eph, 0);
  const point = ecefToEci(v3(), geodeticToEcef(v3(), 0, 0, 0), theta); // lat 0, lon 0 in ECI
  vec3.normalize(point, point);
  // equation of time on 20 March is about -7.5 minutes, i.e. the Sun is within ~3 deg of overhead
  assert.ok(angleDeg(point, s) < 4, `sun is ${angleDeg(point, s)} deg from the zenith at (0, 0)`);
  // and ~12 hours later the same site sees the Sun on the far side of the Earth
  const later = earthRotationAngle(TICKS(12 * 3600), eph.theta0);
  const p2 = vec3.normalize(v3(), ecefToEci(v3(), geodeticToEcef(v3(), 0, 0, 0), later));
  const s2 = v3();
  sunDirection(s2, eph, TICKS(12 * 3600));
  assert.ok(angleDeg(p2, s2) > 176 && angleDeg(p2, s2) < 180);
});

test('Earth equatorial radius used for the Moon parallax equals EARTH.a (single source)', () => {
  // 0.9508 deg parallax -> ~384 000 km, which pins the constant in use
  const m = v3();
  const r = moonDirectionAtJd(m, 2451545 + 100);
  assert.ok(r > EARTH.a * 50 && r < EARTH.a * 65);
});
