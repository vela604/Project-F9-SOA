// ZADS-5G targeted Claude verification fixes acceptance tests.
// Covers: bounded separation/fairing impulses + guidance impulse rejection, live Tier B booster
// aero wiring and restoring pitch-moment signs, hull-rest pad stability, persistent crash cutoff,
// Falcon Heavy side-booster rewind, multi-tick GNC ack accumulation, and relative runBatch
// maxTicks, dispersions, hardwareOverrides, wind profile hashing and vehicleHash.
import { readFileSync } from 'node:fs';
import { test, assert } from '../harness.mjs';
import { createScenario } from '../../src/sim/scenarios.js';
import { stepSimulation } from '../../src/sim/core.js';
import {
  SUPPORTED_DISPERSIONS,
  createRunManifest,
  hashVehicleSummary,
  verifyRunManifest,
} from '../../src/sim/manifest.js';
import { runBatch } from '../../src/sim/runner-node.js';
import { createSnapshot, restoreSnapshot } from '../../src/sim/snapshot.js';
import { hashState } from '../../src/sim/state.js';
import { TICKS } from '../../src/config/constants.js';
import { DEG } from '../../src/config/units.js';
import { buildOne } from '../vehicle/vehicle-data.mjs';
import { loadSitesFile } from '../../src/sim/runner-node.js';

const DATA = (() => {
  const vehicles = JSON.parse(readFileSync(new URL('../../data/vehicles/f9-vehicles.json', import.meta.url), 'utf8'));
  const structures = JSON.parse(readFileSync(new URL('../../data/parts/f9b5-structures.json', import.meta.url), 'utf8')).parts;
  return { vehicles, structures };
})();
const SITES = loadSitesFile();
const scenario = (id, extra = {}) => createScenario(id, { data: DATA, sites: SITES, ...extra });

const closeTo = (actual, expected, tol, message) => {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tol,
    `${message ?? 'value'}: expected ${expected} +/- ${tol}, got ${actual}`,
  );
};

// ---------------------------------------------------------------------------------------------
// 1. P0-1 impulse bounds & guidance impulse override rejection.

test('ZADS-5G.1 separation/fairing impulse bounds and guidance override rejection', () => {
  const bounds = scenario('pad-ready');
  bounds.session.releaseClamps();
  assert.throws(
    () => bounds.session.send({ type: 'stage.separate', source: 'manual', bodyId: bounds.body.id, impulseNs: 1e10 }),
    (err) => err?.code === 'bad_impulse',
    'stage.separate impulse above 200 kN s must be rejected by the bus',
  );
  assert.throws(
    () => bounds.session.send({ type: 'fairing.split', source: 'manual', bodyId: bounds.body.id, impulseNs: 1e10 }),
    (err) => err?.code === 'bad_impulse',
    'fairing.split impulse above 25 kN s must be rejected by the bus',
  );

  bounds.session.send({
    type: 'stage.separate',
    source: 'guidance',
    bodyId: bounds.body.id,
    stageId: 's1',
    impulseNs: 50000,
  });
  stepSimulation(bounds.sim);
  const stageAck = bounds.session.lastCommandAcks.find((ack) => ack.type === 'stage.separate');
  assert.equal(stageAck?.accepted, false);
  assert.equal(stageAck?.reason, 'impulse_override_forbidden');
  assert.equal(bounds.sim.state.bodies.size, 1, 'a rejected guidance separation must not detach anything');

  bounds.session.send({
    type: 'fairing.split',
    source: 'guidance',
    bodyId: bounds.body.id,
    impulseNs: 5000,
  });
  stepSimulation(bounds.sim);
  const fairingAck = bounds.session.lastCommandAcks.find((ack) => ack.type === 'fairing.split');
  assert.equal(fairingAck?.accepted, false);
  assert.equal(fairingAck?.reason, 'impulse_override_forbidden');

  // Guidance without impulseNs is accepted and triggers hardware separation cleanly.
  bounds.session.send({ type: 'fairing.split', source: 'guidance', bodyId: bounds.body.id });
  stepSimulation(bounds.sim);
  const allowedFairing = bounds.session.lastCommandAcks.find((ack) => ack.type === 'fairing.split');
  assert.equal(allowedFairing?.accepted, true);
  assert.notEqual(allowedFairing?.blocked, true);
  assert.ok(bounds.sim.state.bodies.size > 1, 'guidance fairing split without impulse must detach fairing bodies');

  const stageSc = scenario('staging-gate');
  stageSc.session.send({
    type: 'stage.separate',
    source: 'guidance',
    bodyId: stageSc.body.id,
    stageId: 's1',
  });
  stepSimulation(stageSc.sim);
  const allowedStage = stageSc.session.lastCommandAcks.find((ack) => ack.type === 'stage.separate');
  assert.equal(allowedStage?.accepted, true);
  assert.notEqual(allowedStage?.blocked, true);
  assert.ok(stageSc.sim.state.bodies.size > 1, 'guidance stage separation without impulse must detach the stage');
});

