// ZADS-5D Core Overhaul Batch 4 acceptance tests.
// Covers: frozen hashed runManifest + immutable ACTUATOR_SPECS, full-state hash D1,
// event bodyId / sea-level-crossing rename / separation latch inheritance, strict command
// contract and non-throwing commandAcks (A1-A15), dedicated GN2 RCS tank + rcs.pulse expiry,
// child-body provisioning and Falcon Heavy crossfeed severing on separation.
import { test, assert } from '../harness.mjs';
import {
  HARDWARE_DEFAULTS,
  ACTUATOR_SPECS,
  resolveHardwareSpecs,
} from '../../src/config/hardware-specs.js';
import {
  MANIFEST_SCHEMA_VERSION,
  createRunManifest,
  verifyRunManifest,
} from '../../src/sim/manifest.js';
import { hashState, createSimState, createBody, addBody } from '../../src/sim/state.js';
import { createSimulation, stepSimulation } from '../../src/sim/core.js';
import { createEventSystem } from '../../src/sim/events.js';
import { createFlightSession } from '../../src/sim/session.js';
import { createScenario } from '../../src/sim/scenarios.js';
import { geodeticToEcef, ecefToEci } from '../../src/frames/frames.js';
import { tankMassProperties } from '../../src/parts/tanks.js';
import { loadVehicleData, buildOne } from '../vehicle/vehicle-data.mjs';
import { loadSitesFile } from '../../src/sim/runner-node.js';

const DATA = loadVehicleData();
const SITES = loadSitesFile();
const scenario = (id, extra = {}) => createScenario(id, { data: DATA, sites: SITES, ...extra });

const ENGINE_S1 = 'skirt-eng-centre-01';
const ENGINE_S2 = 's2-skirt-eng-main-01';

// ---------------------------------------------------------------------------------------------
// Gate 1: Frozen hashed runManifest & immutable ACTUATOR_SPECS (B0 / D2).

test('ZADS-5D.1 ACTUATOR_SPECS and run manifest are deeply frozen and hashed', () => {
  assert.equal(Object.isFrozen(ACTUATOR_SPECS), true, 'ACTUATOR_SPECS must be frozen');
  assert.equal(Object.isFrozen(ACTUATOR_SPECS.legDeploy), true, 'nested legDeploy spec must be frozen');
  assert.throws(() => { ACTUATOR_SPECS.legDeploy.maxRate = 1; }, TypeError);
  assert.equal(ACTUATOR_SPECS.legDeploy.maxRate, HARDWARE_DEFAULTS.ACTUATOR_SPECS.legDeploy.maxRate);

  const originalMaxRate = ACTUATOR_SPECS.legDeploy.maxRate;
  const snapshot = resolveHardwareSpecs({ ACTUATOR_SPECS: { legDeploy: { maxRate: originalMaxRate + 0.1 } } });
  assert.equal(snapshot.ACTUATOR_SPECS.legDeploy.maxRate, originalMaxRate + 0.1);
  assert.equal(ACTUATOR_SPECS.legDeploy.maxRate, originalMaxRate, 'resolving overrides must not mutate defaults');
  assert.equal(Object.isFrozen(snapshot.ACTUATOR_SPECS.legDeploy), true, 'resolved snapshot must be frozen');

  const input = {
    scenarioId: 'pad-ready',
    vehicleId: 'f9b5',
    wind: { mode: 'steady', seed: 7, baseSpeedMps: 3, directionRad: 1.2 },
    hardwareOverrides: { ACTUATOR_SPECS: { legDeploy: { maxRate: 0.3 } } },
    faults: [{ tick: 120, type: 'engine.fail' }],
    assumptions: ['design_assumption: test'],
  };
  const manifest = createRunManifest(input);
  const twin = createRunManifest(input);
  assert.equal(manifest.schemaVersion, MANIFEST_SCHEMA_VERSION);
  assert.equal(Object.isFrozen(manifest), true, 'manifest must be frozen');
  assert.equal(Object.isFrozen(manifest.wind), true, 'nested wind must be frozen');
  assert.equal(Object.isFrozen(manifest.hardwareSpecs.ACTUATOR_SPECS.legDeploy), true, 'nested hardware specs must be frozen');
  assert.equal(Object.isFrozen(manifest.faults[0]), true, 'nested fault records must be frozen');
  assert.throws(() => { manifest.wind.seed = 9; }, TypeError);
  assert.equal(verifyRunManifest(manifest).ok, true);
  assert.equal(manifest.hash, twin.hash, 'identical inputs must produce identical manifest hashes');
  assert.equal(manifest.hash.length, 16);

  const changedSeed = createRunManifest({ ...input, wind: { ...input.wind, seed: 8 } });
  assert.notEqual(changedSeed.hash, manifest.hash, 'changing wind.seed must change the manifest hash');
  const changedHardware = createRunManifest({
    ...input,
    hardwareOverrides: { ACTUATOR_SPECS: { legDeploy: { maxRate: 0.4 } } },
  });
  assert.notEqual(changedHardware.hash, manifest.hash, 'changing hardwareOverrides must change the manifest hash');
  const forged = { ...manifest, wind: { ...manifest.wind, seed: 99 } };
  assert.equal(verifyRunManifest(forged).ok, false, 'tampering must invalidate the manifest hash');

  const sc = scenario('pad-ready', {
    wind: { mode: 'steady', seed: 11, baseSpeedMps: 4, directionRad: 0.3 },
    hardwareOverrides: { ACTUATOR_SPECS: { legDeploy: { maxRate: 0.3 } } },
  });
  assert.equal(sc.sim.manifest, sc.manifest, 'simulation must carry the scenario manifest');
  assert.equal(verifyRunManifest(sc.manifest).ok, true);
  assert.equal(sc.manifest.wind.seed, 11);
  assert.equal(sc.manifest.hardwareSpecs.ACTUATOR_SPECS.legDeploy.maxRate, 0.3);
  assert.equal(Object.isFrozen(sc.manifest), true);
});

