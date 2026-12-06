import { test, assert } from '../harness.mjs';
import { DT, EARTH } from '../../src/config/constants.js';
import { createAssembly } from '../../src/vehicle/assembly.js';
import { wirePropellantFeed } from '../../src/vehicle/feed-binding.js';
import { resolveEngine } from '../../src/parts/engines.js';
import { createCommandBus } from '../../src/sim/bus.js';
import { assembleForces, coreCommandHandlers, createSimulation, runTicks } from '../../src/sim/core.js';
import { createEventLog } from '../../src/sim/events.js';
import { createPropulsion } from '../../src/sim/propulsion.js';
import { addBody, createBody, createSimState } from '../../src/sim/state.js';
import { buildOne, loadVehicleData } from '../vehicle/vehicle-data.mjs';

function makeRig() {
  const built = buildOne(loadVehicleData(), 'f9b5');
  const wiring = wirePropellantFeed(built.assembly);
  const plant = createPropulsion({ feed: wiring.feed });
  const events = createEventLog();
  const bus = createCommandBus({ handlers: { ...coreCommandHandlers(), ...plant.handlers } });
  const state = createSimState();
  const body = createBody({ id: 'f9', assembly: built.assembly, r: [EARTH.a + 5, 0, 0], v: [0, 0, 0] });
  addBody(state, body);
  const sim = createSimulation({
    state,
    events,
    engineInput: plant.throttle,
    engineGimbal: plant.gimbal,
    hooks: { commands: bus.dispatch, actuators: plant.actuators, feed: plant.feedTick },
  });
  plant.ensure(body);
  const stageEngines = plant.snapshot().filter((e) => e.engineTypeId === 'merlin-1d');
  return { built, wiring, plant, bus, sim, body, events, state, stageEngines };
}

test('feed wiring: tanks and engines of one stage are routed, the mass cache reads the feed, and O/F is reported', () => {
  const built = buildOne(loadVehicleData(), 'f9b5');
  const massBefore = built.assembly.massProperties().mass;
  const wiring = wirePropellantFeed(built.assembly);
  assert.equal(wiring.tankIds.length, 4, 'two stage-1 tanks and two stage-2 tanks');
  assert.equal(wiring.engineIds.length, 10, 'nine Merlin 1D plus one Merlin Vacuum');
  assert.deepEqual(wiring.skippedEngineIds, []);
  const massAfter = built.assembly.massProperties().mass;
  assert.ok(Math.abs(massAfter - massBefore) / massBefore < 1e-9, `mass unchanged by wiring: ${massBefore} -> ${massAfter}`);

  const snapshot = wiring.feed.snapshot();
  assert.equal(snapshot.routes.length, 10 * 2, 'each engine is routed to the fuel and oxidizer tank of its stage');
  assert.ok(snapshot.engines.every((engine) => engine.mixtureRatio > 0));
  const merlin = snapshot.engines.find((engine) => engine.engineTypeId === 'merlin-1d');
  assert.equal(merlin.mixtureRatioSource, 'propellant-reference', 'unverified record O/F uses the explicit catalog reference');
  assert.equal(wiring.feed.validate().ok, true);
  assert.deepEqual(wiring.feed.unboundMassTankIds(), []);
});

test('propulsion: engines follow the S07 state machine and gimbals stay inside the engine envelope', () => {
  const { bus, sim, plant, events, stageEngines } = makeRig();
  const engine = stageEngines[0].engineId;
  const throttleTarget = 0.75; // inside Merlin's established 0.60..1.0 band
  bus.send('engine.run', { bodyId: 'f9', engineId: engine, run: true, throttle: throttleTarget }, { tick: 0, source: 'manual' });
  runTicks(sim, 2);
  let runtime = plant.runtimeOf('f9', engine);
  assert.equal(runtime.state.phase, 'starting');
  assert.ok(runtime.state.massFlowFraction > 0 && runtime.state.massFlowFraction < throttleTarget);
  const startupS = resolveEngine('merlin-1d', { acceptLegacy: true }).startupS;
  runTicks(sim, Math.ceil(startupS / DT) + 2);
  runtime = plant.runtimeOf('f9', engine);
  assert.equal(runtime.state.phase, 'running');
  assert.ok(Math.abs(runtime.state.massFlowFraction - throttleTarget) < 1e-9);
  assert.equal(events.count('engine.ignition'), 1);
  assert.equal(events.count('engine.startup_complete'), 1);

  bus.send('engine.gimbal', { bodyId: 'f9', engineId: engine, pitch: 1, yaw: 0 }, { tick: sim.state.tick, source: 'manual' });
  runTicks(sim, 400);
  const spec = runtime.gimbalSpec;
  const gimbal = plant.gimbal('f9', engine);
  assert.ok(Math.abs(gimbal.yaw) < 1e-9);
  assert.ok(gimbal.pitch <= spec.max + 1e-12);
  assert.ok(Math.abs(gimbal.pitch - spec.max) < 1e-6, `gimbal settles on the envelope: ${gimbal.pitch} vs ${spec.max}`);

  // circular envelope: a diagonal command keeps the vector length at the limit, not 2x it
  bus.send('engine.gimbal', { bodyId: 'f9', engineId: engine, pitch: 1, yaw: 1 }, { tick: sim.state.tick, source: 'manual' });
  runTicks(sim, 400);
  const diagonal = plant.gimbal('f9', engine);
  assert.ok(Math.hypot(diagonal.pitch, diagonal.yaw) <= spec.max + 1e-6);
});

