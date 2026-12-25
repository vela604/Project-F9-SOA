// Sites registry: launch pads, landing zones, droneship spawn, base/tower sites and ocean areas.
//
// This module is pure: `createSitesRegistry(json)` validates parsed data (the shape of
// data/sites.json) and builds frozen site objects with ready-made site frames. Reading the file
// is the caller's job (the browser fetches it; headless code uses sites-node.js), which keeps
// this module free of `node:` imports and JSON-import syntax.
//
// Data conventions (data/sites.json, schema 1)
//   Angles in DEGREES and lengths in metres in the file; converted to radians/SI here
//   (toSI(x, DEG)). lat/lon are geodetic (WGS84), alt is height above the ellipsoid.
//   `heading` is a true bearing, clockwise from north (launch azimuth for pads).
//   Ground assets are parts: `parts` lists asset part names (no behaviour here; later steps
//   give them attach points and capabilities). `compatibleVehicles` are vehicle ids.
//
// Site object: { id, name, type, heading [rad], compatibleVehicles, parts, frame }, where frame is
// a createSiteFrame result (lat, lon, alt, ecef, enuFromEcef).
// Ocean area: { id, name, frame (centre, alt 0), radius [m] }.

import { EARTH } from '../config/constants.js';
import { DEG, toSI } from '../config/units.js';
import { createSiteFrame, geodeticToEcef } from '../frames/frames.js';

export const SITE_TYPES = Object.freeze(['launchPad', 'landingZone', 'droneship', 'base', 'tower']);
export const SITES_SCHEMA = 1;

const _p = new Float64Array(3);

/**
 * Surface distance between two ECEF points [m]: the chord is converted to an arc on a sphere of
 * the mean Earth radius. Good to about 0.3 % (ellipsoid ignored); for ocean-area membership only.
 */
export function surfaceDistance(ecefA, ecefB) {
  const c = Math.hypot(ecefA[0] - ecefB[0], ecefA[1] - ecefB[1], ecefA[2] - ecefB[2]);
  const R = EARTH.meanRadius;
  return 2 * R * Math.asin(Math.min(1, c / (2 * R)));
}

function fail(where, message) {
  throw new RangeError(`sites: ${where}: ${message}`);
}

function requireString(where, value, field) {
  if (typeof value !== 'string' || value.length === 0) fail(where, `${field} must be a non-empty string`);
  return value;
}

function requireNumber(where, value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(where, `${field} must be a finite number`);
  return value;
}

function requireStringList(where, value, field) {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || v.length === 0)) {
    fail(where, `${field} must be an array of non-empty strings`);
  }
  return Object.freeze([...value]);
}

function frameFromDegrees(where, entry) {
  const lat = requireNumber(where, entry.lat, 'lat');
  const lon = requireNumber(where, entry.lon, 'lon');
  const alt = entry.alt === undefined ? 0 : requireNumber(where, entry.alt, 'alt');
  try {
    return createSiteFrame({ lat: toSI(lat, DEG), lon: toSI(lon, DEG), alt });
  } catch (error) {
    return fail(where, error.message);
  }
}

function buildSite(entry, index) {
  const where = `sites[${index}]`;
  const id = requireString(where, entry.id, 'id');
  const type = entry.type;
  if (!SITE_TYPES.includes(type)) fail(`${where} (${id})`, `type must be one of ${SITE_TYPES.join(', ')}`);
  const name = requireString(where, entry.name ?? id, 'name');
  const heading = toSI(requireNumber(where, entry.heading ?? 0, 'heading'), DEG);
  const compatibleVehicles = requireStringList(where, entry.compatibleVehicles ?? [], 'compatibleVehicles');
  const parts = requireStringList(where, entry.parts ?? [], 'parts');
  const padStyle = entry.padStyle
    ?? (parts.includes('catchArms') || parts.includes('catchTower')
      ? 'mechazilla'
      : (parts.includes('fssTower')
        || (type === 'launchPad' && compatibleVehicles.includes('fh') && !parts.includes('catchTower'))
        ? 'heavy-strongback'
        : (type === 'launchPad' ? 'strongback' : null)));
  const inferredPadStyle = padStyle;
  const defaultContactAltM = type === 'droneship'
    ? 6.0
    : (inferredPadStyle === 'mechazilla' || padStyle === 'mechazilla')
      ? 82.0
      : type === 'launchPad'
        ? 4.5
        : type === 'landingZone'
          ? 0.5
          : 0;
  const contactAltM = entry.contactAltM === undefined
    ? defaultContactAltM
    : requireNumber(`${where} (${id})`, entry.contactAltM, 'contactAltM');
  if (contactAltM < 0) fail(`${where} (${id})`, 'contactAltM must be >= 0');
  // ZADS-5E: split the legacy render/contact altitude into the physical support height and
  // the Mechazilla catch-arm height while preserving both legacy fields.
  const defaultSupportAltM = type === 'droneship'
    ? contactAltM
    : type === 'landingZone'
      ? 0.5
      : (padStyle === 'strongback' || padStyle === 'heavy-strongback')
        ? 0
        : 0;
  const supportAltM = entry.supportAltM === undefined
    ? defaultSupportAltM
    : requireNumber(`${where} (${id})`, entry.supportAltM, 'supportAltM');
  if (supportAltM < 0) fail(`${where} (${id})`, 'supportAltM must be >= 0');
  const defaultCatchAltM = padStyle === 'mechazilla' ? contactAltM : null;
  const catchAltM = entry.catchAltM === undefined
    ? defaultCatchAltM
    : (entry.catchAltM === null ? null : requireNumber(`${where} (${id})`, entry.catchAltM, 'catchAltM'));
  if (catchAltM !== null && catchAltM < 0) fail(`${where} (${id})`, 'catchAltM must be >= 0');
  const deckLengthM = type === 'droneship'
    ? (entry.deckLengthM === undefined ? 91 : requireNumber(`${where} (${id})`, entry.deckLengthM, 'deckLengthM'))
    : null;
  const deckWidthM = type === 'droneship'
    ? (entry.deckWidthM === undefined ? 52 : requireNumber(`${where} (${id})`, entry.deckWidthM, 'deckWidthM'))
    : null;
  if (deckLengthM !== null && !(deckLengthM > 0)) fail(`${where} (${id})`, 'deckLengthM must be > 0');
  if (deckWidthM !== null && !(deckWidthM > 0)) fail(`${where} (${id})`, 'deckWidthM must be > 0');
  const frame = frameFromDegrees(`${where} (${id})`, entry);
  return Object.freeze({
    id,
    name,
    type,
    heading,
    compatibleVehicles,
    parts,
    frame,
    padStyle,
    positionMode: entry.positionMode ?? (type === 'droneship' ? 'dynamic' : 'fixed'),
    oceanAreaId: typeof entry.oceanAreaId === 'string' && entry.oceanAreaId.length > 0 ? entry.oceanAreaId : null,
    contactAltM,
    contactElevationM: frame.alt + contactAltM,
    supportAltM,
    catchAltM,
    deckLengthM,
    deckWidthM,
    custom: Boolean(entry.custom),
  });
}

