/**
 * S20 Fleet — Mission Store core (pure JS, zero DOM).
 *
 * Fleet Catalog: custom parts, custom vehicles, payloads, missions, JSON export/import, and the
 * "Fly This" launch handoff. All data is cloned on read/write; nothing mutates the shipped
 * defaults. The launch handoff bundle is consumed by `web/simulation.html?launch=1` via
 * `createControllerFromHandoff`.
 */

import { validatePartParams, FleetError } from './part-editor.js';
import {
  cloneVehicleData,
  injectPayloadIntoVehicle,
  evaluateVehicleStack,
} from './stack-editor.js';
import { createScenario } from '../../sim/scenarios.js';
import { createMissionController } from '../../ui/controller.js';

export const FLEET_VERSION = 1;
export const LAUNCH_HANDOFF_KEY = 'f9soa.launch.v1';

export const DEFAULT_PAYLOADS = Object.freeze([
  Object.freeze({
    id: 'starlink-batch',
    name: 'Starlink v2-Mini Batch',
    massKg: 15000,
    radiusM: 1.6,
    lengthM: 6.0,
    description: 'LEO broadband constellation stack',
  }),
  Object.freeze({
    id: 'geo-comsat',
    name: 'GEO Communications Satellite',
    massKg: 5500,
    radiusM: 1.5,
    lengthM: 4.5,
    description: 'High-energy GTO communications spacecraft',
  }),
  Object.freeze({
    id: 'mass-sim-light',
    name: 'RTLS Test Mass Simulator',
    massKg: 3200,
    radiusM: 1.2,
    lengthM: 3.0,
    description: 'Light test payload for RTLS booster recovery',
  }),
]);

export const DEFAULT_MISSIONS = Object.freeze([
  Object.freeze({
    id: 'f9-leo-starlink',
    name: 'F9B5 LEO Starlink',
    vehicleId: 'f9b5',
    payloadId: 'starlink-batch',
    siteId: 'launch-f9-fl',
    recoverySiteId: 'droneship-atlantic',
    scenarioId: 'pad-ready',
    targetOrbit: { altitudeKm: 250, inclinationDeg: 53, eccentricity: 0 },
  }),
  Object.freeze({
    id: 'f9-rtls-test',
    name: 'F9B5 RTLS Landing Test',
    vehicleId: 'f9b5',
    payloadId: 'mass-sim-light',
    siteId: 'launch-f9-fl',
    recoverySiteId: 'lz-fl-1',
    scenarioId: 'landing-approach',
    targetOrbit: { altitudeKm: 200, inclinationDeg: 28.5, eccentricity: 0 },
  }),
  Object.freeze({
    id: 'fh-gto-heavy',
    name: 'Falcon Heavy GTO',
    vehicleId: 'fh',
    payloadId: 'geo-comsat',
    siteId: 'launch-fh-fl',
    recoverySiteId: 'droneship-atlantic',
    scenarioId: 'pad-ready',
    targetOrbit: { altitudeKm: 35786, inclinationDeg: 28.5, eccentricity: 0.73 },
  }),
]);

const SCENARIO_IDS = Object.freeze([
  'pad-ready',
  'mid-ascent',
  'staging-gate',
  'apogee',
  'entry-interface',
  'orbit',
  'landing-approach',
]);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const freezeMap = (map) => Object.freeze(new Map(map));

/**
 * Create a fleet store seeded with default payloads and missions over `baseData` and `sites`.
 *
 * @param {object} options
 * @param {object} options.baseData  `{ structures, vehicles }` parsed fleet data
 * @param {object|null} options.sites  sites registry (passed through to handoffs)
 * @param {object|null} options.storage  localStorage-like getItem/setItem
 * @param {string} [options.storageKey='f9soa.fleet.v1']
 */