test('propulsion: a gimballed engine tilts its thrust and the torque follows the gimbal sign', () => {
  const built = buildOne(loadVehicleData(), 'f9b5');
  const state = createSimState();
  const body = createBody({ id: 'f9', assembly: built.assembly, r: [EARTH.a + 5, 0, 0], v: [0, 0, 0] });
  addBody(state, body);
  const sim = createSimulation({ state, engineInput: () => 1, engineGimbal: () => ({ pitch: 0.1, yaw: 0 }) });
  const f = assembleForces(sim, body);
  const comZ = body.comRoot[2];
  assert.ok(comZ > 0 && comZ > 0.2, 'the COM sits above the engine plane');
  assert.ok(f.thrustBody[0] > 0, 'positive pitch tilts the thrust toward +X');
  assert.ok(f.thrustTorque[1] < 0, 'a thrust toward +X at an engine below the COM pitches the nose toward -X');

  // The S12 helper agrees with the core convention.
  const gimbalFree = createSimulation({ state, engineInput: () => 1 });
  const straight = assembleForces(gimbalFree, body);
  assert.ok(Math.abs(straight.thrustBody[0]) < 1e-6);
  assert.ok(straight.thrustBody[2] > 0);
});

test('propulsion: running engines drain their stage tanks, update assembly mass and keep the mixture ratio', () => {
  const { bus, sim, plant, body, built, stageEngines, wiring } = makeRig();
  const before = {
    mass: built.assembly.massProperties().mass,
    tanks: wiring.feed.snapshot().tanks,
  };
  for (const engine of stageEngines) {
    bus.send('engine.run', { bodyId: 'f9', engineId: engine.engineId, run: true, throttle: 1 }, { tick: 0, source: 'script' });
  }
  runTicks(sim, 400); // 5 s of full-flow stage-1 burn
  const after = {
    mass: built.assembly.massProperties().mass,
    tanks: wiring.feed.snapshot().tanks,
  };
  const stageTankIds = new Set(stageEngines.length > 0 ? before.tanks.filter((t) => t.domain === 's1').map((t) => t.id) : []);
  const burned = (snapshotTanks) => snapshotTanks.filter((t) => stageTankIds.has(t.id)).reduce((sum, t) => sum + t.propellantMassKg, 0);
  assert.ok(burned(before.tanks) - burned(after.tanks) > 1000, 'stage-1 propellant is consumed');
  assert.ok(after.mass < before.mass - 1000, 'assembly mass follows the propellant draw');
  assert.ok(Math.abs(body.mass - after.mass) / after.mass < 1e-12, 'the body mass was refreshed from the assembly');
  const fuelBurned = before.tanks.filter((t) => stageTankIds.has(t.id)).reduce((s, t) => s + t.fuelMassKg, 0)
    - after.tanks.filter((t) => stageTankIds.has(t.id)).reduce((s, t) => s + t.fuelMassKg, 0);
  const oxBurned = before.tanks.filter((t) => stageTankIds.has(t.id)).reduce((s, t) => s + t.oxidizerMassKg, 0)
    - after.tanks.filter((t) => stageTankIds.has(t.id)).reduce((s, t) => s + t.oxidizerMassKg, 0);
  const ratio = oxBurned / fuelBurned;
  const expected = wiring.feed.snapshot().engines.find((e) => e.engineTypeId === 'merlin-1d').mixtureRatio;
  assert.ok(Math.abs(ratio - expected) / expected < 1e-6, `burned O/F ${ratio} vs ${expected}`);
  assert.ok(plant.snapshot().every((e) => e.phase === 'running' || e.phase === 'off'));
});

test('propulsion: a starved engine is shut down through the feed and the event log records it', () => {
  const { bus, sim, plant, events, stageEngines, wiring } = makeRig();
  for (const engine of stageEngines) {
    bus.send('engine.run', { bodyId: 'f9', engineId: engine.engineId, run: true, throttle: 1 }, { tick: 0, source: 'script' });
  }
  runTicks(sim, 2);
  const fuelTank = wiring.feed.snapshot().tanks.find((t) => t.domain === 's1' && t.fuelMassKg > 0);
  wiring.feed.setTankMasses(fuelTank.id, { fuelMass: 0 });
  runTicks(sim, 2);
  assert.ok(events.count('propellant.starvation') > 0, 'starvation is reported');
  assert.equal(events.count('engine.shutdown_requested'), stageEngines.length);
  for (const engine of stageEngines) {
    assert.equal(plant.runtimeOf('f9', engine.engineId).run, false, 'the plant stopped commanding the engine on');
  }
});
