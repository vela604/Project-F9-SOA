import { test, assert } from '../harness.mjs';
import { SECONDS, TICKS } from '../../src/config/constants.js';
import { createCommandBus } from '../../src/sim/bus.js';
import { createAscentScript } from '../../src/sim/ascent-script.js';
import { createSimulation, coreCommandHandlers, stepSimulation } from '../../src/sim/core.js';
import { createEventLog } from '../../src/sim/events.js';
import { createPropulsion } from '../../src/sim/propulsion.js';
import { createScenarioWorld } from '../../src/sim/runner-node.js';
import {
  captureSnapshot,
  createQuicksave,
  restoreSnapshot,
  busContributor,
  controlsContributor,
  eventsContributor,
  feedContributor,
  propulsionContributor,
  scriptContributor,
} from '../../src/sim/snapshot.js';
import { hashState } from '../../src/sim/state.js';

// Two identical worlds from the same builder: A is snapshotted mid-run and continued; B is
// restored from that snapshot and continues from the same tick. The hashes must agree exactly.
function world() {
  return createScenarioWorld({ vehicleId: 'f9b5', siteId: 'launch-f9-fl', scenarioId: 'pad' });
}

function contributorsOf(w) {
  return [
    propulsionContributor(w.plant),
    feedContributor(w.feed),
    busContributor(w.bus),
    eventsContributor(w.events),
    controlsContributor(),
    scriptContributor(w.script),
  ];
}

function addAscentScript(w) {
  const burn = w.built.info.burns[0];
  w.script = createAscentScript({ bus: w.bus, assembly: w.built.assembly, bodyId: w.vehicleId, stageTags: burn.burning });
  w.sim.config.hooks.commands = [w.script.hook, w.bus.dispatch];
  w.sim.config.hooks.actuators = [(sim) => w.plant.actuators(sim)];
  return w;
}

test('snapshot: quicksave mid-ascent then quickload continues bit-identically', () => {
  const a = addAscentScript(world());
  const splitTick = TICKS(9);
  for (let i = 0; i < splitTick; i += 1) stepSimulation(a.sim);
  assert.ok(SECONDS(a.sim.state.tick) >= a.script.program.holdDownS, 'the run is past clamp release');
  assert.ok(a.sim.state.bodies.get('f9b5').flight?.liftedOff === true, 'the vehicle has lifted off');

  const snapshot = captureSnapshot(a.sim, { contributors: contributorsOf(a), meta: { label: 'mid-ascent' } });
  const snapshotTick = a.sim.state.tick;
  const snapshotHash = hashState(a.sim.state);
  assert.equal(snapshot.tick, snapshotTick);
  assert.equal(snapshot.meta.label, 'mid-ascent');

  // The snapshot holds no live references: mutate A hard, the snapshot must not move.
  a.sim.state.bodies.get('f9b5').r[2] += 500;
  assert.notEqual(hashState(a.sim.state), snapshotHash);
  a.sim.state.bodies.get('f9b5').r[2] -= 500;
  assert.equal(hashState(a.sim.state), snapshotHash);

  // Continue A and restore B from the same tick.
  const b = addAscentScript(world());
  restoreSnapshot(b.sim, snapshot, { contributors: contributorsOf(b), resolveSite: b.site });

  assert.equal(hashState(b.sim.state), snapshotHash, 'the restored state matches the saved state');
  assert.deepEqual(b.plant.snapshot(), a.plant.snapshot());
  assert.deepEqual(b.feed.snapshot().tanks, a.feed.snapshot().tanks);
  assert.deepEqual(b.bus.snapshot(), a.bus.snapshot());
  assert.deepEqual(b.events.toJSON(), a.events.toJSON());

  for (let i = 0; i < TICKS(4); i += 1) {
    stepSimulation(a.sim);
    stepSimulation(b.sim);
  }
  assert.equal(hashState(b.sim.state), hashState(a.sim.state), 'A and B diverge after the quickload');
  assert.deepEqual(b.plant.snapshot(), a.plant.snapshot());
  assert.deepEqual(b.feed.snapshot().tanks, a.feed.snapshot().tanks);
  assert.deepEqual(b.events.toJSON(), a.events.toJSON(), 'event logs diverge');
  assert.equal(b.bus.log.length, a.bus.log.length, 'command logs diverge');
});

