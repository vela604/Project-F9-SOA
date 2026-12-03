import { test, assert } from '../harness.mjs';
import { getRcsLayout, listRcsLayoutIds, buildRcsLayout, rcsWrench, defineSeparationPusher } from '../../src/parts/rcs.js';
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
  assert.deepEqual(listRcsLayoutIds(), ['generic-gn2-acs-reference']);
  assert.ok(Object.isFrozen(layout()) && Object.isFrozen(layout().thrusters));
});
