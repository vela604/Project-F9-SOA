// Low-precision Sun and Moon ephemeris, expressed in the simulator's ECI frame.
//
// Frame (must match src/frames/frames.js)
//   ECI: origin at the Earth's centre, +Z = Earth's rotation axis, +X toward the vernal equinox
//   at the epoch, +Y completing a right-handed set. It does not rotate (no precession): the
//   Sun/Moon formulas give mean equatorial coordinates "of date", and that drift over a
//   simulation (hours to days) is far below the accuracy of the formulas.
//   The Earth rotation angle is  theta = theta0 + omega * SECONDS(tick)  (frames.js). To make
//   ECEF line up with the real sky, theta0 must be the Greenwich mean sidereal angle at tick 0:
//   createEphemeris computes it from the epoch's Julian date (use `eph.theta0` in
//   earthRotationAngle). With the default theta0 = 0 the frames are still consistent with each
//   other, only the date is not tied to the ground.
//
// Time
//   The epoch is a Julian date (UT, treated as equal to TT, ~1 min error) at tick 0; the date at
//   tick n is jd0 + SECONDS(n) / DAY. Use julianDate(...) to build it from a calendar date.
//
// Accuracy (formulas from the Astronomical Almanac's low-precision series)
//   Sun: direction better than ~0.02-0.05 deg, distance ~1e-4 AU. Moon: direction ~0.3 deg,
//   distance ~1 %. Enough for lighting, phase and rough eclipse geometry. Not for pointing.
//   Output directions are unit vectors from the Earth's centre (geocentric).

import { EPHEMERIS, SECONDS, SOLAR, EARTH } from '../config/constants.js';
import { DAY, DEG, HOUR, MINUTE, REV } from '../config/units.js';

const { jd2000, daysPerCentury, gmst, sun, moon } = EPHEMERIS;

function wrap(angle) {
  const a = angle % REV;
  return a < 0 ? a + REV : a;
}

/**
 * Julian date (UT) of a proleptic Gregorian calendar date/time.
 * Valid for years >= -4712 + 1; month 1-12, day 1-31, time of day in hours.
 */
export function julianDate(year, month, day, hour = 0, minute = 0, second = 0) {
  for (const v of [year, month, day, hour, minute, second]) {
    if (!Number.isFinite(v)) throw new RangeError('julianDate: arguments must be finite numbers');
  }
  if (month < 1 || month > 12) throw new RangeError(`julianDate: month out of range, got ${month}`);
  const a = Math.floor((14 - month) / 12);
  const y = year + 4800 - a;
  const m = month + 12 * a - 3;
  const dayNumber =
    day + Math.floor((153 * m + 2) / 5) + 365 * y + Math.floor(y / 4) - Math.floor(y / 100) + Math.floor(y / 400) - 32045;
  return dayNumber - 0.5 + (hour * HOUR + minute * MINUTE + second) / DAY;
}

/** Greenwich mean sidereal angle at Julian date `jd` [rad, 0..2 pi). */
export function greenwichSiderealAngle(jd) {
  return wrap((gmst.deg0 + gmst.degPerDay * (jd - jd2000)) * DEG);
}

/**
 * Ephemeris epoch. `jd0` is the Julian date at tick 0 (default J2000.0).
 * @returns {{jd0:number, theta0:number}} theta0 [rad] = Greenwich sidereal angle at tick 0.
 */
export function createEphemeris({ jd0 = jd2000 } = {}) {
  if (!Number.isFinite(jd0)) throw new RangeError(`createEphemeris: bad jd0 ${jd0}`);
  return Object.freeze({ jd0, theta0: greenwichSiderealAngle(jd0) });
}

/** Julian date at an integer simulation tick. */
export function julianDateAtTick(eph, tick) {
  return eph.jd0 + SECONDS(tick) / DAY;
}

// ---------------------------------------------------------------- Sun

/** Ecliptic -> ECI unit vector for ecliptic longitude `lon` and latitude `lat` [rad], obliquity eps. */
function eclipticToEci(out, lon, lat, eps) {
  const cl = Math.cos(lat);
  const x = cl * Math.cos(lon);
  const y = cl * Math.sin(lon);
  const z = Math.sin(lat);
  const ce = Math.cos(eps);
  const se = Math.sin(eps);
  out[0] = x;
  out[1] = ce * y - se * z;
  out[2] = se * y + ce * z;
  return out;
}

