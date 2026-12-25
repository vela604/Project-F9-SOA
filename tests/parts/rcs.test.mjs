import { test, assert } from '../harness.mjs';
import { getRcsLayout, listRcsLayoutIds, buildRcsLayout, validateRcsLayout, rcsWrench, rcsWrenchFromCommands, defineSeparationPusher } from '../../src/parts/rcs.js';
import { RCS_LAYOUT_DEFINITIONS } from '../../src/parts/rcs-data.js';
import { listEngineIds } from '../../src/parts/engines.js';
import { ActuatorDataError } from '../../src/parts/actuators.js';
import { EngineDataError } from '../../src/parts/engines.js';
import { ValidationError } from '../../src/parts/schema.js';

const layout = () => getRcsLayout('generic-gn2-acs-reference');

test('rcs: reference layout has 12 unit-direction thrusters', () => {
  const l = layout();
  assert.equal(l.thrusters.length, 12);
  for (const t of l.thrusters) assert.ok(Math.abs(Math.hypot(t.direction.x, t.direction.y, t.direction.z) - 1) < 1e-12);
});

test('rcs: four same-sense roll thrusters give pure roll torque (net force 0) = 4 F r', () => {
  const l = layout();
  const duties = Object.fromEntries(l.thrusters.filter((t) => t.id.endsWith('-ccw')).map((t) => [t.id, 1]));
  const w = rcsWrench(l, duties, { ambientPressurePa: 0 });
  const F = Object.values(w.perThruster)[0];
  const r = Math.hypot(l.thrusters[0].position.y, l.thrusters[0].position.z);
  assert.ok(Math.hypot(w.force.x, w.force.y, w.force.z) < 1e-12);
  assert.ok(Math.abs(w.torque.x - 4 * F * r) < 1e-9);
  assert.ok(w.massFlowKgS > 0);
});

test('rcs: CW and CCW thrusters give opposite roll torque', () => {
  const l = layout();
  const a = rcsWrench(l, { 'c1-ccw': 1 }, { ambientPressurePa: 0 });
  const b = rcsWrench(l, { 'c1-cw': 1 }, { ambientPressurePa: 0 });
  assert.ok(Math.abs(a.torque.x + b.torque.x) < 1e-12);
});

test('rcs: radial thruster torque about an off-station CoM is r x F (pitch/yaw coupling)', () => {
  const l = layout();
  const w = rcsWrench(l, { 'c1-out': 1 }, { ambientPressurePa: 0, comM: { x: -5, y: 0, z: 0 } });
  const F = w.perThruster['c1-out'];
  assert.ok(Math.abs(w.force.y - F) < 1e-12);
  assert.ok(Math.abs(Math.abs(w.torque.z) - 5 * F) < 1e-9);
});

test('rcs: unestablished data is refused (cold gas at Pa > 0), unknown thruster id throws', () => {
  assert.throws(() => rcsWrench(layout(), { 'c1-out': 1 }, { ambientPressurePa: 101325 }), (e) => e instanceof EngineDataError && e.code === 'not_established');
  assert.throws(() => rcsWrench(layout(), { nope: 1 }, { ambientPressurePa: 0 }), RangeError);
});

test('rcs: separation pushers are actuators, not thrusters', () => {
  assert.ok(!listEngineIds().some((id) => id.includes('pusher')));
  assert.throws(() => defineSeparationPusher(), (e) => e instanceof ActuatorDataError && e.code === 'not_established');
  assert.throws(() => buildRcsLayout({ ...RCS_LAYOUT_DEFINITIONS[0], clusters: [{ ...RCS_LAYOUT_DEFINITIONS[0].clusters[0], engineId: 'separation-pusher-reference' }] }), ValidationError);
});

test('rcs: a gimbal-capable engine is not accepted as an RCS thruster', () => {
  const c = RCS_LAYOUT_DEFINITIONS[0].clusters[0];
  assert.throws(() => buildRcsLayout({ ...RCS_LAYOUT_DEFINITIONS[0], clusters: [{ ...c, engineId: 'merlin-1d' }] }), ValidationError);
});

test('rcs: catalog ids and frozen records', () => {
  assert.deepEqual(listRcsLayoutIds(), ['generic-gn2-acs-reference', 'f9-booster-cold-gas']);
  assert.ok(Object.isFrozen(layout()) && Object.isFrozen(layout().thrusters));
});


