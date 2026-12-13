/**
 * S14 Landing hardware controller (legs, grid fins, RCS).
 * Headless, deterministic, no external dependencies.
 *
 * This module manages per-body hardware state:
 *  - Landing leg actuators (one per leg part with deployable capability)
 *  - Grid-fin actuators (one per grid-fin aero surface)
 *  - RCS layout attachment and wrench computation
 *
 * Frame conventions:
 *  - Vehicle body frame = assembly root frame (+Z = nose, +X = east in local ENU at zero yaw)
 *  - RCS frame (from rcs.js): +x = nose, phi measured about +x from +y toward +z
 *    Permutation: vehicle root (X, Y, Z) = (rcs.y, rcs.z, rcs.x)
 *    Inverse: rcs (x, y, z) = (Z - stationZ, X, Y)
 */

import { DT } from '../config/constants.js';
import { ACTUATOR_SPECS } from '../config/hardware-specs.js';
import * as quat from '../math/quat.js';
import * as mat3 from '../math/mat3.js';
import { createActuator, defineActuatorSpec, ACTUATOR_DOMAINS } from '../parts/actuators.js';
import { getRcsLayout, rcsWrench } from '../parts/rcs.js';
import { getEngine, resolveEngine, EngineDataError } from '../parts/engines.js';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const LEG_ACTUATOR_SPEC = Object.freeze(defineActuatorSpec(ACTUATOR_SPECS.legDeploy));
const GRIDFIN_DEPLOY_SPEC = Object.freeze(defineActuatorSpec(ACTUATOR_SPECS.gridFinDeploy));
const GRIDFIN_ACTUATOR_SPEC = Object.freeze(defineActuatorSpec(ACTUATOR_SPECS.gridFinDeflect));

function extractLegParams(part) {
  const s = part.capabilities?.legParams;
  if (!s) return null;
  return { legCount: s.legCount ?? 4, legLength: s.legLength ?? 7.5, attachRadius: s.attachRadius ?? 1.83, stowedTilt: s.stowedTilt ?? 0.05, deployedTilt: s.deployedTilt ?? 0.9 };
}

function findLegParts(assembly) {
  const legs = [];
  for (const part of assembly.nodes.values()) {
    // Blueprint: detect any part with deployable=true and kind='legs' (or structureReport with geometry.type='legSet')
    if ((part.kind === 'legs' || part.capabilities?.deployable === true) && part.capabilities?.structureReport) {
      const params = extractLegParams(part);
      if (params) legs.push({ part, params });
    }
  }
  return legs;
}

function findGridFinSurfaces(assembly) {
  const fins = [];
  for (const part of assembly.nodes.values()) {
    const cap = part.capabilities?.aeroSurface;
    if (!cap) continue;
    const list = Array.isArray(cap) ? cap : [cap];
    for (const surface of list) if (surface.kind === 'grid-fin' || surface.kind === 'gridFin') fins.push({ part, surface });
  }
  return fins;
}

