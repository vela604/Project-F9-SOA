/**
 * Engine performance model (S07). Data-driven, deterministic, headless.
 *
 * Nothing here branches on an engine id, vehicle id or role string: behaviour is fully
 * determined by the data record (engine-data.js) read through `resolveEngine`.
 *
 * ── Thrust (Plan 4.5) ─────────────────────────────────────────────────────────────────
 *   mdot = massFlowFraction * maxMassFlow
 *   F    = mdot * Ve_vac - Pa * Ae          (Pa = AMBIENT pressure you pass in; never defaulted)
 *   F is 0 when mdot is 0 (no flow, no exit-plane force) and is floored at 0 otherwise
 *   (rawThrustN keeps the unfloored value; flow separation is NOT modelled, so vacuum-nozzle
 *   engines give a non-physical number at sea-level pressure).
 *   Ae is only required when Pa > 0: a vacuum calculation works with Ae not established.
 *
 * ── Units (SI everywhere in this API) ─────────────────────────────────────────────────
 *   pressure Pa, area m^2, velocity m/s, mass flow kg/s, force N, time s, angle rad,
 *   massFlowFraction and throttle are dimensionless fractions of maxMassFlow.
 *
 * ── Public API ────────────────────────────────────────────────────────────────────────
 *   getEngine(id) / hasEngine(id) / listEngineIds() / listEngines()      frozen records
 *   defineEngine(record) -> frozen validated record (throws ValidationError)
 *   registerEngineParts(partRegistry)           register records as parts (capabilities.thruster)
 *   resolveEngine(idOrRecord, { acceptLegacy, overrides }) -> frozen numeric SI parameter set
 *   engineThrust(engine, { massFlowFraction, ambientPressurePa }) -> output (see below)
 *   engineDryMass(engine) -> { massKg, model, derivation, sources }
 *   engineGimbalActuatorSpec(engine, { acceptLegacy }) -> actuator spec for actuators.js
 *   createEngineState(opts) / stepEngine(engine, state, command, dt, ambientPressurePa)
 *   evaluateReferences(idOrRecord) -> datasheet comparison rows
 *   describeEngineProvenance(idOrRecord) -> [{ path, kind, confidence, source, reason }]
 *
 * ── Policy for values that are not established ────────────────────────────────────────
 *   'unknown' quantities resolve to null. 'legacy' quantities resolve to null unless
 *   acceptLegacy: true. Any calculation that needs a null parameter throws EngineDataError
 *   (code 'not_established') naming the path and the recorded reason. `overrides` lets the
 *   caller supply a value (SI) for a path; it is stamped 'caller-override' in `sources`.
 *
 * ── Engine state machine (stepEngine) ─────────────────────────────────────────────────
 *   command = { run: boolean, throttle: number }          (level commands, not edges)
 *   phases  off -> starting -> running -> stopping -> off
 *   off      run=true: counts one ignition (if `ignition.counted`) and enters starting; refused
 *            with event 'ignition_refused' when ignition.limit is known and exhausted.
 *   starting flow ramps up linearly at 1/startupDuration per second (duration = time 0->100 %)
 *            toward clamp(throttle, throttleMin, throttleMax); then -> running.
 *            run=false aborts into stopping (the ignition stays counted).
 *   running  flow follows clamp(throttle, min, max) with rateUp / rateDown [1/s] limits.
 *            Throttle below throttleMin is clamped to throttleMin; to go lower, shut down.
 *   stopping flow ramps down linearly at 1/shutdownDuration per second to 0 -> off. A run=true
 *            command during stopping is ignored until the engine is off again.
 *   Ignition limit unknown (null) means "not established", i.e. NOT enforced, but counted.
 *   The ramp profile is a modelling choice ('linear'); the real transient shape is not published.
 *   Events are returned as [{ type, ... }]: ignition, ignition_refused, startup_complete,
 *   shutdown_commanded, start_aborted, shutdown_complete.
 */

import { AIR, DEFAULTS, G0 } from '../config/constants.js';
import { ValidationError } from './schema.js';
import { defineActuatorSpec } from './actuators.js';
import { ENGINE_DEFINITIONS } from './engine-data.js';
import {
  collectQuantities,
  derived,
  dimensionOf,
  isQuantity,
  isUsable,
  legacy,
  provenanceOf,
  toSI,
} from './provenance.js';

