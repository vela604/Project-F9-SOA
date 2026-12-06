import { test, assert } from '../harness.mjs';
import { createAssembly } from '../../src/vehicle/assembly.js';
import { addBody, createBody, createSimState } from '../../src/sim/state.js';
import { SelfCheckError, createSelfChecks, runSelfChecks } from '../../src/sim/selfchecks.js';

const bodyFor = (assembly = null, overrides = {}) => createBody({
  id: 'v',
  ...(assembly ? { assembly } : { massProperties: { mass: 100, centerOfMass: [0, 0, 0], inertia: [10, 0, 0, 0, 10, 0, 0, 0, 10] } }),
  r: [7e6, 0, 0],
  v: [0, 7000, 0],
  ...overrides,
});

const simWith = (body) => {
  const state = createSimState({ tick: 33 });
  addBody(state, body);
  return { state, events: { emit: () => {} } };
};

const assembly = () => createAssembly({
  root: { id: 'core', kind: 'stage', massProperties: { mass: 100, centroidZ: 2, inertia: { Ixx: 50, Izz: 30 } } },
});

test('selfchecks: a healthy body passes and the report names tick and body count', () => {
  const report = runSelfChecks(simWith(bodyFor(assembly())));
  assert.deepEqual(report, { ok: true, tick: 33, bodies: 1, errors: [] });
});

test('selfchecks: stale mass, bad attitude, non-finite state and invalid mass properties are reported', () => {
  const stale = bodyFor(assembly());
  stale.mass = 42; // the assembly says 100 kg
  const staleReport = runSelfChecks(simWith(stale));
  assert.equal(staleReport.ok, false);
  assert.equal(staleReport.errors[0].code, 'stale_mass');

  const tilted = bodyFor(null);
  const tiltedSim = simWith(tilted);
  tilted.q = new Float64Array([0.5, 0, 0, 0]); // createBody normalises, so break it after the body exists
  assert.equal(runSelfChecks(tiltedSim).errors[0].code, 'bad_quaternion');

  const nan = bodyFor(null);
  const nanSim = simWith(nan);
  nan.v[1] = Number.NaN;
  const nanReport = runSelfChecks(nanSim);
  assert.ok(nanReport.errors.some((error) => error.code === 'non_finite'));

  const bad = bodyFor(assembly());
  const badSim = simWith(bad);
  bad.inertia = new Float64Array(9).fill(Number.NaN);
  const badReport = runSelfChecks(badSim);
  assert.equal(badReport.ok, false);
  assert.equal(badReport.errors[0].code, 'bad_mass');
});

test('selfchecks: negative or over-filled tanks are reported when a feed is supplied', () => {
  const feed = { snapshot: () => ({ tanks: [
    { id: 'ok', fuelMassKg: 10, oxidizerMassKg: 10, fillFraction: 0.5 },
    { id: 'negative', fuelMassKg: -1, oxidizerMassKg: 10, fillFraction: 0.5 },
    { id: 'over', fuelMassKg: 10, oxidizerMassKg: 10, fillFraction: 1.2 },
  ] }) };
  const report = runSelfChecks(simWith(bodyFor(assembly())), { feed });
  assert.deepEqual(report.errors.map((error) => error.code), ['tank_negative', 'tank_overfill']);
  assert.deepEqual(report.errors.map((error) => error.path), ['negative', 'over']);
  assert.equal(runSelfChecks(simWith(bodyFor(assembly()))).ok, true, 'no feed, no tank checks');
});

test('selfchecks: the hook throws on the first failing tick and keeps the last report', () => {
  const checks = createSelfChecks();
  const sim = simWith(bodyFor(null));
  assert.equal(checks.hook(sim).ok, true);
  assert.equal(checks.last.ok, true);
  sim.state.bodies.get('v').v[2] = Number.POSITIVE_INFINITY;
  assert.throws(() => checks.hook(sim), (error) => error instanceof SelfCheckError && error.code === 'self_check_failed' && error.report.ok === false);
  assert.equal(checks.last.ok, false);
});
