/**
 * Generic rate- and acceleration-limited actuator (S07).
 *
 * ONE model serves engine gimbals, grid fins, flaps, landing legs, valves and pneumatic
 * pushers. Nothing here knows which part it drives: behaviour comes only from the spec numbers.
 * `kind` is a free label for UI/telemetry and is never branched on.
 *
 * ── Spec (all SI, frozen) ─────────────────────────────────────────────────────────────
 *   kind       string label ('gimbal', 'gridFin', 'flap', 'leg', 'valve', 'pusher', ...)
 *   domain     'angle'    position [rad],  rate [rad/s], accel [rad/s^2]
 *              'length'   position [m],    rate [m/s],   accel [m/s^2]
 *              'fraction' position [-],    rate [1/s],   accel [1/s^2]   (valves: 0 closed .. 1 open)
 *   min, max   position limits (min < max).  Hard stops: reaching one zeroes outward velocity.
 *   maxRate    |velocity| limit (> 0, finite)
 *   maxAccel   |acceleration| limit (> 0, finite)
 *   initial    start position (default: clamp(0) into [min,max])
 *   provenance { min, max, maxRate, maxAccel, initial } -> provenance stamp of each number
 *
 * Every limit may be passed as a bare number (SI) or as a provenance `quantity` (any unit of
 * the right dimension). Unknown quantities, and legacy ones unless `acceptLegacy`, are
 * refused with an ActuatorDataError: a limit we do not know is never silently invented.
 *
 * ── State (plain, JSON-safe) ──────────────────────────────────────────────────────────
 *   { position, velocity, elapsedS, atMin, atMax }
 *   elapsedS accumulates the dt values passed in (simulation time, never wall-clock).
 *
 * ── Sign convention ───────────────────────────────────────────────────────────────────
 *   Positive command = positive position = the part's own positive axis (defined by the
 *   part/layout that owns the actuator). Rate and acceleration use the same sign. Limits may
 *   be asymmetric (legs: 0..deployed angle; valves: 0..1).
 *
 * ── Step law (stepActuator) ───────────────────────────────────────────────────────────
 *   r      = clamp(target, min, max)                         command is limited, never rejected
 *   e      = r - position
 *   w      = largest next velocity toward r that still lets the actuator stop inside |e| when
 *            braking at maxAccel:  (ve + w) dt/2 + w^2/(2 maxAccel) <= |e|   (exact discrete form)
 *   v'     = clamp(clamp(min(maxRate, w), v +- maxAccel dt), +-maxRate)   acceleration, then rate limit
 *   x'     = position + (v + v') dt / 2                               trapezoidal position update
 *   then hard stops, then settling: if the actuator is within the one-step stopping tolerance
 *   (|e| <= maxAccel dt^2 / 2 and |v| <= maxAccel dt) it lands exactly on r with v = 0.
 *   Result: bang-coast-bang (trapezoidal velocity) response; triangular for short steps.
 *   Deterministic: no randomness, no clocks, no hidden state.
 *
 * Step-response reference (used by tests): for a step e0 with a = maxAccel, V = maxRate
 *   e0 >= V^2/a : T = e0/V + V/a      (trapezoid)       else  T = 2 sqrt(e0/a)   (triangle)
 */

import { DEFAULTS } from '../config/constants.js';
import { PARTS_UNITS, dimensionOf, isQuantity, isUsable, provenanceOf, toSI } from './provenance.js';

/** Conventional category labels (documentation only; any non-empty string is accepted). */
export const ACTUATOR_KINDS = Object.freeze(['gimbal', 'gridFin', 'flap', 'leg', 'valve', 'pusher']);

/** [position, rate, acceleration] dimension names per domain, as used by PARTS_UNITS. */
export const ACTUATOR_DOMAINS = Object.freeze({
  angle: Object.freeze(['angle', 'angularRate', 'angularAcceleration']),
  length: Object.freeze(['length', 'speed', 'acceleration']),
  fraction: Object.freeze(['dimensionless', 'rate', 'rate2']),
});

export class ActuatorDataError extends Error {
  constructor(code, field, message) {
    super(`actuator.${field}: ${message}`);
    this.name = 'ActuatorDataError';
    this.code = code; // 'not_established' | 'legacy_not_accepted' | 'bad_value' | 'bad_dimension'
    this.field = field;
  }
}

const FIELD_DIMENSION_INDEX = Object.freeze({ min: 0, max: 0, initial: 0, maxRate: 1, maxAccel: 2 });
const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);