test('snapshot: a flight-stage snapshot keeps altitude, mass and command history', () => {
  const a = addAscentScript(world());
  for (let i = 0; i < TICKS(10); i += 1) stepSimulation(a.sim);
  const quicksave = createQuicksave(a.sim, { contributors: contributorsOf(a) });
  const saved = quicksave.save('meco-ish');
  assert.equal(quicksave.has('meco-ish'), true);
  const hashAtSave = hashState(a.sim.state);
  const massAtSave = a.sim.state.bodies.get('f9b5').mass;

  for (let i = 0; i < TICKS(2); i += 1) stepSimulation(a.sim);
  assert.notEqual(hashState(a.sim.state), hashAtSave);

  quicksave.load('meco-ish');
  assert.equal(hashState(a.sim.state), hashAtSave);
  assert.equal(a.sim.state.bodies.get('f9b5').mass, massAtSave);
  assert.equal(quicksave.peek('meco-ish'), saved);
  assert.deepEqual(quicksave.labels(), ['meco-ish']);
});

test('snapshot: landing-hardware state (legs, contact detection) restores exactly', () => {
  const build = () => {
    const w = createScenarioWorld({ vehicleId: 'f9b5', siteId: 'lz-fl-1', scenarioId: 'landing-approach' });
    w.bus.send('legs.deploy', { bodyId: 'f9b5', fraction: 1 }, { tick: 0, source: 'script' });
    return w;
  };
  const a = build();
  const contributors = [controlsContributor(), busContributor(a.bus), feedContributor(a.feed), eventsContributor(a.events)];
  for (let i = 0; i < TICKS(6); i += 1) stepSimulation(a.sim);
  assert.ok(a.body.legsDeploy > 0, 'the legs have started to deploy');
  const snapshot = captureSnapshot(a.sim, { contributors });
  const savedHash = hashState(a.sim.state);

  const b = build();
  const bContributors = [controlsContributor(), busContributor(b.bus), feedContributor(b.feed), eventsContributor(b.events)];
  restoreSnapshot(b.sim, snapshot, { contributors: bContributors, resolveSite: b.site });
  assert.equal(hashState(b.sim.state), savedHash);
  assert.deepEqual(b.contact.capture(), a.contact.capture());

  for (let i = 0; i < TICKS(8); i += 1) {
    stepSimulation(a.sim);
    stepSimulation(b.sim);
  }
  assert.equal(hashState(b.sim.state), hashState(a.sim.state));
  assert.deepEqual(b.contact.capture(), a.contact.capture());
  assert.deepEqual(b.controls.capture(), a.controls.capture());
});

test('snapshot: a snapshot refuses a world with different bodies or a missing contributor', () => {
  const a = addAscentScript(world());
  stepSimulation(a.sim);
  const snapshot = captureSnapshot(a.sim, { contributors: contributorsOf(a) });

  const b = addAscentScript(world());
  assert.throws(() => restoreSnapshot(b.sim, snapshot, { contributors: contributorsOf(b).filter((c) => c.name !== 'script') }), /script/);
  assert.throws(() => restoreSnapshot(b.sim, { ...snapshot, format: 'other' }, { contributors: contributorsOf(b) }), /format/);
  assert.throws(() => restoreSnapshot(b.sim, { ...snapshot, version: 99 }, { contributors: contributorsOf(b) }), /version/);
  assert.throws(() => restoreSnapshot(b.sim, snapshot, { contributors: contributorsOf(b).filter((c) => c.name !== 'bus') }), /bus/);
});