export function createFleetStore({
  baseData = null,
  sites = null,
  storage = null,
  storageKey = 'f9soa.fleet.v1',
} = {}) {
  if (storage !== null && (typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function')) {
    fail('bad_storage', 'storage must be null or an object with getItem()/setItem()');
  }

  const base = cloneVehicleData(baseData ?? { structures: [], vehicles: [] });
  const baseTemplates = baseData?.templates ?? {};
  const baseEnvelopes = baseData?.engineEnvelopes ?? {};
  const customParts = new Map();
  const customVehicles = new Map();
  const payloads = new Map();
  const missions = new Map();

  for (const p of DEFAULT_PAYLOADS) payloads.set(p.id, Object.freeze({ ...p }));
  for (const m of DEFAULT_MISSIONS) missions.set(m.id, Object.freeze({ ...m }));

  function fail(code, message) {
    throw new FleetError(code, message);
  }

  /* ──────── parts ──────── */

  function listParts() {
    return freezeMap(customParts);
  }

  /** Every known structure definition: the shipped catalogue plus custom parts. */
  function listStructures() {
    const merged = new Map();
    for (const def of base.structures) merged.set(def.id, def);
    for (const [id, def] of customParts) merged.set(id, def);
    return freezeMap(merged);
  }

  function getPart(id) {
    const def = customParts.get(id);
    if (!def) fail('unknown_part', `getPart: no custom part "${String(id)}"`);
    return def;
  }

  function savePart(def) {
    if (!isObject(def) || typeof def.id !== 'string') fail('bad_schema', 'savePart: def must be { id, params, ... }');
    // Validate the schema itself compiles.
    try {
      validatePartParams(def, {});
    } catch (error) {
      if (error instanceof FleetError) throw error;
      fail('validation_failed', `savePart: ${String(error?.message ?? error)}`);
    }
    customParts.set(def.id, Object.freeze({ ...def }));
    return def;
  }

  function resetPart(id) {
    customParts.delete(id);
  }

  /* ──────── vehicles ──────── */

  /** Every known vehicle: the shipped catalogue, overridden by any custom copy. */
  function listVehicles() {
    const merged = new Map();
    for (const def of base.vehicles) merged.set(def.id, def);
    for (const [id, def] of customVehicles) merged.set(id, def);
    return freezeMap(merged);
  }

  function getVehicle(id) {
    const def = customVehicles.get(id) ?? base.vehicles.find((v) => v.id === id);
    if (!def) fail('unknown_stack', `getVehicle: no vehicle "${String(id)}"`);
    return def;
  }

  /** The reusable stack templates the shipped vehicles are built from. */
  function getTemplates() {
    return Object.freeze({ ...baseTemplates });
  }

  function cloneVehicle(sourceId, newId, newName) {
    const source = customVehicles.get(sourceId) ?? base.vehicles.find((v) => v.id === sourceId);
    if (!source) fail('unknown_stack', `cloneVehicle: no source vehicle "${String(sourceId)}"`);
    if (typeof newId !== 'string' || newId.length === 0) fail('bad_schema', 'cloneVehicle: newId must be a non-empty string');
    if (customVehicles.has(newId) || base.vehicles.some((v) => v.id === newId)) {
      fail('bad_schema', `cloneVehicle: vehicle "${newId}" already exists`);
    }
    const cloned = { ...source, id: newId, name: newName ?? source.name };
    customVehicles.set(newId, Object.freeze(cloned));
    return cloned;
  }

  function saveVehicle(vehicleDef) {
    if (!isObject(vehicleDef) || typeof vehicleDef.id !== 'string') fail('bad_schema', 'saveVehicle: def must be { id, stack, ... }');
    customVehicles.set(vehicleDef.id, Object.freeze({ ...vehicleDef }));
    return vehicleDef;
  }

  function deleteVehicle(id) {
    if (!customVehicles.has(id)) fail('unknown_stack', `deleteVehicle: no vehicle "${String(id)}"`);
    customVehicles.delete(id);
  }

  /* ──────── payloads ──────── */

  function listPayloads() {
    return freezeMap(payloads);
  }

  function getPayload(id) {
    const spec = payloads.get(id);
    if (!spec) fail('unknown_payload', `getPayload: no payload "${String(id)}"`);
    return spec;
  }

  function savePayload(spec) {
    if (!isObject(spec) || typeof spec.id !== 'string') fail('bad_schema', 'savePayload: spec must be { id, massKg, ... }');
    payloads.set(spec.id, Object.freeze({ ...spec }));
    return spec;
  }

  function deletePayload(id) {
    if (!payloads.has(id)) fail('unknown_payload', `deletePayload: no payload "${String(id)}"`);
    payloads.delete(id);
  }

  /* ──────── missions ──────── */

  function listMissions() {
    return freezeMap(missions);
  }

  function getMission(id) {
    const spec = missions.get(id);
    if (!spec) fail('unknown_mission', `getMission: no mission "${String(id)}"`);
    return spec;
  }

  function saveMission(spec) {
    if (!isObject(spec) || typeof spec.id !== 'string') fail('bad_schema', 'saveMission: spec must be { id, vehicleId, ... }');
    missions.set(spec.id, Object.freeze({ ...spec }));
    return spec;
  }

  function deleteMission(id) {
    if (!missions.has(id)) fail('unknown_mission', `deleteMission: no mission "${String(id)}"`);
    missions.delete(id);
  }

  /* ──────── resolve + handoff ──────── */

  /**
   * Produce `{ structures, vehicles }` ready for `createScenario`, with custom parts and
   * vehicles merged in and (optionally) a payload injected into the target vehicle's stack.
   */
  function resolveVehicleData(vehicleId, payloadId = null) {
    const vehicles = [...base.vehicles];
    for (const [id, def] of customVehicles) {
      const idx = vehicles.findIndex((v) => v.id === id);
      if (idx >= 0) vehicles[idx] = { ...def };
      else vehicles.push({ ...def });
    }
    const structures = [...base.structures];
    for (const [id, def] of customParts) {
      const idx = structures.findIndex((s) => s.id === id);
      if (idx >= 0) structures[idx] = { ...def };
      else structures.push({ ...def });
    }
    let target = vehicles.find((v) => v.id === vehicleId);
    if (!target) fail('unknown_stack', `resolveVehicleData: no vehicle "${String(vehicleId)}"`);
    target = { ...target };
    if (payloadId) {
      const payload = payloads.get(payloadId);
      if (!payload) fail('unknown_payload', `resolveVehicleData: no payload "${String(payloadId)}"`);
      target = injectPayloadIntoVehicle(target, {
        massKg: payload.massKg,
        radiusM: payload.radiusM,
        lengthM: payload.lengthM,
        name: payload.name,
      });
    }
    // Rebuild the vehicles array with the (possibly payload-injected) target.
    const mergedVehicles = vehicles.map((v) => (v.id === vehicleId ? target : v));
    return Object.freeze({
      vehicles: Object.freeze({
        vehicles: Object.freeze(mergedVehicles),
        templates: Object.freeze(baseTemplates),
        engineEnvelopes: Object.freeze(baseEnvelopes),
        structureDefinitions: Object.freeze(structures),
      }),
      structures: Object.freeze(structures),
      structureDefinitions: Object.freeze(structures),
    });
  }

  /**
   * Validate a mission and build a frozen launch handoff bundle.
   * Throws `FleetError('invalid_vehicle', ...)` if the vehicle fails evaluation.
   */
  function buildLaunchHandoff(missionId) {
    const mission = getMission(missionId);
    if (!SCENARIO_IDS.includes(mission.scenarioId ?? 'pad-ready')) {
      fail('unknown_mission', `buildLaunchHandoff: unknown scenario "${String(mission.scenarioId)}"`);
    }
    const data = resolveVehicleData(mission.vehicleId, mission.payloadId);
    const evaluation = evaluateVehicleStack(data, mission.vehicleId);
    if (!evaluation.ok) {
      fail('invalid_vehicle', `buildLaunchHandoff: vehicle "${mission.vehicleId}" is invalid: ${evaluation.errors.join('; ')}`);
    }
    const handoff = Object.freeze({
      version: FLEET_VERSION,
      missionId: mission.id,
      missionName: mission.name,
      vehicleId: mission.vehicleId,
      payloadId: mission.payloadId ?? null,
      siteId: mission.siteId ?? 'launch-f9-fl',
      recoverySiteId: mission.recoverySiteId ?? null,
      scenarioId: mission.scenarioId ?? 'pad-ready',
      targetOrbit: Object.freeze({ ...mission.targetOrbit }),
      data: Object.freeze(data),
    });
    return handoff;
  }

  function saveLaunchHandoff(missionId) {
    const handoff = buildLaunchHandoff(missionId);
    if (storage) storage.setItem(LAUNCH_HANDOFF_KEY, JSON.stringify(handoff));
    return Object.freeze({
      key: LAUNCH_HANDOFF_KEY,
      url: 'simulation.html?launch=1',
      handoff,
    });
  }

  /* ──────── fleet JSON export/import ──────── */

  function exportFleetJson() {
    return JSON.stringify({
      version: FLEET_VERSION,
      customParts: [...customParts.values()],
      customVehicles: [...customVehicles.values()],
      payloads: [...payloads.values()],
      missions: [...missions.values()],
    });
  }

  function importFleetJson(jsonStr) {
    let data;
    if (typeof jsonStr !== 'string') fail('bad_json', 'importFleetJson: input must be a JSON string');
    try {
      data = JSON.parse(jsonStr);
    } catch (error) {
      fail('bad_json', `importFleetJson: ${String(error?.message ?? error)}`);
    }
    if (!isObject(data) || data.version !== FLEET_VERSION) {
      fail('bad_version', `importFleetJson: unsupported fleet version ${data && data.version !== undefined ? String(data.version) : 'missing'} (expected ${FLEET_VERSION})`);
    }
    const replaceMap = (map, arr) => {
      map.clear();
      for (const item of Array.isArray(arr) ? arr : []) {
        if (isObject(item) && typeof item.id === 'string') map.set(item.id, Object.freeze({ ...item }));
      }
    };
    replaceMap(customParts, data.customParts);
    replaceMap(customVehicles, data.customVehicles);
    replaceMap(payloads, data.payloads);
    replaceMap(missions, data.missions);
    return Object.freeze({ version: FLEET_VERSION });
  }

  return Object.freeze({
    listParts, listStructures, getPart, savePart, resetPart,
    listVehicles, getVehicle, getTemplates, cloneVehicle, saveVehicle, deleteVehicle,
    listPayloads, getPayload, savePayload, deletePayload,
    listMissions, getMission, saveMission, deleteMission,
    resolveVehicleData,
    buildLaunchHandoff,
    saveLaunchHandoff,
    exportFleetJson,
    importFleetJson,
    get version() { return FLEET_VERSION; },
    get launchHandoffKey() { return LAUNCH_HANDOFF_KEY; },
  });
}

/** Load a launch handoff from `storage`. */
export function loadLaunchHandoff(storage, key = LAUNCH_HANDOFF_KEY) {
  const fail = (code, message) => {
    throw new FleetError(code, message);
  };
  if (!storage || typeof storage.getItem !== 'function') {
    fail('bad_storage', 'loadLaunchHandoff: storage must have getItem()');
  }
  const raw = storage.getItem(key);
  if (typeof raw !== 'string' || raw.length === 0) {
    fail('bad_json', `loadLaunchHandoff: no handoff stored under "${String(key)}"`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    fail('bad_json', `loadLaunchHandoff: ${String(error?.message ?? error)}`);
  }
  if (!isObject(data) || data.version !== FLEET_VERSION) {
    fail('bad_version', `loadLaunchHandoff: unsupported handoff version ${data && data.version !== undefined ? String(data.version) : 'missing'} (expected ${FLEET_VERSION})`);
  }
  return Object.freeze(data);
}

/**
 * Build a `createMissionController` result from a launch handoff.
 * `createScenario(handoff.scenarioId, { data, sites, vehicleId, siteId })` then
 * `createMissionController({ scenario, data, sites, renderEngine })`.
 */
export function createControllerFromHandoff(handoff, { sites, renderEngine = null, ephemeris = null } = {}) {
  const fail = (code, message) => {
    throw new FleetError(code, message);
  };
  if (!isObject(handoff) || !isObject(handoff.data)) {
    fail('bad_json', 'createControllerFromHandoff: handoff must include .data { structures, vehicles }');
  }
  if (!sites || typeof sites.get !== 'function') fail('bad_storage', 'createControllerFromHandoff: sites registry required');
  const resolvedEph = ephemeris ?? renderEngine?.ephemeris ?? null;
  const scenario = createScenario(handoff.scenarioId, {
    data: handoff.data,
    sites,
    vehicleId: handoff.vehicleId,
    siteId: handoff.siteId,
    structureDefinitions: handoff.data.structureDefinitions,
    ...(resolvedEph ? { ephemeris: resolvedEph } : {}),
  });
  return createMissionController({
    scenario,
    data: handoff.data,
    sites,
    renderEngine,
  });
}