export function createHardwareController(body, options = {}) {
  const legActuators = new Map();
  if (body.assembly) for (const { part, params } of findLegParts(body.assembly)) legActuators.set(part.id, { spec: LEG_ACTUATOR_SPEC, actuator: createActuator(LEG_ACTUATOR_SPEC), params });

  const finActuators = new Map();
  if (body.assembly) for (const { part, surface } of findGridFinSurfaces(body.assembly)) { const actuator = createActuator(GRIDFIN_ACTUATOR_SPEC); finActuators.set(`${part.id}/${surface.id}`, { spec: GRIDFIN_ACTUATOR_SPEC, actuator, partId: part.id, surfaceId: surface.id }); }

  const finDeployActuator = finActuators.size > 0 ? createActuator(GRIDFIN_DEPLOY_SPEC) : null;

  let rcsLayout = null, rcsLayoutId = null, rcsStationZ = 0, rcsOverrides = {};

  function attachRcs(layoutId, stationZ, overrides = {}) {
    const layout = getRcsLayout(layoutId);
    if (!layout) throw new Error(`RCS layout "${layoutId}" not found`);
    rcsLayout = layout; rcsLayoutId = layoutId; rcsStationZ = stationZ; rcsOverrides = Object.freeze({ ...overrides });
  }

  function step(body) {
    for (const [, { actuator }] of legActuators) actuator.step(DT);
    for (const [, { actuator }] of finActuators) actuator.step(DT);
    if (finDeployActuator) finDeployActuator.step(DT);
  }

  function legDeployFraction(body) {
    if (!legActuators.size) return 0;
    let sum = 0; for (const [, { actuator }] of legActuators) sum += actuator.state.position;
    return sum / legActuators.size;
  }

  function legsLocked(body) {
    for (const [, { actuator }] of legActuators) if (actuator.state.position < 0.99) return false;
    return legActuators.size > 0;
  }

  function finDeployFraction() {
    return finDeployActuator ? finDeployActuator.state.position : 0;
  }

  function finsLocked() {
    return finDeployActuator ? finDeployActuator.state.position >= 0.99 : false;
  }

  function applyFinDeploy(deploy) {
    if (finDeployActuator) finDeployActuator.command(deploy ? 1 : 0);
    if (!deploy) {
      for (const [, { actuator }] of finActuators) actuator.command(0);
    }
  }

  function finDeflections(assembly) {
    const out = {}; for (const [, { actuator, partId, surfaceId }] of finActuators) out[`${partId}/${surfaceId}`] = actuator.state.position; return out;
  }

  function computeRcsWrench(body, duties, ambientPressurePa) {
    if (!rcsLayout) return { forceBody: new Float64Array(3), torqueBody: new Float64Array(3) };
    const comRcs = { x: body.comRoot[2] - rcsStationZ, y: body.comRoot[0], z: body.comRoot[1] };
    // CRITICAL DATA TRAP (blueprint §1.4): cold-gas thrusters such as `cold-gas-n2-reference` have
    // no established exit area (Ae = null). rcsWrench() needs Ae whenever ambientPressurePa > 0,
    // so it throws EngineDataError(not_established). Evaluate cold-gas thrusters at Pa = 0
    // (vacuum thrust approximation) — the pressure-loss term is then exactly zero regardless of Ae.
    let pressurePa = ambientPressurePa;
    try {
      const { force, torque } = rcsWrench(rcsLayout, duties, { ambientPressurePa: pressurePa, comM: comRcs, overrides: rcsOverrides });
      return { forceBody: new Float64Array([force.y, force.z, force.x]), torqueBody: new Float64Array([torque.y, torque.z, torque.x]) };
    } catch (err) {
      if (err instanceof EngineDataError && err.code === 'not_established' && pressurePa > 0) {
        const { force, torque } = rcsWrench(rcsLayout, duties, { ambientPressurePa: 0, comM: comRcs, overrides: rcsOverrides });
        return { forceBody: new Float64Array([force.y, force.z, force.x]), torqueBody: new Float64Array([torque.y, torque.z, torque.x]) };
      }
      throw err;
    }
  }

  function applyLegDeploy(deploy) { for (const [, { actuator }] of legActuators) actuator.command(deploy ? 1 : 0); }

  function applyFinDeflect(finId, angle) {
    if (Math.abs(angle) > 1e-6) { if (finDeployActuator) finDeployActuator.command(1); }
    for (const [key, { actuator, partId, surfaceId }] of finActuators) if (partId === finId || surfaceId === finId || key === finId) { actuator.command(angle); return; }
  }

  function applyFinDeflectBatch(deflections) { for (const [key, angle] of Object.entries(deflections)) { const parts = key.split('/'); if (parts.length === 2) applyFinDeflect(`${parts[0]}/${parts[1]}`, angle); else applyFinDeflect(parts[0], angle); } }

  let rcsPendingDuties = {};
  function applyRcsFire(duties) { rcsPendingDuties = Object.freeze({ ...duties }); }

  /** S15: actuator position/velocity/target plus the attached RCS layout and pending duties. */
  function exportState() {
    const legs = {};
    for (const [partId, { actuator }] of legActuators) legs[partId] = actuator.snapshot();
    const fins = {};
    for (const [key, { actuator }] of finActuators) fins[key] = actuator.snapshot();
    return {
      legs,
      fins,
      finDeploy: finDeployActuator ? finDeployActuator.snapshot() : null,
      rcs: {
        layoutId: rcsLayoutId,
        stationZ: rcsStationZ,
        overrides: { ...rcsOverrides },
        duties: { ...rcsPendingDuties },
      },
    };
  }

  /** S15: restore from exportState(). Actuators validate their own state atomically. */
  function importState(snap) {
    if (!snap || typeof snap !== 'object') throw new TypeError('hardware.importState: snapshot must be an object');
    for (const [partId, entry] of Object.entries(snap.legs ?? {})) {
      const record = legActuators.get(partId);
      if (!record) throw new Error(`hardware.importState: no leg actuator "${partId}" on this body`);
      record.actuator.restore(entry);
    }
    for (const [key, entry] of Object.entries(snap.fins ?? {})) {
      const record = finActuators.get(key);
      if (!record) throw new Error(`hardware.importState: no grid-fin actuator "${key}" on this body`);
      record.actuator.restore(entry);
    }
    if (snap.finDeploy && finDeployActuator) finDeployActuator.restore(snap.finDeploy);
    const rcs = snap.rcs ?? {};
    if (rcs.layoutId) attachRcs(rcs.layoutId, rcs.stationZ ?? 0, rcs.overrides ?? {});
    else { rcsLayout = null; rcsLayoutId = null; rcsStationZ = 0; rcsOverrides = {}; }
    rcsPendingDuties = Object.freeze({ ...(rcs.duties ?? {}) });
    return this;
  }

  return { legActuators, finActuators, finDeployActuator, rcsLayout: () => rcsLayout, rcsStationZ: () => rcsStationZ, rcsOverrides: () => rcsOverrides, step, legDeployFraction, finDeployFraction, finsLocked, applyFinDeploy, legsLocked, finDeflections, computeRcsWrench, applyLegDeploy, applyFinDeflect, applyFinDeflectBatch, applyRcsFire, getRcsPendingDuties: () => rcsPendingDuties, clearRcsPendingDuties: () => { rcsPendingDuties = {}; }, attachRcs, exportState, importState };
}

