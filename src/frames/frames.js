// Coordinate frames and the conversions between them (Plan D05: physics runs in ECI; ECEF and
// local frames are conversion layers only).
//
// ---------------------------------------------------------------------------------------
// CONVENTIONS (the single written definition; tests pin every statement)
// ---------------------------------------------------------------------------------------
// ECI   Earth-centred inertial. Origin at the Earth's centre. +Z is the Earth's rotation
//       axis (north). +X lies in the equatorial plane. +Y completes a right-handed set.
//       The axes do not rotate. There is no precession, nutation or polar motion: the
//       simulator's ECI is a spin-axis-aligned inertial frame, not J2000.
// ECEF  Earth-centred, Earth-fixed (WGS84). Same origin, same +Z. +X points at geodetic
//       (lat 0, lon 0), +Y at (lat 0, lon +90 deg east). It rotates with the Earth.
// Phase ECEF is ECI rotated about +Z by the Earth rotation angle theta [rad]:
//           r_eci = Rz(+theta) r_ecef            theta = theta0 + omega * SECONDS(tick)
//       theta0 defaults to 0, so at tick 0 ECI and ECEF coincide (ECI +X = Greenwich
//       meridian at tick 0). theta0 is an explicit argument so S04's ephemeris / a scenario
//       epoch can set a real phase without changing any transform here.
//       omega = EARTH.omega, a positive rate about +Z (Earth turns west -> east).
// Velocity  Always stated per frame. v_eci is the inertial velocity. v_ecef is the velocity
//       seen by an observer rotating with the Earth (d r_ecef / dt):
//           v_eci  = Rz(theta) (v_ecef + w x r_ecef)        w = (0, 0, omega)
//           v_ecef = Rz(theta)^T (v_eci - w x r_eci)
//       (equivalently Rz^T v_eci - w x r_ecef, since Rz about Z leaves w unchanged).
//       A point fixed to the ground has v_ecef = 0 and v_eci = w x r_eci.
// Geodetic  [lat, lon, alt] in a Float64Array(3). lat: geodetic latitude, north positive,
//       [-pi/2, pi/2]. lon: east positive, (-pi, pi]. alt: height above the WGS84 ellipsoid
//       along the ellipsoid normal (NOT mean sea level, NOT geocentric radius). Radians, metres.
//       At the poles longitude is undefined and is returned as 0.
// ENU   Local East-North-Up at a geodetic point. Axes in order: E, N, U (right-handed,
//       E x N = U). U is the ellipsoid normal (geodetic), N points to the north pole's
//       direction along the local meridian tangent, E = N x U. The matrix `enuFromEcef` has
//       E, N, U as its ROWS, so  v_enu = enuFromEcef v_ecef  (matches mat3: columns vectors).
//       At the poles the basis is defined by the longitude supplied (see ecefToGeodetic).
// Site  A fixed point on the ground with a precomputed ENU basis (createSiteFrame).
//
// All functions are allocation-free, write into `out` (first argument) and return it.
// `out` may alias any input unless stated otherwise.

import { EARTH, SECONDS } from '../config/constants.js';
import { REV } from '../config/units.js';
import * as mat3 from '../math/mat3.js';
import { E2, ONE_MINUS_E2 } from './ellipsoid.js';

const { a: WGS84_A, b: WGS84_B, omega: OMEGA } = EARTH;

const HALF_PI = Math.PI / 2;

// Module scratch (no allocation per call). Never returned to callers.
const _t = new Float64Array(3);
const _s = new Float64Array(3);
const _v = new Float64Array(3);

// ---------------------------------------------------------------- Earth rotation angle

/**
 * Earth rotation angle at an integer simulation tick, wrapped to [0, 2 pi) [rad].
 *   theta = (theta0 + omega * SECONDS(tick)) mod 2 pi
 * @param {number} tick Non-negative or negative safe integer tick (SECONDS validates).
 * @param {number} [theta0=0] Phase at tick 0 [rad].
 */