test('rcs: validator rejects malformed layouts, malformed thrusters and invalid hull radii without throwing', () => {
  assert.equal(validateRcsLayout(null).ok, false);
  const l = layout();
  assert.equal(validateRcsLayout({ ...l, hullRadiusM: NaN }).ok, false);
  assert.equal(validateRcsLayout({ ...l, hullRadiusM: 0 }).ok, false);
  assert.ok(validateRcsLayout({ ...l, thrusters: [null] }).errors.some((e) => e.code === 'malformed_thruster'));
  assert.ok(validateRcsLayout({ ...l, thrusters: [l.thrusters[0], l.thrusters[0]] }).errors.some((e) => e.code === 'duplicate_thruster_id'));
});

test('rcs: builder rejects duplicate cluster identities and duplicate thruster suffixes', () => {
  const definition = RCS_LAYOUT_DEFINITIONS[0];
  const c = definition.clusters[0];
  assert.throws(() => buildRcsLayout({ ...definition, clusters: [c, { ...c }] }), ValidationError);
  assert.throws(() => buildRcsLayout({
    ...definition,
    clusters: [{ ...c, thrusters: [c.thrusters[0], { ...c.thrusters[0] }] }],
  }), ValidationError);
});

test('rcs: wrench rejects malformed duties, ambient pressure and centre of mass', () => {
  const l = layout();
  for (const duties of [null, [], { 'c1-out': NaN }, { 'c1-out': Infinity }, { 'c1-out': -0.01 }, { 'c1-out': 1.01 }, { missing: 0.5 }]) {
    assert.throws(() => rcsWrench(l, duties, { ambientPressurePa: 0 }), (e) => e instanceof TypeError || e instanceof RangeError);
  }
  assert.throws(() => rcsWrench(l, { 'c1-out': 0.5 }, { ambientPressurePa: NaN }), RangeError);
  assert.throws(() => rcsWrench(l, { 'c1-out': 0.5 }, { ambientPressurePa: 0, comM: { x: 0, y: NaN, z: 0 } }), RangeError);
});

test('rcs: duty commands match the continuous wrench API', () => {
  const l = layout();
  const direct = rcsWrench(l, { 'c1-out': 0.35 }, { ambientPressurePa: 0 });
  const command = rcsWrenchFromCommands(l, { 'c1-out': { mode: 'duty', duty: 0.35 } }, { ambientPressurePa: 0 });
  assert.deepEqual(command.force, direct.force);
  assert.deepEqual(command.torque, direct.torque);
  assert.deepEqual(command.duties, { 'c1-out': 0.35 });
});

test('rcs: PWM commands produce deterministic on/off thrust at the requested phase', () => {
  const l = layout();
  const on = rcsWrenchFromCommands(l, { 'c1-out': { mode: 'pwm', duty: 0.5, frequencyHz: 10 } }, { ambientPressurePa: 0, timeS: 0.02 });
  const off = rcsWrenchFromCommands(l, { 'c1-out': { mode: 'pwm', duty: 0.5, frequencyHz: 10 } }, { ambientPressurePa: 0, timeS: 0.07 });
  assert.ok(on.force.y > 0);
  assert.equal(off.force.y, 0);
  assert.equal(on.duties['c1-out'], 1);
  assert.equal(off.duties['c1-out'], 0);
  assert.throws(() => rcsWrenchFromCommands(l, { 'c1-out': { mode: 'pwm', duty: 0.5, frequencyHz: 0 } }, { ambientPressurePa: 0, timeS: 0 }), RangeError);
  assert.throws(() => rcsWrenchFromCommands(l, { 'c1-out': { mode: 'pwm', duty: 0.5, frequencyHz: 10 } }, { ambientPressurePa: 0 }), RangeError);
});

test('rcs: direct force commands solve the mass-flow fraction for the requested per-thruster force', () => {
  const l = layout();
  const requested = 0.04;
  const result = rcsWrenchFromCommands(l, { 'c1-out': { mode: 'force', forceN: requested } }, { ambientPressurePa: 0 });
  assert.ok(Math.abs(result.force.y - requested) < 1e-12);
  assert.ok(Math.abs(result.duties['c1-out'] - 0.4) < 1e-12);
  assert.throws(() => rcsWrenchFromCommands(l, { 'c1-out': { mode: 'force', forceN: 1 } }, { ambientPressurePa: 0 }), RangeError);
  assert.throws(() => rcsWrenchFromCommands(l, { 'c1-out': { mode: 'force', forceN: -1 } }, { ambientPressurePa: 0 }), RangeError);
});
