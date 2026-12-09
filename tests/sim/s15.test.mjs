// S15 Frontier: snapshots / quickload, cheats, fast-forward and ready-made scenarios.
// Blueprint reference: newest GEMINI_TO_OPENCODE.md, "S15 FRONTIER IMPLEMENTATION BLUEPRINT" §3.
import { test, assert } from '../harness.mjs';
import { EARTH, TICKS } from '../../src/config/constants.js';
import { measureBody } from '../../src/sim/events.js';
import { hashState } from '../../src/sim/state.js';
import { contactWrench } from '../../src/sim/contact.js';
import { createSnapshot, serializeSnapshot, deserializeSnapshot, restoreSnapshot } from '../../src/sim/snapshot.js';
import { cheatSetFuel, cheatSetOrbit, cheatTeleportToSite } from '../../src/sim/cheat.js';
import { fastForward, fastForwardYielding } from '../../src/sim/fastforward.js';
import { SCENARIO_IDS, createScenario } from '../../src/sim/scenarios.js';
import { stepSimulation } from '../../src/sim/core.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';
import { loadVehicleData } from '../vehicle/vehicle-data.mjs';

const DATA = loadVehicleData();
const SITES = loadSitesFile();
const OPTIONS = { data: DATA, sites: SITES };

function scenario(id, extra = {}) {
  return createScenario(id, { ...OPTIONS, ...extra });
}

function tankState(session) {
  return session.feed.snapshot().tanks.map((tank) => [tank.id, tank.fuelMassKg, tank.oxidizerMassKg]);
}

function gimbalEngineId(session) {
  for (const [id, control] of session.controls) if (control.gimbal) return id;
  return null;
}

function finKeys(session, body) {
  const controller = session.hardware.get(body.id);
  return [...controller.finActuators.keys()];
}

function stepTo(sim, tick) {
  while (sim.state.tick < tick) stepSimulation(sim);
}

// ---------------------------------------------------------------------------------------------------
// 1. Mid-flight quicksave / quickload bit-identity (core gate).

test('S15 mid-flight snapshot round-trip continues bit-identically (save/load)', () => {
  const sc = scenario('mid-ascent');
  const { sim, body, session } = sc;

  const engineId = gimbalEngineId(session);
  assert.ok(engineId, 'mid-ascent must expose at least one gimbal engine');

  session.send({ type: 'engine.gimbal', source: 'script', bodyId: body.id, engineId, pitch: 0.03, yaw: 0.02 });
  const fins = finKeys(session, body);
  session.send({
    type: 'fin.deflect',
    source: 'script',
    bodyId: body.id,
    deflections: Object.fromEntries(fins.map((key) => [key, 0.1])),
  });

  stepTo(sim, sim.state.tick + TICKS(0.5));
  const savedTick = sim.state.tick;
  const snapshot = createSnapshot(session, { test: 'S15 mid-flight' });
  const transferred = deserializeSnapshot(serializeSnapshot(snapshot));
  assert.equal(transferred.version, snapshot.version);
  assert.equal(transferred.hash, snapshot.hash);
  assert.ok(savedTick > 0, 'snapshot must be taken after the engines are lit');

  stepTo(sim, savedTick + TICKS(1));
  const hashOriginal = hashState(sim.state);
  const tanksOriginal = tankState(session);
  const gimbalOriginal = session.gimbal(engineId);
  const finsOriginal = session.hardware.get(body.id).finDeflections(body.assembly);
  const eventsOriginal = JSON.stringify(session.events.log.toJSON());

  const restored = restoreSnapshot(session, transferred, { sites: SITES });
  assert.equal(restored.tick, savedTick, 'restore must return to the saved tick');
  assert.equal(restored.hash, snapshot.hash, 'restore must reproduce the saved hash immediately');

  stepTo(sim, savedTick + TICKS(1));
  assert.equal(hashState(sim.state), hashOriginal, 'quickload must continue bit-identically');
  assert.deepEqual(tankState(session), tanksOriginal, 'tank masses must match the uninterrupted run');
  assert.deepEqual(session.gimbal(engineId), gimbalOriginal, 'gimbal position/velocity must match');
  assert.deepEqual(session.hardware.get(body.id).finDeflections(body.assembly), finsOriginal, 'grid-fin state must match');
  assert.equal(JSON.stringify(session.events.log.toJSON()), eventsOriginal, 'event log must match exactly');
});

// ---------------------------------------------------------------------------------------------------
// 2. Landing-approach snapshot + fast-forward to touchdown/landed, twice.

test('S15 landing snapshot restores and fast-forwards to the same landing (deterministic)', () => {
  const sc = scenario('landing-approach', { altitudeM: 10, descentSpeedMps: -1.5 });
  const { sim, body, session } = sc;
  const controller = session.hardware.get(body.id);

  controller.applyLegDeploy(true);
  for (let i = 0; i < 400; i += 1) controller.step(body);
  assert.ok(controller.legsLocked(body), 'legs must be locked before the landing snapshot');

  const snapshot = createSnapshot(session, { test: 'S15 landing' });
  const first = fastForward(session, { maxTicks: TICKS(20), stopOnEvent: ['landed', 'crash'] });
  assert.notEqual(first.stoppedBy, 'max_ticks', 'landing approach must reach a landing/crash event');

  restoreSnapshot(session, snapshot, { sites: SITES });
  const second = fastForward(session, { maxTicks: TICKS(20), stopOnEvent: ['landed', 'crash'] });

  assert.equal(second.endTick, first.endTick, 'restored landing must stop on the same tick');
  assert.equal(second.stoppedBy, first.stoppedBy, 'restored landing must stop for the same reason');
  assert.equal(second.event?.type ?? null, first.event?.type ?? null, 'restored landing must log the same event');
  assert.equal(second.hash, first.hash, 'restored landing must produce the same final hash');
});