function buildOcean(entry, index) {
  const where = `oceanAreas[${index}]`;
  const id = requireString(where, entry.id, 'id');
  const radius = requireNumber(where, entry.radius, 'radius');
  if (!(radius > 0)) fail(`${where} (${id})`, 'radius must be > 0');
  return Object.freeze({
    id,
    name: requireString(where, entry.name ?? id, 'name'),
    radius,
    frame: frameFromDegrees(`${where} (${id})`, { lat: entry.lat, lon: entry.lon, alt: 0 }),
  });
}

/** True when the geodetic point (lat, lon) [rad] lies within the ocean area's radius. */
export function oceanAreaContains(area, lat, lon) {
  geodeticToEcef(_p, lat, lon, 0);
  return surfaceDistance(area.frame.ecef, _p) <= area.radius;
}

/**
 * Validate parsed sites data and build the registry.
 * Throws RangeError with the offending entry on any problem: wrong schema, duplicate ids,
 * unknown type, bad numbers, or a droneship spawned outside every ocean area.
 * @param {object} data Parsed data/sites.json.
 */
export function createSitesRegistry(data) {
  if (!data || data.schema !== SITES_SCHEMA) fail('data', `schema must be ${SITES_SCHEMA}`);
  if (!Array.isArray(data.sites)) fail('data', 'sites must be an array');
  const oceanData = data.oceanAreas ?? [];
  if (!Array.isArray(oceanData)) fail('data', 'oceanAreas must be an array');

  const sites = data.sites.map(buildSite);
  const oceanAreas = oceanData.map(buildOcean);

  const ids = new Set();
  for (const entry of [...sites, ...oceanAreas]) {
    if (ids.has(entry.id)) fail(entry.id, 'duplicate id');
    ids.add(entry.id);
  }
  for (const site of sites) {
    if (site.type !== 'droneship') continue;
    const { lat, lon } = site.frame;
    if (!oceanAreas.some((area) => oceanAreaContains(area, lat, lon))) {
      fail(site.id, 'droneship must lie inside an ocean area');
    }
  }

  const siteById = new Map(sites.map((s) => [s.id, s]));
  const oceanById = new Map(oceanAreas.map((a) => [a.id, a]));

  return Object.freeze({
    sites: Object.freeze(sites),
    oceanAreas: Object.freeze(oceanAreas),
    /** Site by id; throws if unknown. */
    get(id) {
      const site = siteById.get(id);
      if (!site) fail(String(id), 'unknown site id');
      return site;
    },
    has(id) {
      return siteById.has(id);
    },
    /** Ocean area by id; throws if unknown. */
    getOcean(id) {
      const area = oceanById.get(id);
      if (!area) fail(String(id), 'unknown ocean area id');
      return area;
    },
    /** All sites of one type, in file order. */
    byType(type) {
      if (!SITE_TYPES.includes(type)) fail(String(type), 'unknown site type');
      return sites.filter((s) => s.type === type);
    },
    /** Sites that list `vehicleId` as compatible, optionally of one type. */
    forVehicle(vehicleId, type) {
      return sites.filter((s) => s.compatibleVehicles.includes(vehicleId) && (type === undefined || s.type === type));
    },
    /** First ocean area containing geodetic (lat, lon) [rad], or null. */
    oceanAreaAt(lat, lon) {
      return oceanAreas.find((area) => oceanAreaContains(area, lat, lon)) ?? null;
    },
  });
}
