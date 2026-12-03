import { test, assert } from '../harness.mjs';
import { defineActuatorSpec, createActuatorState, stepActuator, isSettled, idealStepTime, validateActuatorState, createActuator, ActuatorDataError } from '../../src/parts/actuators.js';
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

/* ───────────── state contract ───────────── */

test('actuator state: non-finite position / velocity / elapsedS are refused', () => {
  const s = spec();
  for (const bad of [{ position: NaN }, { position: Infinity }, { velocity: NaN }, { velocity: -Infinity }, { elapsedS: NaN }, { elapsedS: Infinity }]) {
    assert.throws(() => createActuatorState(s, bad), RangeError, JSON.stringify(bad));
  }
});

test('actuator state: negative elapsed time, positions outside limits and excessive velocity are refused', () => {
  const s = spec();
  assert.throws(() => createActuatorState(s, { elapsedS: -0.001 }), RangeError);
  assert.throws(() => createActuatorState(s, { position: 0.31 }), RangeError);
  assert.throws(() => createActuatorState(s, { position: -0.31 }), RangeError);
  assert.throws(() => createActuatorState(s, { velocity: s.maxRate * 1.01 }), RangeError);
  assert.throws(() => createActuatorState(s, { velocity: -s.maxRate * 2 }), RangeError);
  assert.doesNotThrow(() => createActuatorState(s, { velocity: s.maxRate }));
  assert.doesNotThrow(() => createActuatorState(s, { velocity: -s.maxRate, position: 0.1, elapsedS: 12 }));
});

test('actuator state: hard stops - velocity pointing outward at a stop is refused, inward or zero is allowed', () => {
  const s = spec();
  assert.throws(() => createActuatorState(s, { position: s.max, velocity: 0.1 }), RangeError);
  assert.throws(() => createActuatorState(s, { position: s.min, velocity: -0.1 }), RangeError);
  const atMax = createActuatorState(s, { position: s.max, velocity: -0.1 });
  assert.equal(atMax.atMax, true);
  assert.equal(createActuatorState(s, { position: s.min, velocity: 0.1 }).atMin, true);
});

test('actuator state: atMin / atMax are derived, a supplied flag is never trusted', () => {
  const s = spec();
  const st = createActuatorState(s, { position: 0, atMax: true, atMin: true });
  assert.equal(st.atMax, false);
  assert.equal(st.atMin, false);
});

test('actuator state: stepActuator refuses invalid incoming state instead of integrating it', () => {
  const s = spec();
  const good = createActuatorState(s);
  for (const bad of [{ ...good, position: NaN }, { ...good, velocity: 10 }, { ...good, elapsedS: -1 }, { ...good, position: 5 }, { ...good, velocity: Infinity }, null, undefined, {}]) {
    assert.throws(() => stepActuator(s, bad, 0.1, 0.01), (e) => e instanceof RangeError || e instanceof TypeError);
  }
  assert.throws(() => stepActuator(s, good, NaN, 0.01), TypeError);
  assert.throws(() => stepActuator(s, good, 0.1, 0), RangeError);
});

test('actuator state: stepActuator does not mutate its input and every step output satisfies the contract', () => {
  const s = spec();
  let st = createActuatorState(s);
  const frozen = Object.freeze({ ...st });
  assert.doesNotThrow(() => stepActuator(s, frozen, 0.2, 0.01));
  for (let i = 0; i < 3000; i += 1) {
    st = stepActuator(s, st, Math.sin(i / 50) * 0.5, 0.01); // includes clamped targets and reversals
    assert.ok(validateActuatorState(s, st).ok, `step ${i} produced an invalid state`);
  }
});

test('actuator state: reversing and restarting from a stop remain legal', () => {
  const s = spec();
  let st = createActuatorState(s, { position: s.max, velocity: 0 });
  st = stepActuator(s, st, s.min, 0.01); // leaves the upper stop
  assert.ok(st.velocity < 0 && st.position < s.max);
  const mid = createActuatorState(s, { position: 0, velocity: s.maxRate }); // moving at full rate
  assert.ok(validateActuatorState(s, stepActuator(s, mid, -0.3, 0.01)).ok);
});

test('actuator restore: invalid snapshots are refused and leave the actuator unchanged', () => {
  const s = spec();
  const act = createActuator(s);
  act.command(0.2);
  for (let i = 0; i < 50; i += 1) act.step(0.01);
  const before = JSON.stringify({ state: act.state, target: act.target });
  const good = act.snapshot();
  for (const bad of [null, {}, { state: null, target: 0 }, { state: { ...good.state, position: NaN }, target: 0 }, { state: { ...good.state, velocity: 99 }, target: 0 },
    { state: { ...good.state, elapsedS: -5 }, target: 0 }, { state: good.state, target: NaN }, { state: good.state, target: 'x' }, { state: good.state }]) {
    assert.throws(() => act.restore(bad), (e) => e instanceof RangeError || e instanceof TypeError);
    assert.equal(JSON.stringify({ state: act.state, target: act.target }), before, 'a refused restore must not change state');
  }
});

test('actuator restore: a valid snapshot round-trips and continues identically (deterministic)', () => {
  const s = spec();
  const a = createActuator(s);
  a.command(0.25);
  for (let i = 0; i < 40; i += 1) a.step(0.01);
  const snap = a.snapshot();
  const b = createActuator(s);
  b.restore(JSON.parse(JSON.stringify(snap)));
  for (let i = 0; i < 200; i += 1) { a.step(0.01); b.step(0.01); }
  assert.deepEqual(b.state, a.state);
});

test('actuator: command and isSettled reject NaN targets; +/-Infinity targets clamp to the limit', () => {
  const s = spec();
  const act = createActuator(s);
  assert.throws(() => act.command(NaN), TypeError);
  assert.throws(() => isSettled(s, createActuatorState(s), NaN), TypeError);
  act.command(Infinity);
  for (let i = 0; i < 5000; i += 1) act.step(0.01);
  assert.equal(act.state.position, s.max);
});

test('actuator: the same model serves pusher (length) and leg/flap/gridFin (angle) specs without a kind branch', () => {
  const pusher = defineActuatorSpec({ kind: 'pusher', domain: 'length', min: 0, max: 0.2, maxRate: 2, maxAccel: 50 });
  const leg = defineActuatorSpec({ kind: 'leg', domain: 'angle', min: 0, max: 1.5, maxRate: 0.3, maxAccel: 1 });
  for (const sp of [pusher, leg]) {
    const { st } = simulate(sp, sp.max, 0.001);
    assert.equal(st.position, sp.max);
  }
});