export class EngineDataError extends Error {
  constructor(code, path, message) {
    super(`engine ${path}: ${message}`);
    this.name = 'EngineDataError';
    this.code = code; // 'not_established' | 'legacy_not_accepted' | 'bad_input' | 'ignition_limit'
    this.path = path;
  }
}

/** Ambient pressure of the named reference conditions used by datasheets [Pa]. */
export const AMBIENT_PRESSURE_PA = Object.freeze({ vacuum: 0, 'sea-level': AIR.seaLevelPressure });

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const DRY_MASS_MODELS = Object.freeze(['twr', 'measured', 'unknown']);
const TWR_REFERENCES = Object.freeze(['sea-level', 'vacuum']);
const PROFILES = Object.freeze(['linear']);
const ENVELOPES = Object.freeze(['circular', 'square']);
const KINDS = Object.freeze(['liquid-bipropellant', 'cold-gas']);
const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);

/** [path, expected SI dimension] for every required quantity. */
const REQUIRED = Object.freeze([
  ['performance.exitDiameter', 'length'],
  ['performance.exitArea', 'area'],
  ['performance.veVac', 'speed'],
  ['performance.maxMassFlow', 'massFlow'],
  ['performance.mixtureRatio', 'dimensionless'],
  ['throttle.min', 'dimensionless'],
  ['throttle.max', 'dimensionless'],
  ['throttle.rateUp', 'rate'],
  ['throttle.rateDown', 'rate'],
  ['transients.startup.duration', 'time'],
  ['transients.shutdown.duration', 'time'],
  ['ignition.limit', 'dimensionless'],
  ['ignition.restartCapable', 'dimensionless'],
  ['gimbal.maxAngle', 'angle'],
  ['gimbal.maxRate', 'angularRate'],
  ['gimbal.maxAccel', 'angularAcceleration'],
]);

const getPath = (obj, path) => path.split('.').reduce((node, key) => (node === null || node === undefined ? undefined : node[key]), obj);

/* ───────────────────────────────────────────────────────────────── definition & catalog */