// ---------------------------------------------------------------------------------------------
// 2. P0-2 live Tier B wiring and restoring tail-first pitch-moment signs.

test('ZADS-5G.2 live Tier B aero drag, restoring moment signs and provenance', () => {
  const sc = scenario('landing-approach');
  const aero = sc.sim.config.aero;
  assert.equal(typeof aero, 'function', 'scenario aero binding must be configured');
  const speed = 5 * 300;
  const qPa = 100000;
  const density = (2 * qPa) / (speed * speed);
  const context = (velocityBody) => ({
    body: sc.body,
    assembly: sc.body.assembly,
    velocityBody: Float64Array.from(velocityBody),
    density,
    speedOfSound: 300,
    viscosity: 1.8e-5,
    comRoot: sc.body.comRoot,
  });

  const tailFirst = aero(context([0, 0, -speed]));
  assert.equal(tailFirst.model, 'tier-b');
  const dragN = Math.hypot(tailFirst.forceBody[0], tailFirst.forceBody[1], tailFirst.forceBody[2]);
  assert.ok(dragN >= 1.0e6 && dragN <= 1.5e6, `Tier B drag at q=100 kPa must be 1.0-1.5 MN, got ${dragN}`);
  assert.ok(tailFirst.forceBody[2] > 0, 'tail-first axial drag must push along +body Z');

  const alpha = 171 * DEG;
  const sinA = Math.sin(alpha);
  const cosA = Math.cos(alpha);
  const tiltedX = aero(context([sinA * speed, 0, cosA * speed]));
  assert.ok(tiltedX.forceBody[0] < 0, 'lateral air resistance at vx>0 must push along -X');
  assert.ok(tiltedX.momentBody[1] < 0, 'tail-first vx>0 must produce a restoring negative Y moment');

  const tiltedY = aero(context([0, sinA * speed, cosA * speed]));
  assert.ok(tiltedY.forceBody[1] < 0, 'lateral air resistance at vy>0 must push along -Y');
  assert.ok(tiltedY.momentBody[0] > 0, 'tail-first vy>0 must produce a restoring positive X moment');

  stepSimulation(sc.sim);
  assert.equal(
    sc.sim.lastAeroValidity.get(sc.body.id)?.provenance?.id,
    'f9-booster-tier-b-v1',
    'live simulation must record Tier B provenance',
  );
  assert.equal(
    sc.sim.lastAeroValidity.get(sc.body.id)?.provenance?.id,
    tailFirst.validity.provenance.id,
  );
});

// ---------------------------------------------------------------------------------------------
// 3. P1 hull-rest static stability on an unclamped pad.

test('ZADS-5G.3 unclamped pad-ready holds upright for 60 s with hull-rest contact', () => {
  const sc = scenario('pad-ready');
  sc.session.releaseClamps();
  for (let i = 0; i < TICKS(60); i += 1) stepSimulation(sc.sim);
  const status = sc.session.contactStatus(sc.body.id);
  assert.equal(sc.sim.state.tick, 4800);
  assert.equal(status?.crashLogged, false, 'unclamped pad-ready must not crash');
  const summary = sc.session.contactSummary(sc.body.id);
  assert.ok(summary, 'contact summary must exist for pad contact');
  assert.ok(summary.tilt < DEG, `60 s pad tilt must stay below 1 deg, got ${(summary.tilt / DEG).toFixed(4)} deg`);
  assert.ok(summary.hullInContact > 0 || summary.legsInContact > 0, 'vehicle must rest on the pad');
});

