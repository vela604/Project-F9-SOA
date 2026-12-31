// Propellant slosh and fairing parachute acceptance.
import { test, assert } from '../harness.mjs';
import { createScenario } from '../../src/sim/scenarios.js';
import { stepSimulation } from '../../src/sim/core.js';
import { createSnapshot, restoreSnapshot } from '../../src/sim/snapshot.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';
import { createSloshModel, sloshMode, baffleDamping } from '../../src/sim/slosh.js';
import { createParachuteSystem } from '../../src/sim/parachute.js';
import { PARACHUTE, SLOSH, DT } from '../../src/config/constants.js';
import { earthAngularVelocity, earthRotationAngle, siteToEci, eciToEcef, ecefToGeodetic } from '../../src/frames/frames.js';
import { loadVehicleData, buildOne } from '../vehicle/vehicle-data.mjs';

const DATA = loadVehicleData();
const SITES = loadSitesFile();
const scenario = (id) => createScenario(id, { data: DATA, sites: SITES });
const G = 9.80665;

test('slosh: Abramson frequency and Miles baffle damping', () => {
  const mode = sloshMode({ liquidMassKg: 1000, fillFraction: 0.5, radiusM: 1.83, liquidHeightM: 10, axialAccelMps2: G });
  const hz = Math.sqrt((G * 1.841 * Math.tanh((1.841 * 10) / 1.83)) / 1.83) / (2 * Math.PI);
  assert.ok(Math.abs(mode.omega / (2 * Math.PI) - hz) < 1e-12);
  assert.ok(mode.sloshMassKg > 0 && mode.sloshMassKg < 1000);
  const at = { tankHeightM: 20, liquidHeightM: 8.1, radiusM: 1.83, amplitudeM: 0.1 };
  assert.ok(baffleDamping({ baffles: 4, ...at }) > baffleDamping({ baffles: 0, ...at }));
  assert.equal(sloshMode({ liquidMassKg: 1000, fillFraction: 0.5, radiusM: 1.83, liquidHeightM: 10, axialAccelMps2: 0 }), null);
});

test('slosh: lateral reaction, bounded at 80 Hz, finite with huge baffle counts, zero in freefall and empty', () => {
  const { assembly } = buildOne(DATA, 'f9b5');
  const comRoot = assembly.massProperties().centerOfMass;
  const model = createSloshModel();
  const run = (ax, az = G) => model.wrench({
    body: { id: 'b' }, assembly, comRoot, accelBody: [ax, 0, az], alphaBody: [0, 0, 0], omegaBody: [0, 0, 0],
  });
  const first = run(1);
  assert.ok(first.forceBody[0] > 0, 'liquid that lags the tank relieves inertia along +x');
  assert.ok(Math.abs(first.torqueBody[1]) > 0);
  const w = Math.sqrt((G * SLOSH.eigenvalue) / 1.83);
  for (let i = 0; i < 80 * 120; i += 1) {
    const r = run(5 * Math.sign(Math.sin(w * i * DT)));
    assert.ok([...r.forceBody, ...r.torqueBody].every(Number.isFinite));
    for (const [, s] of model.exportState().tanks) assert.ok(Math.hypot(s[0], s[1]) <= SLOSH.maxWaveAmplitudeRatio * 1.83 + 1e-9);
  }
  for (const part of assembly.nodes.values()) if (part.capabilities?.propellantTank) part.capabilities.propellantTank.baffles = 1e7;
  assert.ok([...run(1).forceBody].every(Number.isFinite));
  const off = run(1, 0);
  assert.deepEqual([...off.forceBody, ...off.torqueBody], [0, 0, 0, 0, 0, 0]);
  assert.equal(model.exportState().tanks.length, 0);
  for (const part of assembly.nodes.values()) {
    const h = part.capabilities?.propellantTank;
    if (h) h.masses = { fuelMass: 0, oxidizerMass: 0 };
  }
  assert.deepEqual([...run(1).forceBody], [0, 0, 0]);
});

