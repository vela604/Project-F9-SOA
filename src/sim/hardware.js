/**
 * S14 Landing hardware controller (legs, grid fins, RCS).
 * Headless, deterministic, no external dependencies.
 *
 * This module manages per-body hardware state:
 *  - Landing leg actuators (one per leg part with deployable capability)
 *  - Grid-fin actuators (one per grid-fin aero surface)
 *  - RCS layout attachment, dedicated GN2 propellant tank and wrench computation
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

/**
 * DESIGN ASSUMPTION: SpaceX does not publish Falcon 9 GN2 ACS thrust. These overrides size each
 * cold-gas thruster at ~2.0 kN vacuum / ~1.59 kN sea level (Isp_vac ~70 s), valid for Pa >= 0.
 */
export const DEFAULT_BOOSTER_RCS_OVERRIDES = Object.freeze({
  'performance.veVac': 686.5,
  'performance.maxMassFlow': 2.9133,
  'performance.exitArea': 0.004,
});

export const DEFAULT_BOOSTER_RCS_PROVENANCE = Object.freeze({
  kind: 'estimate',
  label: 'design_assumption',
  thrustVacN: 2000,
  ispVacS: 70,
  uncertaintyRel: 0.5,
  note: 'SpaceX does not publish F9 GN2 ACS thrust; sized from booster flip inertia.',
});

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
  const specsSource = options.hardwareSpecs?.ACTUATOR_SPECS ?? ACTUATOR_SPECS;
  const legSpec = options.hardwareSpecs ? Object.freeze(defineActuatorSpec(specsSource.legDeploy)) : LEG_ACTUATOR_SPEC;
  const finDeploySpec = options.hardwareSpecs ? Object.freeze(defineActuatorSpec(specsSource.gridFinDeploy)) : GRIDFIN_DEPLOY_SPEC;
  const finSpec = options.hardwareSpecs ? Object.freeze(defineActuatorSpec(specsSource.gridFinDeflect)) : GRIDFIN_ACTUATOR_SPEC;
  const legActuators = new Map();
  if (body.assembly) for (const { part, params } of findLegParts(body.assembly)) legActuators.set(part.id, { spec: legSpec, actuator: createActuator(legSpec), params });

  const finActuators = new Map();
  if (body.assembly) for (const { part, surface } of findGridFinSurfaces(body.assembly)) { const actuator = createActuator(finSpec); finActuators.set(`${part.id}/${surface.id}`, { spec: finSpec, actuator, partId: part.id, surfaceId: surface.id }); }

  const finDeployActuator = finActuators.size > 0 ? createActuator(finDeploySpec) : null;

  let rcsLayout = null, rcsLayoutId = null, rcsStationZ = 0, rcsOverrides = {};
  let rcsPendingDuties = {};
  let rcsRemainingTicks = null;
  let rcsGasCapacityKg = 0;
  let rcsGasMassKg = 0;
  let rcsGasBurnedKg = 0;
  let rcsMassPart = null;
  let rcsDeliveryFraction = 1;
  let thrusterCache = null;

  function syncTankMass() {
    const tank = rcsMassPart?.capabilities?.rcsSystem?.tank;
    if (tank && typeof tank === 'object' && 'massKg' in tank) tank.massKg = rcsGasMassKg;
  }

  function attachRcsTank({ capacityKg, initialMassKg, part, massPart = null } = {}) {
    if (!(typeof capacityKg === 'number' && Number.isFinite(capacityKg) && capacityKg >= 0)) {
      throw new RangeError(`attachRcsTank: capacityKg must be finite >= 0, got ${String(capacityKg)}`);
    }
    const initial = initialMassKg === undefined ? capacityKg : initialMassKg;
    if (!(typeof initial === 'number' && Number.isFinite(initial) && initial >= 0)) {
      throw new RangeError(`attachRcsTank: initialMassKg must be finite >= 0, got ${String(initialMassKg)}`);
    }
    if (initial > capacityKg + 1e-12) {
      throw new RangeError(`attachRcsTank: initialMassKg ${initial} exceeds capacityKg ${capacityKg}`);
    }
    rcsGasCapacityKg = capacityKg;
    rcsGasMassKg = initial;
    rcsGasBurnedKg = 0;
    rcsMassPart = part ?? massPart ?? null;
    syncTankMass();
    if (typeof rcsMassPart?.invalidateMass === 'function') rcsMassPart.invalidateMass();
  }

  function attachRcs(layoutId, stationZ, overrides = {}, tankOptions = null) {
    const layout = getRcsLayout(layoutId);
    if (!layout) throw new Error(`RCS layout "${layoutId}" not found`);
    rcsLayout = layout; rcsLayoutId = layoutId; rcsStationZ = stationZ; rcsOverrides = Object.freeze({ ...overrides });
    thrusterCache = null;
    if (isObject(tankOptions)) {
      if (tankOptions.massPart && typeof tankOptions.massPart.invalidateMass !== 'function') {
        throw new TypeError('attachRcs: massPart must be a Part with invalidateMass()');
      }
      if (tankOptions.capacityKg !== undefined) {
        attachRcsTank({
          capacityKg: tankOptions.capacityKg,
          initialMassKg: tankOptions.gasMassKg ?? tankOptions.initialMassKg,
          part: tankOptions.massPart ?? tankOptions.part ?? null,
        });
      } else if (tankOptions.gasMassKg !== undefined || tankOptions.capacityKg !== undefined) {
        throw new RangeError('attachRcs: gasMassKg needs capacityKg');
      }
      if (tankOptions.massPart && tankOptions.capacityKg === undefined) {
        rcsMassPart = tankOptions.massPart;
        syncTankMass();
      }
    }
  }

  function hasActiveDuties(duties) {
    if (!isObject(duties)) return false;
    for (const duty of Object.values(duties)) if (duty > 0) return true;
    return false;
  }

  function getResolvedThrusters() {
    if (!rcsLayout) return new Map();
    if (!thrusterCache) {
      const map = new Map();
      for (const t of rcsLayout.thrusters) {
        if (map.has(t.id)) continue;
        map.set(t.id, resolveEngine(t.engineId, { overrides: rcsOverrides }));
      }
      thrusterCache = map;
    }
    return thrusterCache;
  }

  function validateRcsDuties(duties) {
    if (!rcsLayout) return { ok: false, reason: 'no_rcs_layout', unknownIds: [] };
    if (!isObject(duties)) return { ok: false, reason: 'bad_duties', unknownIds: [] };
    const known = new Set(rcsLayout.thrusters.map((t) => t.id));
    const unknownIds = Object.keys(duties).filter((id) => !known.has(id)).sort();
    if (unknownIds.length > 0) return { ok: false, reason: 'unknown_thruster', unknownIds };
    return { ok: true, reason: null, unknownIds: [] };
  }

  function step(body) {
    for (const [, { actuator }] of legActuators) actuator.step(DT);
    for (const [, { actuator }] of finActuators) actuator.step(DT);
    if (finDeployActuator) finDeployActuator.step(DT);

    // A timed pulse remains active for its final force tick (remainingTicks reaches 0 during
    // that tick) and is cleared at the start of the following tick. This keeps force effective
    // for exactly `durationTicks` ticks and clears pending duties on the next tick.
    if (rcsRemainingTicks !== null && rcsRemainingTicks <= 0) {
      rcsPendingDuties = {};
      rcsRemainingTicks = null;
    }
    // Dedicated GN2 cold-gas consumption (also on the pulse's final active tick).
    if (rcsLayout && hasActiveDuties(rcsPendingDuties)) {
      if (rcsGasCapacityKg > 0) {
        const resolved = getResolvedThrusters();
        let mdotKgS = 0;
        for (const [id, duty] of Object.entries(rcsPendingDuties)) {
          if (!(duty > 0)) continue;
          const eng = resolved.get(id);
          const flow = eng?.maxMassFlowKgS;
          if (typeof flow === 'number' && Number.isFinite(flow)) mdotKgS += duty * flow;
        }
        const needKg = mdotKgS * DT;
        const takeKg = Math.min(rcsGasMassKg, needKg);
        rcsDeliveryFraction = needKg > 0 ? takeKg / needKg : 0;
        rcsGasMassKg = Math.max(0, rcsGasMassKg - takeKg);
        rcsGasBurnedKg += takeKg;
        if (takeKg > 0) {
          syncTankMass();
          if (typeof rcsMassPart?.invalidateMass === 'function') rcsMassPart.invalidateMass();
        }
      } else {
        // Legacy unit test without a configured gas tank: full delivery, no depletion.
        rcsDeliveryFraction = 1;
      }
    }
    if (rcsRemainingTicks !== null) rcsRemainingTicks -= 1;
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
    const pressurePa = ambientPressurePa;
    const scale = Number.isFinite(rcsDeliveryFraction) ? rcsDeliveryFraction : 1;
    if (scale === 0) return { forceBody: new Float64Array(3), torqueBody: new Float64Array(3) };
    try {
      const { force, torque } = rcsWrench(rcsLayout, duties, { ambientPressurePa: pressurePa, comM: comRcs, overrides: rcsOverrides });
      return {
        forceBody: new Float64Array([force.y * scale, force.z * scale, force.x * scale]),
        torqueBody: new Float64Array([torque.y * scale, torque.z * scale, torque.x * scale]),
      };
    } catch (err) {
      if (err instanceof EngineDataError && err.code === 'not_established' && pressurePa > 0) {
        const { force, torque } = rcsWrench(rcsLayout, duties, { ambientPressurePa: 0, comM: comRcs, overrides: rcsOverrides });
        return {
          forceBody: new Float64Array([force.y * scale, force.z * scale, force.x * scale]),
          torqueBody: new Float64Array([torque.y * scale, torque.z * scale, torque.x * scale]),
        };
      }
      throw err;
    }
  }

  function applyLegDeploy(deploy) { for (const [, { actuator }] of legActuators) actuator.command(deploy ? 1 : 0); }

  function applyFinDeflect(finId, angle) {
    if (Math.abs(angle) > 1e-6) { if (finDeployActuator) finDeployActuator.command(1); }
    for (const [key, { actuator, partId, surfaceId }] of finActuators) if (partId === finId || surfaceId === finId || key === finId) { actuator.command(angle); return { ok: true }; }
    return { ok: false, unknownIds: [finId] };
  }

  function applyFinDeflectBatch(deflections) {
    const unknownIds = [];
    for (const [key, angle] of Object.entries(deflections)) {
      if (key.split('/').length === 2) {
        const res = applyFinDeflect(key, angle);
        if (!res.ok) unknownIds.push(...res.unknownIds);
      } else {
        const res = applyFinDeflect(key, angle);
        if (!res.ok) unknownIds.push(...res.unknownIds);
      }
    }
    return unknownIds.length > 0 ? { ok: false, unknownIds } : { ok: true };
  }

  function applyRcsFire(duties, durationTicks = null) {
    const check = validateRcsDuties(duties);
    if (!check.ok) return check;
    if (durationTicks !== null && durationTicks !== undefined && (!Number.isSafeInteger(durationTicks) || durationTicks < 1)) {
      return { ok: false, reason: 'bad_duration', unknownIds: [] };
    }
    rcsPendingDuties = Object.freeze({ ...duties });
    rcsRemainingTicks = durationTicks ?? null;
    return { ok: true, reason: null, unknownIds: [] };
  }

  function applyRcsPulse(duties, durationTicks) {
    if (!Number.isSafeInteger(durationTicks) || durationTicks < 1) {
      return { ok: false, reason: 'bad_duration', unknownIds: [] };
    }
    return applyRcsFire(duties, durationTicks);
  }

  function rcsPropellant() {
    return {
      capacityKg: rcsGasCapacityKg,
      massKg: rcsGasMassKg,
      burnedKg: rcsGasBurnedKg,
      fraction: rcsGasCapacityKg > 0 ? rcsGasMassKg / rcsGasCapacityKg : 0,
    };
  }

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
        remainingTicks: rcsRemainingTicks,
        gasMassKg: rcsGasMassKg,
        capacityKg: rcsGasCapacityKg,
        burnedKg: rcsGasBurnedKg,
        deliveryFraction: rcsDeliveryFraction,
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
    rcsRemainingTicks = Number.isSafeInteger(rcs.remainingTicks) && rcs.remainingTicks >= 0 ? rcs.remainingTicks : null;
    if (Number.isFinite(rcs.capacityKg)) rcsGasCapacityKg = rcs.capacityKg;
    if (Number.isFinite(rcs.gasMassKg)) rcsGasMassKg = rcs.gasMassKg;
    if (Number.isFinite(rcs.burnedKg)) rcsGasBurnedKg = rcs.burnedKg;
    if (Number.isFinite(rcs.deliveryFraction)) rcsDeliveryFraction = rcs.deliveryFraction;
    syncTankMass();
    if (typeof rcsMassPart?.invalidateMass === 'function') rcsMassPart.invalidateMass();
    return this;
  }

  return {
    legActuators,
    finActuators,
    finDeployActuator,
    rcsLayout: () => rcsLayout,
    rcsStationZ: () => rcsStationZ,
    rcsOverrides: () => rcsOverrides,
    step,
    legDeployFraction,
    finDeployFraction,
    finsLocked,
    applyFinDeploy,
    legsLocked,
    finDeflections,
    computeRcsWrench,
    applyLegDeploy,
    applyFinDeflect,
    applyFinDeflectBatch,
    applyRcsFire,
    applyRcsPulse,
    validateRcsDuties,
    getRcsPendingDuties: () => rcsPendingDuties,
    clearRcsPendingDuties: () => { rcsPendingDuties = {}; rcsRemainingTicks = null; },
    attachRcs,
    attachRcsTank,
    rcsPropellant,
    exportState,
    importState,
  };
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
  importState(snap, sim, options = {}) {
    if (!snap || typeof snap !== 'object' || !snap.controllers || typeof snap.controllers !== 'object') {
      throw new TypeError('HardwareRegistry.importState: snapshot must be { controllers }');
    }
    for (const body of sim.state.bodies.values()) {
      const state = snap.controllers[body.id];
      if (state === undefined) continue;
      this.getOrCreate(body, options).importState(state);
    }
    return this;
  }
}

export function createHardwareRegistry() { return new HardwareRegistry(); }