// ---------------------------------------------------------------------------------------------
// 4. P1 persistent crash cutoff.

test('ZADS-5G.4 crashed vehicle rejects engine, RCS and leg commands permanently', () => {
  const sc = scenario('landing-approach');
  let crashed = false;
  for (let i = 0; i < TICKS(12); i += 1) {
    stepSimulation(sc.sim);
    if (sc.session.contactStatus(sc.body.id)?.crashLogged) { crashed = true; break; }
  }
  assert.ok(crashed, 'landing-approach must crash on impact');

  const engineId = 'skirt-eng-centre-01';
  sc.session.send({ type: 'engine.ignite', source: 'script', bodyId: sc.body.id, engineId, throttle: 1 });
  sc.session.send({ type: 'rcs.pulse', source: 'script', bodyId: sc.body.id, duties: { 'c1-out': 1 }, durationTicks: 5 });
  sc.session.send({ type: 'legs.deploy', source: 'script', bodyId: sc.body.id, deploy: true });
  stepSimulation(sc.sim);
  for (const [type, reason] of [['engine.ignite', 'vehicle_crashed'], ['rcs.pulse', 'vehicle_crashed'], ['legs.deploy', 'vehicle_crashed']]) {
    const ack = sc.session.lastCommandAcks.find((item) => item.type === type);
    assert.equal(ack?.accepted, false, `${type} must be rejected after crash`);
    assert.equal(ack?.reason, reason, `${type} rejection reason must be ${reason}`);
  }
  assert.equal(sc.session.engineState(engineId)?.phase, 'off', 'crashed engine must stay off');
  const ctrl = sc.session.hardware.get(sc.body.id);
  assert.deepEqual({ ...ctrl.getRcsPendingDuties() }, {}, 'crashed RCS must hold no pending duties');
  const wrench = sc.sim.config.rcs({ body: sc.body, ambientPressurePa: 101325 });
  assert.equal(Math.hypot(...wrench.forceBody), 0, 'crashed RCS must produce zero force');
  assert.equal(Math.hypot(...wrench.torqueBody), 0, 'crashed RCS must produce zero torque');
});

// ---------------------------------------------------------------------------------------------
// 5. P1 Falcon Heavy side-booster rewind without hash_mismatch.

test('ZADS-5G.5 FH side-booster rewind restores same session and matches reference', () => {
  const igniteAndBurn = (sc) => {
    sc.session.releaseClamps();
    const fhStages = new Set(['core', 'sl-b', 'sr-b']);
    let ignited = 0;
    for (const [engineId, c] of sc.session.controls) {
      if (!fhStages.has(c.stage)) continue;
      sc.session.send({ type: 'engine.ignite', source: 'script', bodyId: sc.body.id, engineId, throttle: 1 });
      ignited += 1;
    }
    assert.equal(ignited, 27, 'all 27 Falcon Heavy liftoff engines must be ignited');
    const massBefore = sc.body.mass;
    for (let i = 0; i < TICKS(20); i += 1) stepSimulation(sc.sim);
    assert.ok(sc.body.mass < massBefore, 'FH propellant mass must drop during the 20 s burn');
  };
  const sc = scenario('pad-ready', { vehicleId: 'fh' });
  const reference = scenario('pad-ready', { vehicleId: 'fh' });
  igniteAndBurn(sc);
  igniteAndBurn(reference);
  assert.equal(sc.sim.state.tick, 1600);
  assert.equal(hashState(sc.sim.state), hashState(reference.sim.state), 'identical FH burn runs must match');

  const snap = createSnapshot(sc.session);
  const separation = sc.session.separateStage('sl-b', { impulseNs: 0 });
  assert.equal(separation.detached.length, 1);
  assert.equal(sc.sim.state.bodies.size, 2, 'separation must create the side-booster body');

  restoreSnapshot(sc.session, snap, { sites: SITES });
  assert.equal(sc.sim.state.bodies.size, 1, 'rewind must reattach the side booster');
  assert.equal(hashState(sc.sim.state), snap.hash, 'rewound stateHash must match snapshot');
  assert.equal(sc.session.fullStateHash(), snap.fullHash, 'rewound fullStateHash must match snapshot');

  for (let i = 0; i < TICKS(5); i += 1) {
    stepSimulation(sc.sim);
    stepSimulation(reference.sim);
  }
  assert.equal(hashState(sc.sim.state), hashState(reference.sim.state), 'rewound run must match reference stateHash after 5 s');
  assert.equal(sc.session.fullStateHash(), reference.session.fullStateHash(), 'rewound run must match reference fullStateHash after 5 s');
});