// ---------------------------------------------------------------------------------------------
// Gate 2: Full-state hash D1.

test('ZADS-5D.2 fullStateHash tracks session controls/bus/RCS while hashState stays unchanged', () => {
  const a = scenario('pad-ready');
  const b = scenario('pad-ready');
  const sa = a.session;
  const sb = b.session;
  assert.equal(sa.fullStateHash(), sb.fullStateHash(), 'identical sessions must have identical full-state hashes');

  const stateHash0 = hashState(a.sim.state);
  let fullHash = sa.fullStateHash();
  assert.equal(sa.fullStateHash().length, 16);

  const advance = (label, mutate) => {
    mutate();
    assert.equal(hashState(a.sim.state), stateHash0, `${label}: hashState(sim.state) must remain unchanged`);
    const next = sa.fullStateHash();
    assert.notEqual(next, fullHash, `${label}: fullStateHash must change`);
    fullHash = next;
  };

  advance('one engine command', () => {
    const ack = sa.applyCommand({
      type: 'engine.ignite',
      source: 'script',
      bodyId: a.body.id,
      engineId: ENGINE_S1,
      throttle: 1,
    });
    assert.equal(ack.accepted, true);
  });

  advance('one gimbal target', () => {
    const ack = sa.applyCommand({
      type: 'engine.gimbal',
      source: 'script',
      bodyId: a.body.id,
      engineId: ENGINE_S1,
      pitch: 0.05,
      yaw: -0.02,
    });
    assert.equal(ack.accepted, true);
  });

  advance('one pending bus command', () => {
    sa.send({ type: 'engine.shutdown', source: 'script', bodyId: a.body.id, engineId: ENGINE_S1 });
    assert.equal(sa.bus.pendingCount, 1);
  });

  advance('one RCS pulse', () => {
    const ack = sa.applyCommand({
      type: 'rcs.pulse',
      source: 'script',
      bodyId: a.body.id,
      duties: { 'c1-out': 1 },
      durationTicks: 5,
    });
    assert.equal(ack.accepted, true);
  });

  assert.equal(hashState(a.sim.state), hashState(b.sim.state), 'state-only hashes remain identical');
  assert.notEqual(sa.fullStateHash(), sb.fullStateHash(), 'mutated session must differ from the untouched twin');
});

// ---------------------------------------------------------------------------------------------
// Gate 3: Event bodyId, sea-level-crossing & separation latch inheritance (S4, S5).

const eciAtAltitude = (altM) => ecefToEci(
  new Float64Array(3),
  geodeticToEcef(new Float64Array(3), Math.PI / 2, 0, altM),
  0,
);

function syntheticEventRig() {
  const sim = createSimulation({ state: createSimState({ theta0: 0 }) });
  const body = createBody({
    id: 'probe',
    massProperties: {
      mass: 1000,
      centerOfMass: [0, 0, 0],
      inertia: [1000, 0, 0, 0, 1000, 0, 0, 0, 1000],
    },
    r: eciAtAltitude(10),
    v: [0, 0, 0],
  });
  addBody(sim.state, body);
  return { sim, body, events: createEventSystem() };
}

