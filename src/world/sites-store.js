/**
 * ZADS Ground Control — shared ground-asset store (pure JS, zero DOM, zero `node:`).
 *
 * Owns launch pads, landing zones, ASDS droneships and ocean recovery zones as a single
 * localStorage-persisted SSOT. `web/bases.html` edits it, and `web/fleet.html`,
 * `web/sim-full.html` & `web/sim-minimal.html` wrap `data/sites.json` with `loadSitesData()`
 * so custom assets flow live into Vehicle Control missions and the 3D simulator scenery.
 */

import { DEG, toSI } from '../config/units.js';
import { createSitesRegistry, oceanAreaContains } from './sites.js';

export const SITES_STORAGE_KEY = 'f9soa.sites.v1';

export const GROUND_ASSET_PRESETS = Object.freeze({
  strongbackPad: Object.freeze({
    type: 'launchPad',
    padStyle: 'strongback',
    parts: Object.freeze(['tower', 'strongback', 'clamps', 'flameTrench']),
    compatibleVehicles: Object.freeze(['f9b5', 'fh']),
    alt: 5,
    heading: 90,
    contactAltM: 4.5,
  }),
  heavyStrongbackPad: Object.freeze({
    type: 'launchPad',
    padStyle: 'heavy-strongback',
    parts: Object.freeze(['tower', 'fssTower', 'strongback', 'clamps', 'flameTrench']),
    compatibleVehicles: Object.freeze(['fh', 'f9b5']),
    alt: 5,
    heading: 90,
    contactAltM: 4.5,
  }),
  mechazillaPad: Object.freeze({
    type: 'launchPad',
    padStyle: 'mechazilla',
    parts: Object.freeze(['launchMount', 'catchTower', 'catchArms']),
    compatibleVehicles: Object.freeze(['starship']),
    alt: 3,
    heading: 95,
    contactAltM: 82.0,
  }),
  landingZone: Object.freeze({
    type: 'landingZone',
    padStyle: null,
    parts: Object.freeze(['landingPad']),
    compatibleVehicles: Object.freeze(['f9b5', 'fh']),
    alt: 3,
    heading: 0,
    contactAltM: 0.5,
  }),
  droneship: Object.freeze({
    type: 'droneship',
    padStyle: null,
    positionMode: 'dynamic',
    parts: Object.freeze(['deck', 'thrusters', 'octagrabber']),
    compatibleVehicles: Object.freeze(['f9b5', 'fh']),
    alt: 0,
    heading: 90,
    contactAltM: 6.0,
  }),
});

const PRESET_DEFAULTS = Object.freeze({
  strongbackPad: Object.freeze({ prefix: 'pad-', name: 'New Falcon Strongback Pad' }),
  heavyStrongbackPad: Object.freeze({ prefix: 'heavy-pad-', name: 'New LC-39A Heavy Pad' }),
  mechazillaPad: Object.freeze({ prefix: 'mechazilla-', name: 'New Mechazilla Catch Tower' }),
  landingZone: Object.freeze({ prefix: 'lz-', name: 'New Landing Zone' }),
  droneship: Object.freeze({ prefix: 'asds-', name: 'New ASDS Droneship' }),
});

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

function normalizeBase(baseData) {
  const source = baseData && typeof baseData === 'object' ? clone(baseData) : {};
  if (!Array.isArray(source.sites)) source.sites = [];
  if (!Array.isArray(source.oceanAreas)) source.oceanAreas = [];
  if (source.schema === undefined) source.schema = 1;
  else source.schema = 1;
  return source;
}

/**
 * Load ground data with localStorage overrides if valid, falling back safely to the shipped
 * `data/sites.json` clone when storage is empty, corrupt or fails registry validation.
 */
export function loadSitesData(baseSitesJson, storage = null, storageKey = SITES_STORAGE_KEY) {
  const base = normalizeBase(baseSitesJson);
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
        if (parsed && parsed.schema === 1 && Array.isArray(parsed.sites)) {
          const candidate = {
            ...parsed,
            schema: 1,
            sites: parsed.sites,
            oceanAreas: Array.isArray(parsed.oceanAreas) ? parsed.oceanAreas : [],
          };
          createSitesRegistry(candidate);
          return clone(candidate);
        }
      } catch {
        /* corrupt or invalid override: fall back to shipped defaults */
      }
    }
  }
  return base;
}

/**
 * Create the shared Ground Control store.
 * @param {object} options
 * @param {object} options.baseData  parsed data/sites.json
 * @param {object|null} [options.storage]  localStorage-compatible storage
 * @param {string} [options.storageKey]
 */