// ---------------------------------------------------------------------------------------------
// 6. P1 multi-tick slow GNC ack accumulation.

test('ZADS-5G.6 slow GNC receives buffered commandAcks at next wake and clears them afterwards', () => {
  const sc = scenario('pad-ready');
  const observations = [];
  let calls = 0;
  const slow = {
    id: 'slow-ack-gnc',
    init() {},
    step(obs) {
      calls += 1;
      observations.push({ tick: obs.tick, acks: obs.commandAcks });
      if (calls === 1) {
        return [{ type: 'engine.ignite', bodyId: sc.body.id, engineId: 'no-such-engine', throttle: 1 }];
      }
      return [];
    },
    exportState() { return { calls }; },
    importState(snap) { if (snap && Number.isFinite(snap.calls)) calls = snap.calls; },
  };
  sc.session.registerGnc(sc.body.id, slow, { periodTicks: 8 });
  for (let i = 0; i < 17; i += 1) stepSimulation(sc.sim);
  const at0 = observations.find((entry) => entry.tick === 0);
  const at8 = observations.find((entry) => entry.tick === 8);
  const at16 = observations.find((entry) => entry.tick === 16);
  assert.ok(at0 && at8 && at16, 'GNC must wake at ticks 0, 8 and 16');
  assert.equal(at0.acks.length, 0, 'first wake has no earlier acks');
  assert.ok(Array.isArray(at8.acks), 'observation.commandAcks must be an array');
  assert.equal(
    at8.acks.some((ack) => ack.accepted === false && ack.reason === 'unknown_engine' && ack.type === 'engine.ignite'),
    true,
    'tick-8 wake must receive the buffered unknown_engine rejection from tick 0',
  );
  assert.equal(at16.acks.length, 0, 'acks are consumed on the wake and must be empty at tick 16');
});

// ---------------------------------------------------------------------------------------------
// 7. P1 runBatch relative maxTicks, dispersions, hardwareOverrides, wind profile & vehicleHash.