/** Validate an engine record (throws ValidationError) and return a deeply frozen copy. */
export function defineEngine(record) {
  const errors = [];
  const fail = (path, code, message) => errors.push({ path, code, message: `${path}: ${message}` });

  if (record === null || typeof record !== 'object') {
    throw new ValidationError('engine definition', [{ path: 'engine', code: 'not_an_object', message: 'engine: must be an object' }]);
  }
  const subject = `engine definition "${record.id}"`;

  if (typeof record.id !== 'string' || !ID_PATTERN.test(record.id)) fail('id', 'bad_id', 'must match /^[a-z0-9][a-z0-9-]*$/');
  if (typeof record.name !== 'string' || record.name.trim() === '') fail('name', 'bad_field', 'must be a non-empty string');
  if (record.category !== 'engine') fail('category', 'bad_field', "must be 'engine'");
  if (!KINDS.includes(record.kind)) fail('kind', 'bad_field', `must be one of ${KINDS.join(', ')}`);

  for (const [path, dimension] of REQUIRED) {
    const q = getPath(record, path);
    if (!isQuantity(q)) {
      fail(path, 'missing_quantity', 'must be a provenance quantity (see provenance.js)');
    } else if (dimensionOf(q) !== dimension) {
      fail(path, 'bad_dimension', `needs dimension ${dimension}, got ${dimensionOf(q)}`);
    }
  }

  const value = (path) => {
    const q = getPath(record, path);
    return isQuantity(q) ? q.value : null;
  };
  const positive = (path) => {
    const v = value(path);
    if (v !== null && !(v > 0)) fail(path, 'out_of_range', `must be > 0, got ${v}`);
  };
  ['performance.exitDiameter', 'performance.exitArea', 'performance.veVac', 'performance.maxMassFlow',
    'throttle.rateUp', 'throttle.rateDown', 'transients.startup.duration', 'transients.shutdown.duration'].forEach(positive);

  const tMin = value('throttle.min');
  const tMax = value('throttle.max');
  if (tMin !== null && (tMin < 0 || tMin > 1)) fail('throttle.min', 'out_of_range', `must be in [0, 1], got ${tMin}`);
  if (tMax !== null && (tMax <= 0 || tMax > 1)) fail('throttle.max', 'out_of_range', `must be in (0, 1], got ${tMax}`);
  if (tMin !== null && tMax !== null && tMin > tMax) fail('throttle', 'out_of_range', `min (${tMin}) must be <= max (${tMax})`);

  const limit = value('ignition.limit');
  if (limit !== null && (!Number.isInteger(limit) || limit < 0)) fail('ignition.limit', 'out_of_range', `must be an integer >= 0, got ${limit}`);
  if (typeof record.ignition?.counted !== 'boolean') fail('ignition.counted', 'bad_field', 'must be a boolean');

  for (const key of ['startup', 'shutdown']) {
    if (!PROFILES.includes(record.transients?.[key]?.profile)) fail(`transients.${key}.profile`, 'bad_field', `must be one of ${PROFILES.join(', ')}`);
  }

  const dm = record.dryMass;
  if (!dm || !DRY_MASS_MODELS.includes(dm.model)) {
    fail('dryMass.model', 'bad_field', `must be one of ${DRY_MASS_MODELS.join(', ')}`);
  } else if (dm.model === 'measured') {
    if (!isQuantity(dm.mass) || dimensionOf(dm.mass) !== 'mass') fail('dryMass.mass', 'missing_quantity', 'measured model needs a mass quantity');
  } else if (dm.model === 'twr') {
    if (!isQuantity(dm.twr) || dimensionOf(dm.twr) !== 'dimensionless') fail('dryMass.twr', 'missing_quantity', 'twr model needs a dimensionless twr quantity');
    if (!TWR_REFERENCES.includes(dm.twrReference)) fail('dryMass.twrReference', 'bad_field', `must be one of ${TWR_REFERENCES.join(', ')}`);
  } else if (typeof dm.reason !== 'string' || dm.reason.trim() === '') {
    fail('dryMass.reason', 'bad_field', 'an unknown dry mass needs a reason');
  }
  if (dm?.reportedMass !== undefined && (!isQuantity(dm.reportedMass) || dimensionOf(dm.reportedMass) !== 'mass')) {
    fail('dryMass.reportedMass', 'bad_dimension', 'must be a mass quantity');
  }

  if (typeof record.gimbal?.capable !== 'boolean') fail('gimbal.capable', 'bad_field', 'must be a boolean');
  if (!ENVELOPES.includes(record.gimbal?.envelope)) fail('gimbal.envelope', 'bad_field', `must be one of ${ENVELOPES.join(', ')}`);

  if (!Array.isArray(record.references)) fail('references', 'bad_field', 'must be an array');
  else {
    record.references.forEach((ref, i) => {
      const p = `references[${i}]`;
      if (!Object.hasOwn(AMBIENT_PRESSURE_PA, ref.ambient)) fail(`${p}.ambient`, 'bad_field', `must be one of ${Object.keys(AMBIENT_PRESSURE_PA).join(', ')}`);
      if (!['thrust', 'isp'].includes(ref.quantity)) fail(`${p}.quantity`, 'bad_field', "must be 'thrust' or 'isp'");
      if (!isQuantity(ref.expected) || ref.expected.value === null) fail(`${p}.expected`, 'missing_quantity', 'needs an established quantity');
      if (!(ref.toleranceRel > 0)) fail(`${p}.toleranceRel`, 'bad_field', 'must be > 0');
      if (typeof ref.independent !== 'boolean') fail(`${p}.independent`, 'bad_field', 'must be a boolean');
    });
  }
  if (!Array.isArray(record.validationLimits)) fail('validationLimits', 'bad_field', 'must be an array of strings');

  if (errors.length > 0) throw new ValidationError(subject, errors);
  return deepFreezeClone(record);
}

function deepFreezeClone(value) {
  if (value === null || typeof value !== 'object') return value;
  const copy = Array.isArray(value) ? value.map(deepFreezeClone) : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deepFreezeClone(v)]));
  return Object.freeze(copy);
}

