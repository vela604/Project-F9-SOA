// Mission registry: id -> which bodies it flies and which blocks (with parameter overrides) it runs.
// A new mission that reuses blocks is a new entry here with a different parameter bundle.

import { createF9b5Ascent } from '../blocks/ascent/f9b5-ascent.js';
import { createMissionExecutive } from './executive.js';

export const MISSIONS = Object.freeze({
  'f9b5-ascent-test1': Object.freeze({
    // Full stack only: after staging, children get an idle executive until a recovery block exists.
    appliesTo: (d) => Boolean(d?.stages?.includes('s1') && d.stages.includes('s2')),
    build: (params) => [createF9b5Ascent(params)],
  }),
});

/** Session/controller GNC factory: (bodyId, role, descriptor) => executive. */
export function createGncFactory(missionId, { params = {} } = {}) {
  const mission = MISSIONS[missionId];
  if (!mission) throw new RangeError(`unknown GNC mission "${missionId}"`);
  return (bodyId, role, descriptor) => createMissionExecutive({
    id: missionId,
    blocks: mission.appliesTo(descriptor) ? mission.build(params) : [],
  });
}
