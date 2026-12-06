import { test, assert } from '../harness.mjs';
import { DT } from '../../src/config/constants.js';
import { DEG } from '../../src/config/units.js';
import { createSiteFrame, earthRotationAngle, siteToEci, siteToEciVelocity, siteToEciVector } from '../../src/frames/frames.js';
import { createAssembly } from '../../src/vehicle/assembly.js';
import { createVehicleFeed, setTankMasses } from '../../src/vehicle/stack-builder.js';
import { collectAeroSurfaces, computeVehicleAero } from '../../src/vehicle/aero.js';
import { engineGimbalActuatorSpec, engineThrust, resolveEngine, stepEngine, createEngineState } from '../../src/parts/engines.js';
import { createActuator, limitToEnvelope } from '../../src/parts/actuators.js';
import { assembleForces, createSimulation, runTicks, setPadHold, stepSimulation } from '../../src/sim/core.js';
import { addBody, createBody, createSimState, hashState, refreshMassProperties, rootPositionEci } from '../../src/sim/state.js';
import { createCommandBus, replayCommandBus, validateCommand } from '../../src/sim/bus.js';
import { createEventSystem, measureBody } from '../../src/sim/events.js';
import { addBodyChannels, createRecorder } from '../../src/sim/recorder.js';
import { createFlightSession } from '../../src/sim/session.js';
import { replayScriptedAscent, runScriptedAscent } from '../../src/sim/ascent.js';
import { buildOne, loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { norm, sphereProps } from './helpers.mjs';

const DATA = loadVehicleData();
const SITE = createSiteFrame({ lat: 28.562 * DEG, lon: -80.577 * DEG, alt: 5 });
const MERLIN = resolveEngine('merlin-1d', { acceptLegacy: true });

function engineAssembly({ gimbal = true } = {}) {
  const assembly = createAssembly({
    root: {
      id: 'core',
      kind: 'stage',
      massProperties: { mass: 1000, centroidZ: 0, inertia: { Ixx: 1000, Izz: 1000 } },
      attach: { side: { position: [0, 0, -1] } },
    },
  });
  assembly.attach('core', 'side', {
    id: 'eng',
    kind: 'engine',
    massProperties: { mass: 100, centroidZ: 0, inertia: { Ixx: 10, Izz: 10 } },
    capabilities: { resolvedEngine: MERLIN, engineSlot: { capabilities: { gimbal } } },
  });
  return assembly;
}

/** Build one body around an assembly at a safe altitude, with an optional pad hold. */
function makeVehicle({ assembly, hold = null, engineInput = () => 0, gimbalInput = () => null, feed = null } = {}) {
  const state = createSimState();
  const r = siteToEci(new Float64Array(3), SITE, [0, 0, hold ? 0 : 1000], 0);
  const v = siteToEciVelocity(new Float64Array(3), SITE, new Float64Array(3), [0, 0, hold ? 0 : 1000], 0);
  const body = createBody({ id: 'v', assembly, r, v });
  addBody(state, body);
  const sim = createSimulation({ state, engineInput, gimbalInput, feed });
  if (hold) setPadHold(sim, body, { site: SITE, enu: [0, 0, 0], anchor: hold });
  return { state, body, sim };
}

// ------------------------------------------------------------------------------- G2 grid fins

test('G2 grid fins: a uniform +delta gives pure roll torque; one-sided deflection steers', () => {
  const built = buildOne(DATA, 'f9b5');
  const assembly = built.assembly;
  const fins = collectAeroSurfaces(assembly).filter((s) => s.surface.kind === 'grid-fin');
  assert.equal(fins.length, 4);
  const com = Float64Array.from(assembly.massProperties().centerOfMass);
  const flow = { velocity: [0, 0, 80], density: 1.2, speedOfSound: 330, viscosity: 1.7e-5 };
  const uniform = Object.fromEntries(fins.map((f) => [f.key, 0.05]));
  const roll = computeVehicleAero(assembly, flow, { momentReference: com, deflections: uniform });
  assert.ok(Math.abs(roll.force[0]) < 1e-9, `uniform fins must not push laterally, Fx=${roll.force[0]}`);
  assert.ok(Math.abs(roll.force[1]) < 1e-9, `uniform fins must not push laterally, Fy=${roll.force[1]}`);
  assert.notEqual(roll.moment[2], 0, 'uniform fin deflection must generate roll torque');

  // Deflecting one fin is the differential case: it produces a lateral force (pitch/yaw control).
  const one = computeVehicleAero(assembly, flow, { momentReference: com, deflections: { [fins[0].key]: 0.1 } });
  assert.ok(Math.hypot(one.force[0], one.force[1]) > 1, 'one-sided deflection must produce a lateral force');

  // The default frame is the radial-hinge frame; a supplied spec.gridFin.frame still overrides it.
  const frame = fins[0].part.capabilities.aeroSurface.frame.orientation;
  assert.ok(Math.abs(frame[0] - Math.SQRT1_2) < 1e-15 && Math.abs(frame[3] + Math.SQRT1_2) < 1e-15);
});

// ------------------------------------------------------------------------------- G3 legacy + feed

test('G3 first-stage engines resolve transients/gimbal and the vehicle feed shares one mass state', () => {
  const built = buildOne(DATA, 'f9b5');
  const engines = [...built.assembly.nodes.values()].map((p) => p.capabilities?.resolvedEngine).filter(Boolean);
  assert.equal(engines.length, 10);
  for (const engine of engines) {
    for (const key of ['startupS', 'shutdownS', 'throttleRateUpPerS', 'throttleRateDownPerS', 'gimbalMaxAngleRad']) {
      assert.notEqual(engine[key], null, `${engine.id}.${key} must resolve for S12`);
    }
    assert.doesNotThrow(() => stepEngine(engine, createEngineState(), { run: true, throttle: 1 }, DT, 0));
  }

  const feed = createVehicleFeed(built.assembly, built.info);
  assert.equal(feed.validate().ok, true);
  const tank = feed.snapshot().tanks.find((t) => t.fuelMassKg > 0);
  const holder = built.assembly.get(tank.id).capabilities.propellantTank;

  const before = built.assembly.massProperties();
  const states = Object.fromEntries(feed.snapshot().engines.map((e) => [e.id, { phase: 'running', massFlowFraction: 1, ignitionsUsed: 1, phaseTimeS: 0 }]));
  const result = feed.tick(DT, states);
  assert.ok(result.changedTankIds.includes(tank.id));
  const after = built.assembly.massProperties();
  assert.ok(after.mass < before.mass, 'burning propellant must reduce assembly mass');
  assert.equal(holder.state.propellantMass, feed.getTankState(tank.id).propellantMass);
  assert.ok(Math.abs(holder.masses.fuelMass - feed.getTankState(tank.id).fuelMass) < 1e-12);
  assert.equal(feed.snapshot().engines.find((e) => e.mixtureRatio === 2.356).mixtureRatioSource, 'propellant-reference');
});

// ------------------------------------------------------------------------------- G5 pad hold

test('G5 pad hold: mass/COM/inertia refresh while pinned; root anchor stays at the pad', () => {
  const built = buildOne(DATA, 'f9b5');
  const { body, sim } = makeVehicle({ assembly: built.assembly, hold: 'root' });
  const root0 = rootPositionEci(new Float64Array(3), body);
  const mass0 = body.mass;

  const tankPart = [...built.assembly.nodes.values()].find((p) => p.capabilities?.propellantTank);
  const holder = tankPart.capabilities.propellantTank;
  const half = {};
  for (const entry of holder.tank.contents) half[`${entry.component}Mass`] = holder.state[`${entry.component}Mass`] * 0.5;
  setTankMasses(built.assembly, tankPart.id, half);

  stepSimulation(sim);
  assert.ok(body.mass < mass0, `pad-hold burn must refresh mass (${body.mass} vs ${mass0})`);
  assert.equal(body.massRevision, built.assembly.revision);
  const root = rootPositionEci(new Float64Array(3), body);
  const expected = siteToEci(new Float64Array(3), SITE, [0, 0, 0], earthRotationAngle(sim.state.tick, sim.state.theta0));
  assert.ok(norm([root[0] - expected[0], root[1] - expected[1], root[2] - expected[2]]) < 1e-6, 'root anchor must stay pinned');
  assert.throws(() => setPadHold(sim, body, { site: SITE, anchor: 'middle' }), (e) => e.code === 'bad_hold');
});

test('G5 hash covers COM and inertia so a propellant shift is observable', () => {
  const a = buildOne(DATA, 'f9b5');
  const b = buildOne(DATA, 'f9b5');
  const va = makeVehicle({ assembly: a.assembly });
  const vb = makeVehicle({ assembly: b.assembly });
  const tankPart = [...b.assembly.nodes.values()].find((p) => p.capabilities?.propellantTank);
  const holder = tankPart.capabilities.propellantTank;
  const half = {};
  for (const entry of holder.tank.contents) half[`${entry.component}Mass`] = holder.state[`${entry.component}Mass`] * 0.5;
  setTankMasses(b.assembly, tankPart.id, half);
  refreshMassProperties(vb.body);
  // Equalise the scalar mass so only COM / inertia can explain the hash difference.
  vb.body.mass = va.body.mass;
  assert.notEqual(hashState(vb.state), hashState(va.state));
});

// ------------------------------------------------------------------------------- G6 gimbal

test('G6 gimbal: fixed slots ignore deflection; a gimbal slot produces the documented torque sign', () => {
  const gimbal = { pitch: 0, yaw: 0.1 };
  const fixed = makeVehicle({ assembly: engineAssembly({ gimbal: false }), engineInput: () => 1, gimbalInput: () => gimbal });
  const fFixed = assembleForces(fixed.sim, fixed.body);
  assert.ok(Math.abs(fFixed.thrustBody[0]) < 1e-9, 'a fixed slot must ignore gimbalInput');
  assert.ok(Math.abs(fFixed.thrustBody[1]) < 1e-9);

  const moving = makeVehicle({ assembly: engineAssembly({ gimbal: true }), engineInput: () => 1, gimbalInput: () => gimbal });
  const f = assembleForces(moving.sim, moving.body);
  const ambientPressurePa = measureBody(moving.sim, moving.body).pressurePa;
  const thrust = engineThrust(MERLIN, { massFlowFraction: 1, ambientPressurePa }).thrustN;
  assert.ok(Math.abs(f.thrustBody[0] - thrust * Math.sin(0.1)) / thrust < 1e-9, '+yaw tips thrust toward +X');
  assert.ok(f.thrustTorque[1] < 0, 'aft engine +Fx gives negative pitch torque tau_y');

  // Actuator envelope/rate/accel limits (the S12 gimbal layer uses these primitives).
  const spec = engineGimbalActuatorSpec(MERLIN);
  const max = spec.max;
  const [p, y] = limitToEnvelope('circular', max, 10 * max, 0);
  assert.equal(p, max);
  assert.equal(y, 0);
  const actuator = createActuator(spec);
  actuator.command(10 * max);
  let previous = actuator.state.position;
  for (let i = 0; i < 400; i += 1) {
    const next = actuator.step(DT);
    assert.ok(Math.abs(next.position - previous) <= spec.maxRate * DT + 1e-12, 'rate limit');
    previous = next.position;
  }
  assert.ok(actuator.settled());
});

// ------------------------------------------------------------------------------- G7 starvation

test('G7 starvation: curtailed thrust follows delivered propellant, then goes to zero and logs an event', () => {
  const built = buildOne(DATA, 'f9b5');
  const feed = createVehicleFeed(built.assembly, built.info);
  const engineId = 'skirt-eng-centre-01';
  const engine = built.assembly.get(engineId).capabilities.resolvedEngine;

  const { body, sim } = makeVehicle({ assembly: built.assembly, feed, hold: 'root' });
  const session = createFlightSession(sim, { bodyId: body.id, feed, autoChannels: false });
  session.send({ type: 'engine.ignite', source: 'script', bodyId: body.id, engineId, throttle: 1 });

  // Spin the engine up to full flow on a full tank so the curtailed tick still has meaningful thrust
  // (Merlin thrust is clamped to zero below a few percent of rated flow at sea-level pressure).
  runTicks(sim, 300);
  assert.ok(session.engineState(engineId).massFlowFraction > 0.9, 'engine should reach full flow');

  // Now leave just a fraction of one tick of propellant, at the feed's O/F-consistent split.
  feed.setTankMasses('rp1', { fuelMass: 1 });
  feed.setTankMasses('lox', { oxidizerMass: 2.56 });

  const flow = [];
  const thrust = [];
  for (let i = 0; i < 6; i += 1) {
    stepSimulation(sim);
    const f = assembleForces(sim, body);
    flow.push({ state: session.engineState(engineId), delivered: sim.engineDelivery.get(engineId) ?? 1 });
    thrust.push(f.thrustBody[2]);
    const snapshot = feed.snapshot();
    assert.ok(snapshot.tanks.every((t) => t.fuelMassKg >= 0 && t.oxidizerMassKg >= 0), 'tank masses never go negative');
  }

  const starved = flow.findIndex((x) => x.delivered < 1);
  assert.ok(starved >= 0, 'the tiny tank must starve');
  const curtailed = flow[starved];
  assert.ok(curtailed.delivered > 0 && curtailed.delivered < 1);
  const ambientPressurePa = measureBody(sim, body).pressurePa;
  const expected = engineThrust(engine, {
    massFlowFraction: curtailed.state.massFlowFraction * curtailed.delivered,
    ambientPressurePa,
  }).thrustN;
  assert.ok(thrust[starved] > 0, 'the curtailed tick still produces thrust');
  assert.ok(Math.abs(thrust[starved] - expected) <= 1e-6 * expected + 1e-9, `curtailed thrust ${thrust[starved]} vs ${expected}`);

  assert.equal(flow[starved + 1].delivered, 0);
  assert.equal(thrust[starved + 1], 0, 'empty tanks mean zero thrust during the stopping ramp');
  assert.ok(session.events.log.list().some((e) => e.data?.kind === 'propellant_starvation'), 'starvation event logged');
});

// ------------------------------------------------------------------------------- S12 bus / recorder

test('S12 command bus: validation, stable drain order and deterministic replay', () => {
  const bus = createCommandBus({ tick: 0 });
  bus.enqueue({ type: 'engine.throttle', source: 'script', bodyId: 'v', tick: 2, engineId: 'a', fraction: 0.5 });
  bus.enqueue({ type: 'engine.ignite', source: 'script', bodyId: 'v', engineId: 'a' }); // defaults to the bus tick (0)
  assert.equal(bus.pendingCount, 2);
  const due = bus.drain(2);
  assert.deepEqual(due.map((c) => c.type), ['engine.ignite', 'engine.throttle']);
  assert.equal(bus.log.length, 2);

  const replayed = replayCommandBus(bus.exportLog().map((c) => ({ ...c })));
  assert.deepEqual(replayed.drain(2).map((c) => c.type), bus.exportLog().map((c) => c.type));
  assert.throws(() => validateCommand({ type: 'engine.throttle', source: 'script', bodyId: 'v', engineId: 'a', fraction: 2 }), (e) => e.code === 'bad_fraction');
  assert.throws(() => validateCommand({ type: 'engine.nope', source: 'script', bodyId: 'v' }), (e) => e.code === 'bad_type');
});

test('S12 recorder: channel registry, fast/slow sampling and CSV/JSON export', () => {
  const { sim } = makeVehicle({ assembly: engineAssembly(), hold: null });
  const recorder = createRecorder({ rateHz: 40 });
  addBodyChannels(recorder, 'v');
  recorder.addChannel({ id: 'mass', unit: 'kg', getter: (ctx) => ctx.sim.state.bodies.get('v').mass });
  // 40 Hz on the 80 Hz grid: sample every other tick, starting at tick 0.
  recorder.sample(sim);
  for (let i = 0; i < 7; i += 1) {
    stepSimulation(sim);
    recorder.sample(sim);
  }
  assert.equal(recorder.sampleCount, 4); // ticks 0, 2, 4 and 6
  assert.ok(recorder.exportCSV().startsWith('tick,timeS,'));
  assert.ok(JSON.parse(recorder.exportJSON()).rows.length === 4);
  assert.throws(() => recorder.addChannel({ id: 'tick', unit: 's', getter: () => 0 }), (e) => e.code === 'reserved_id');
});

// ------------------------------------------------------------------------------- G11 leg symmetry

test('G11 legSet: four legs make pitch (XZ) and yaw (YZ) aerodynamics identical', () => {
  const built = buildOne(DATA, 'f9b5');
  const legs = collectAeroSurfaces(built.assembly).filter((s) => s.surface.kind === 'leg');
  assert.equal(legs.length, 4, 'the leg set must expose one surface per strut');

  const com = Float64Array.from(built.assembly.massProperties().centerOfMass);
  const speed = 80;
  const alpha = 4 * DEG;
  const base = { density: 1.2, speedOfSound: 330, viscosity: 1.7e-5 };
  const pitch = computeVehicleAero(built.assembly, { ...base, velocity: [Math.sin(alpha) * speed, 0, Math.cos(alpha) * speed] }, { momentReference: com });
  const yaw = computeVehicleAero(built.assembly, { ...base, velocity: [0, Math.sin(alpha) * speed, Math.cos(alpha) * speed] }, { momentReference: com });

  assert.ok(Math.abs(pitch.drag - yaw.drag) <= 1e-9 * Math.max(1, pitch.drag), `drag ${pitch.drag} vs ${yaw.drag}`);
  assert.ok(Math.abs(pitch.liftMagnitude - yaw.liftMagnitude) <= 1e-9 * Math.max(1, pitch.liftMagnitude), `normal force ${pitch.liftMagnitude} vs ${yaw.liftMagnitude}`);
  const normalX = Math.hypot(pitch.force[0], pitch.force[1]);
  const normalY = Math.hypot(yaw.force[0], yaw.force[1]);
  assert.ok(Math.abs(normalX - normalY) <= 1e-9 * Math.max(1, normalX), `lateral force ${normalX} vs ${normalY}`);
});

// ------------------------------------------------------------------------------- G10 vertical speed / liftoff

test('G10 vertical speed is the geodetic Up projection, not the geocentric radial one', () => {
  const built = buildOne(DATA, 'f9b5');
  const { body, sim } = makeVehicle({ assembly: built.assembly });
  const theta = earthRotationAngle(sim.state.tick, sim.state.theta0);
  const up = siteToEciVector(new Float64Array(3), SITE, [0, 0, 1], theta);
  const east = siteToEciVector(new Float64Array(3), SITE, [1, 0, 0], theta);
  const north = siteToEciVector(new Float64Array(3), SITE, [0, 1, 0], theta);
  for (let i = 0; i < 3; i += 1) body.v[i] = 100 * up[i] + 50 * east[i] + 30 * north[i];

  const measured = measureBody(sim, body);
  assert.ok(Math.abs(measured.verticalSpeedMps - 100) < 1e-9, `vertical speed ${measured.verticalSpeedMps}`);

  const rn = Math.hypot(body.r[0], body.r[1], body.r[2]);
  const geocentric = (body.r[0] * body.v[0] + body.r[1] * body.v[1] + body.r[2] * body.v[2]) / rn;
  assert.ok(Math.abs(measured.verticalSpeedMps - geocentric) > 1e-3, 'the old geocentric projection must not be used');
});

test('G10 liftoff: a free climbing body logs exactly one liftoff event', () => {
  const built = buildOne(DATA, 'f9b5');
  const { body, sim } = makeVehicle({ assembly: built.assembly });
  const theta = earthRotationAngle(sim.state.tick, sim.state.theta0);
  const up = siteToEciVector(new Float64Array(3), SITE, [0, 0, 1], theta);
  for (let i = 0; i < 3; i += 1) body.v[i] = 10 * up[i];

  const events = createEventSystem();
  events.update(sim);
  assert.equal(events.log.count('liftoff'), 1);
  events.update(sim);
  assert.equal(events.log.count('liftoff'), 1, 'liftoff must be edge-triggered, not repeated');
});

// ------------------------------------------------------------------------------- G9 scripted ascent / replay

test('G9 scripted ascent reaches 60 km / 2 km/s, logs liftoff/max-q/staging/MECO and replays exactly', () => {
  const first = runScriptedAscent({ built: buildOne(DATA, 'f9b5'), site: SITE });
  assert.equal(first.summary.reachedStaging, true, 'the script must reach staging conditions');
  assert.ok(first.summary.altitudeM >= 60000, `altitude ${first.summary.altitudeM}`);
  assert.ok(first.summary.speedMps >= 2000, `speed ${first.summary.speedMps}`);

  const types = first.session.events.log.list().map((event) => event.type);
  for (const type of ['liftoff', 'max-q', 'staging-conditions', 'meco']) {
    assert.ok(types.includes(type), `missing ${type} event`);
  }
  assert.equal(first.session.events.log.count('meco'), 1);

  // Rebuild the vehicle: the first run drained its tanks, so replay needs a pristine assembly.
  const replayed = replayScriptedAscent({
    built: buildOne(DATA, 'f9b5'),
    site: SITE,
    commands: first.session.bus.exportLog(),
    untilTick: first.summary.tick,
  });
  assert.equal(replayed.summary.hash, first.summary.hash, 'replay must produce the same state hash');
  assert.equal(JSON.stringify(replayed.session.recorder.rows), JSON.stringify(first.session.recorder.rows), 'replay must produce identical recorder rows');
});