export function earthRotationAngle(tick, theta0 = 0) {
  if (!Number.isFinite(theta0)) throw new RangeError(`earthRotationAngle: bad theta0 ${theta0}`);
  const wrapped = (theta0 + OMEGA * SECONDS(tick)) % REV;
  return wrapped < 0 ? wrapped + REV : wrapped;
}

/** Earth angular velocity vector [rad/s]; identical in ECI and ECEF. Writes (0, 0, omega). */
export function earthAngularVelocity(out) {
  out[0] = 0;
  out[1] = 0;
  out[2] = OMEGA;
  return out;
}

/** 3x3 matrix R with r_eci = R r_ecef (rotation about +Z by theta). */
export function ecefToEciMatrix(out, theta) {
  return mat3.rotationZ(out, theta);
}

// ---------------------------------------------------------------- ECI <-> ECEF

/** Position ECI -> ECEF at Earth rotation angle `theta`. */
export function eciToEcef(out, rEci, theta) {
  const c = Math.cos(theta), s = Math.sin(theta);
  const x = rEci[0], y = rEci[1], z = rEci[2];
  out[0] = c * x + s * y;
  out[1] = -s * x + c * y;
  out[2] = z;
  return out;
}

/** Position ECEF -> ECI at Earth rotation angle `theta`. */
export function ecefToEci(out, rEcef, theta) {
  const c = Math.cos(theta), s = Math.sin(theta);
  const x = rEcef[0], y = rEcef[1], z = rEcef[2];
  out[0] = c * x - s * y;
  out[1] = s * x + c * y;
  out[2] = z;
  return out;
}

/**
 * Velocity ECI -> ECEF: v_ecef = Rz(theta)^T (v_eci - w x r_eci).  w x r = (-w y, w x, 0).
 * `out` may alias vEci or rEci.
 */
export function eciToEcefVelocity(out, vEci, rEci, theta) {
  const c = Math.cos(theta), s = Math.sin(theta);
  const ux = vEci[0] + OMEGA * rEci[1];
  const uy = vEci[1] - OMEGA * rEci[0];
  const uz = vEci[2];
  out[0] = c * ux + s * uy;
  out[1] = -s * ux + c * uy;
  out[2] = uz;
  return out;
}

/**
 * Velocity ECEF -> ECI: v_eci = Rz(theta) (v_ecef + w x r_ecef).
 * `out` may alias vEcef or rEcef.
 */
export function ecefToEciVelocity(out, vEcef, rEcef, theta) {
  const c = Math.cos(theta), s = Math.sin(theta);
  const ux = vEcef[0] - OMEGA * rEcef[1];
  const uy = vEcef[1] + OMEGA * rEcef[0];
  const uz = vEcef[2];
  out[0] = c * ux - s * uy;
  out[1] = s * ux + c * uy;
  out[2] = uz;
  return out;
}

/** Rotate a free vector (direction, force, acceleration) ECI -> ECEF. No w x r term. */
export function eciToEcefVector(out, vEci, theta) {
  return eciToEcef(out, vEci, theta);
}

/** Rotate a free vector ECEF -> ECI. */
export function ecefToEciVector(out, vEcef, theta) {
  return ecefToEci(out, vEcef, theta);
}

// ---------------------------------------------------------------- Geodetic <-> ECEF

/**
 * Geodetic -> ECEF [m]. Arguments are scalars so the call allocates nothing.
 * @param {Float64Array} out ECEF position.
 * @param {number} lat Geodetic latitude [rad].
 * @param {number} lon Longitude, east positive [rad].
 * @param {number} alt Height above the ellipsoid [m].
 */
export function geodeticToEcef(out, lat, lon, alt) {
  const sl = Math.sin(lat), cl = Math.cos(lat);
  const n = WGS84_A / Math.sqrt(1 - E2 * sl * sl);
  out[0] = (n + alt) * cl * Math.cos(lon);
  out[1] = (n + alt) * cl * Math.sin(lon);
  out[2] = (n * ONE_MINUS_E2 + alt) * sl;
  return out;
}

