// Earth model: WGS84 geometry plus properties derived from the EARTH constants
// (src/config/constants.js is the single source; nothing physical is typed here).
//
// The reference-ellipsoid geometry itself lives in src/frames/ellipsoid.js because the
// frames layer (geodetic conversion) needs it and frames may not import world. It is
// re-exported here so callers can treat this module as "the Earth".
//
// Conventions: SI units, radians. "Radius" = distance from the Earth's centre.

import { EARTH } from '../config/constants.js';
import { REV } from '../config/units.js';
import { primeVerticalRadius } from '../frames/ellipsoid.js';

export {
  E,
  E2,
  EP2,
  ONE_MINUS_E2,
  geocentricLatitude,
  geocentricRadius,
  meridionalRadius,
  primeVerticalRadius,
} from '../frames/ellipsoid.js';

const { GM, omega } = EARTH;

/** Rotation period relative to inertial space, 2 pi / omega [s] (the sidereal day). */
export const SIDEREAL_DAY = REV / omega;

/** Radius of the geostationary orbit, (GM / omega^2)^(1/3) [m] (central-gravity value). */
export const GEOSTATIONARY_RADIUS = Math.cbrt(GM / (omega * omega));

function checkRadius(r, who) {
  if (!Number.isFinite(r) || r <= 0) throw new RangeError(`${who}: radius must be > 0, got ${r}`);
}

/** Circular-orbit speed sqrt(GM / r) under central gravity [m/s]. */
export function circularSpeed(r) {
  checkRadius(r, 'circularSpeed');
  return Math.sqrt(GM / r);
}

/** Keplerian period of a circular orbit, 2 pi sqrt(r^3 / GM) [s]. */
export function circularPeriod(r) {
  checkRadius(r, 'circularPeriod');
  return REV * Math.sqrt((r * r * r) / GM);
}

/** Escape speed sqrt(2 GM / r) under central gravity [m/s]. */
export function escapeSpeed(r) {
  checkRadius(r, 'escapeSpeed');
  return Math.sqrt((2 * GM) / r);
}

/**
 * Inertial speed of a ground-fixed point at geodetic latitude `lat` and altitude `alt`:
 * omega * p, where p is the distance from the rotation axis [m/s].
 */
export function groundSpeedInertial(lat, alt = 0) {
  return omega * (primeVerticalRadius(lat) + alt) * Math.cos(lat);
}
