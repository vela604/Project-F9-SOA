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
import { DEG } from '../config/units.js';
import { resolveHardwareSpecs } from '../config/hardware-specs.js';

export const MANIFEST_SCHEMA_VERSION = 1;
export const SUPPORTED_DISPERSIONS = Object.freeze([
  'massScale',
  'thrustScale',
  'aeroScale',
  'windScale',
  'initialAttitudeRad',
  'initialVelocityMps',
]);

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

function normalizeDispersions(raw) {
  const source = isObject(raw) ? raw : {};
  for (const key of Object.keys(source)) {
    if (!SUPPORTED_DISPERSIONS.includes(key)) {
      throw new RangeError(`createRunManifest: unsupported dispersion "${key}"`);
    }
  }
  const scaleField = (key, { nonNegative = false } = {}) => {
    if (source[key] === undefined || source[key] === null) return 1;
    const value = source[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || (nonNegative ? value < 0 : value <= 0)) {
      throw new RangeError(`createRunManifest: dispersion "${key}" must be a finite number ${nonNegative ? '>= 0' : '> 0'}`);
    }
    return value;
  };
  const vectorField = (key) => {
    if (source[key] === undefined || source[key] === null) return null;
    const value = source[key];
    if (!Array.isArray(value) || value.length !== 3 || value.some((x) => typeof x !== 'number' || !Number.isFinite(x))) {
      throw new RangeError(`createRunManifest: dispersion "${key}" must be a 3-element finite number array`);
    }
    return value.slice();
  };
  return deepFreezeCopy({
    massScale: scaleField('massScale'),
    thrustScale: scaleField('thrustScale'),
    aeroScale: scaleField('aeroScale'),
    windScale: scaleField('windScale', { nonNegative: true }),
    initialAttitudeRad: vectorField('initialAttitudeRad'),
    initialVelocityMps: vectorField('initialVelocityMps'),
  });
}

function numericConfig(value) {
  if (!isObject(value)) return null;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const v = value[key];
    if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function normalizeProfile(value) {
  const p = isObject(value) ? value : null;
  if (!p) return null;
  const altitudes = Array.isArray(p.altitudes) && p.altitudes.every((x) => typeof x === 'number' && Number.isFinite(x))
    ? p.altitudes.slice()
    : null;
  const speeds = Array.isArray(p.speeds) && p.speeds.every((x) => typeof x === 'number' && Number.isFinite(x))
    ? p.speeds.slice()
    : null;
  let from = null;
  if (Array.isArray(p.from) && p.from.every((x) => typeof x === 'number' && Number.isFinite(x))) {
    from = p.from.slice();
  } else if (Array.isArray(p.fromDeg) && p.fromDeg.every((x) => typeof x === 'number' && Number.isFinite(x))) {
    from = p.fromDeg.map((d) => d * DEG);
  }
  if (!altitudes || !speeds || !from || altitudes.length !== speeds.length || altitudes.length !== from.length) {
    throw new RangeError('createRunManifest: wind.profile must contain finite altitudes, speeds and from/fromDeg arrays of equal length');
  }
  return { altitudes, speeds, from };
}

function normalizeWind(input, inputWindSeed) {
  const wind = isObject(input) ? input : {};
  const steady = isObject(wind.steady) ? wind.steady : {};
  const seed = Number.isSafeInteger(wind.seed) ? wind.seed : (Number.isSafeInteger(inputWindSeed) ? inputWindSeed : 0);
  const profile = wind.profile !== undefined && wind.profile !== null ? normalizeProfile(wind.profile) : null;
  const gust = numericConfig(wind.gust);
  const shear = numericConfig(wind.shear);
  const baseSpeedMps = typeof wind.baseSpeedMps === 'number' && Number.isFinite(wind.baseSpeedMps)
    ? wind.baseSpeedMps
    : (typeof steady.speed === 'number' && Number.isFinite(steady.speed) ? steady.speed : 0);
  const mode = typeof wind.mode === 'string'
    ? wind.mode
    : (profile ? 'profile' : (baseSpeedMps > 0 ? 'steady' : 'calm'));
  return deepFreezeCopy({
    mode,
    seed,
    gustScale: typeof wind.gustScale === 'number' && Number.isFinite(wind.gustScale) ? wind.gustScale : 1,
    baseSpeedMps,
    directionRad: typeof wind.directionRad === 'number' && Number.isFinite(wind.directionRad)
      ? wind.directionRad
      : (typeof steady.from === 'number' && Number.isFinite(steady.from) ? steady.from : 0),
    ...(profile ? { profile } : {}),
    ...(gust ? { gust } : {}),
    ...(shear ? { shear } : {}),
  });
}

/**
 * Canonical vehicle digest: works on a buildVehicle() result ({ assembly, info }) or a raw
 * descriptor { vehicles, structures, vehicleId }.
 */
export function hashVehicleSummary(builtOrData) {
  if (!isObject(builtOrData)) throw new TypeError('hashVehicleSummary: pass a built vehicle or raw vehicle descriptor');
  const { assembly, info } = builtOrData;
  if (assembly && info && typeof assembly.nodes?.get === 'function') {
    const parts = [];
    for (const infoPart of Array.isArray(info.parts) ? info.parts : []) {
      const node = assembly.nodes.get(infoPart.id);
      if (!node) continue;
      const caps = node.capabilities ?? {};
      let massKg = typeof node.local?.mass === 'number' ? node.local.mass : null;
      if (massKg === null && typeof node.massSource === 'function') {
        try {
          const props = node.massSource();
          if (props && typeof props.mass === 'number') massKg = props.mass;
        } catch {
          massKg = null;
        }
      }
      const tank = caps.propellantTank?.tank;
      parts.push({
        id: infoPart.id ?? node.id,
        kind: infoPart.kind ?? node.kind ?? null,
        stage: infoPart.stage ?? caps.stage ?? null,
        massKg: finiteOrNull(massKg),
        tankCapacity: tank?.capacity
          ? {
            cavityVolume: finiteOrNull(tank.capacity.cavityVolume),
            availableVolume: finiteOrNull(tank.capacity.availableVolume),
          }
          : null,
        engineId: typeof caps.resolvedEngine?.id === 'string' ? caps.resolvedEngine.id : null,
        structureParams: caps.structureParams ?? caps.structureReport?.id ?? null,
      });
    }
    parts.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return hashCanonicalJson({
      id: info.id ?? null,
      heightM: finiteOrNull(info.heightM),
      parts,
    });
  }
  return hashCanonicalJson({
    vehicles: builtOrData.vehicles ?? null,
    structures: builtOrData.structures ?? null,
    vehicleId: builtOrData.vehicleId ?? null,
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
    hardwareSpecs: resolveHardwareSpecs(source.hardwareOverrides ?? null, { strict: true }),
    sitesHash: source.sitesHash ?? (source.sites ? hashSitesSummary(source.sites) : null),
    vehicleHash: source.vehicleHash ?? null,
    dispersions: normalizeDispersions(source.dispersions),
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