test('ZADS-5D.3a every EventSystem event carries bodyId; altitude sea crossing is not touchdown', () => {
  // liftoff
  {
    const { sim, body, events } = syntheticEventRig();
    body.r.set(eciAtAltitude(10));
    body.v.set([0, 0, 10]);
    events.update(sim);
    const event = events.log.latest('liftoff');
    assert.ok(event, 'liftoff must be emitted');
    assert.equal(event.data.bodyId, 'probe');
  }
  // max-q
  {
    const { sim, body, events } = syntheticEventRig();
    body.r.set(eciAtAltitude(5000));
    body.v.set([700, 0, 0]);
    events.update(sim);
    sim.state.tick = 1;
    body.r.set(eciAtAltitude(9000));
    body.v.set([300, 0, 0]);
    events.update(sim);
    const event = events.log.latest('max-q');
    assert.ok(event, 'max-q must be emitted');
    assert.equal(event.data.bodyId, 'probe');
  }
  // apogee
  {
    const { sim, body, events } = syntheticEventRig();
    body.r.set(eciAtAltitude(5000));
    body.v.set([0, 0, 10]);
    events.update(sim);
    sim.state.tick = 1;
    body.r.set(eciAtAltitude(5001));
    body.v.set([0, 0, 0]);
    events.update(sim);
    const event = events.log.latest('apogee');
    assert.ok(event, 'apogee must be emitted');
    assert.equal(event.data.bodyId, 'probe');
  }
  // staging-conditions
  {
    const { sim, body, events } = syntheticEventRig();
    body.r.set(eciAtAltitude(70000));
    body.v.set([2500, 0, 0]);
    events.update(sim);
    const event = events.log.latest('staging-conditions');
    assert.ok(event, 'staging-conditions must be emitted');
    assert.equal(event.data.bodyId, 'probe');
  }
  // sea-level-crossing (COM altitude gate, no ContactTracker)
  {
    const { sim, body, events } = syntheticEventRig();
    body.r.set(eciAtAltitude(10));
    body.v.set([0, 0, -10]);
    events.update(sim);
    sim.state.tick = 1;
    body.r.set(eciAtAltitude(-1));
    events.update(sim);
    const crossing = events.log.latest('sea-level-crossing');
    assert.ok(crossing, 'sea-level-crossing must be emitted');
    assert.equal(crossing.data.bodyId, 'probe');
    assert.equal(crossing.type, 'sea-level-crossing');
    assert.equal(events.log.count('touchdown'), 0, 'EventSystem must never emit touchdown');
  }
});

test('ZADS-5D.3b detached upper stage inherits ascent latches and does not re-emit them', () => {
  const sc = scenario('staging-gate');
  const { sim, session } = sc;
  stepSimulation(sim);
  assert.equal(session.events.log.count('liftoff'), 1);
  assert.equal(session.events.log.count('staging-conditions'), 1);
  assert.equal(session.events.log.latest('liftoff').data.bodyId, 'f9b5');

  const separation = session.separateStage('s1', { impulseNs: 0 });
  const child = separation.detached[0].child;
  assert.equal(child.id, 'f9b5:s2-skirt');
  const childLatches = session.events.exportState().bodies[child.id];
  assert.ok(childLatches, 'child body must have event latches');
  assert.equal(childLatches.liftoffLogged, true);
  assert.equal(childLatches.stagingLogged, true);
  assert.equal(childLatches.apogeeLogged, false);
  assert.equal(childLatches.entryLogged, false);
  assert.equal(childLatches.touchdownLogged, false);

  for (let i = 0; i < 20; i += 1) stepSimulation(sim);
  assert.equal(session.events.log.count('liftoff'), 1, 'liftoff must not re-fire on the upper stage');
  assert.equal(session.events.log.count('staging-conditions'), 1, 'staging conditions must not re-fire');
  const ascentEvents = session.events.log.list().filter((e) => e.type === 'liftoff' || e.type === 'staging-conditions');
  assert.ok(ascentEvents.every((e) => e.data.bodyId === 'f9b5'), 'only the parent may own ascent milestones');
  assert.ok(ascentEvents.every((e) => e.data.bodyId !== child.id));
});

// ---------------------------------------------------------------------------------------------
// Gate 4: Strict command contract & non-throwing acks (A1-A15).

test('ZADS-5D.4a A1 cross-body engine command is rejected with ownership_mismatch', () => {
  const sc = scenario('staging-gate');
  stepSimulation(sc.sim);
  const separation = sc.session.separateStage('s1', { impulseNs: 0 });
  const child = separation.detached[0].child;
  assert.equal(child.id, 'f9b5:s2-skirt');
  assert.equal(child.assembly.nodes.has(ENGINE_S2), true);

  const before = sc.session.engineState(ENGINE_S2);
  assert.equal(before.phase, 'off');
  const ack = sc.session.applyCommand({
    type: 'engine.ignite',
    source: 'script',
    bodyId: 'f9b5',
    engineId: ENGINE_S2,
    throttle: 1,
  });
  assert.equal(ack.accepted, false);
  assert.equal(ack.reason, 'ownership_mismatch');
  assert.equal(ack.bodyId, 'f9b5');
  assert.equal(sc.session.engineState(ENGINE_S2).phase, 'off', 'MVac must stay off');
  assert.equal(sc.session.controls.get(ENGINE_S2).command.run, false);
});