test('ZADS-5G.7 runBatch relative maxTicks, dispersions, hardware overrides, wind profile and vehicleHash', () => {
  assert.deepEqual([...SUPPORTED_DISPERSIONS], [
    'massScale',
    'thrustScale',
    'aeroScale',
    'windScale',
    'initialAttitudeRad',
    'initialVelocityMps',
  ]);

  const mid = runBatch({ scenarioId: 'mid-ascent', maxTicks: 80, seeds: [0], data: DATA, sites: SITES });
  assert.equal(mid.length, 1);
  assert.equal(mid[0].tick, 240, 'mid-ascent pre-roll 160 + 80 relative ticks must end at tick 240');

  const base = runBatch({
    scenarioId: 'pad-ready',
    maxTicks: 40,
    seeds: [0],
    data: DATA,
    sites: SITES,
    metrics: { mass: (session) => session.body.mass },
  });
  const heavy = runBatch({
    scenarioId: 'pad-ready',
    maxTicks: 40,
    seeds: [0],
    data: DATA,
    sites: SITES,
    dispersions: { massScale: 1.5 },
    metrics: { mass: (session) => session.body.mass },
  });
  closeTo(heavy[0].metrics.mass / base[0].metrics.mass, 1.5, 1e-9, 'massScale 1.5 must scale body mass by 1.5');
  assert.notEqual(heavy[0].stateHash, base[0].stateHash, 'massScale 1.5 must change the state hash');

  assert.throws(
    () => createRunManifest({ scenarioId: 'pad-ready', vehicleId: 'f9b5', dispersions: { bogusScale: 2 } }),
    (err) => err instanceof RangeError && err.message.includes('unsupported dispersion "bogusScale"'),
    'unknown dispersion keys must throw RangeError',
  );

  // hardwareOverrides physically limit the grid-fin actuator rate.
  const slow = scenario('pad-ready', {
    hardwareOverrides: { ACTUATOR_SPECS: { gridFinDeflect: { maxRate: 0.01 } } },
  });
  assert.equal(slow.manifest.hardwareSpecs.ACTUATOR_SPECS.gridFinDeflect.maxRate, 0.01);
  const ctrl = slow.session.hardware.get(slow.body.id);
  slow.session.send({ type: 'fin.deflect', source: 'script', bodyId: slow.body.id, finId: 'gridfin-1', angle: 0.2 });
  for (let i = 0; i < TICKS(1); i += 1) stepSimulation(slow.sim);
  const slowDeflection = Math.abs(ctrl.finDeflections(slow.body.assembly)['gridfin-1/surface']);
  assert.ok(slowDeflection > 0 && slowDeflection <= 0.011, `gridFinDeflect rate override must limit deflection over 1 s to <= 0.011 rad, got ${slowDeflection}`);

  const defaultFin = scenario('pad-ready');
  const defaultCtrl = defaultFin.session.hardware.get(defaultFin.body.id);
  defaultFin.session.send({ type: 'fin.deflect', source: 'script', bodyId: defaultFin.body.id, finId: 'gridfin-1', angle: 0.2 });
  for (let i = 0; i < TICKS(1); i += 1) stepSimulation(defaultFin.sim);
  const defaultDeflection = Math.abs(defaultCtrl.finDeflections(defaultFin.body.assembly)['gridfin-1/surface']);
  assert.ok(defaultDeflection > slowDeflection * 2, 'default grid-fin rate must be much faster than the 0.01 rad/s override');

  const scManifest = scenario('pad-ready').manifest;
  assert.equal(verifyRunManifest(scManifest).ok, true);
  assert.equal(typeof scManifest.vehicleHash, 'string');
  assert.match(scManifest.vehicleHash, /^[0-9a-f]{16}$/, 'built scenario vehicleHash must be a 16-hex digest');
  assert.notEqual(scManifest.vehicleHash, hashVehicleSummary({
    vehicles: DATA.vehicles,
    structures: DATA.structures,
    vehicleId: 'f9b5',
  }));
  const built = buildOne(DATA, 'f9b5');
  assert.equal(scManifest.vehicleHash, hashVehicleSummary(built));

  const profileManifest = (speeds) => createRunManifest({
    scenarioId: 'pad-ready',
    vehicleId: 'f9b5',
    sites: SITES,
    wind: {
      mode: 'profile',
      profile: { altitudes: [0, 10000], speeds, fromDeg: [270, 270] },
    },
  });
  const wind5 = profileManifest([5, 5]);
  const wind60 = profileManifest([60, 60]);
  assert.deepEqual(wind5.wind.profile.speeds, [5, 5]);
  assert.deepEqual(wind5.wind.profile.altitudes, [0, 10000]);
  assert.notEqual(wind5.hash, wind60.hash, 'changing wind profile speeds must change manifest.hash');

  const profileScenario = scenario('pad-ready', {
    wind: { mode: 'profile', profile: { altitudes: [0, 10000], speeds: [5, 5], fromDeg: [270, 270] } },
  });
  assert.deepEqual(profileScenario.manifest.wind.profile.speeds, [5, 5]);

  // Snapshot save/restore preserves massScale.
  const heavyScenario = scenario('pad-ready', { dispersions: { massScale: 1.5 } });
  const heavySnap = createSnapshot(heavyScenario.session);
  const target = scenario('pad-ready');
  restoreSnapshot(target.session, heavySnap, { sites: SITES });
  assert.equal(target.body.massScale, 1.5);
  assert.equal(hashState(target.sim.state), heavySnap.hash, 'massScale must restore before final mass-property refresh');
});