const LAT_TOLERANCE = 1e-15; // [rad]; ~6e-9 m, far below the 1 mm requirement
const LAT_MAX_ITERATIONS = 40;
// Below this distance from the centre (a small fraction of b) the normal is not unique.
const MIN_RADIUS = WGS84_B * 1e-3;

/**
 * ECEF -> geodetic [lat, lon, alt] (radians, radians, metres) written into `out`.
 *
 * Method: fixed-point iteration on latitude, lat <- atan2(z + e^2 N(lat) sin lat, p), p =
 * hypot(x, y), started from the geocentric-based guess. The contraction factor is about e^2
 * (0.0067) for any point not very close to the centre, so convergence to 1e-15 rad takes
 * under ten iterations. Altitude uses
 *   alt = p cos(lat) + z sin(lat) - a sqrt(1 - e^2 sin^2 lat)
 * which has no 1/cos(lat) singularity, so it is valid from the equator to the poles.
 * Poles (p == 0): lat = +-pi/2, lon = 0, alt = |z| - b.
 * Throws RangeError for non-finite input or points within MIN_RADIUS of the Earth's centre.
 */
export function ecefToGeodetic(out, rEcef) {
  const x = rEcef[0], y = rEcef[1], z = rEcef[2];
  if (!Number.isFinite(x + y + z)) {
    throw new RangeError(`ecefToGeodetic: non-finite position [${x}, ${y}, ${z}]`);
  }
  const p = Math.hypot(x, y);
  if (Math.hypot(p, z) < MIN_RADIUS) {
    throw new RangeError('ecefToGeodetic: position too close to the Earth centre');
  }
  if (p === 0) {
    out[0] = z >= 0 ? HALF_PI : -HALF_PI;
    out[1] = 0;
    out[2] = Math.abs(z) - WGS84_B;
    return out;
  }
  let lat = Math.atan2(z, p * ONE_MINUS_E2);
  for (let i = 0; i < LAT_MAX_ITERATIONS; i += 1) {
    const sl = Math.sin(lat);
    const n = WGS84_A / Math.sqrt(1 - E2 * sl * sl);
    const next = Math.atan2(z + E2 * n * sl, p);
    const done = Math.abs(next - lat) <= LAT_TOLERANCE;
    lat = next;
    if (done) break;
  }
  const sl = Math.sin(lat), cl = Math.cos(lat);
  out[0] = lat;
  out[1] = Math.atan2(y, x);
  out[2] = p * cl + z * sl - WGS84_A * Math.sqrt(1 - E2 * sl * sl);
  return out;
}

// ---------------------------------------------------------------- ENU basis

/**
 * ENU basis at (lat, lon): out = enuFromEcef, ROWS are East, North, Up expressed in ECEF.
 *   E = (-sin lon,            cos lon,           0      )
 *   N = (-sin lat cos lon,   -sin lat sin lon,   cos lat)
 *   U = ( cos lat cos lon,    cos lat sin lon,   sin lat)
 * Proper rotation (det +1). Well defined at the poles for any given lon.
 */
export function enuFromEcefMatrix(out, lat, lon) {
  const sl = Math.sin(lat), cl = Math.cos(lat);
  const so = Math.sin(lon), co = Math.cos(lon);
  return mat3.set(out, -so, co, 0, -sl * co, -sl * so, cl, cl * co, cl * so, sl);
}

// ---------------------------------------------------------------- Site frames

/**
 * @typedef {object} SiteFrame
 * @property {number} lat Geodetic latitude [rad].
 * @property {number} lon Longitude, east positive, in (-pi, pi] [rad].
 * @property {number} alt Height above the ellipsoid [m].
 * @property {Float64Array} ecef Site position in ECEF [m].
 * @property {Float64Array} enuFromEcef Row-major 3x3, rows E, N, U (do not mutate).
 */

/**
 * Build an immutable-by-convention site frame. Inputs are SI: radians and metres. Convert
 * degrees at the edge with toSI(value, DEG).
 * @returns {SiteFrame}
 */
