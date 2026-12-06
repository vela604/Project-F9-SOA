// Fleet data store (S20, Plan §9.1): parts overrides, stacks, payloads and missions as plain JSON.
//
// localStorage is only a cache: `toJSON()` is the document the user exports, and `load()` accepts the
// same document back. A malformed document is refused instead of repaired; unknown top-level keys are
// ignored so a newer build can read an older file.
//
// A mission is a stack (built-in vehicle or custom stack) + payload + site + target altitude.
// "Fly this" is a URL the sim-full page reads; a custom stack's vehicle data travels with the mission
// through the same store, so no server or build step is needed.

export const FLEET_SCHEMA = 1;

const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]*$/;

export class FleetStoreError extends Error {
  constructor(code, path, message) {
    super(`${path}: ${message}`);
    this.name = 'FleetStoreError';
    this.code = code;
    this.path = path;
  }
}

const fail = (code, path, message) => {
  throw new FleetStoreError(code, path, message);
};

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function requireId(id, path) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) fail('bad_id', path, `must match ${ID_PATTERN}, got ${String(id)}`);
  return id;
}

function unique(list, id, path) {
  if (list.some((entry) => entry.id === id)) fail('duplicate_id', path, `"${id}" already exists`);
}

/**
 * @param {object} [options]
 * @param {object|null} [options.data]     starting document
 * @param {object|null} [options.storage]  localStorage-like ({ getItem, setItem })
 * @param {string} [options.key='f9.fleet']
 */