export function createGroundStore({ baseData, storage = null, storageKey = SITES_STORAGE_KEY } = {}) {
  const base = normalizeBase(baseData);
  const baseSnapshot = clone(base);
  let current = loadSitesData(base, storage, storageKey);
  const listeners = new Set();

  const rawDataClone = () => ({
    schema: 1,
    sites: clone(current.sites ?? []),
    oceanAreas: clone(current.oceanAreas ?? []),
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
      sites: clone(Array.isArray(data.sites) ? data.sites : []),
      oceanAreas: clone(Array.isArray(data.oceanAreas) ? data.oceanAreas : []),
    };
    // Validate through the canonical registry BEFORE committing anything.
    createSitesRegistry(normalized);
    current = normalized;
    try {
      storage?.setItem?.(storageKey, JSON.stringify(normalized));
    } catch {
      /* private mode / quota: keep the in-memory SSOT */
    }
    notify(type);
    return rawDataClone();
  }

  function placeDynamicDroneship(entry) {
    const areas = Array.isArray(current.oceanAreas) ? current.oceanAreas : [];
    if (areas.length === 0) return; // registry validation will report the missing ocean zone
    const hasCoords = typeof entry.lat === 'number' && Number.isFinite(entry.lat)
      && typeof entry.lon === 'number' && Number.isFinite(entry.lon);

    const builtAreas = createSitesRegistry({ schema: 1, sites: [], oceanAreas: clone(areas) }).oceanAreas;
    const containingArea = hasCoords
      ? builtAreas.find((area) => oceanAreaContains(area, toSI(entry.lat, DEG), toSI(entry.lon, DEG))) ?? null
      : null;
    let chosenRaw = areas.find((area) => area && area.id === entry.oceanAreaId) ?? null;
    if (!chosenRaw) {
      const containingId = containingArea?.id ?? null;
      chosenRaw = areas.find((area) => area && area.id === containingId) ?? areas[0];
    }
    if (!chosenRaw) return;
    if (!entry.oceanAreaId || !areas.some((area) => area && area.id === entry.oceanAreaId)) {
      entry.oceanAreaId = chosenRaw.id;
    }

    const selectedBuilt = builtAreas.find((area) => area.id === chosenRaw.id) ?? null;
    const insideSelected = Boolean(
      hasCoords
      && selectedBuilt
      && oceanAreaContains(selectedBuilt, toSI(entry.lat, DEG), toSI(entry.lon, DEG)),
    );
    if (!insideSelected) {
      if (typeof chosenRaw.lat === 'number' && Number.isFinite(chosenRaw.lat)) entry.lat = chosenRaw.lat;
      if (typeof chosenRaw.lon === 'number' && Number.isFinite(chosenRaw.lon)) entry.lon = chosenRaw.lon;
    }
  }

  function getRawData() {
    return rawDataClone();
  }

  function getRegistry() {
    return createSitesRegistry(rawDataClone());
  }

  function listSites(type = null) {
    const sites = clone(current.sites ?? []);
    if (type === null || type === undefined) return sites;
    return sites.filter((site) => site.type === type);
  }

  function getSite(id) {
    const found = (current.sites ?? []).find((site) => site && site.id === id);
    return found ? clone(found) : null;
  }

  function saveSite(entry) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new TypeError('saveSite: entry must be an object');
    }
    if (typeof entry.id !== 'string' || entry.id.length === 0) {
      throw new RangeError('sites: site id must be a non-empty string');
    }
    const candidate = clone(entry);
    if (candidate.type === 'droneship' && candidate.positionMode === 'dynamic') {
      placeDynamicDroneship(candidate);
    }
    const data = rawDataClone();
    const index = data.sites.findIndex((site) => site && site.id === candidate.id);
    if (index >= 0) data.sites[index] = candidate;
    else data.sites.push(candidate);
    persistValidated(data, 'saveSite');
    return clone(candidate);
  }

  function nextUniqueId(prefix) {
    const used = new Set([
      ...(current.sites ?? []).map((site) => site?.id),
      ...(current.oceanAreas ?? []).map((area) => area?.id),
    ]);
    let n = 1;
    while (used.has(`${prefix}${n}`)) n += 1;
    return `${prefix}${n}`;
  }

  function createSiteFromPreset(presetKey, overrides = {}) {
    const preset = GROUND_ASSET_PRESETS[presetKey];
    const defaults = PRESET_DEFAULTS[presetKey];
    if (!preset || !defaults) throw new RangeError(`createSiteFromPreset: unknown preset "${presetKey}"`);
    if (overrides !== undefined && (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides))) {
      throw new TypeError('createSiteFromPreset: overrides must be an object');
    }
    const overrideData = overrides ? clone(overrides) : {};
    const id = typeof overrideData.id === 'string' && overrideData.id.length > 0
      ? overrideData.id
      : nextUniqueId(defaults.prefix);

    let lat = 28.562;
    let lon = -80.577;
    let oceanAreaId;
    if (presetKey === 'droneship') {
      const areas = current.oceanAreas ?? [];
      if (areas.length === 0) {
        throw new Error('createSiteFromPreset: no ocean recovery zone available for a droneship');
      }
      const requestedId = typeof overrideData.oceanAreaId === 'string' ? overrideData.oceanAreaId : null;
      const area = areas.find((item) => item && item.id === requestedId) ?? areas[0];
      oceanAreaId = area.id;
      lat = area.lat;
      lon = area.lon;
    } else {
      const sites = current.sites ?? [];
      const anchor = presetKey === 'strongbackPad'
        ? sites.find((site) => site?.type === 'launchPad' && site.padStyle !== 'mechazilla' && site.padStyle !== 'heavy-strongback')
          ?? sites.find((site) => site?.type === 'launchPad')
        : presetKey === 'heavyStrongbackPad'
          ? sites.find((site) => site?.type === 'launchPad' && site.padStyle === 'heavy-strongback')
            ?? sites.find((site) => site?.type === 'launchPad')
          : presetKey === 'mechazillaPad'
            ? sites.find((site) => site?.type === 'launchPad' && (site.padStyle === 'mechazilla' || site.id === 'launch-starship-tx'))
              ?? sites.find((site) => site?.type === 'launchPad')
            : sites.find((site) => site?.type === 'landingZone')
              ?? sites.find((site) => site?.type === 'launchPad');
      if (anchor && typeof anchor.lat === 'number' && Number.isFinite(anchor.lat)) lat = anchor.lat;
      if (anchor && typeof anchor.lon === 'number' && Number.isFinite(anchor.lon)) lon = anchor.lon;
    }

    const entry = {
      id,
      name: defaults.name,
      type: preset.type,
      padStyle: preset.padStyle ?? null,
      positionMode: preset.positionMode ?? (preset.type === 'droneship' ? 'dynamic' : 'fixed'),
      lat,
      lon,
      alt: preset.alt,
      heading: preset.heading,
      contactAltM: preset.contactAltM,
      compatibleVehicles: [...preset.compatibleVehicles],
      parts: [...preset.parts],
      custom: true,
    };
    if (presetKey === 'droneship') entry.oceanAreaId = oceanAreaId;
    Object.assign(entry, overrideData);
    return saveSite(entry);
  }

  function deleteSite(id) {
    const index = (current.sites ?? []).findIndex((site) => site && site.id === id);
    if (index < 0) throw new Error(`deleteSite: unknown site id "${id}"`);
    const victim = current.sites[index];
    if (victim.type === 'launchPad') {
      const remainingLaunchPads = current.sites.filter((site, i) => i !== index && site.type === 'launchPad').length;
      if (remainingLaunchPads === 0) {
        throw new Error('deleteSite: cannot delete the last launch pad (at least one launch pad is required)');
      }
    }
    const data = rawDataClone();
    data.sites.splice(index, 1);
    persistValidated(data, 'deleteSite');
    return clone(victim);
  }

  function listOceanAreas() {
    return clone(current.oceanAreas ?? []);
  }

  function saveOceanArea(area) {
    if (!area || typeof area !== 'object' || Array.isArray(area)) {
      throw new TypeError('saveOceanArea: ocean area must be an object');
    }
    if (typeof area.id !== 'string' || area.id.length === 0) {
      throw new RangeError('saveOceanArea: ocean area id must be a non-empty string');
    }
    const candidate = clone(area);
    if (candidate.alt === undefined) candidate.alt = 0;
    const data = rawDataClone();
    const index = data.oceanAreas.findIndex((item) => item && item.id === candidate.id);
    if (index >= 0) data.oceanAreas[index] = candidate;
    else data.oceanAreas.push(candidate);
    persistValidated(data, 'saveOceanArea');
    return clone(candidate);
  }

  function deleteOceanArea(id) {
    const index = (current.oceanAreas ?? []).findIndex((area) => area && area.id === id);
    if (index < 0) throw new Error(`deleteOceanArea: unknown ocean area id "${id}"`);
    const victim = current.oceanAreas[index];
    const data = rawDataClone();
    data.oceanAreas.splice(index, 1);
    const remaining = data.oceanAreas;
    const remainingBuilt = remaining.length > 0
      ? createSitesRegistry({ schema: 1, sites: [], oceanAreas: clone(remaining) }).oceanAreas
      : [];
    const registry = getRegistry();
    const orphan = registry.byType('droneship').find((ship) => !remainingBuilt.some(
      (area) => oceanAreaContains(area, ship.frame.lat, ship.frame.lon),
    ));
    if (orphan) {
      throw new Error(
        `deleteOceanArea: cannot delete ocean zone "${victim.name ?? id}" because droneship "${orphan.id}" would be outside every remaining ocean zone`,
      );
    }
    persistValidated(data, 'deleteOceanArea');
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
      sites: clone(baseSnapshot.sites ?? []),
      oceanAreas: clone(baseSnapshot.oceanAreas ?? []),
    };
    createSitesRegistry(restored);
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
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schema !== 1 || !Array.isArray(parsed.sites)) {
      throw new RangeError('importJson: data must be { schema: 1, sites: [...] }');
    }
    const data = {
      schema: 1,
      sites: clone(parsed.sites),
      oceanAreas: Array.isArray(parsed.oceanAreas) ? clone(parsed.oceanAreas) : [],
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
    getRegistry,
    listSites,
    getSite,
    saveSite,
    createSiteFromPreset,
    deleteSite,
    listOceanAreas,
    saveOceanArea,
    deleteOceanArea,
    resetDefaults,
    exportJson,
    importJson,
    subscribe,
  });
}