test('ZADS-5D.4b A2/A3 bad commands on the bus never throw and acks are recorded', () => {
  const sc = scenario('pad-ready');
  const { session, body, sim } = sc;
  session.send({ type: 'engine.ignite', source: 'script', bodyId: body.id, engineId: 'no-such-engine', throttle: 1 });
  session.send({ type: 'rcs.fire', source: 'script', bodyId: body.id, duties: { 'no-such-thruster': 1 } });
  session.send({ type: 'fin.deflect', source: 'script', bodyId: body.id, finId: 'no-such-fin', angle: 0.1 });
  session.send({ type: 'engine.ignite', source: 'script', bodyId: body.id, engineId: ENGINE_S1, throttle: 1 });

  stepSimulation(sim);
  const acks = session.lastCommandAcks;
  assert.equal(Object.isFrozen(acks), true, 'lastCommandAcks must be a frozen array');
  assert.equal(acks.length, 4, 'every due command must receive an ack');
  assert.equal(acks[0].accepted, false);
  assert.equal(acks[0].reason, 'unknown_engine');
  assert.equal(acks[1].accepted, false);
  assert.equal(acks[1].reason, 'unknown_thruster');
  assert.deepEqual([...acks[1].unknownIds], ['no-such-thruster']);
  assert.equal(acks[2].accepted, false);
  assert.equal(acks[2].reason, 'unknown_fin');
  assert.deepEqual([...acks[2].unknownIds], ['no-such-fin']);
  assert.equal(acks[3].accepted, true);
  assert.equal(acks[3].reason, null);
  assert.deepEqual({ ...session.hardware.get(body.id).getRcsPendingDuties() }, {}, 'unknown RCS ids must never latch');
  assert.equal(session.commandAcks(body.id).length, 4);

  assert.equal(session.engineState(ENGINE_S1).phase, 'starting', 'valid engine must be igniting after the drain');
  let steps = 0;
  while (session.engineState(ENGINE_S1).phase !== 'running' && steps < 400) {
    stepSimulation(sim);
    steps += 1;
  }
  assert.equal(session.engineState(ENGINE_S1).phase, 'running', 'valid engine must reach running cleanly');
  for (let i = 0; i < 10; i += 1) stepSimulation(sim);
  assert.equal(session.engineState(ENGINE_S1).phase, 'running', 'engine must keep running on subsequent ticks');
});

test('ZADS-5D.4c A4/A5 guidance source gating and manual inflight refuel rejection', () => {
  const sc = scenario('pad-ready');
  const { session, body, sim, feed } = sc;
  session.send({ type: 'attitude.set', source: 'guidance', bodyId: body.id, q: [1, 0, 0, 0] });
  session.send({ type: 'attitude.pitch', source: 'guidance', bodyId: body.id, pitch: 0 });
  session.send({ type: 'fuel.load', source: 'guidance', bodyId: body.id, tankId: 'rp1', fraction: 0.5 });
  session.send({ type: 'engine.fail', source: 'guidance', bodyId: body.id, engineId: ENGINE_S1 });
  session.send({ type: 'time.scale', source: 'guidance', scale: 2 });
  stepSimulation(sim);

  const acks = session.lastCommandAcks;
  assert.equal(acks.length, 5);
  const expectedTypes = ['attitude.set', 'attitude.pitch', 'fuel.load', 'engine.fail', 'time.scale'];
  for (let i = 0; i < expectedTypes.length; i += 1) {
    assert.equal(acks[i].type, expectedTypes[i]);
    assert.equal(acks[i].accepted, false, `${expectedTypes[i]} from guidance must be rejected`);
    assert.equal(acks[i].reason, 'source_forbidden', `${expectedTypes[i]} reason`);
  }
  assert.equal(session.timeScale, 1, 'guidance time.scale must not apply');
  assert.equal(session.controls.get(ENGINE_S1).failed, false, 'guidance engine.fail must not apply');
  assert.equal(session.engineState(ENGINE_S1).phase, 'off');

  session.releaseClamps();
  const rp1Before = feed.snapshot().tanks.find((t) => t.id === 'rp1').propellantMassKg;
  session.send({ type: 'fuel.load', source: 'manual', bodyId: body.id, tankId: 'rp1', fraction: 0.5 });
  stepSimulation(sim);
  const manualAck = session.lastCommandAcks[0];
  assert.equal(manualAck.type, 'fuel.load');
  assert.equal(manualAck.accepted, false);
  assert.equal(manualAck.reason, 'inflight_refuel_forbidden');
  const rp1After = feed.snapshot().tanks.find((t) => t.id === 'rp1').propellantMassKg;
  assert.equal(rp1After, rp1Before, 'rejected inflight refuel must not load propellant');
});

test('ZADS-5D.4d A6/A7 fin.deploy is bus-routed and createFlightSession auto-wires aero', () => {
  const sc = scenario('pad-ready');
  const { session, body, sim } = sc;
  session.send({ type: 'fin.deploy', source: 'manual', bodyId: body.id, deploy: true });
  stepSimulation(sim);

  const logEntry = session.bus.log.find((command) => command.type === 'fin.deploy');
  assert.ok(logEntry, 'fin.deploy must be recorded in bus.log');
  assert.equal(logEntry.deploy, true);
  assert.equal(logEntry.bodyId, body.id);
  assert.equal(logEntry.source, 'manual');
  const ack = session.lastCommandAcks.find((item) => item.type === 'fin.deploy');
  assert.ok(ack);
  assert.equal(ack.accepted, true);
  assert.equal(ack.deploy, true);
  assert.equal(session.finsDeployed, true);
  const event = session.events.log.latest('fin-deploy');
  assert.ok(event, 'fin-deploy event must be logged');
  assert.equal(event.data.bodyId, body.id);
  assert.equal(event.data.deploy, true);
  assert.ok(session.hardware.get(body.id).finDeployFraction() > 0, 'fin deploy actuator must begin moving');

  const built = buildOne(DATA, 'f9b5');
  const state = createSimState();
  const bareBody = createBody({ id: 'bare', assembly: built.assembly, r: [7e6, 0, 0], v: [0, 0, 0] });
  addBody(state, bareBody);
  const bareSim = createSimulation({ state });
  assert.equal(bareSim.config.aero, null, 'bare simulation starts without aero');
  const bareSession = createFlightSession(bareSim, { bodyId: 'bare' });
  assert.equal(typeof bareSim.config.aero, 'function', 'createFlightSession must auto-wire aero');
  assert.ok(bareSession.hardware, 'hardware registry must be installed');
});