const CATALOG = new Map();
for (const definition of ENGINE_DEFINITIONS) {
  const record = defineEngine(definition);
  if (CATALOG.has(record.id)) throw new RangeError(`duplicate engine id "${record.id}"`);
  CATALOG.set(record.id, record);
}
const LIST = Object.freeze([...CATALOG.values()]);

/** The frozen engine record for `id`, or undefined. */
export const getEngine = (id) => (typeof id === 'string' ? CATALOG.get(id) : undefined);
export const hasEngine = (id) => typeof id === 'string' && CATALOG.has(id);
export const listEngineIds = () => Object.freeze([...CATALOG.keys()]);
/** Frozen array of the frozen engine RECORDS, in catalog order. */
export const listEngines = () => LIST;

/**
 * Register every catalog engine as a part (kind 'engine', capabilities.thruster = the record)
 * in a registry created by createPartRegistry(). Returns the registered definitions.
 */
export function registerEngineParts(partRegistry) {
  if (!partRegistry || typeof partRegistry.register !== 'function') throw new TypeError('registerEngineParts: needs a part registry');
  return LIST.map((record) => partRegistry.register({
    id: record.id,
    name: record.name,
    kind: 'engine',
    params: {},
    capabilities: { thruster: record },
  }));
}

/* ───────────────────────────────────────────────────────────────── resolving */

const RESOLVED = Symbol('resolvedEngine');

const FIELD_MAP = Object.freeze([
  ['veVacMps', 'performance.veVac'],
  ['exitAreaM2', 'performance.exitArea'],
  ['maxMassFlowKgS', 'performance.maxMassFlow'],
  ['mixtureRatio', 'performance.mixtureRatio'],
  ['throttleMin', 'throttle.min'],
  ['throttleMax', 'throttle.max'],
  ['throttleRateUpPerS', 'throttle.rateUp'],
  ['throttleRateDownPerS', 'throttle.rateDown'],
  ['startupS', 'transients.startup.duration'],
  ['shutdownS', 'transients.shutdown.duration'],
  ['ignitionLimit', 'ignition.limit'],
  ['gimbalMaxAngleRad', 'gimbal.maxAngle'],
  ['gimbalMaxRateRadS', 'gimbal.maxRate'],
  ['gimbalMaxAccelRadS2', 'gimbal.maxAccel'],
]);

const OVERRIDE_PATHS = new Set([...FIELD_MAP.map(([, p]) => p), 'dryMass.mass', 'dryMass.twr']);
const CALLER_STAMP = Object.freeze({ kind: 'caller-override', confidence: 'low', condition: 'supplied by the caller', source: null, reason: null, derivation: null });

/**
 * Turn a record (or id) into a frozen set of SI numbers plus provenance.
 *   unavailable[path] = reason a value is null; sources[path] = provenance stamp of each value.
 */
export function resolveEngine(engineOrId, { acceptLegacy = false, overrides = {} } = {}) {
  if (engineOrId && engineOrId[RESOLVED]) return engineOrId;
  const record = typeof engineOrId === 'string' ? getEngine(engineOrId) : engineOrId;
  if (!record || record.category !== 'engine') throw new EngineDataError('bad_input', String(engineOrId), 'unknown engine id or record');
  for (const key of Object.keys(overrides)) {
    if (!OVERRIDE_PATHS.has(key)) throw new EngineDataError('bad_input', key, `cannot override this path (allowed: ${[...OVERRIDE_PATHS].join(', ')})`);
    if (!Number.isFinite(overrides[key])) throw new EngineDataError('bad_input', key, 'override must be a finite SI number');
  }

  const sources = {};
  const unavailable = {};
  const legacyPaths = [];

  const take = (path) => {
    if (Object.hasOwn(overrides, path)) {
      sources[path] = CALLER_STAMP;
      return overrides[path];
    }
    const q = getPath(record, path);
    if (q.value === null) {
      unavailable[path] = q.reason ?? 'not established';
      return null;
    }
    if (!isUsable(q, { acceptLegacy })) {
      unavailable[path] = `legacy value not accepted (${q.reason ?? 'unverified'}); pass acceptLegacy: true or an override`;
      return null;
    }
    if (q.kind === 'legacy') legacyPaths.push(path);
    sources[path] = provenanceOf(q);
    return toSI(q);
  };

  const out = { id: record.id, kind: record.kind, [RESOLVED]: true };
  for (const [key, path] of FIELD_MAP) out[key] = take(path);

  const restart = getPath(record, 'ignition.restartCapable');
  out.restartCapable = restart.value === null ? null : restart.value === 1;
  out.ignitionCounted = record.ignition.counted;
  out.gimbalCapable = record.gimbal.capable;
  out.gimbalEnvelope = record.gimbal.envelope;

  const dm = record.dryMass;
  out.dryMass = { model: dm.model, massKg: null, twr: null, twrReference: dm.twrReference ?? null, reportedMassKg: null, reason: dm.reason ?? null };
  if (dm.model === 'measured') out.dryMass.massKg = take('dryMass.mass');
  if (dm.model === 'twr') out.dryMass.twr = take('dryMass.twr');
  if (dm.reportedMass) out.dryMass.reportedMassKg = toSI(dm.reportedMass);

  out.legacyPaths = Object.freeze(legacyPaths);
  out.unavailable = Object.freeze(unavailable);
  out.sources = Object.freeze(sources);
  out.dryMass = Object.freeze(out.dryMass);
  return Object.freeze(out);
}

