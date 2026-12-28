/**
 * ZADS Ground Control — spectator viewpoint store (pure JS, zero DOM, zero `node:`).
 *
 * Owns spectator camera/microphone placements as a localStorage-persisted SSOT. Ground Control
 * edits them, while `web/flight.html` and `web/zads-bases-view.html` wrap
 * `data/viewpoints.json` with `loadViewpointsData()` so runtime edits flow straight into the
 * simulator's spectator lenses. Shipped files are never modified.
 */

export const VIEWPOINTS_STORAGE_KEY = 'f9soa.viewpoints.v1';

export const VIEWPOINT_PRESETS = Object.freeze({
  tripod: Object.freeze({
    rangeM: 3400,
    bearingDeg: 290,
    heightM: 8,
    minFovDeg: 0.5,
    maxFovDeg: 40,
    fill: 0.6,
    style: 'tripod',
    mic: 'ground',
  }),
  'pad-remote': Object.freeze({
    rangeM: 180,
    bearingDeg: 200,
    heightM: 2,
    minFovDeg: 45,
    maxFovDeg: 55,
    fill: 0.8,
    style: 'pad-remote',
    mic: 'ground',
  }),
  boat: Object.freeze({
    rangeM: 1200,
    bearingDeg: 180,
    heightM: 5,
    minFovDeg: 1,
    maxFovDeg: 45,
    fill: 0.55,
    style: 'boat',
    mic: 'ground',
  }),
});

const PRESET_DEFAULTS = Object.freeze({
  tripod: Object.freeze({ prefix: 'tripod-', name: 'New tripod spectator' }),
  'pad-remote': Object.freeze({ prefix: 'pad-remote-', name: 'New pad remote' }),
  boat: Object.freeze({ prefix: 'boat-', name: 'New chase boat' }),
});

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

const NUMERIC_FIELDS = Object.freeze([
  'rangeM',
  'bearingDeg',
  'heightM',
  'minFovDeg',
  'maxFovDeg',
  'fill',
]);

function normalizeBase(baseData) {
  const source = baseData && typeof baseData === 'object' ? clone(baseData) : {};
  if (!Array.isArray(source.viewpoints)) source.viewpoints = [];
  source.schema = 1;
  return source;
}

function fail(where, message) {
  throw new RangeError(`viewpoints: ${where}: ${message}`);
}

function validateEntry(entry, index) {
  const where = `viewpoints[${index}]`;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    fail(where, 'must be an object');
  }
  if (typeof entry.id !== 'string' || entry.id.length === 0) {
    fail(where, 'id must be a non-empty string');
  }
  const label = `${where} (${entry.id})`;
  if (typeof entry.siteId !== 'string' || entry.siteId.length === 0) {
    fail(label, 'siteId must be a non-empty string');
  }
  for (const field of NUMERIC_FIELDS) {
    if (typeof entry[field] !== 'number' || !Number.isFinite(entry[field])) {
      fail(label, `${field} must be a finite number`);
    }
  }
  if (!(entry.rangeM > 0)) fail(label, 'rangeM must be > 0');
  if (!(entry.minFovDeg > 0)) fail(label, 'minFovDeg must be > 0');
  if (!(entry.maxFovDeg >= entry.minFovDeg)) fail(label, 'maxFovDeg must be >= minFovDeg');
  if (!(entry.fill > 0)) fail(label, 'fill must be > 0');
  return entry;
}

/** Validate parsed viewpoints data and return a normalized clone. */
function validateData(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    fail('data', 'must be an object');
  }
  if (data.schema !== 1) fail('data', 'schema must be 1');
  if (!Array.isArray(data.viewpoints)) fail('data', 'viewpoints must be an array');
  const seen = new Set();
  data.viewpoints.forEach((entry, index) => {
    validateEntry(entry, index);
    if (seen.has(entry.id)) fail(`viewpoints[${index}] (${entry.id})`, 'duplicate id');
    seen.add(entry.id);
  });
  return data;
}

/**
 * Load spectator viewpoints with localStorage overrides if valid, falling back safely to a clone
 * of the shipped `data/viewpoints.json` when storage is empty, corrupt or fails validation.
 */
export function loadViewpointsData(baseViewpointsJson, storage = null, storageKey = VIEWPOINTS_STORAGE_KEY) {
  const base = normalizeBase(baseViewpointsJson);
  if (storage && typeof storage.getItem === 'function') {
    let raw = null;
    try {
      raw = storage.getItem(storageKey);
    } catch {
      raw = null;
    }
    if (typeof raw === 'string' && raw.length > 0) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.schema === 1 && Array.isArray(parsed.viewpoints)) {
          const candidate = {
            ...parsed,
            schema: 1,
            viewpoints: parsed.viewpoints,
          };
          validateData(candidate);
          return clone(candidate);
        }
      } catch {
        /* corrupt or invalid override: fall back to shipped defaults */
      }
    }
  }
  return clone(base);
}

/**
 * Create the shared Ground Control spectator viewpoint store.
 * @param {object} options
 * @param {object} options.baseData  parsed data/viewpoints.json
 * @param {object|null} [options.storage]  localStorage-compatible storage
 * @param {string} [options.storageKey]
 */
