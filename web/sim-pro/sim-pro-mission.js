// Simulation Pro missions: the Fleet catalog (shipped and saved) and how to fly one.
// No DOM work at import time.
import {
  createFleetStore, buildMissionHandoff, DEFAULT_MISSIONS, DEFAULT_PAYLOADS,
} from '../../src/ui/fleet/mission-store.js';

export const FLEET_STORAGE_KEY = 'f9soa.fleet.v1';

export function createMissionCatalog({ vehiclesFile, structuresFile, sites, storage }) {
  // Same shape Vehicle Control builds, so a mission flies the same stack from either page.
  const baseData = {
    vehicles: vehiclesFile.vehicles,
    structures: [...(structuresFile.parts ?? []), ...(vehiclesFile.structureDefinitions ?? [])],
    templates: vehiclesFile.templates ?? {},
    engineEnvelopes: vehiclesFile.engineEnvelopes,
  };
  let store = null;

  /** Re-read what Vehicle Control saved. Shipped missions and payloads are always present. */
  function reload() {
    store = createFleetStore({ baseData, sites, storage });
    const saved = storage.getItem(FLEET_STORAGE_KEY);
    if (saved) {
      try { store.importFleetJson(saved); } catch (error) {
        console.warn('[sim-pro] saved fleet ignored:', error?.message ?? error);
      }
    }
    for (const payload of DEFAULT_PAYLOADS) {
      if (!store.listPayloads().has(payload.id)) store.savePayload(payload);
    }
    for (const mission of DEFAULT_MISSIONS) {
      if (!store.listMissions().has(mission.id)) store.saveMission(mission);
    }
  }
  reload();

  /** Shipped missions first, in their shipped order, then the user's own. */
  function list() {
    const all = store.listMissions();
    const shipped = DEFAULT_MISSIONS.map((m) => all.get(m.id));
    return [...shipped, ...[...all.values()].filter((m) => !DEFAULT_MISSIONS.some((d) => d.id === m.id))];
  }

  return {
    reload,
    list,
    has: (id) => store.listMissions().has(id),
    handoff(id) {
      reload();
      return buildMissionHandoff(store, id, { baseData, sites });
    },
    vehicleName(id) {
      if (id === 'fh') return 'Falcon Heavy';
      if (id === 'f9b5') return 'Falcon 9';
      return String(store.listVehicles().get(id)?.name ?? id).replace(/\s*\([^)]*\)\s*$/, '');
    },
  };
}