export class HardwareRegistry {
  constructor() { this.controllers = new Map(); }
  getOrCreate(body, options = {}) { let ctrl = this.controllers.get(body.id); if (!ctrl) { ctrl = createHardwareController(body, options); this.controllers.set(body.id, ctrl); } return ctrl; }
  remove(bodyId) { this.controllers.delete(bodyId); }
  get(bodyId) { return this.controllers.get(bodyId); }
  stepAll(sim) { for (const body of sim.state.bodies.values()) { const ctrl = this.controllers.get(body.id); if (ctrl) ctrl.step(body); } }
  clearRcsPendingDutiesAll() { for (const ctrl of this.controllers.values()) ctrl.clearRcsPendingDuties(); }
  /** S15: controller state keyed by body id. */
  exportState() {
    const controllers = {};
    for (const [bodyId, ctrl] of this.controllers) controllers[bodyId] = ctrl.exportState();
    return { controllers };
  }
  /** S15: restore every controller that belongs to a body in `sim`. */
  importState(snap, sim) {
    if (!snap || typeof snap !== 'object' || !snap.controllers || typeof snap.controllers !== 'object') {
      throw new TypeError('HardwareRegistry.importState: snapshot must be { controllers }');
    }
    for (const body of sim.state.bodies.values()) {
      const state = snap.controllers[body.id];
      if (state === undefined) continue;
      this.getOrCreate(body).importState(state);
    }
    return this;
  }
}

export function createHardwareRegistry() { return new HardwareRegistry(); }