test('slosh: snapshot round trip is bit-identical', () => {
  const launch = scenario('pad-ready');
  const { sim, body, session } = launch;
  for (const id of [...session.controls.keys()].filter((k) => !k.startsWith('s2'))) {
    session.send({ type: 'engine.ignite', source: 'script', bodyId: body.id, engineId: id, throttle: 1 });
  }
  for (let i = 0; i < 400; i += 1) stepSimulation(sim);
  session.send({ type: 'clamp.release', source: 'script', bodyId: body.id });
  session.send({ type: 'engine.gimbal', source: 'script', bodyId: body.id, engineId: 'skirt-eng-centre-01', pitch: 0.03, yaw: 0 });
  for (let i = 0; i < 160; i += 1) stepSimulation(sim);
  assert.ok(session.sloshSummary().tanks.some((t) => Math.hypot(...t.displacementM) > 0), 'slosh must be excited');
  const snap = createSnapshot(session, { label: 'slosh' });
  for (let i = 0; i < 80; i += 1) stepSimulation(sim);
  const expected = session.fullStateHash();
  const again = scenario('pad-ready');
  restoreSnapshot(again.session, snap, { sites: SITES });
  for (let i = 0; i < 80; i += 1) stepSimulation(again.sim);
  assert.equal(again.session.fullStateHash(), expected);
});

test('parachute: Mach and q guards, smooth inflation, pendulum torque, touchdown collapse', () => {
  const chute = createParachuteSystem();
  const air = { aglM: 1000, verticalSpeedMps: -50, mach: 0.2, dynamicPressurePa: 1500, grounded: false };
  assert.equal(chute.step('f', { ...air, aglM: 2000 }), false);
  assert.equal(chute.step('f', { ...air, mach: 0.9 }), false);
  assert.equal(chute.step('f', { ...air, dynamicPressurePa: 20000 }), false);
  assert.equal(chute.step('f', air), true);
  let prev = 0;
  for (let i = 0; i < 400; i += 1) {
    chute.step('f', air);
    const f = chute.fraction('f');
    assert.ok(f >= prev && f - prev < 0.01);
    prev = f;
  }
  assert.equal(prev, 1);
  const body = { id: 'f', mass: 618, inertiaInv: [1e-3, 0, 0, 0, 1e-3, 0, 0, 0, 1e-3] };
  const w = chute.wrench({ body, comRoot: [0, 0, 5], velocityBody: [1, 0, -5], omegaBody: [0, 0, 0], density: 1.2 });
  assert.ok(w.forceBody[2] > 0 && w.forceBody[0] < 0 && w.torqueBody[1] < 0, 'turns +Z against the airflow');
  for (let i = 0; i < 130; i += 1) chute.step('f', { ...air, grounded: true });
  assert.equal(chute.fraction('f'), 0);
});

test('parachute: auto-deploys below 1,500 m, descends at 5-7 m/s and survives a snapshot', () => {
  const s = scenario('staging-gate');
  s.session.send({ type: 'fairing.split', source: 'script', bodyId: s.body.id });
  stepSimulation(s.sim);
  const half = [...s.sim.state.bodies.values()].find((b) => b.role === 'fairing');
  const frame = SITES.get('launch-f9-fl').frame;
  const spin = earthAngularVelocity(new Float64Array(3))[2];
  half.r.set(siteToEci(new Float64Array(3), frame, [0, 0, 1700], earthRotationAngle(s.sim.state.tick, s.sim.state.theta0)));
  const n = Math.hypot(...half.r);
  half.v.set([-spin * half.r[1], spin * half.r[0], 0]);
  for (let i = 0; i < 3; i += 1) half.v[i] -= (20 * half.r[i]) / n;
  half.w.fill(0);
  const height = (sim, b) => ecefToGeodetic(new Float64Array(3),
    eciToEcef(new Float64Array(3), b.r, earthRotationAngle(sim.state.tick, sim.state.theta0)))[2] - frame.alt;
  for (let i = 0; i < 80 * 40; i += 1) stepSimulation(s.sim);
  assert.equal(s.session.chuteState(half.id).fraction, 1);
  const deploy = s.session.events.log.list().find((e) => e.type === 'parachute-deploy' && e.data.bodyId === half.id);
  assert.ok(deploy.data.aglM <= PARACHUTE.deployAglM && deploy.data.aglM > 1400);
  const before = height(s.sim, half);
  for (let i = 0; i < 800; i += 1) stepSimulation(s.sim);
  const speed = (before - height(s.sim, half)) / 10;
  assert.ok(speed > 5 && speed < 7, `terminal speed ${speed}`);

  const snap = createSnapshot(s.session, { label: 'chute' });
  for (let i = 0; i < 80; i += 1) stepSimulation(s.sim);
  const expected = s.session.fullStateHash();
  restoreSnapshot(s.session, snap, { sites: SITES });
  for (let i = 0; i < 80; i += 1) stepSimulation(s.sim);
  assert.equal(s.session.fullStateHash(), expected);
});