test('ZADS-5D.4e A8/A9 throttle does not auto-ignite and low throttle acks clampedTo', () => {
  const sc = scenario('pad-ready');
  const { session, body } = sc;
  const ack8 = session.applyCommand({
    type: 'engine.throttle',
    source: 'script',
    bodyId: body.id,
    engineId: ENGINE_S1,
    fraction: 0.8,
  });
  assert.equal(ack8.accepted, true);
  assert.equal(ack8.clampedTo, undefined);
  assert.equal(session.engineState(ENGINE_S1).phase, 'off');
  for (let i = 0; i < 5; i += 1) session.stepActuators();
  assert.equal(session.engineState(ENGINE_S1).phase, 'off', 'throttle alone must never ignite an off engine');
  assert.equal(session.controls.get(ENGINE_S1).command.run, false);
  assert.equal(session.controls.get(ENGINE_S1).command.throttle, 0.8);

  const ignite = session.applyCommand({
    type: 'engine.ignite',
    source: 'script',
    bodyId: body.id,
    engineId: ENGINE_S1,
    throttle: 1,
  });
  assert.equal(ignite.accepted, true);
  let steps = 0;
  while (session.engineState(ENGINE_S1).phase !== 'running' && steps < 500) {
    session.stepActuators();
    steps += 1;
  }
  assert.equal(session.engineState(ENGINE_S1).phase, 'running');

  const ack9 = session.applyCommand({
    type: 'engine.throttle',
    source: 'script',
    bodyId: body.id,
    engineId: ENGINE_S1,
    fraction: 0,
  });
  assert.equal(ack9.accepted, true);
  assert.equal(ack9.reason, null);
  const throttleMin = session.controls.get(ENGINE_S1).engine.throttleMin;
  assert.ok(throttleMin > 0);
  assert.equal(ack9.clampedTo, throttleMin);
  assert.equal(session.controls.get(ENGINE_S1).command.throttle, 0, 'commanded fraction is stored as given');
});

test('ZADS-5D.4f A10 fifth ignition is refused, clears command.run and does not spam', () => {
  const sc = scenario('pad-ready');
  const { session, body } = sc;
  const control = session.controls.get(ENGINE_S1);
  assert.equal(control.engine.ignitionLimit, 4, 'Merlin restart budget comes from vehicle data');

  for (let cycle = 1; cycle <= 4; cycle += 1) {
    const ignite = session.applyCommand({
      type: 'engine.ignite',
      source: 'script',
      bodyId: body.id,
      engineId: ENGINE_S1,
      throttle: 1,
    });
    assert.equal(ignite.accepted, true, `ignite cycle ${cycle}`);
    let up = 0;
    while (session.engineState(ENGINE_S1).phase !== 'running' && up < 500) {
      session.stepActuators();
      up += 1;
    }
    assert.equal(session.engineState(ENGINE_S1).phase, 'running', `cycle ${cycle} must reach running`);
    const shutdown = session.applyCommand({
      type: 'engine.shutdown',
      source: 'script',
      bodyId: body.id,
      engineId: ENGINE_S1,
    });
    assert.equal(shutdown.accepted, true);
    let down = 0;
    while (session.engineState(ENGINE_S1).phase !== 'off' && down < 500) {
      session.stepActuators();
      down += 1;
    }
    assert.equal(session.engineState(ENGINE_S1).phase, 'off', `cycle ${cycle} must shut down`);
  }
  assert.equal(session.engineState(ENGINE_S1).ignitionsUsed, 4);

  const fifth = session.applyCommand({
    type: 'engine.ignite',
    source: 'script',
    bodyId: body.id,
    engineId: ENGINE_S1,
    throttle: 1,
  });
  assert.equal(fifth.accepted, true, 'command is accepted; the engine state machine refuses it');
  assert.equal(control.command.run, true);
  for (let i = 0; i < 10; i += 1) session.stepActuators();
  assert.equal(session.engineState(ENGINE_S1).phase, 'off');
  assert.equal(control.command.run, false, 'refused ignition must clear command.run');
  for (let i = 0; i < 20; i += 1) session.stepActuators();
  const refused = session.events.log.list({ type: 'anomaly' })
    .filter((e) => e.data?.engineId === ENGINE_S1 && e.data?.type === 'ignition_refused');
  assert.equal(refused.length, 1, 'refused ignition must not retry/spam every tick');
  assert.equal(refused[0].data.reason, 'no_ignitions_left');
  assert.equal(refused[0].data.limit, 4);
});

