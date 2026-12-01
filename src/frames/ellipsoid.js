// WGS84 reference ellipsoid: derived geometry only. Every primary value comes from EARTH in
// src/config/constants.js; nothing physical is typed here (Plan §4.2).
//
// Lives in the frames layer, not world/, because geodetic <-> ECEF conversion (frames) needs
// it and frames may not import world (math -> frames -> world). world/earth.js re-exports it.
//
// Conventions: angles in radians, lengths in metres, geodetic latitude (angle between the
// ellipsoid normal and the equatorial plane), altitude above the ellipsoid along the normal.

import { EARTH } from '../config/constants.js';

const { a, b, f } = EARTH;

/** First eccentricity squared, e^2 = f (2 - f) [-]. */
export const E2 = f * (2 - f);

/** First eccentricity [-]. */
export const E = Math.sqrt(E2);

/** Second eccentricity squared, e'^2 = (a^2 - b^2) / b^2 [-]. */
export const EP2 = (a * a - b * b) / (b * b);

/** 1 - e^2 = (b/a)^2 [-]. */
export const ONE_MINUS_E2 = 1 - E2;

/** Prime-vertical radius of curvature N(lat) = a / sqrt(1 - e^2 sin^2 lat) [m]. */
export function primeVerticalRadius(lat) {
  const s = Math.sin(lat);
  return a / Math.sqrt(1 - E2 * s * s);
}

/** Meridional radius of curvature M(lat) = a (1 - e^2) / (1 - e^2 sin^2 lat)^(3/2) [m]. */
export function meridionalRadius(lat) {
  const s = Math.sin(lat);
  const w2 = 1 - E2 * s * s;
  return (a * ONE_MINUS_E2) / (w2 * Math.sqrt(w2));
}

/** Distance from the Earth's centre to the ellipsoid surface at geodetic latitude `lat` [m]. */
export function geocentricRadius(lat) {
  const c = Math.cos(lat);
  const s = Math.sin(lat);
  const ac = a * c;
  const bs = b * s;
  const num = (a * ac) ** 2 + (b * bs) ** 2;
  const den = ac * ac + bs * bs;
  return Math.sqrt(num / den);
}

/** Geocentric latitude for a geodetic latitude on the surface: atan((1 - e^2) tan lat) [rad]. */
export function geocentricLatitude(lat) {
  return Math.atan2(ONE_MINUS_E2 * Math.sin(lat), Math.cos(lat));
}