// ---------------------------------------------------------------------------------------------------
// 3. Cheat tools.

test('S15 cheats: orbit, fuel and teleport mutate state and log auditable events', () => {
  const orbitSc = scenario('orbit');
  {
    const { sim, body, session } = orbitSc;
    cheatSetOrbit(session, body, { altitudeM: 250000, inclinationRad: 0 });
    const expectedSpeed = Math.sqrt(EARTH.GM / (EARTH.a + 250000));
    const speed = Math.hypot(body.v[0], body.v[1], body.v[2]);
    assert.ok(Math.abs(speed - expectedSpeed) / expectedSpeed < 1e-9, `circular orbital speed must be exact, got ${speed} vs ${expectedSpeed}`);
    const altitudeBefore = measureBody(sim, body).altitudeM;
    for (let i = 0; i < 100; i += 1) stepSimulation(sim);
    const altitudeAfter = measureBody(sim, body).altitudeM;
    assert.ok(Math.abs(altitudeAfter - altitudeBefore) < 500, `circular orbit altitude must stay stable, drift ${altitudeAfter - altitudeBefore} m`);
    assert.ok(session.events.log.latest('cheat'), 'orbit cheat must be logged');
  }

  const padSc = scenario('pad-ready');
  {
    const { body, session } = padSc;
    const massBefore = body.mass;
    const revisionBefore = body.assembly.revision;
    cheatSetFuel(session, 0.5);
    assert.ok(body.assembly.revision > revisionBefore, 'fuel cheat must invalidate the assembly mass cache');
    assert.ok(body.mass < massBefore, 'half fuel must reduce the body mass');
    assert.ok(session.feed.snapshot().tanks.some((tank) => Math.abs(tank.fillFraction - 0.5) < 1e-6), 'at least one tank must be half loaded');

    const tankId = session.feed.snapshot().tanks[0].id;
    cheatSetFuel(session, { [tankId]: 0.25 });
    const tank = session.feed.snapshot().tanks.find((entry) => entry.id === tankId);
    assert.ok(Math.abs(tank.fillFraction - 0.25) < 1e-6, 'per-tank fuel cheat must set exactly 25%');
  }

  {
    const { sim, body, session } = padSc;
    const site = SITES.get('lz-fl-1').frame;
    cheatTeleportToSite(session, body, site, { enu: [0, 0, 20], velocityEnu: [0, 0, 0], hold: true });
    const summary = contactWrench(sim, body, SITES, { legDeployFraction: 0 });
    assert.ok(summary.motion.speedMps < 1e-6, `teleport must leave zero Earth-relative speed, got ${summary.motion.speedMps}`);
    assert.ok(session.events.log.latest('cheat'), 'teleport cheat must be logged');
  }
});

// ---------------------------------------------------------------------------------------------------
// 4. Fast-forward stops on the exact event tick; yielding matches synchronous.

test('S15 fast-forward stops on liftoff and yielding matches synchronous', () => {
  const run = (yielding) => {
    const sc = scenario('pad-ready');
    const { session, built } = sc;
    const ids = [];
    for (const part of built.assembly.nodes.values()) {
      if (part.capabilities?.stage === 's1' && part.capabilities?.resolvedEngine) ids.push(part.id);
    }
    for (const engineId of ids) session.send({ type: 'engine.ignite', source: 'script', bodyId: sc.body.id, engineId, throttle: 1 });
    session.releaseClamps();
    return yielding
      ? fastForwardYielding(session, { maxTicks: TICKS(20), stopOnEvent: 'liftoff' })
      : fastForward(session, { maxTicks: TICKS(20), stopOnEvent: 'liftoff' });
  };

  const sync = run(false);
  assert.equal(sync.stoppedBy, 'event', 'liftoff event must stop the synchronous fast-forward');
  assert.equal(sync.event?.type, 'liftoff');

  const asyncRun = (async () => run(true))();
  return asyncRun.then((yielding) => {
    assert.equal(yielding.stoppedBy, sync.stoppedBy);
    assert.equal(yielding.endTick, sync.endTick, 'yielding fast-forward must stop on the same tick');
    assert.equal(yielding.event?.type, sync.event?.type);
    assert.equal(yielding.hash, sync.hash, 'yielding fast-forward must produce the same hash');
  });
});

// ---------------------------------------------------------------------------------------------------
// 5. All scenarios boot and step cleanly.

test('S15 all seven scenarios boot and step with finite state and a valid hash', () => {
  for (const id of SCENARIO_IDS) {
    const sc = scenario(id);
    for (let i = 0; i < TICKS(2); i += 1) stepSimulation(sc.sim);
    for (const body of sc.sim.state.bodies.values()) {
      assert.ok([...body.r, ...body.v, ...body.q, ...body.w].every(Number.isFinite), `${id}: body state must stay finite`);
      assert.ok(body.mass > 0, `${id}: body mass must stay positive`);
    }
    assert.match(hashState(sc.sim.state), /^[0-9a-f]{16}$/, `${id}: hash must be 16 hex digits`);
  }
});