test('ZADS-5D.4g A11 engine.fail cuts a running engine and blocks restart', () => {
  const sc = scenario('pad-ready');
  const { session, body } = sc;
  const control = session.controls.get(ENGINE_S1);
  const ignite = session.applyCommand({
    type: 'engine.ignite',
    source: 'script',
    bodyId: body.id,
    engineId: ENGINE_S1,
    throttle: 1,
  });
  assert.equal(ignite.accepted, true);
  let steps = 0;
  while (session.engineState(ENGINE_S1).phase !== 'running' && steps < 500) {
    session.stepActuators();
    steps += 1;
  }
  assert.equal(session.engineState(ENGINE_S1).phase, 'running');

  const fail = session.applyCommand({
    type: 'engine.fail',
    source: 'script',
    bodyId: body.id,
    engineId: ENGINE_S1,
  });
  assert.equal(fail.accepted, true);
  assert.equal(fail.mode, 'cutoff');
  assert.equal(control.failed, true);
  assert.equal(control.failMode, 'cutoff');
  assert.equal(control.command.run, false);
  let offSteps = 0;
  while (session.engineState(ENGINE_S1).phase !== 'off' && offSteps < 500) {
    session.stepActuators();
    offSteps += 1;
  }
  assert.equal(session.engineState(ENGINE_S1).phase, 'off', 'failed engine must cut off');
  const failureEvents = session.events.log.list({ type: 'anomaly' })
    .filter((e) => e.data?.kind === 'engine_failure' && e.data?.engineId === ENGINE_S1);
  assert.equal(failureEvents.length, 1);
  assert.equal(failureEvents[0].data.mode, 'cutoff');
  assert.equal(failureEvents[0].data.bodyId, body.id);

  const restart = session.applyCommand({
    type: 'engine.ignite',
    source: 'script',
    bodyId: body.id,
    engineId: ENGINE_S1,
    throttle: 1,
  });
  assert.equal(restart.accepted, false);
  assert.equal(restart.reason, 'engine_failed');
  for (let i = 0; i < 5; i += 1) session.stepActuators();
  assert.equal(session.engineState(ENGINE_S1).phase, 'off');
  assert.equal(control.command.run, false);
});

// ---------------------------------------------------------------------------------------------
// Gate 5: Dedicated GN2 RCS tank & rcs.pulse expiry (A12, A13).

test('ZADS-5D.5a rcs.pulse fires exactly 10 ticks, consumes GN2 mass exactly and empties to zero torque', () => {
  const sc = scenario('pad-ready');
  const { session, body, sim, built } = sc;
  const ctrl = session.hardware.get(body.id);
  assert.equal(ctrl.rcsLayout().id, 'f9-booster-cold-gas');
  assert.equal(ctrl.rcsPropellant().capacityKg, 165);

  const mass0 = body.mass;
  const gas0 = ctrl.rcsPropellant().massKg;
  const ack = session.applyCommand({
    type: 'rcs.pulse',
    source: 'script',
    bodyId: body.id,
    duties: { 'c1-out': 1 },
    durationTicks: 10,
  });
  assert.equal(ack.accepted, true);
  assert.equal(ack.durationTicks, 10);

  let gasPrev = gas0;
  for (let tick = 1; tick <= 10; tick += 1) {
    stepSimulation(sim);
    const duties = ctrl.getRcsPendingDuties();
    assert.deepEqual({ ...duties }, { 'c1-out': 1 }, `tick ${tick}: pulse must still be active`);
    assert.equal(ctrl.exportState().rcs.remainingTicks, 10 - tick, `tick ${tick}: remaining ticks`);
    const gasNow = ctrl.rcsPropellant().massKg;
    assert.ok(gasNow < gasPrev, `tick ${tick}: GN2 must be consumed while firing`);
    gasPrev = gasNow;
  }
  stepSimulation(sim);
  assert.deepEqual({ ...ctrl.getRcsPendingDuties() }, {}, 'tick 11: duties auto-clear to {}');
  assert.equal(ctrl.exportState().rcs.remainingTicks, null, 'tick 11: pulse expiry clears remainingTicks');
  assert.equal(ctrl.rcsPropellant().massKg, gasPrev, 'tick 11: no GN2 consumed after expiry');
  stepSimulation(sim);
  assert.deepEqual({ ...ctrl.getRcsPendingDuties() }, {}, 'tick 12: stays cleared');
  assert.equal(ctrl.rcsPropellant().massKg, gasPrev, 'tick 12: no GN2 consumed after expiry');

  const gas1 = ctrl.rcsPropellant().massKg;
  const deltaBody = mass0 - body.mass;
  const deltaGn2 = gas0 - gas1;
  assert.ok(deltaGn2 > 0, 'pulse must consume GN2');
  assert.ok(deltaBody > 0, 'body mass must decrease with GN2 burn');
  assert.ok(Math.abs(deltaBody - deltaGn2) < 1e-9,
    `body mass decrease ${deltaBody} kg must equal GN2 consumed ${deltaGn2} kg`);

  // Emptying the tank to zero produces strictly zero RCS force and torque.
  const interstage = built.assembly.get('interstage');
  ctrl.attachRcsTank({ capacityKg: 0.01, initialMassKg: 0.01, part: interstage });
  assert.equal(ctrl.rcsPropellant().massKg, 0.01);
  const nonzero = ctrl.computeRcsWrench(body, { 'c1-out': 1 }, 0);
  assert.ok(Math.hypot(...nonzero.forceBody) > 0, 'a fueled thruster must produce force');
  const pulse = ctrl.applyRcsPulse({ 'c1-out': 1 }, 5);
  assert.equal(pulse.ok, true);
  ctrl.step(body);
  assert.equal(ctrl.rcsPropellant().massKg, 0, 'small tank must empty');
  ctrl.step(body);
  assert.equal(ctrl.exportState().rcs.deliveryFraction, 0, 'empty tank delivery fraction must be 0');
  const empty = ctrl.computeRcsWrench(body, { 'c1-out': 1 }, 0);
  assert.deepEqual([...empty.forceBody], [0, 0, 0], 'empty tank must produce zero force');
  assert.deepEqual([...empty.torqueBody], [0, 0, 0], 'empty tank must produce zero torque');
});

