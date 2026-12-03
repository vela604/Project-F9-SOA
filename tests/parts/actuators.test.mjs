import { test, assert } from '../harness.mjs';
import { defineActuatorSpec, createActuatorState, stepActuator, isSettled, idealStepTime, ActuatorDataError } from '../../src/parts/actuators.js';
import { legacy } from '../../src/parts/provenance.js';

const spec = (over = {}) => defineActuatorSpec({ kind: 'gimbal', domain: 'angle', min: -0.3, max: 0.3, maxRate: 0.5, maxAccel: 2, ...over });

function simulate(s, target, dt, limit = 60) {
  let st = createActuatorState(s);
  let t = 0;
  let peak = 0;
  while (t < limit && !(st.position === target && st.velocity === 0)) {
    st = stepActuator(s, st, target, dt);
    peak = Math.max(peak, Math.abs(st.velocity));
    t += dt;
  }
  return { t, st, peak };
}

test('actuator: trapezoid step (large e0) settles at idealStepTime within two steps, rate never exceeds maxRate', () => {
  const s = spec();
  const dt = 0.001;
  const { t, st, peak } = simulate(s, 0.3, dt);
  assert.equal(st.position, 0.3);
  assert.ok(peak <= s.maxRate + 1e-12);
  assert.ok(Math.abs(t - idealStepTime(s, 0.3)) <= 2 * dt + 1e-9, `t=${t} ideal=${idealStepTime(s, 0.3)}`);
});

test('actuator: triangular step (small e0) matches 2*sqrt(e0/a) and stays under maxRate', () => {
  const s = spec();
  const dt = 0.001;
  const { t, peak } = simulate(s, 0.05, dt);
  assert.ok(peak < s.maxRate);
  assert.ok(Math.abs(t - 2 * Math.sqrt(0.05 / s.maxAccel)) <= 3 * dt, `t=${t}`);
});

test('actuator: acceleration never exceeds maxAccel', () => {
  const s = spec();
  const dt = 0.01;
  let st = createActuatorState(s);
  for (let i = 0; i < 2000; i += 1) {
    const next = stepActuator(s, st, i < 1000 ? 0.3 : -0.3, dt);
    assert.ok(Math.abs(next.velocity - st.velocity) / dt <= s.maxAccel + 1e-9);
    st = next;
  }
});

test('actuator: command is clamped to the limits, hard stop zeroes velocity', () => {
  const s = spec();
  const { st } = simulate(s, 5, 0.005);
  assert.equal(st.position, s.max);
  assert.equal(st.velocity, 0);
  assert.equal(st.atMax, true);
});

test('actuator: same model serves length and fraction domains (valve 0..1)', () => {
  const valve = defineActuatorSpec({ kind: 'valve', domain: 'fraction', min: 0, max: 1, maxRate: 4, maxAccel: 40 });
  const { t, st } = simulate(valve, 1, 0.001);
  assert.equal(st.position, 1);
  assert.ok(Math.abs(t - idealStepTime(valve, 1)) <= 0.003);
});

test('actuator: deterministic (two identical runs are identical)', () => {
  const s = spec();
  assert.deepEqual(simulate(s, 0.2, 0.01).st, simulate(s, 0.2, 0.01).st);
});

test('actuator: unknown / legacy limits are refused unless accepted knowingly', () => {
  assert.throws(() => defineActuatorSpec({ kind: 'gimbal', domain: 'angle', min: -1, max: 1, maxRate: 1, maxAccel: legacy(2, 'rad/s2', { source: 'old', reason: 'legacy', condition: 'c' }) }), (e) => e instanceof ActuatorDataError && e.code === 'legacy_not_accepted');
  assert.throws(() => spec({ maxRate: -1 }), ActuatorDataError);
  assert.throws(() => spec({ min: 1, max: -1 }), ActuatorDataError);
});

test('actuator: isSettled reports rest at target', () => {
  const s = spec();
  const { st } = simulate(s, 0.1, 0.01);
  assert.ok(isSettled(s, st, 0.1));
});
