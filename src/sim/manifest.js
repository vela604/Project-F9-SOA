/**
 * ZADS-5D (B0/D2): frozen, hashed run manifest.
 *
 * A run manifest records every input that defines a deterministic run: vehicle and scenario
 * identity, epoch/time setup, integrator rate, wind model, hardware specs, site summary,
 * vehicle data hash and any declared dispersions, faults or assumptions. The manifest body is
 * deep-frozen and carries a canonical 64-bit FNV-1a digest (`hash`), so a saved run can be
 * verified and compared without trusting object identity or key insertion order.
 */

import { DT, SIM_HZ } from '../config/constants.js';
import { resolveHardwareSpecs } from '../config/hardware-specs.js';

export const MANIFEST_SCHEMA_VERSION = 1;

const FNV_PRIME = 0x01000193;
const LANE_OFFSETS = Object.freeze([0x811c9dc5, 0x9747b28c]);
const _f64 = new Float64Array(1);
const _u32 = new Uint32Array(_f64.buffer);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function mix(lanes, word) {
  for (let i = 0; i < lanes.length; i += 1) lanes[i] = Math.imul(lanes[i] ^ (word + i), FNV_PRIME) >>> 0;
}

function mixNumber(lanes, value) {
  _f64[0] = value === 0 ? 0 : value;
  mix(lanes, _u32[0]);
  mix(lanes, _u32[1]);
}

function mixString(lanes, text) {
  for (let i = 0; i < text.length; i += 1) mix(lanes, text.charCodeAt(i));
  mix(lanes, 0xff);
}

function feedCanonical(lanes, value) {
  if (value === null || value === undefined) { mix(lanes, 0x01); return; }
  if (typeof value === 'boolean') { mix(lanes, value ? 0x02 : 0x03); return; }
  if (typeof value === 'number') {
    mix(lanes, 0x04);
    if (Number.isFinite(value)) mixNumber(lanes, value);
    else mix(lanes, 0x05);
    return;
  }
  if (typeof value === 'string') { mix(lanes, 0x06); mixString(lanes, value); return; }
  if (Array.isArray(value)) {
    mix(lanes, 0x07);
    mix(lanes, value.length);
    for (const item of value) feedCanonical(lanes, item);
    return;
  }
  if (typeof value === 'object') {
    mix(lanes, 0x08);
    const keys = Object.keys(value).sort();
    mix(lanes, keys.length);
    for (const key of keys) {
      mixString(lanes, key);
      feedCanonical(lanes, value[key]);
    }
    return;
  }
  mix(lanes, 0x09);
  mixString(lanes, String(value));
}

/**
 * Deterministic 16-hex-digit digest over any JSON-like value. Object keys are visited in sorted
 * code-unit order and -0 is folded into +0 (same 2-lane 64-bit FNV-1a family as state.js).
 */
export function hashCanonicalJson(value) {
  const lanes = [...LANE_OFFSETS];
  feedCanonical(lanes, value);
  return lanes.map((lane) => lane.toString(16).padStart(8, '0')).join('');
}

function deepFreezeCopy(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return Object.freeze(value.map(deepFreezeCopy));
  const out = {};
  for (const [key, child] of Object.entries(value)) out[key] = deepFreezeCopy(child);
  return Object.freeze(out);
}

const finiteOrNull = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const cmpId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function siteSummary(entry) {
  const frame = isObject(entry.frame) ? entry.frame : {};
  return {
    id: typeof entry.id === 'string' ? entry.id : null,
    name: typeof entry.name === 'string' ? entry.name : null,
    type: typeof entry.type === 'string' ? entry.type : null,
    heading: finiteOrNull(entry.heading),
    lat: finiteOrNull(frame.lat ?? entry.lat),
    lon: finiteOrNull(frame.lon ?? entry.lon),
    alt: finiteOrNull(frame.alt ?? entry.alt),
    contactAltM: finiteOrNull(entry.contactAltM),
    contactElevationM: finiteOrNull(entry.contactElevationM),
    padStyle: typeof entry.padStyle === 'string' ? entry.padStyle : null,
    oceanAreaId: typeof entry.oceanAreaId === 'string' ? entry.oceanAreaId : null,
    positionMode: typeof entry.positionMode === 'string' ? entry.positionMode : null,
    deckLengthM: finiteOrNull(entry.deckLengthM),
    deckWidthM: finiteOrNull(entry.deckWidthM),
    radius: finiteOrNull(entry.radius),
    parts: Array.isArray(entry.parts) ? entry.parts.map(String) : [],
    compatibleVehicles: Array.isArray(entry.compatibleVehicles) ? entry.compatibleVehicles.map(String).sort() : [],
  };
}