function need(engine, key, path) {
  const value = engine[key];
  if (value === null || value === undefined) {
    const reason = engine.unavailable[path] ?? 'not established';
    throw new EngineDataError('not_established', path, `${path} is not available: ${reason}`);
  }
  return value;
}

/* ───────────────────────────────────────────────────────────────── thrust */

/**
 * Pressure-aware thrust: F = mdot * Ve_vac - Pa * Ae.
 * @param {object|string} engine resolved engine (preferred), record or id
 * @param {{massFlowFraction:number, ambientPressurePa:number}} input explicit; no defaults
 * @returns {{thrustN, rawThrustN, massFlowKgS, ispS, pressureLossN, vacuumThrustN}}
 */
export function engineThrust(engine, { massFlowFraction, ambientPressurePa } = {}) {
  const e = resolveEngine(engine);
  if (!Number.isFinite(massFlowFraction) || massFlowFraction < 0 || massFlowFraction > 1) {
    throw new EngineDataError('bad_input', 'massFlowFraction', `must be a finite number in [0, 1], got ${massFlowFraction}`);
  }
  if (!Number.isFinite(ambientPressurePa) || ambientPressurePa < 0) {
    throw new EngineDataError('bad_input', 'ambientPressurePa', `must be a finite number >= 0 (Pa), got ${ambientPressurePa}`);
  }
  const ve = need(e, 'veVacMps', 'performance.veVac');
  const mdotMax = need(e, 'maxMassFlowKgS', 'performance.maxMassFlow');
  const ae = ambientPressurePa > 0 ? need(e, 'exitAreaM2', 'performance.exitArea') : 0;

  const massFlowKgS = massFlowFraction * mdotMax;
  const vacuumThrustN = massFlowKgS * ve;
  const pressureLossN = ambientPressurePa * ae;
  if (massFlowKgS === 0) {
    return { thrustN: 0, rawThrustN: 0, massFlowKgS: 0, ispS: 0, pressureLossN: 0, vacuumThrustN: 0 };
  }
  const rawThrustN = vacuumThrustN - pressureLossN;
  const thrustN = rawThrustN > 0 ? rawThrustN : 0;
  return { thrustN, rawThrustN, massFlowKgS, ispS: thrustN / (massFlowKgS * G0), pressureLossN, vacuumThrustN };
}

/* ───────────────────────────────────────────────────────────────── mass */

/**
 * Dry mass: 'measured' uses the stored mass; 'twr' derives it as
 *   m = F_ref / (TWR * g0),  F_ref = engineThrust at 100 % flow at the record's twrReference
 *   ('sea-level' or 'vacuum') ambient pressure. Throws not_established for unknown masses.
 */