test('ZADS-5D.5b S1 dry+RCS mass matches ~22.2 t with zero double counting', () => {
  const built = buildOne(DATA, 'f9b5');
  built.assembly.massProperties();
  let total = 0;
  let propellant = 0;
  let helium = 0;
  for (const info of built.info.parts) {
    if (info.stage !== 's1') continue;
    const part = built.assembly.get(info.id);
    if (!part) continue;
    const h = part.capabilities?.propellantTank;
    if (h) {
      total += tankMassProperties(h.tank, h.state).mass;
      propellant += h.state.propellantMass;
      helium += h.state.ullage.mass + (h.state.ullage.copvGasRemainingKg ?? 0);
    } else if (part.local && typeof part.local.mass === 'number') {
      total += part.local.mass;
    }
  }
  const s1TargetKg = 22200;
  const dry = total - propellant - helium;
  const dryPlusGas = total - propellant;
  const tol = s1TargetKg * 0.05;
  assert.ok(Math.abs(dry - s1TargetKg) <= tol,
    `S1 dry (incl. RCS system) must be within 5% of 22.2 t, got ${dry}`);
  assert.ok(Math.abs(dryPlusGas - s1TargetKg) <= tol,
    `S1 dry+pressurant gas must be within 5% of 22.2 t, got ${dryPlusGas}`);

  const interstage = built.assembly.get('interstage');
  const rcs = interstage.capabilities.rcsSystem;
  assert.ok(rcs, 'interstage must carry rcsSystem capabilities');
  assert.equal(rcs.layoutId, 'f9-booster-cold-gas');
  assert.equal(rcs.stationZ, 42);
  assert.equal(rcs.dryMassKg, 35);
  assert.equal(rcs.gasMassKg, 165);
  assert.equal(rcs.capacityKg, 165);
  assert.equal(rcs.tank.massKg, 165, 'initial live GN2 mass equals full capacity');
  const expectedLocal = interstage.capabilities.structureReport.modelKg + rcs.dryMassKg + rcs.gasMassKg;
  assert.ok(Math.abs(interstage.local.mass - expectedLocal) < 1e-9,
    `interstage mass ${interstage.local.mass} must equal structure ${interstage.capabilities.structureReport.modelKg} + RCS ${rcs.dryMassKg + rcs.gasMassKg} once`);
});

// ---------------------------------------------------------------------------------------------
// Gate 6: Child-body provisioning & FH 3-core crossfeed severing.

test('ZADS-5D.6a F9 S1/S2 separation provisions upper-stage hardware and RCS pulse', () => {
  const sc = scenario('staging-gate');
  const { session, sim } = sc;
  stepSimulation(sim);
  const separation = session.separateStage('s1', { impulseNs: 0 });
  const child = separation.detached[0].child;
  assert.equal(child.id, 'f9b5:s2-skirt');
  assert.equal(child.role, 'upper');

  const ctrl = session.hardware.get(child.id);
  assert.ok(ctrl, 'separated upper stage must get a HardwareController');
  assert.equal(ctrl.rcsLayout().id, 'f9-booster-cold-gas');
  assert.equal(ctrl.rcsStationZ(), 2);
  assert.equal(ctrl.rcsPropellant().capacityKg, 30);
  const s2Part = child.assembly.get('s2-skirt');
  const rcsSystem = s2Part.capabilities.rcsSystem;
  assert.ok(rcsSystem);
  assert.equal(rcsSystem.layoutId, 'f9-booster-cold-gas');
  assert.equal(rcsSystem.stationZ, 2);
  assert.equal(rcsSystem.dryMassKg, 10);
  assert.equal(rcsSystem.gasMassKg, 30);
  assert.equal(rcsSystem.thrustScale, 0.15);

  const gasBefore = ctrl.rcsPropellant().massKg;
  session.send({
    type: 'rcs.pulse',
    source: 'script',
    bodyId: child.id,
    duties: { 'c1-out': 1 },
    durationTicks: 3,
  });
  stepSimulation(sim);
  const ack = session.lastCommandAcks.find((item) => item.type === 'rcs.pulse');
  assert.ok(ack);
  assert.equal(ack.accepted, true);
  assert.equal(ack.bodyId, child.id);
  assert.deepEqual({ ...ctrl.getRcsPendingDuties() }, { 'c1-out': 1 });
  assert.ok(ctrl.rcsPropellant().massKg < gasBefore, 'upper-stage RCS must consume its GN2');
});