export function createFleetStore({ data = null, storage = null, key = 'f9.fleet' } = {}) {
  const state = { parts: {}, stacks: [], payloads: [], missions: [] };
  let loaded = true;

  function copy(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function load(documentData) {
    if (!isObject(documentData) || documentData.schema !== FLEET_SCHEMA) {
      fail('bad_document', 'fleet', `must be { schema: ${FLEET_SCHEMA}, ... }`);
    }
    const next = { parts: {}, stacks: [], payloads: [], missions: [] };
    if (documentData.parts !== undefined) {
      if (!isObject(documentData.parts)) fail('bad_parts', 'parts', 'must be an object of part overrides');
      next.parts = copy(documentData.parts);
    }
    for (const field of ['stacks', 'payloads', 'missions']) {
      const list = documentData[field] ?? [];
      if (!Array.isArray(list)) fail(`bad_${field}`, field, 'must be an array');
      for (const entry of list) {
        if (!isObject(entry) || typeof entry.id !== 'string') fail(`bad_${field}`, field, 'every entry needs an id');
        unique(next[field], entry.id, `${field}.${entry.id}`);
        next[field].push(copy(entry));
      }
    }
    state.parts = next.parts;
    state.stacks = next.stacks;
    state.payloads = next.payloads;
    state.missions = next.missions;
    loaded = true;
    return store;
  }

  const store = {
    get loaded() { return loaded; },
    toJSON() {
      return Object.freeze({
        schema: FLEET_SCHEMA,
        parts: copy(state.parts),
        stacks: copy(state.stacks),
        payloads: copy(state.payloads),
        missions: copy(state.missions),
      });
    },
    exportJSON(space = 2) {
      return JSON.stringify(store.toJSON(), null, space);
    },
    load,
    importJSON(text) {
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        fail('bad_json', 'fleet', `not valid JSON: ${error.message}`);
      }
      return load(parsed);
    },
    save() {
      if (!storage) return false;
      storage.setItem(key, JSON.stringify(store.toJSON()));
      loaded = true;
      return true;
    },
    loadFromStorage() {
      if (!storage) return false;
      const text = storage.getItem(key);
      if (!text) return false;
      load(JSON.parse(text));
      return true;
    },

    stacks: () => Object.freeze(copy(state.stacks)),
    getStack: (id) => copy(state.stacks.find((entry) => entry.id === id) ?? null),
    addStack(entry) {
      if (!isObject(entry)) fail('bad_stack', 'stack', 'must be an object');
      requireId(entry.id, 'stack.id');
      unique(state.stacks, entry.id, 'stack.id');
      const saved = copy(entry);
      state.stacks.push(saved);
      return copy(saved);
    },
    updateStack(entry) {
      if (!isObject(entry)) fail('bad_stack', 'stack', 'must be an object');
      requireId(entry.id, 'stack.id');
      const index = state.stacks.findIndex((item) => item.id === entry.id);
      if (index === -1) fail('unknown_stack', 'stack.id', `no stack "${String(entry.id)}"`);
      state.stacks[index] = copy(entry);
      return copy(state.stacks[index]);
    },
    removeStack(id) {
      const index = state.stacks.findIndex((entry) => entry.id === id);
      if (index === -1) fail('unknown_stack', 'stack.id', `no stack "${String(id)}"`);
      state.stacks.splice(index, 1);
      for (const mission of state.missions) if (mission.stackId === id) mission.stackId = null;
      return store;
    },

    payloads: () => Object.freeze(copy(state.payloads)),
    addPayload(entry) {
      if (!isObject(entry)) fail('bad_payload', 'payload', 'must be an object');
      requireId(entry.id, 'payload.id');
      unique(state.payloads, entry.id, 'payload.id');
      for (const key of ['massKg', 'radiusM', 'lengthM']) {
        if (entry[key] !== undefined && !(typeof entry[key] === 'number' && Number.isFinite(entry[key]) && entry[key] > 0)) {
          fail('bad_payload', `payload.${key}`, 'must be a finite number > 0');
        }
      }
      const saved = copy(entry);
      state.payloads.push(saved);
      return copy(saved);
    },
    removePayload(id) {
      const index = state.payloads.findIndex((entry) => entry.id === id);
      if (index === -1) fail('unknown_payload', 'payload.id', `no payload "${String(id)}"`);
      state.payloads.splice(index, 1);
      for (const mission of state.missions) if (mission.payloadId === id) mission.payloadId = null;
      return store;
    },

    missions: () => Object.freeze(copy(state.missions)),
    getMission: (id) => copy(state.missions.find((entry) => entry.id === id) ?? null),
    addMission(entry) {
      if (!isObject(entry)) fail('bad_mission', 'mission', 'must be an object');
      requireId(entry.id, 'mission.id');
      if (typeof entry.vehicleId !== 'string' || entry.vehicleId.length === 0) fail('bad_mission', 'mission.vehicleId', 'required');
      if (typeof entry.siteId !== 'string' || entry.siteId.length === 0) fail('bad_mission', 'mission.siteId', 'required');
      if (entry.targetAltitudeM !== undefined && !(typeof entry.targetAltitudeM === 'number' && Number.isFinite(entry.targetAltitudeM) && entry.targetAltitudeM >= 0)) {
        fail('bad_mission', 'mission.targetAltitudeM', 'must be a finite altitude >= 0');
      }
      unique(state.missions, entry.id, 'mission.id');
      const saved = {
        id: entry.id,
        name: entry.name ?? entry.id,
        vehicleId: entry.vehicleId,
        siteId: entry.siteId,
        stackId: entry.stackId ?? null,
        payloadId: entry.payloadId ?? null,
        targetAltitudeM: entry.targetAltitudeM ?? 200000,
      };
      state.missions.push(saved);
      return copy(saved);
    },
    removeMission(id) {
      const index = state.missions.findIndex((entry) => entry.id === id);
      if (index === -1) fail('unknown_mission', 'mission.id', `no mission "${String(id)}"`);
      state.missions.splice(index, 1);
      return store;
    },

    /** URL that opens sim-full with this mission loaded. */
    missionFlyUrl(id) {
      const mission = store.getMission(id);
      if (!mission) fail('unknown_mission', 'mission.id', `no mission "${String(id)}"`);
      const params = new URLSearchParams({ mission: mission.id, vehicle: mission.vehicleId, site: mission.siteId });
      return `/src/ui/pages/sim-full.html?${params.toString()}`;
    },

    /** Part overrides by part id, applied on top of the shipped definitions by the fleet page. */
    partOverrides: () => Object.freeze(copy(state.parts)),
    setPartOverride(partId, values) {
      requireId(partId, 'partId');
      if (!isObject(values)) fail('bad_values', 'values', 'must be an object');
      state.parts[partId] = copy(values);
      return store;
    },
    clearPartOverride(partId) {
      delete state.parts[partId];
      return store;
    },
  };

  if (data) load(data);
  return Object.freeze(store);
}
