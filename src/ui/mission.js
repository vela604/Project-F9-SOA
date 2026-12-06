// Mission loading for the sim pages (S20/S21, Plan §9.1).
//
// "Fly this" from the fleet page puts a mission id in the URL. The mission, its custom stack and its
// vehicle data live in the fleet document in localStorage; this module finds them and merges a custom
// stack's vehicle into the shipped data so `buildVehicle` sees one catalogue. It is DOM-free except
// for the default storage argument, so tests can pass a fake storage.

export const FLEET_KEY = 'f9.fleet';

/**
 * @param {URLSearchParams|string} params  page query
 * @param {object} [options]
 * @param {object|null} [options.storage]  localStorage-like (default: globalThis.localStorage)
 * @param {string} [options.key]
 * @returns {{mission:object, stack:object|null}|null}
 */
export function missionContext(params, { storage = globalThis.localStorage ?? null, key = FLEET_KEY } = {}) {
  const query = typeof params === 'string' ? new URLSearchParams(params) : params;
  const id = query?.get?.('mission');
  if (!id || !storage) return null;
  let documentData = null;
  try {
    documentData = JSON.parse(storage.getItem(key) ?? 'null');
  } catch {
    return null;
  }
  const mission = documentData?.missions?.find((entry) => entry.id === id) ?? null;
  if (!mission) return null;
  const stack = mission.stackId
    ? documentData?.stacks?.find((entry) => entry.id === mission.stackId) ?? null
    : null;
  return { mission, stack };
}

/** Merge a custom stack's vehicle data into the shipped vehicle data. */
export function mergeVehicleData(base, stack) {
  const extra = stack?.vehicle;
  if (!extra || !Array.isArray(extra.vehicles)) return base;
  return {
    ...base,
    vehicles: [...base.vehicles, ...extra.vehicles],
    engineEnvelopes: { ...base.engineEnvelopes, ...(extra.engineEnvelopes ?? {}) },
    structureDefinitions: [...(base.structureDefinitions ?? []), ...(extra.structureDefinitions ?? [])],
  };
}

/** Vehicle, site and scenario a page should load for a mission (or the URL defaults). */
export function resolveRun(params, { data, sites, mission = null, defaultVehicle = 'f9b5' } = {}) {
  const query = typeof params === 'string' ? new URLSearchParams(params) : params;
  const vehicleId = mission?.mission?.vehicleId ?? query.get('vehicle') ?? defaultVehicle;
  const siteId = mission?.mission?.siteId
    ?? query.get('site')
    ?? sites.forVehicle(vehicleId, 'launchPad')[0]?.id
    ?? sites.sites[0].id;
  const scenarioId = query.get('scenario') ?? 'pad';
  return { vehicleId, siteId, scenarioId, data: mergeVehicleData(data, mission?.stack) };
}