test('ZADS-5D.6b FH separation severs cross-body feed routes and local tanks feed own engines', () => {
  const sc = scenario('pad-ready', { vehicleId: 'fh' });
  const { session, sim, feed, body } = sc;
  session.releaseClamps();
  feed.setCrossfeedEnabled(true);
  const crossA = 'core-rp1>sl-skirt-eng-centre-01:fuel';
  const crossB = 'sl-rp1>core-skirt-eng-centre-01:fuel';
  feed.addRoute({ tankId: 'core-rp1', engineId: 'sl-skirt-eng-centre-01', component: 'fuel', crossfeed: true });
  feed.addRoute({ tankId: 'sl-rp1', engineId: 'core-skirt-eng-centre-01', component: 'fuel', crossfeed: true });
  assert.ok(feed.exportState().activeRouteIds.includes(crossA));
  assert.ok(feed.exportState().activeRouteIds.includes(crossB));

  const separation = session.separateStage('sl-b', { impulseNs: 0 });
  const item = separation.detached[0];
  const child = item.child;
  assert.equal(child.id, 'fh:sl-skirt');
  assert.equal(child.role, 'side-booster');
  assert.ok(item.severedRoutes.length > 0, 'cross-body routes must be severed');
  assert.deepEqual([...item.severedRoutes], [crossA, crossB]);
  const routesAfter = feed.exportState().activeRouteIds;
  assert.equal(routesAfter.includes(crossA), false);
  assert.equal(routesAfter.includes(crossB), false);
  assert.equal(routesAfter.includes('core-rp1>core-skirt-eng-centre-01:fuel'), true);
  assert.equal(routesAfter.includes('sl-rp1>sl-skirt-eng-centre-01:fuel'), true);
  assert.ok(body.assembly.nodes.has('core-rp1'));
  assert.equal(body.assembly.nodes.has('sl-rp1'), false);
  assert.equal(child.assembly.nodes.has('core-rp1'), false);
  assert.ok(child.assembly.nodes.has('sl-rp1'));

  for (const route of feed.snapshot().routes) {
    const parentOwnsBoth = body.assembly.nodes.has(route.tankId) && body.assembly.nodes.has(route.engineId);
    const childOwnsBoth = child.assembly.nodes.has(route.tankId) && child.assembly.nodes.has(route.engineId);
    assert.ok(parentOwnsBoth || childOwnsBoth, `route ${route.id} must not cross body boundaries`);
  }

  const coreAck = session.applyCommand({
    type: 'engine.ignite',
    source: 'script',
    bodyId: body.id,
    engineId: 'core-skirt-eng-centre-01',
    throttle: 1,
  });
  const sideAck = session.applyCommand({
    type: 'engine.ignite',
    source: 'script',
    bodyId: child.id,
    engineId: 'sl-skirt-eng-centre-01',
    throttle: 1,
  });
  assert.equal(coreAck.accepted, true);
  assert.equal(sideAck.accepted, true);

  const tankMass = (id) => feed.snapshot().tanks.find((t) => t.id === id).propellantMassKg;
  const coreBefore = tankMass('core-rp1');
  const sideBefore = tankMass('sl-rp1');
  let steps = 0;
  while (steps < 500
    && (session.engineState('core-skirt-eng-centre-01').phase !== 'running'
      || session.engineState('sl-skirt-eng-centre-01').phase !== 'running')) {
    stepSimulation(sim);
    steps += 1;
  }
  assert.equal(session.engineState('core-skirt-eng-centre-01').phase, 'running');
  assert.equal(session.engineState('sl-skirt-eng-centre-01').phase, 'running');
  const coreBurn = coreBefore - tankMass('core-rp1');
  const sideBurn = sideBefore - tankMass('sl-rp1');
  assert.ok(coreBurn > 0, 'core tank must feed the core engine after severing');
  assert.ok(sideBurn > 0, 'side tank must feed the side engine after severing');
  const starvation = session.events.log.list({ type: 'anomaly' })
    .filter((e) => e.data?.kind === 'propellant_starvation');
  assert.equal(starvation.length, 0, 'no engine may starve after crossfeed severing');
});