export function engineDryMass(engine) {
  const e = resolveEngine(engine);
  const { model, reason } = e.dryMass;
  if (model === 'measured') {
    const massKg = e.dryMass.massKg;
    if (massKg === null) throw new EngineDataError('not_established', 'dryMass.mass', `dryMass.mass is not available: ${e.unavailable['dryMass.mass'] ?? 'not established'}`);
    return { massKg, model, derivation: 'measured value stored in the record', sources: { 'dryMass.mass': e.sources['dryMass.mass'] } };
  }
  if (model === 'twr') {
    const twr = e.dryMass.twr;
    if (twr === null) throw new EngineDataError('not_established', 'dryMass.twr', `dryMass.twr is not available: ${e.unavailable['dryMass.twr'] ?? 'not established'}`);
    const pa = AMBIENT_PRESSURE_PA[e.dryMass.twrReference];
    const { thrustN } = engineThrust(e, { massFlowFraction: 1, ambientPressurePa: pa });
    return {
      massKg: thrustN / (twr * G0),
      model,
      derivation: `m = F(${e.dryMass.twrReference}, 100 %) / (TWR * g0)`,
      sources: { 'dryMass.twr': e.sources['dryMass.twr'] },
    };
  }
  throw new EngineDataError('not_established', 'dryMass', `dry mass is not established: ${reason}`);
}

/* ───────────────────────────────────────────────────────────────── gimbal */

/**
 * Actuator spec (angle domain, symmetric +/- maxAngle) for ONE gimbal axis of this engine.
 * The envelope shape is `engine.gimbalEnvelope`; use actuators.limitToEnvelope on the pair.
 * Throws EngineDataError(not_established) if the engine cannot gimbal or any limit is unknown.
 * Slot-level capability (fixed mount) is the caller's decision: this only reads the engine.
 */
export function engineGimbalActuatorSpec(engineOrId, { acceptLegacy = false } = {}) {
  const e = resolveEngine(engineOrId, { acceptLegacy });
  if (!e.gimbalCapable) throw new EngineDataError('not_established', 'gimbal', 'this engine has no gimbal');
  const maxAngle = need(e, 'gimbalMaxAngleRad', 'gimbal.maxAngle');
  const maxRate = need(e, 'gimbalMaxRateRadS', 'gimbal.maxRate');
  const maxAccel = need(e, 'gimbalMaxAccelRadS2', 'gimbal.maxAccel');
  const stamp = (path, basis) => {
    const src = e.sources[path];
    const fields = {
      source: src?.source ?? 'caller-override',
      confidence: src?.confidence ?? 'low',
      condition: src?.condition ?? 'caller-override',
      derivation: { formula: basis.formula, inputs: [path] },
    };
    return src?.kind === 'legacy' ? legacy(basis.value, basis.unit, fields) : derived(basis.value, basis.unit, fields);
  };
  return defineActuatorSpec({
    kind: 'gimbal',
    domain: 'angle',
    min: stamp('gimbal.maxAngle', { value: -maxAngle, unit: 'rad', formula: 'min = -maxAngle (symmetric envelope)' }),
    max: stamp('gimbal.maxAngle', { value: maxAngle, unit: 'rad', formula: 'max = +maxAngle (symmetric envelope)' }),
    maxRate: stamp('gimbal.maxRate', { value: maxRate, unit: 'rad/s', formula: 'maxRate = engine.gimbal.maxRate' }),
    maxAccel: stamp('gimbal.maxAccel', { value: maxAccel, unit: 'rad/s2', formula: 'maxAccel = engine.gimbal.maxAccel' }),
  }, { acceptLegacy: true }); // legacy was already accepted (or refused) by resolveEngine above
}

/* ───────────────────────────────────────────────────────────────── transient state machine */

const PHASES = Object.freeze(['off', 'starting', 'running', 'stopping']);

/**
 * ── Engine state contract ─────────────────────────────────────────────────────────────
 *   phase             one of off | starting | running | stopping
 *   massFlowFraction  finite, in [0, 1]
 *   ignitionsUsed     integer >= 0
 *   phaseTimeS        finite, >= 0   (time spent in the current phase)
 *   Phase / flow consistency:  off => massFlowFraction === 0;  running => massFlowFraction > 0.
 *   With an engine record (second argument) also checked when the record establishes them:
 *     running flow within [throttle.min, throttle.max];
 *     ignitionsUsed <= ignition.limit (a known limit, counted engines only);
 *     starting => ignitionsUsed >= 1 for counted engines (an ignition was recorded).
 *   An unknown (null) ignition limit is never treated as a limit.
 * Returns { ok, errors }; createEngineState / stepEngine throw EngineDataError('bad_input').
 */
