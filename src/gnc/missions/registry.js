// Mission registry: maps main-level guidance system id -> supported vehicles, parameter schema,
// UI metadata, body applicability, and block pipeline builder.
// A new mission that reuses blocks is a new entry here with its vehicle scope and parameter bundle.

import { createF9b5Ascent } from '../blocks/ascent/f9b5-ascent.js';
import {
  F9B5_ASCENT_SCHEMA,
  F9B5_ASCENT_IMPORTANT_FIELDS,
  F9B5_ASCENT_FIELD_META,
} from '../params/f9b5-ascent.js';
import { defaultsOf, validateParams } from '../params/schema.js';
import { createMissionExecutive } from './executive.js';

const KNOWN_SHIPPED_VEHICLES = Object.freeze(['f9b5', 'fh', 'legacy']);

export const MISSIONS = Object.freeze({
  'f9b5-ascent-test1': Object.freeze({
    id: 'f9b5-ascent-test1',
    name: 'F9B5 Ascent Test #1',
    description: 'Open-loop sinusoidal pitch kick in biased plane, then zero-AoA/sideslip PID hold to MECO.',
    vehicles: Object.freeze(['f9b5']),
    schema: F9B5_ASCENT_SCHEMA,
    importantFields: F9B5_ASCENT_IMPORTANT_FIELDS,
    fieldMeta: F9B5_ASCENT_FIELD_META,
    hiddenFromUi: false,
    // Single-core F9 stack only: excludes Falcon Heavy (core + side boosters) and post-staging bodies.
    appliesTo: (d) => Boolean(d?.stages?.includes('s1') && d.stages.includes('s2') && !d.stages.includes('core')),
    build: (params) => [createF9b5Ascent(params)],
  }),
});

/** Read a registered mission entry by id (or null if unknown). */
export function getMissionMeta(missionId) {
  return Object.hasOwn(MISSIONS, missionId) ? MISSIONS[missionId] : null;
}

/** Default parameter bundle for a registered main-level mission. */
export function getMissionDefaults(missionId) {
  const mission = getMissionMeta(missionId);
  if (!mission) throw new RangeError('unknown GNC mission "' + missionId + '"');
  return mission.schema ? defaultsOf(mission.schema) : {};
}

/** Validate parameter overrides for a registered mission without throwing. */
export function validateMissionParams(missionId, overrides = {}) {
  const mission = getMissionMeta(missionId);
  if (!mission) return { ok: false, values: {}, errors: [{ key: '_mission', message: 'Unknown GNC mission "' + missionId + '"' }] };
  if (!mission.schema) return { ok: true, values: {}, errors: [] };
  return validateParams(mission.schema, overrides);
}

/**
 * List all main-level guidance systems compatible with the selected vehicle (and optional stack descriptor).
 * - Shipped vehicles match strictly via explicit mission.vehicles list.
 * - Custom vehicles created in Vehicle Control also match if their live stack satisfies mission.appliesTo.
 */
export function listMissionsForVehicle(vehicleId, descriptor = null) {
  const out = [];
  const isKnownShipped = typeof vehicleId === 'string' && KNOWN_SHIPPED_VEHICLES.includes(vehicleId);
  for (const mission of Object.values(MISSIONS)) {
    if (mission.hiddenFromUi === true) continue;
    let compatible = false;
    if (typeof vehicleId === 'string' && vehicleId.length > 0) {
      if (Array.isArray(mission.vehicles) && mission.vehicles.includes(vehicleId)) {
        compatible = true;
      } else if (!isKnownShipped && descriptor && mission.appliesTo(descriptor)) {
        compatible = true;
      }
    } else if (descriptor) {
      compatible = mission.appliesTo(descriptor);
    } else {
      compatible = true;
    }
    if (!compatible) continue;
    out.push({
      id: mission.id,
      name: mission.name ?? mission.id,
      description: mission.description ?? '',
      vehicles: mission.vehicles ?? [],
      schema: mission.schema ?? {},
      importantFields: mission.importantFields ?? [],
      fieldMeta: mission.fieldMeta ?? {},
      stackReady: descriptor ? mission.appliesTo(descriptor) : true,
    });
  }
  return out;
}

/** Session/controller GNC factory: (bodyId, role, descriptor) => executive. */
export function createGncFactory(missionId, { params = {} } = {}) {
  const mission = getMissionMeta(missionId);
  if (!mission) throw new RangeError('unknown GNC mission "' + missionId + '"');
  return (bodyId, role, descriptor) => createMissionExecutive({
    id: missionId,
    blocks: mission.appliesTo(descriptor) ? mission.build(params) : [],
  });
}