function resolveField(raw, field, domain, acceptLegacy) {
  if (isQuantity(raw)) {
    if (raw.value === null) {
      throw new ActuatorDataError('not_established', field, `not established (${raw.reason ?? 'no reason given'})`);
    }
    if (!isUsable(raw, { acceptLegacy })) {
      throw new ActuatorDataError('legacy_not_accepted', field, 'value is a legacy assumption; pass acceptLegacy: true to use it knowingly');
    }
    const expected = ACTUATOR_DOMAINS[domain][FIELD_DIMENSION_INDEX[field]];
    if (dimensionOf(raw) !== expected) {
      throw new ActuatorDataError('bad_dimension', field, `needs dimension ${expected}, got ${dimensionOf(raw)} (${raw.unit})`);
    }
    return { value: toSI(raw), stamp: provenanceOf(raw) };
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new ActuatorDataError('bad_value', field, `must be a finite number or a quantity, got ${String(raw)}`);
  }
  return { value: raw, stamp: { kind: 'caller-supplied', confidence: 'low', condition: 'not stated', source: null, reason: null, derivation: null } };
}

/** Validate and freeze an actuator spec (see header). */
export function defineActuatorSpec(input, { acceptLegacy = false } = {}) {
  if (input === null || typeof input !== 'object') throw new TypeError('defineActuatorSpec: input must be an object');
  const { kind, domain } = input;
  if (typeof kind !== 'string' || kind.trim() === '') throw new TypeError('defineActuatorSpec: kind must be a non-empty string');
  if (!Object.hasOwn(ACTUATOR_DOMAINS, domain)) {
    throw new TypeError(`defineActuatorSpec: domain must be one of ${Object.keys(ACTUATOR_DOMAINS).join(', ')}`);
  }

  const provenance = {};
  const get = (field) => {
    const { value, stamp } = resolveField(input[field], field, domain, acceptLegacy);
    provenance[field] = Object.freeze(stamp);
    return value;
  };

  const min = get('min');
  const max = get('max');
  const maxRate = get('maxRate');
  const maxAccel = get('maxAccel');
  if (!(min < max)) throw new ActuatorDataError('bad_value', 'min', `min (${min}) must be < max (${max})`);
  if (!(maxRate > 0)) throw new ActuatorDataError('bad_value', 'maxRate', `must be > 0, got ${maxRate}`);
  if (!(maxAccel > 0)) throw new ActuatorDataError('bad_value', 'maxAccel', `must be > 0, got ${maxAccel}`);

  let initial = clamp(0, min, max);
  if (input.initial !== undefined) {
    initial = get('initial');
    if (initial < min || initial > max) throw new ActuatorDataError('bad_value', 'initial', `${initial} is outside [${min}, ${max}]`);
  }

  return Object.freeze({ kind, domain, min, max, maxRate, maxAccel, initial, provenance: Object.freeze(provenance) });
}

/** Fresh state at `position` (default spec.initial) at rest. */
export function createActuatorState(spec, { position = spec.initial, velocity = 0, elapsedS = 0 } = {}) {
  if (!Number.isFinite(position) || position < spec.min || position > spec.max) {
    throw new RangeError(`createActuatorState: position ${position} outside [${spec.min}, ${spec.max}]`);
  }
  if (!Number.isFinite(velocity)) throw new RangeError('createActuatorState: velocity must be finite');
  return { position, velocity, elapsedS, atMin: position <= spec.min, atMax: position >= spec.max };
}

/**
 * Advance one simulation step. Pure: returns a NEW state, never mutates `state`.
 * @param {object} spec    from defineActuatorSpec
 * @param {object} state   from createActuatorState / previous step
 * @param {number} target  commanded position (clamped to [min,max])
 * @param {number} dt      simulation timestep [s] (> 0)
 */