export function validateEngineState(state, engine = null) {
  const errors = [];
  if (state === null || typeof state !== 'object') return { ok: false, errors: ['state must be an object'] };
  const { phase, massFlowFraction: f, ignitionsUsed, phaseTimeS } = state;
  if (!PHASES.includes(phase)) errors.push(`phase must be one of ${PHASES.join(', ')}, got ${String(phase)}`);
  if (typeof f !== 'number' || !Number.isFinite(f) || f < 0 || f > 1) errors.push(`massFlowFraction must be a finite number in [0, 1], got ${String(f)}`);
  if (!Number.isInteger(ignitionsUsed) || ignitionsUsed < 0) errors.push(`ignitionsUsed must be an integer >= 0, got ${String(ignitionsUsed)}`);
  if (typeof phaseTimeS !== 'number' || !Number.isFinite(phaseTimeS) || phaseTimeS < 0) errors.push(`phaseTimeS must be a finite number >= 0, got ${String(phaseTimeS)}`);
  if (errors.length === 0) {
    if (phase === 'off' && f !== 0) errors.push(`phase 'off' requires massFlowFraction 0, got ${f}`);
    if (phase === 'running' && !(f > 0)) errors.push("phase 'running' requires massFlowFraction > 0");
    if (engine !== null) {
      const e = resolveEngine(engine);
      const tol = DEFAULTS.tolerance.absolute;
      if (phase === 'running') {
        if (e.throttleMin !== null && f < e.throttleMin - tol) errors.push(`running flow ${f} is below throttle.min ${e.throttleMin}`);
        if (e.throttleMax !== null && f > e.throttleMax + tol) errors.push(`running flow ${f} is above throttle.max ${e.throttleMax}`);
      }
      if (e.ignitionCounted) {
        if (e.ignitionLimit !== null && ignitionsUsed > e.ignitionLimit) errors.push(`ignitionsUsed ${ignitionsUsed} exceeds the known limit ${e.ignitionLimit}`);
        if (phase === 'starting' && ignitionsUsed < 1) errors.push("phase 'starting' requires at least one counted ignition");
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

function assertEngineState(state, engine) {
  const { ok, errors } = validateEngineState(state, engine);
  if (!ok) throw new EngineDataError('bad_input', 'state', `invalid engine state: ${errors.join('; ')}`);
}

/** Fresh engine state (plain, JSON-safe), validated against the state contract. */
export function createEngineState({ phase = 'off', massFlowFraction = 0, ignitionsUsed = 0, phaseTimeS = 0 } = {}) {
  const state = { phase, massFlowFraction, ignitionsUsed, phaseTimeS };
  assertEngineState(state, null);
  return state;
}

/** Remaining ignitions, or null when the limit is not established (or ignitions are not counted). */
export function ignitionsRemaining(engine, state) {
  const e = resolveEngine(engine);
  assertEngineState(state, e);
  if (!e.ignitionCounted || e.ignitionLimit === null) return null;
  return Math.max(0, e.ignitionLimit - state.ignitionsUsed);
}

/**
 * Advance one simulation step (pure: returns a new state, never mutates `state`).
 * @returns {{ state, output, events }}  output = engineThrust(...) at the NEW flow
 */
export function stepEngine(engine, state, command, dt, ambientPressurePa) {
  const e = resolveEngine(engine);
  if (!Number.isFinite(dt) || dt <= 0) throw new EngineDataError('bad_input', 'dt', `must be a finite number > 0, got ${dt}`);
  if (!command || typeof command.run !== 'boolean') throw new EngineDataError('bad_input', 'command.run', 'must be a boolean');
  if (typeof command.throttle !== 'number' || Number.isNaN(command.throttle)) throw new EngineDataError('bad_input', 'command.throttle', 'must be a number');

  assertEngineState(state, e);
  const events = [];
  let { phase, massFlowFraction: f, ignitionsUsed, phaseTimeS } = state;
  const enter = (next) => { phase = next; phaseTimeS = 0; };
  const target = () => clamp(command.throttle, need(e, 'throttleMin', 'throttle.min'), need(e, 'throttleMax', 'throttle.max'));

  if (phase === 'off' && command.run) {
    const exhausted = e.ignitionCounted && e.ignitionLimit !== null && ignitionsUsed >= e.ignitionLimit;
    if (exhausted) {
      events.push({ type: 'ignition_refused', reason: 'no_ignitions_left', ignitionsUsed, limit: e.ignitionLimit });
    } else {
      need(e, 'startupS', 'transients.startup.duration');
      if (e.ignitionCounted) ignitionsUsed += 1;
      events.push({ type: 'ignition', ignitionsUsed });
      enter('starting');
    }
  }

  if (phase === 'starting') {
    if (!command.run) {
      events.push({ type: 'start_aborted' });
      enter('stopping');
    } else {
      const tgt = target();
      const next = f + dt / need(e, 'startupS', 'transients.startup.duration');
      if (next >= tgt) {
        f = f <= tgt ? tgt : f;
        events.push({ type: 'startup_complete' });
        enter('running');
      } else {
        f = next;
      }
    }
  } else if (phase === 'running') {
    if (!command.run) {
      events.push({ type: 'shutdown_commanded' });
      enter('stopping');
    } else {
      const tgt = target();
      if (tgt > f) f = Math.min(tgt, f + need(e, 'throttleRateUpPerS', 'throttle.rateUp') * dt);
      else if (tgt < f) f = Math.max(tgt, f - need(e, 'throttleRateDownPerS', 'throttle.rateDown') * dt);
    }
  }

  if (phase === 'stopping') {
    f = Math.max(0, f - dt / need(e, 'shutdownS', 'transients.shutdown.duration'));
    if (f <= 0) {
      f = 0;
      events.push({ type: 'shutdown_complete' });
      enter('off');
    }
  }

  phaseTimeS += dt;
  const next = { phase, massFlowFraction: f, ignitionsUsed, phaseTimeS };
  return { state: next, output: engineThrust(e, { massFlowFraction: f, ambientPressurePa }), events };
}

/* ───────────────────────────────────────────────────────────────── validation & provenance */

/**
 * Compare the model with every datasheet reference of the record (at the record's ambient).
 * Returns rows { id, quantity, ambient, expected, actual, relError, withinTolerance, independent,
 * knownDiscrepancy, note }. Rows are reported honestly: a known discrepancy is NOT forced to pass.
 */
export function evaluateReferences(engineOrId) {
  const e = resolveEngine(engineOrId);
  const record = typeof engineOrId === 'string' ? getEngine(engineOrId) : engineOrId[RESOLVED] ? getEngine(engineOrId.id) : engineOrId;
  return Object.freeze(record.references.map((ref) => {
    const out = engineThrust(e, { massFlowFraction: ref.throttle, ambientPressurePa: AMBIENT_PRESSURE_PA[ref.ambient] });
    const actual = ref.quantity === 'thrust' ? out.thrustN : out.ispS;
    const expected = toSI(ref.expected);
    const relError = (actual - expected) / expected;
    return Object.freeze({
      id: ref.id,
      quantity: ref.quantity,
      ambient: ref.ambient,
      expected,
      actual,
      relError,
      withinTolerance: Math.abs(relError) <= ref.toleranceRel,
      toleranceRel: ref.toleranceRel,
      independent: ref.independent,
      knownDiscrepancy: ref.knownDiscrepancy === true,
      note: ref.note,
    });
  }));
}

/** Flat provenance listing of every quantity of a record (for docs and tests). */
export function describeEngineProvenance(engineOrId) {
  const record = typeof engineOrId === 'string' ? getEngine(engineOrId) : engineOrId;
  if (!record) throw new EngineDataError('bad_input', String(engineOrId), 'unknown engine');
  const { references, ...rest } = record;
  void references;
  return collectQuantities(rest).map(({ path, quantity: q }) => ({ path, unit: q.unit, ...provenanceOf(q) }));
}