export function createSiteFrame({ lat, lon, alt = 0 }) {
  if (!Number.isFinite(lat) || Math.abs(lat) > HALF_PI) {
    throw new RangeError(`createSiteFrame: lat must be in [-pi/2, pi/2] rad, got ${lat}`);
  }
  if (!Number.isFinite(lon)) throw new RangeError(`createSiteFrame: bad lon ${lon}`);
  if (!Number.isFinite(alt) || alt <= -WGS84_B * 0.5) {
    throw new RangeError(`createSiteFrame: bad alt ${alt}`);
  }
  const wrappedLon = Math.atan2(Math.sin(lon), Math.cos(lon));
  const site = {
    lat,
    lon: wrappedLon,
    alt,
    ecef: geodeticToEcef(new Float64Array(3), lat, wrappedLon, alt),
    enuFromEcef: enuFromEcefMatrix(mat3.create(), lat, wrappedLon),
  };
  return Object.freeze(site);
}

/** ECEF position -> site-local ENU position [m]. */
export function ecefToSite(out, site, rEcef) {
  _t[0] = rEcef[0] - site.ecef[0];
  _t[1] = rEcef[1] - site.ecef[1];
  _t[2] = rEcef[2] - site.ecef[2];
  return mat3.mulVec(out, site.enuFromEcef, _t);
}

/** Site-local ENU position -> ECEF position [m]. */
export function siteToEcef(out, site, enu) {
  mat3.mulVecTranspose(_t, site.enuFromEcef, enu);
  out[0] = _t[0] + site.ecef[0];
  out[1] = _t[1] + site.ecef[1];
  out[2] = _t[2] + site.ecef[2];
  return out;
}

/** Free vector ECEF -> site ENU (rotation only). */
export function ecefToSiteVector(out, site, vEcef) {
  return mat3.mulVec(out, site.enuFromEcef, vEcef);
}

/** Free vector site ENU -> ECEF (rotation only). */
export function siteToEcefVector(out, site, vEnu) {
  return mat3.mulVecTranspose(out, site.enuFromEcef, vEnu);
}

/** Site position in ECI at Earth rotation angle `theta` [m]. */
export function siteEciPosition(out, site, theta) {
  return ecefToEci(out, site.ecef, theta);
}

/** Inertial velocity of the (ground-fixed) site in ECI: w x r_eci [m/s]. */
export function siteEciVelocity(out, site, theta) {
  const x = site.ecef[0], y = site.ecef[1];
  const c = Math.cos(theta), s = Math.sin(theta);
  const rx = c * x - s * y;
  const ry = s * x + c * y;
  out[0] = -OMEGA * ry;
  out[1] = OMEGA * rx;
  out[2] = 0;
  return out;
}

/** ECI position -> site-local ENU position [m]. */
export function eciToSite(out, site, rEci, theta) {
  return ecefToSite(out, site, eciToEcef(_s, rEci, theta));
}

/** Site-local ENU position -> ECI position [m]. */
export function siteToEci(out, site, enu, theta) {
  return ecefToEci(out, siteToEcef(_s, site, enu), theta);
}

/** Inertial velocity ECI -> site-local ENU velocity relative to the rotating ground [m/s]. */
export function eciToSiteVelocity(out, site, vEci, rEci, theta) {
  eciToEcefVelocity(_v, vEci, rEci, theta);
  return ecefToSiteVector(out, site, _v);
}

/** Site-local ENU ground-relative velocity -> inertial ECI velocity [m/s]. */
export function siteToEciVelocity(out, site, vEnu, enu, theta) {
  siteToEcef(_s, site, enu);
  siteToEcefVector(_v, site, vEnu);
  return ecefToEciVelocity(out, _v, _s, theta);
}

/** Free vector ECI -> site ENU at `theta` (rotation only). */
export function eciToSiteVector(out, site, vEci, theta) {
  return ecefToSiteVector(out, site, eciToEcef(_v, vEci, theta));
}

/** Free vector site ENU -> ECI at `theta` (rotation only). */
export function siteToEciVector(out, site, vEnu, theta) {
  return ecefToEci(out, siteToEcefVector(_v, site, vEnu), theta);
}