function oceanSummary(entry) {
  const frame = isObject(entry.frame) ? entry.frame : {};
  return {
    id: typeof entry.id === 'string' ? entry.id : null,
    name: typeof entry.name === 'string' ? entry.name : null,
    radius: finiteOrNull(entry.radius),
    lat: finiteOrNull(frame.lat ?? entry.lat),
    lon: finiteOrNull(frame.lon ?? entry.lon),
  };
}

/**
 * Hash a site registry (`{ sites, oceanAreas }`), a raw sites data object, or a plain array
 * of site objects. Canonical order makes the digest independent of input order.
 */
export function hashSitesSummary(sites) {
  let siteList = [];
  let oceanList = [];
  if (Array.isArray(sites)) siteList = sites;
  else if (isObject(sites)) {
    siteList = Array.isArray(sites.sites) ? sites.sites : [];
    oceanList = Array.isArray(sites.oceanAreas) ? sites.oceanAreas : [];
  }
  const normalized = {
    sites: siteList.map(siteSummary).sort(cmpId),
    oceanAreas: oceanList.map(oceanSummary).sort(cmpId),
  };
  return hashCanonicalJson(normalized);
}

function normalizeWind(input, inputWindSeed) {
  const wind = isObject(input) ? input : {};
  const steady = isObject(wind.steady) ? wind.steady : {};
  const seed = Number.isSafeInteger(wind.seed) ? wind.seed : (Number.isSafeInteger(inputWindSeed) ? inputWindSeed : 0);
  return deepFreezeCopy({
    mode: typeof wind.mode === 'string' ? wind.mode : 'calm',
    seed,
    gustScale: typeof wind.gustScale === 'number' && Number.isFinite(wind.gustScale) ? wind.gustScale : 1,
    baseSpeedMps: typeof wind.baseSpeedMps === 'number' && Number.isFinite(wind.baseSpeedMps)
      ? wind.baseSpeedMps
      : (typeof steady.speed === 'number' && Number.isFinite(steady.speed) ? steady.speed : 0),
    directionRad: typeof wind.directionRad === 'number' && Number.isFinite(wind.directionRad)
      ? wind.directionRad
      : (typeof steady.from === 'number' && Number.isFinite(steady.from) ? steady.from : 0),
  });
}

/**
 * Build a deep-frozen run manifest with its canonical hash.
 * @param {object} [input]
 * @returns {Readonly<object>}
 */
export function createRunManifest(input = {}) {
  const source = isObject(input) ? input : {};
  const body = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    codeVersion: source.codeVersion ?? 'project-z',
    scenarioId: source.scenarioId ?? null,
    vehicleId: source.vehicleId ?? null,
    epochJd: Number.isFinite(source.epochJd) ? source.epochJd : null,
    epochUtc: typeof source.epochUtc === 'string' ? source.epochUtc : null,
    theta0: Number.isFinite(source.theta0) ? source.theta0 : 0,
    simHz: SIM_HZ,
    dt: DT,
    j2: source.j2 !== false,
    deltaT: Number.isFinite(source.deltaT) ? source.deltaT : 0,
    wind: normalizeWind(source.wind, source.windSeed),
    hardwareSpecs: resolveHardwareSpecs(source.hardwareOverrides ?? null),
    sitesHash: source.sitesHash ?? (source.sites ? hashSitesSummary(source.sites) : null),
    vehicleHash: source.vehicleHash ?? null,
    dispersions: deepFreezeCopy(source.dispersions ?? {}),
    faults: deepFreezeCopy(Array.isArray(source.faults) ? source.faults : []),
    assumptions: deepFreezeCopy(Array.isArray(source.assumptions) ? source.assumptions : []),
  };
  const hash = hashCanonicalJson(body);
  return deepFreezeCopy({ ...body, hash });
}

/** Recompute the canonical hash of a manifest and compare it with its stored `hash`. */
export function verifyRunManifest(manifest) {
  if (!isObject(manifest) || typeof manifest.hash !== 'string') {
    return Object.freeze({ ok: false, expected: null, actual: isObject(manifest) ? manifest.hash ?? null : null });
  }
  const { hash, ...rest } = manifest;
  const expected = hashCanonicalJson(rest);
  return Object.freeze({ ok: hash === expected, expected, actual: hash });
}