export function createViewpointsStore({ baseData, storage = null, storageKey = VIEWPOINTS_STORAGE_KEY } = {}) {
  const base = normalizeBase(baseData);
  const baseSnapshot = clone(base);
  let current = loadViewpointsData(base, storage, storageKey);
  const listeners = new Set();

  const rawDataClone = () => ({
    schema: 1,
    viewpoints: clone(current.viewpoints ?? []),
  });

  function notify(type) {
    const snapshot = rawDataClone();
    for (const listener of [...listeners]) {
      try {
        listener({ type, data: snapshot });
      } catch {
        /* listener failures must not break store integrity */
      }
    }
  }

  function persistValidated(data, type) {
    const normalized = {
      schema: 1,
      viewpoints: clone(Array.isArray(data.viewpoints) ? data.viewpoints : []),
    };
    // Validate before committing anything.
    validateData(normalized);
    current = normalized;
    try {
      storage?.setItem?.(storageKey, JSON.stringify(normalized));
    } catch {
      /* private mode / quota: keep the in-memory SSOT */
    }
    notify(type);
    return rawDataClone();
  }

  function getRawData() {
    return rawDataClone();
  }

  function listViewpoints(siteId = null) {
    const viewpoints = clone(current.viewpoints ?? []);
    if (siteId === null || siteId === undefined) return viewpoints;
    return viewpoints.filter((vp) => vp.siteId === siteId);
  }

  function getViewpoint(id) {
    const found = (current.viewpoints ?? []).find((vp) => vp && vp.id === id);
    return found ? clone(found) : null;
  }

  function saveViewpoint(entry) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new TypeError('saveViewpoint: entry must be an object');
    }
    if (typeof entry.id !== 'string' || entry.id.length === 0) {
      throw new RangeError('viewpoints: viewpoint id must be a non-empty string');
    }
    const candidate = clone(entry);
    const data = rawDataClone();
    const index = data.viewpoints.findIndex((vp) => vp && vp.id === candidate.id);
    if (index >= 0) data.viewpoints[index] = candidate;
    else data.viewpoints.push(candidate);
    persistValidated(data, 'saveViewpoint');
    return clone(candidate);
  }

  function nextUniqueId(prefix) {
    const used = new Set((current.viewpoints ?? []).map((vp) => vp?.id));
    let n = 1;
    while (used.has(`${prefix}${n}`)) n += 1;
    return `${prefix}${n}`;
  }

  function createViewpoint({ siteId, style, ...overrides } = {}) {
    if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) {
      throw new TypeError('createViewpoint: overrides must be an object');
    }
    const styleKey = style ?? overrides.style ?? 'tripod';
    const preset = VIEWPOINT_PRESETS[styleKey];
    const defaults = PRESET_DEFAULTS[styleKey];
    if (!preset || !defaults) {
      throw new RangeError(`createViewpoint: unknown preview style "${String(styleKey)}"`);
    }
    const overrideData = clone(overrides);
    const id = typeof overrideData.id === 'string' && overrideData.id.length > 0
      ? overrideData.id
      : nextUniqueId(defaults.prefix);
    const entry = {
      id,
      name: defaults.name,
      siteId,
      rangeM: preset.rangeM,
      bearingDeg: preset.bearingDeg,
      heightM: preset.heightM,
      minFovDeg: preset.minFovDeg,
      maxFovDeg: preset.maxFovDeg,
      fill: preset.fill,
      style: styleKey,
      mic: preset.mic,
      custom: true,
    };
    Object.assign(entry, overrideData);
    return saveViewpoint(entry);
  }

  function deleteViewpoint(id) {
    const index = (current.viewpoints ?? []).findIndex((vp) => vp && vp.id === id);
    if (index < 0) throw new Error(`deleteViewpoint: unknown viewpoint id "${id}"`);
    const victim = current.viewpoints[index];
    const data = rawDataClone();
    data.viewpoints.splice(index, 1);
    persistValidated(data, 'deleteViewpoint');
    return clone(victim);
  }

  function resetDefaults() {
    if (storage && typeof storage.removeItem === 'function') {
      try {
        storage.removeItem(storageKey);
      } catch {
        /* ignore storage errors; defaults are still restored in memory below */
      }
    }
    const restored = {
      schema: 1,
      viewpoints: clone(baseSnapshot.viewpoints ?? []),
    };
    validateData(restored);
    current = restored;
    if (!storage || typeof storage.removeItem !== 'function') {
      try {
        storage?.setItem?.(storageKey, JSON.stringify(restored));
      } catch {
        /* ignore */
      }
    }
    notify('resetDefaults');
    return rawDataClone();
  }

  function exportJson() {
    return JSON.stringify(rawDataClone(), null, 2);
  }

  function importJson(text) {
    if (typeof text !== 'string' || text.length === 0) {
      throw new TypeError('importJson: a JSON string is required');
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(`importJson: invalid JSON (${error.message})`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schema !== 1 || !Array.isArray(parsed.viewpoints)) {
      throw new RangeError('importJson: data must be { schema: 1, viewpoints: [...] }');
    }
    const data = {
      schema: 1,
      viewpoints: clone(parsed.viewpoints),
    };
    return persistValidated(data, 'importJson');
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('subscribe: listener must be a function');
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  return Object.freeze({
    storageKey,
    getRawData,
    listViewpoints,
    getViewpoint,
    saveViewpoint,
    createViewpoint,
    deleteViewpoint,
    resetDefaults,
    exportJson,
    importJson,
    subscribe,
  });
}
