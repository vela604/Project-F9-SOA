// Fairing parachute canopy in the 3D manager, live and through Simulation Pro replay.
import { test, assert } from '../harness.mjs';
import { createScenario } from '../../src/sim/scenarios.js';
import { stepSimulation } from '../../src/sim/core.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';
import { createFloatingOrigin } from '../../src/render/floating-origin.js';
import { createVehicleMeshManager } from '../../src/render/models/vehicle-mesh.js';
import { createReplayRecorder } from '../../web/sim-pro/sim-pro-replay.js';
import { loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { THREE, Scene } from './three-stub.mjs';

const find = (node, name) => (node.name === name ? node : (node.children ?? []).map((c) => find(c, name)).find(Boolean) ?? null);

test('parachute canopy spawns with chuteState, replays, and is removed when collapsed', () => {
  const s = createScenario('staging-gate', { data: loadVehicleData(), sites: loadSitesFile() });
  let fraction = 0;
  s.session.chuteState = (id) => (id === s.body.id ? { fraction } : null);
  const scene = new Scene();
  const manager = createVehicleMeshManager({ THREE, scene, segments: 8 });
  const origin = createFloatingOrigin(s.body.r);
  manager.sync(s.sim, s.session, origin);
  assert.equal(find(scene, 'fairing-parachute'), null);
  fraction = 1;
  manager.sync(s.sim, s.session, origin);
  assert.ok(find(scene, 'fairing-parachute'));

  const recorder = createReplayRecorder();
  recorder.capture(s.sim, s.session);
  fraction = 0;
  for (let i = 0; i < 16; i += 1) stepSimulation(s.sim);
  recorder.capture(s.sim, s.session);
  const { startS, endS } = recorder.range();
  const mid = recorder.buildReplayFrame((startS + endS) / 2);
  assert.ok(Math.abs(mid.session.chuteState(s.body.id).fraction - 0.5) < 0.05);

  manager.sync(s.sim, s.session, origin);
  assert.equal(find(scene, 'fairing-parachute'), null);
});
