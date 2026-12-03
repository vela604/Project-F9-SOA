/**
 * RCS thruster layouts and wrench (S07). Data-driven, deterministic, headless.
 * Nothing here branches on an id or role string: behaviour comes from the data record
 * (rcs-data.js) and the engine records (engines.js).
 *
 * ── Frame (same as engine-layouts.js) ─────────────────────────────────────────────────
 *   +x = long axis toward the nose; phi measured about +x from +y toward +z.
 *   Cluster at azimuth phi, radius r, axial station a sits at ( a, r cos phi, r sin phi ).
 *   Local directions are the FORCE ON THE VEHICLE, as components of the unit vectors
 *     axial = (1,0,0)   radial = (0, cos phi, sin phi)   tangential = (0, -sin phi, cos phi)
 *   The vector is normalised; a zero vector is rejected.
 *
 * ── Definition (data) ─────────────────────────────────────────────────────────────────
 *   { id, name, description, datum, hullRadius: quantity(m)|null,
 *     clusters: [{ id, engineId, radius, axialOffset, azimuth,
 *                  thrusters: [{ suffix, direction: { axial, radial, tangential } }] }],
 *     expect: { totalThrusters }, notes }
 *   Thruster id = "<clusterId>-<suffix>"; uid = "<layoutId>/<id>".
 *
 * ── Thruster engines ──────────────────────────────────────────────────────────────────
 *   engineId must resolve in the ENGINE catalog and the engine must be fixed (an RCS
 *   thruster has no gimbal). Separation pushers are actuators, not engines, so they are
 *   rejected as 'unknown_engine'. Use defineSeparationPusher() for them.
 *
 * ── Wrench ────────────────────────────────────────────────────────────────────────────
 *   duty = massFlowFraction in [0,1] per thruster (valve fraction). Thrust comes from
 *   engineThrust (so a thruster whose data is not established throws EngineDataError).
 *   force  = sum F_i * d_i                      [N]
 *   torque = sum (p_i - com) x (F_i * d_i)      [N m]   com defaults to the origin.
 */

import { DEFAULTS } from '../config/constants.js';
import { ValidationError } from './schema.js';
import { defineActuatorSpec } from './actuators.js';
import { engineThrust, getEngine, resolveEngine } from './engines.js';
import { RCS_LAYOUT_DEFINITIONS, SEPARATION_PUSHER_RECORD } from './rcs-data.js';
import { dimensionOf, isQuantity, provenanceOf, toSI } from './provenance.js';

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const FULL_TURN_DEG = DEFAULTS.angles.fullTurnDeg;
const HALF_TURN_DEG = FULL_TURN_DEG / 2;
const deg2rad = (d) => (d * Math.PI) / HALF_TURN_DEG;
const cross = (a, b) => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });

/** Build one frozen RCS layout. Throws ValidationError on malformed data or failed validation. */
export function buildRcsLayout(definition, { engineLookup = getEngine } = {}) {
  const errors = [];
  const fail = (path, code, message) => errors.push({ path, code, message: `${path}: ${message}` });
  if (!definition || typeof definition !== 'object') {
    throw new ValidationError('rcs layout', [{ path: 'layout', code: 'not_an_object', message: 'layout: must be an object' }]);
  }
  const subject = `rcs layout "${definition.id}"`;
  if (typeof definition.id !== 'string' || !ID_PATTERN.test(definition.id)) fail('id', 'bad_id', 'must match /^[a-z0-9][a-z0-9-]*$/');
  if (!Array.isArray(definition.clusters) || definition.clusters.length === 0) fail('clusters', 'bad_field', 'must be a non-empty array');
  if (errors.length > 0) throw new ValidationError(subject, errors);

  const quantityOf = (q, dimension, path) => {
    if (!isQuantity(q)) { fail(path, 'missing_quantity', 'must be a provenance quantity'); return null; }
    if (dimensionOf(q) !== dimension) { fail(path, 'bad_dimension', `needs dimension ${dimension}, got ${dimensionOf(q)}`); return null; }
    if (q.value === null) { fail(path, 'not_established', `is not established (${q.reason})`); return null; }
    return toSI(q);
  };

  const thrusters = [];
  const clusterIds = new Set();
  definition.clusters.forEach((cluster, ci) => {
    const cp = `clusters[${ci}]`;
    if (cluster === null || typeof cluster !== 'object') { fail(cp, 'bad_field', 'must be an object'); return; }
    if (typeof cluster.id === 'string') {
      if (clusterIds.has(cluster.id)) fail(`${cp}.id`, 'duplicate_cluster_id', `cluster id "${cluster.id}" is not unique`);
      clusterIds.add(cluster.id);
    }
    if (typeof cluster.id !== 'string' || !ID_PATTERN.test(cluster.id)) fail(`${cp}.id`, 'bad_id', 'must match /^[a-z0-9][a-z0-9-]*$/');
    const engine = typeof cluster.engineId === 'string' ? engineLookup(cluster.engineId) : undefined;
    if (!engine || engine.category !== 'engine') fail(`${cp}.engineId`, 'unknown_engine', `"${cluster.engineId}" is not an engine in the engine catalog (separation pushers are actuators, not thrusters)`);
    else if (engine.gimbal.capable) fail(`${cp}.engineId`, 'gimbal_capability', `"${cluster.engineId}" can gimbal; an RCS thruster is fixed`);
    const r = quantityOf(cluster.radius, 'length', `${cp}.radius`);
    const a = quantityOf(cluster.axialOffset, 'length', `${cp}.axialOffset`);
    const az = quantityOf(cluster.azimuth, 'angle', `${cp}.azimuth`);
    if (r !== null && r < 0) fail(`${cp}.radius`, 'out_of_range', `must be >= 0, got ${r}`);
    if (!Array.isArray(cluster.thrusters) || cluster.thrusters.length === 0) { fail(`${cp}.thrusters`, 'bad_field', 'must be a non-empty array'); return; }
    if (r === null || a === null || az === null) return;
    const phi = az;
    const position = { x: a, y: r * Math.cos(phi), z: r * Math.sin(phi) };
    const eR = { x: 0, y: Math.cos(phi), z: Math.sin(phi) };
    const eT = { x: 0, y: -Math.sin(phi), z: Math.cos(phi) };
    const suffixes = new Set();
    cluster.thrusters.forEach((t, ti) => {
      const tp = `${cp}.thrusters[${ti}]`;
      if (t === null || typeof t !== 'object') { fail(tp, 'bad_field', 'must be an object'); return; }
      if (typeof t.suffix === 'string') {
        if (suffixes.has(t.suffix)) fail(`${tp}.suffix`, 'duplicate_thruster_id', `suffix "${t.suffix}" is not unique within cluster "${cluster.id}"`);
        suffixes.add(t.suffix);
      }
      if (typeof t.suffix !== 'string' || !ID_PATTERN.test(t.suffix)) { fail(`${tp}.suffix`, 'bad_id', 'must match /^[a-z0-9][a-z0-9-]*$/'); return; }
      const d = t.direction ?? {};
      const comps = [d.axial, d.radial, d.tangential];
      if (!comps.every(Number.isFinite)) { fail(`${tp}.direction`, 'bad_field', 'needs finite axial, radial, tangential numbers'); return; }
      const dir = { x: d.axial, y: d.radial * eR.y + d.tangential * eT.y, z: d.radial * eR.z + d.tangential * eT.z };
      const norm = Math.hypot(dir.x, dir.y, dir.z);
      if (!(norm > 0)) { fail(`${tp}.direction`, 'zero_direction', 'direction must not be the zero vector'); return; }
      const id = `${cluster.id}-${t.suffix}`;
      thrusters.push(Object.freeze({
        id,
        uid: `${definition.id}/${id}`,
        layoutId: definition.id,
        clusterId: cluster.id,
        engineId: cluster.engineId,
        azimuthDeg: ((az * HALF_TURN_DEG) / Math.PI + FULL_TURN_DEG) % FULL_TURN_DEG,
        position: Object.freeze({ ...position }),
        direction: Object.freeze({ x: dir.x / norm, y: dir.y / norm, z: dir.z / norm }),
        provenance: Object.freeze({ radius: provenanceOf(cluster.radius), axial: provenanceOf(cluster.axialOffset), azimuth: provenanceOf(cluster.azimuth) }),
      }));
    });
  });
  if (errors.length > 0) throw new ValidationError(subject, errors);

  const layout = Object.freeze({
    id: definition.id,
    name: definition.name ?? definition.id,
    description: definition.description ?? '',
    datum: definition.datum ?? '',
    hullRadiusM: definition.hullRadius ? toSI(definition.hullRadius) : null,
    thrusters: Object.freeze(thrusters),
    expect: Object.freeze({ totalThrusters: definition.expect?.totalThrusters ?? null }),
    notes: Object.freeze([...(definition.notes ?? [])]),
  });
  const result = validateRcsLayout(layout);
  if (!result.ok) throw new ValidationError(subject, result.errors);
  return layout;
}