export function stepActuator(spec, state, target, dt) {
  if (!Number.isFinite(dt) || dt <= 0) throw new RangeError(`stepActuator: dt must be a finite number > 0, got ${dt}`);
  if (typeof target !== 'number' || Number.isNaN(target)) throw new TypeError(`stepActuator: target must be a number, got ${String(target)}`);

  const { min, max, maxRate: vMax, maxAccel: aMax } = spec;
  const r = clamp(target, min, max); // +-Infinity clamps to a limit; NaN was rejected above
  const x = state.position;
  const v = state.velocity;
  const e = r - x;
  const absE = Math.abs(e);

  const dvLimit = aMax * dt;
  const settleDistance = 0.5 * aMax * dt * dt;
  let xNew;
  let vNew;

  if (absE <= settleDistance && Math.abs(v) <= dvLimit) {
    xNew = r; // within one-step stopping tolerance: land exactly
    vNew = 0;
  } else {
    // Work in the "toward the target" frame: s = +1/-1, ve = velocity toward the target.
    const s = e === 0 ? 1 : Math.sign(e);
    const ve = s * v;
    // Largest next velocity w such that, after moving (ve + w) dt / 2 this step, the actuator
    // can still stop within the remaining distance by braking at maxAccel:
    //   (ve + w) dt / 2 + w^2 / (2 aMax) <= absE
    const disc = (dt * dt) / 4 + (2 / aMax) * (absE - 0.5 * ve * dt);
    const wStop = disc >= 0 ? aMax * (-dt / 2 + Math.sqrt(disc)) : -Infinity; // -Infinity: cannot stop in time, brake hard
    const wDes = Math.min(vMax, wStop);
    const wNew = clamp(clamp(wDes, ve - dvLimit, ve + dvLimit), -vMax, vMax);
    vNew = s * wNew;
    xNew = x + 0.5 * (v + vNew) * dt;
    if (e !== 0 && Math.sign(r - xNew) !== Math.sign(e) && Math.abs(xNew - r) <= settleDistance) {
      xNew = r; // tiny crossing: settle rather than ring
      vNew = 0;
    }
  }

  let atMin = false;
  let atMax = false;
  if (xNew <= min) {
    xNew = min;
    atMin = true;
    if (vNew < 0) vNew = 0;
  } else if (xNew >= max) {
    xNew = max;
    atMax = true;
    if (vNew > 0) vNew = 0;
  }

  return { position: xNew, velocity: vNew, elapsedS: state.elapsedS + dt, atMin, atMax };
}

/** True when the actuator rests on `target` (clamped) within `tolerance` and is not moving. */
export function isSettled(spec, state, target, { positionTol = DEFAULTS.tolerance.absolute, velocityTol = DEFAULTS.tolerance.absolute } = {}) {
  const r = clamp(target, spec.min, spec.max);
  return Math.abs(state.position - r) <= positionTol && Math.abs(state.velocity) <= velocityTol;
}

/**
 * Analytic time [s] for an ideal step of size |e0| from rest to rest under (maxRate, maxAccel).
 * Reference for tests and for guidance look-ahead.
 */
export function idealStepTime(spec, e0) {
  const a = spec.maxAccel;
  const V = spec.maxRate;
  const d = Math.abs(e0);
  return d >= (V * V) / a ? d / V + V / a : 2 * Math.sqrt(d / a);
}

/**
 * Two-axis gimbal envelope: limit a (first, second) command pair to `maxAngle`.
 * envelope 'circular' keeps the vector length <= maxAngle (direction preserved);
 * 'square' limits each axis independently. Returns [first, second].
 */
export function limitToEnvelope(envelope, maxAngle, first, second) {
  if (!(maxAngle > 0)) throw new RangeError('limitToEnvelope: maxAngle must be > 0');
  if (envelope === 'square') return [clamp(first, -maxAngle, maxAngle), clamp(second, -maxAngle, maxAngle)];
  if (envelope === 'circular') {
    const mag = Math.hypot(first, second);
    if (mag <= maxAngle) return [first, second];
    const s = maxAngle / mag;
    return [first * s, second * s];
  }
  throw new TypeError(`limitToEnvelope: envelope must be 'circular' or 'square', got ${String(envelope)}`);
}

/**
 * Stateful convenience wrapper around the pure functions.
 *   const a = createActuator(spec);  a.command(target);  a.step(dt);  a.state  a.snapshot()  a.restore(s)
 */
export function createActuator(spec, initial = {}) {
  let state = createActuatorState(spec, initial);
  let target = state.position;
  return Object.freeze({
    spec,
    get state() { return state; },
    get target() { return target; },
    command(value) {
      if (typeof value !== 'number' || Number.isNaN(value)) throw new TypeError('actuator.command: value must be a number');
      target = value;
    },
    step(dt) {
      state = stepActuator(spec, state, target, dt);
      return state;
    },
    settled(tolerances) { return isSettled(spec, state, target, tolerances); },
    snapshot() { return { state: { ...state }, target }; },
    restore(snap) {
      state = createActuatorState(spec, snap.state);
      state = { ...state, elapsedS: snap.state.elapsedS };
      target = snap.target;
    },
  });
}

export { PARTS_UNITS };