/** Mean obliquity of the ecliptic at day number d from J2000 [rad]. */
function obliquity(d) {
  return (sun.obliquity.deg0 + sun.obliquity.degPerDay * d) * DEG;
}

/**
 * Sun's apparent geocentric ecliptic longitude [rad, 0..2 pi) at Julian date `jd`.
 */
export function sunEclipticLongitude(jd) {
  const d = jd - jd2000;
  const L = (sun.meanLongitude.deg0 + sun.meanLongitude.degPerDay * d) * DEG;
  const g = (sun.meanAnomaly.deg0 + sun.meanAnomaly.degPerDay * d) * DEG;
  return wrap(L + (sun.longitudeTerms[0] * Math.sin(g) + sun.longitudeTerms[1] * Math.sin(2 * g)) * DEG);
}

/**
 * Sun direction (unit vector, ECI) at Julian date `jd`; returns the distance from the
 * Earth's centre [m].
 */
export function sunDirectionAtJd(out, jd) {
  const d = jd - jd2000;
  const g = (sun.meanAnomaly.deg0 + sun.meanAnomaly.degPerDay * d) * DEG;
  eclipticToEci(out, sunEclipticLongitude(jd), 0, obliquity(d));
  const c = sun.distanceAu;
  return (c[0] + c[1] * Math.cos(g) + c[2] * Math.cos(2 * g)) * SOLAR.AU;
}

/** Sun direction (unit vector, ECI) at an integer tick; returns the distance [m]. */
export function sunDirection(out, eph, tick) {
  return sunDirectionAtJd(out, julianDateAtTick(eph, tick));
}

/** Sun's angular radius seen from distance `distance` [m] [rad]. */
export function sunAngularRadius(distance) {
  return Math.asin(SOLAR.radius / distance);
}

// ---------------------------------------------------------------- Moon

function seriesSum(terms, T, useCos) {
  let sum = 0;
  for (let i = 0; i < terms.length; i += 1) {
    const arg = (terms[i].phase + terms[i].rate * T) * DEG;
    sum += terms[i].amp * (useCos ? Math.cos(arg) : Math.sin(arg));
  }
  return sum;
}

/**
 * Moon direction (unit vector, ECI) at Julian date `jd`; returns the geocentric distance [m],
 * from the horizontal parallax: distance = Earth equatorial radius / sin(parallax).
 */
export function moonDirectionAtJd(out, jd) {
  const d = jd - jd2000;
  const T = d / daysPerCentury;
  const lon = (moon.meanLongitude.deg0 + moon.meanLongitude.degPerCentury * T + seriesSum(moon.longitudeTerms, T, false)) * DEG;
  const lat = seriesSum(moon.latitudeTerms, T, false) * DEG;
  const parallax = (moon.parallax.deg0 + seriesSum(moon.parallax.terms, T, true)) * DEG;
  eclipticToEci(out, wrap(lon), lat, obliquity(d));
  return EARTH.a / Math.sin(parallax);
}

/** Moon direction (unit vector, ECI) at an integer tick; returns the distance [m]. */
export function moonDirection(out, eph, tick) {
  return moonDirectionAtJd(out, julianDateAtTick(eph, tick));
}

/** Moon's angular radius seen from distance `distance` [m] [rad]. */
export function moonAngularRadius(distance) {
  return Math.asin(moon.radius / distance);
}

/**
 * Illuminated fraction of the Moon's disc, 0 (new) .. 1 (full), from the geocentric elongation
 * between unit vectors `sunDir` and `moonDir`: (1 - cos(elongation)) / 2 (phase angle ~ 180 deg
 * - elongation; the small Sun-distance correction is neglected).
 */
export function moonIlluminatedFraction(sunDir, moonDir) {
  const cosElong = sunDir[0] * moonDir[0] + sunDir[1] * moonDir[1] + sunDir[2] * moonDir[2];
  return (1 - cosElong) / 2;
}