/** Validate a built layout; never throws. Checks ids, counts, unit directions, hull fit. */
export function validateRcsLayout(layout) {
  const errors = [];
  if (layout === null || typeof layout !== 'object' || !Array.isArray(layout.thrusters)) {
    return { ok: false, errors: [{ path: 'layout', code: 'malformed_layout', message: 'layout: must be an object with a thrusters array' }] };
  }
  const layoutId = typeof layout.id === 'string' && layout.id.length > 0 ? layout.id : 'layout';
  const fail = (code, message) => errors.push({ path: layoutId, code, message: `${layoutId}: ${message}` });
  if (typeof layout.id !== 'string' || !ID_PATTERN.test(layout.id)) fail('bad_layout_id', `layout id "${layoutId}" is malformed`);
  if (layout.thrusters.length === 0) fail('empty_thrusters', 'thrusters must not be empty');
  if (layout.hullRadiusM !== null && layout.hullRadiusM !== undefined
      && (typeof layout.hullRadiusM !== 'number' || !Number.isFinite(layout.hullRadiusM) || layout.hullRadiusM <= 0)) {
    fail('bad_hull_radius', 'hullRadiusM must be null or a finite number > 0');
  }
  if (layout.expect?.totalThrusters != null
      && (!Number.isInteger(layout.expect.totalThrusters) || layout.expect.totalThrusters < 0)) {
    fail('bad_thruster_count', 'expect.totalThrusters must be an integer >= 0');
  }
  const seen = new Set();
  const seenUids = new Set();
  for (const t of layout.thrusters) {
    if (t === null || typeof t !== 'object' || t.position === null || typeof t.position !== 'object'
        || t.direction === null || typeof t.direction !== 'object') {
      fail('malformed_thruster', 'a thruster entry is malformed'); continue;
    }
    if (typeof t.id !== 'string' || !ID_PATTERN.test(t.id)) fail('bad_thruster_id', `thruster id "${String(t.id)}" is malformed`);
    if (seen.has(t.id)) fail('duplicate_thruster_id', `thruster id "${t.id}" is not unique`);
    seen.add(t.id);
    if (typeof t.uid !== 'string' || t.uid.length === 0) fail('bad_thruster_uid', `thruster "${t.id}" needs a non-empty uid`);
    else {
      if (seenUids.has(t.uid)) fail('duplicate_thruster_uid', `thruster uid "${t.uid}" is not unique`);
      seenUids.add(t.uid);
    }
    if (typeof t.engineId !== 'string' || t.engineId.length === 0) fail('bad_engine_id', `thruster "${t.id}" needs an engineId`);
    const { x, y, z } = t.direction;
    if (![t.position.x, t.position.y, t.position.z, x, y, z].every(Number.isFinite)) fail('non_finite', `thruster "${t.id}" has a non-finite value`);
    if (Math.abs(Math.hypot(x, y, z) - 1) > DEFAULTS.tolerance.absolute) fail('direction_not_unit', `thruster "${t.id}" direction is not a unit vector`);
  }
  if (layout.expect?.totalThrusters != null && layout.thrusters.length !== layout.expect.totalThrusters) {
    fail('thruster_count', `expected ${layout.expect.totalThrusters} thrusters, found ${layout.thrusters.length}`);
  }
  if (typeof layout.hullRadiusM === 'number' && Number.isFinite(layout.hullRadiusM) && layout.hullRadiusM > 0) {
    for (const t of layout.thrusters) {
      if (t?.position && Number.isFinite(t.position.y) && Number.isFinite(t.position.z)
          && Math.hypot(t.position.y, t.position.z) > layout.hullRadiusM + DEFAULTS.tolerance.absolute) {
        fail('hull_fit', `thruster "${t.id}" lies outside the hull radius`);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Net force and torque of the given duties. `duties` is { [thrusterId]: massFlowFraction }.
 * Inputs are validated (no defaults are assumed): duties must be { id: finite fraction in [0,1] } of known
 * thruster ids, ambientPressurePa a finite number >= 0, comM finite. Throws RangeError / TypeError for bad
 * input and EngineDataError (not_established) if a thruster's data is not established. The result is
 * checked finite before it is returned.
 */
export function rcsWrench(layout, duties, { ambientPressurePa, comM = { x: 0, y: 0, z: 0 }, acceptLegacy = false, overrides = {} } = {}) {
  const bad = (what) => { throw new RangeError(`rcsWrench: ${what}`); };
  if (layout === null || typeof layout !== 'object' || !Array.isArray(layout.thrusters)) throw new TypeError('rcsWrench: layout must be a built RCS layout');
  const layoutValidation = validateRcsLayout(layout);
  if (!layoutValidation.ok) throw new ValidationError('rcs wrench layout', layoutValidation.errors);
  if (duties === null || typeof duties !== 'object' || Array.isArray(duties)) throw new TypeError('rcsWrench: duties must be an object { thrusterId: fraction }');
  if (typeof ambientPressurePa !== 'number' || !Number.isFinite(ambientPressurePa) || ambientPressurePa < 0) bad(`ambientPressurePa must be a finite number >= 0 [Pa] (no default is assumed), got ${String(ambientPressurePa)}`);
  if (comM === null || typeof comM !== 'object' || !['x', 'y', 'z'].every((k) => typeof comM[k] === 'number' && Number.isFinite(comM[k]))) bad('comM must be { x, y, z } of finite numbers [m]');
  for (const [id, duty] of Object.entries(duties)) {
    if (!layout.thrusters.some((t) => t.id === id)) bad(`unknown thruster "${id}" in layout "${layout.id}"`);
    if (typeof duty !== 'number' || !Number.isFinite(duty) || duty < 0 || duty > 1) bad(`duty of "${id}" must be a finite number in [0, 1], got ${String(duty)}`);
  }
  const force = { x: 0, y: 0, z: 0 };
  const torque = { x: 0, y: 0, z: 0 };
  const perThruster = {};
  let massFlowKgS = 0;
  for (const [id, duty] of Object.entries(duties)) {
    const t = layout.thrusters.find((x) => x.id === id);
    if (!t) throw new RangeError(`rcsWrench: unknown thruster "${id}" in layout "${layout.id}"`);
    const engine = resolveEngine(t.engineId, { acceptLegacy, overrides });
    const out = engineThrust(engine, { massFlowFraction: duty, ambientPressurePa });
    const f = { x: out.thrustN * t.direction.x, y: out.thrustN * t.direction.y, z: out.thrustN * t.direction.z };
    const arm = { x: t.position.x - comM.x, y: t.position.y - comM.y, z: t.position.z - comM.z };
    const tau = cross(arm, f);
    for (const k of ['x', 'y', 'z']) { force[k] += f[k]; torque[k] += tau[k]; }
    massFlowKgS += out.massFlowKgS;
    perThruster[id] = out.thrustN;
  }
  if (![force.x, force.y, force.z, torque.x, torque.y, torque.z, massFlowKgS].every(Number.isFinite)) bad('the result is not finite (check thruster data and CoM)');
  return { force, torque, massFlowKgS, perThruster };
}

/** Separation pushers are actuators (kind 'pusher'). Throws ActuatorDataError(not_established) while limits are unknown. */
export const defineSeparationPusher = (record = SEPARATION_PUSHER_RECORD, options) => defineActuatorSpec(record, options);

const CATALOG = new Map();
for (const definition of RCS_LAYOUT_DEFINITIONS) {
  const layout = buildRcsLayout(definition);
  if (CATALOG.has(layout.id)) throw new RangeError(`duplicate rcs layout id "${layout.id}"`);
  CATALOG.set(layout.id, layout);
}
export const getRcsLayout = (id) => (typeof id === 'string' ? CATALOG.get(id) : undefined);
export const hasRcsLayout = (id) => typeof id === 'string' && CATALOG.has(id);
export const listRcsLayoutIds = () => Object.freeze([...CATALOG.keys()]);
export const listRcsLayouts = () => Object.freeze([...CATALOG.values()]);


/**
 * Evaluate per-thruster control commands and return the resulting vehicle wrench.
 *
 * Commands:
 *   { mode: 'duty', duty }                         continuous/averaged mass-flow fraction [0,1]
 *   { mode: 'pwm', duty, frequencyHz, phaseS? }   ideal binary valve pulse at simulation time
 *   { mode: 'force', forceN }                     requested thrust magnitude along the thruster's fixed direction
 *
 * PWM is an ideal deterministic valve gate; valve lag, minimum impulse bit and pulse transients
 * are not modelled. Direct force is per thruster, not a 6-DOF vehicle-wrench allocator.
 */
export function rcsWrenchFromCommands(layout, commands, {
  ambientPressurePa, timeS, comM = { x: 0, y: 0, z: 0 }, acceptLegacy = false, overrides = {},
} = {}) {
  if (commands === null || typeof commands !== 'object' || Array.isArray(commands)) {
    throw new TypeError('rcsWrenchFromCommands: commands must be an object keyed by thruster id');
  }
  const duties = {};
  for (const [id, command] of Object.entries(commands)) {
    const thruster = layout?.thrusters?.find((item) => item.id === id);
    if (!thruster) throw new RangeError('rcsWrenchFromCommands: unknown thruster ' + id);
    if (command === null || typeof command !== 'object') throw new TypeError('rcsWrenchFromCommands: command for ' + id + ' must be an object');
    if (command.mode === 'duty') {
      if (typeof command.duty !== 'number' || !Number.isFinite(command.duty) || command.duty < 0 || command.duty > 1) {
        throw new RangeError('rcsWrenchFromCommands: duty for ' + id + ' must be finite and in [0, 1]');
      }
      duties[id] = command.duty;
    } else if (command.mode === 'pwm') {
      const { duty, frequencyHz } = command;
      const phaseS = command.phaseS ?? 0;
      if (typeof duty !== 'number' || !Number.isFinite(duty) || duty < 0 || duty > 1) throw new RangeError('rcsWrenchFromCommands: PWM duty for ' + id + ' must be finite and in [0, 1]');
      if (typeof frequencyHz !== 'number' || !Number.isFinite(frequencyHz) || frequencyHz <= 0) throw new RangeError('rcsWrenchFromCommands: PWM frequency for ' + id + ' must be finite and > 0 Hz');
      if (typeof phaseS !== 'number' || !Number.isFinite(phaseS) || phaseS < 0 || phaseS >= 1 / frequencyHz) throw new RangeError('rcsWrenchFromCommands: phaseS for ' + id + ' must be in [0, period)');
      if (typeof timeS !== 'number' || !Number.isFinite(timeS) || timeS < 0) throw new RangeError('rcsWrenchFromCommands: PWM commands require finite timeS >= 0');
      const periodS = 1 / frequencyHz;
      const phase = (timeS + phaseS) % periodS;
      duties[id] = phase < duty * periodS ? 1 : 0;
    } else if (command.mode === 'force') {
      const forceN = command.forceN;
      if (typeof forceN !== 'number' || !Number.isFinite(forceN) || forceN < 0) throw new RangeError('rcsWrenchFromCommands: forceN for ' + id + ' must be finite and >= 0');
      if (forceN === 0) {
        duties[id] = 0;
      } else {
        const engine = resolveEngine(thruster.engineId, { acceptLegacy, overrides });
        const full = engineThrust(engine, { massFlowFraction: 1, ambientPressurePa });
        if (!(full.thrustN > 0) || forceN > full.thrustN + DEFAULTS.tolerance.absolute) {
          throw new RangeError('rcsWrenchFromCommands: requested ' + forceN + ' N for ' + id + ' exceeds available thrust ' + full.thrustN + ' N');
        }
        // Invert F = fraction * mdot_max * Ve_vac - Pa * Ae.
        duties[id] = Math.min(1, (forceN + full.pressureLossN) / full.vacuumThrustN);
      }
    } else {
      throw new TypeError('rcsWrenchFromCommands: ' + id + ' mode must be duty, pwm or force');
    }
  }
  return { ...rcsWrench(layout, duties, { ambientPressurePa, comM, acceptLegacy, overrides }), duties };
}
