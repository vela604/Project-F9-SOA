/**
 * S12 flight session: the glue between the command bus, the engine state machines, gimbal
 * actuators, the S08b feed system, the event log and the telemetry recorder.
 *
 * One call to createFlightSession(sim, ...) installs the S12 hooks in the fixed tick pipeline:
 *
 *   commands   bus.drain(tick) -> applyCommand()            (throttle, ignite, shutdown, gimbal,
 *                                                           clamp release, fuel load, attitude, time scale,
 *                                                           stage.separate, fairing.split,
 *                                                           legs.deploy, fin.deflect, rcs.fire)
 *   actuators  stepEngine() for every engine               (startup / throttle / shutdown transients)
 *              stepActuator() for every gimbal axis        (rate and acceleration limits)
 *              S14 hardware actuators                      (legs, grid fins)
 *   feed       feed.tick(DT, engineStates)                 (draw propellant; publish deliveredFraction;
 *                                                           latch run=false on starvation)
 *   events     EventSystem.update()                        (max-Q, apogee, entry, touchdown, staging)
 *              S14 contact tracker                         (touchdown, landed, crash, tip-over, splashdown)
 *   recorder   Recorder.sample()                           (registered channels)
 *
 * The session is deliberately deterministic: no clocks, no randomness, and the bus log is enough to
 * replay the run. Engine states are plain JSON-safe objects; gimbal positions are actuator states.
 *
 * Starvation/phantom-thrust handshake (G7): the feed hook writes deliveredFraction into
 * sim.engineDelivery. core.js multiplies the engine state's massFlowFraction by that fraction, so a
 * curtailed tick produces only the impulse the propellant actually supports, and a stopping engine
 * over an empty tank produces zero thrust immediately.
 *
 * Multi-body (G13): after a stage separation the controls map still holds every stage's engines, and
 * the bodies fly at different altitudes. Each engine therefore steps with the ambient pressure of
 * the body that currently owns its part (cached once per body per tick), and a stage that re-ignites
 * records a new MECO for the new burn instead of being silenced by the first latch.
 *
 * S14: the session also owns the landing-hardware controller (leg / grid-fin / RCS actuators) and
 * the contact tracker. `legs.deploy`, `fin.deflect` and `rcs.fire` are ordinary bus commands, the
 * actuators step in the actuators hook, the wrenches flow into core.js through config.rcs /
 * config.contact, and the contact outcomes (touchdown / landed / crash / tip-over / splashdown) are
 * edge-triggered in the events hook. Pass `hardware: false` (or omit `sites`) to keep S12/S13 runs
 * bit-identical.
 */

import { DT } from '../config/constants.js';
import * as quat from '../math/quat.js';
import { createEngineState, engineGimbalActuatorSpec, stepEngine } from '../parts/engines.js';
import { createActuator, limitToEnvelope } from '../parts/actuators.js';
import { IMPLEMENTED_TYPES, createCommandBus } from './bus.js';
import { createEventSystem, measureBody } from './events.js';
import { createAeroBinding } from './aero-binding.js';
import { addBodyChannels, createRecorder } from './recorder.js';
import { SEPARATION_DEFAULTS, separateParts, separateStage, stageOf } from './separation.js';
import { DEFAULT_BOOSTER_RCS_OVERRIDES, createHardwareRegistry } from './hardware.js';
import { GRID_FIN_SPEC } from '../config/hardware-specs.js';
import { createF9BoosterTierBAero } from '../vehicle/aero-tier-b.js';
import { createContactTracker, contactWrench, solveContactPgs, createContactSolverState, querySurface } from './contact.js';
import { createSloshModel } from './slosh.js';
import { createParachuteSystem } from './parachute.js';
import { createAtmosphereState } from '../world/atmosphere-us76.js';
import { hashFullState, refreshMassProperties } from './state.js';
import { buildEffectorDescriptor, buildObservation } from './observation.js';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const fail = (code, message) => {
  const error = new Error(message);
  error.code = code;
  throw error;
};

function engineIdsOf(feed) {
  if (!feed) return null;
  try {
    const snap = feed.snapshot();
    return new Set((snap.engines ?? []).map((e) => e.id));
  } catch {
    return null;
  }
}

/** Add a hook without disturbing hooks a caller already installed. */
function appendHook(sim, name, fn) {
  const current = sim.config.hooks[name];
  if (current === undefined) sim.config.hooks[name] = fn;
  else if (Array.isArray(current)) current.push(fn);
  else sim.config.hooks[name] = [current, fn];
}

/** Rotate a body by `angle` about its own +Y axis (positive pitch tips the nose toward +X). */
function pitchBody(body, angle) {
  const local = quat.fromAxisAngle(new Float64Array(4), Float64Array.of(0, 1, 0), angle);
  const out = new Float64Array(4);
  quat.multiply(out, body.q, local);
  quat.renormalize(body.q, out);
  // G11: a pad hold re-applies body.q = qEnu * qRel every tick, so a pre-release pitch command
  // must also advance qRel or applyPadHold would immediately overwrite it.
  if (body.constraint?.kind === 'padHold') {
    const rel = new Float64Array(4);
    quat.multiply(rel, body.constraint.qRel, local);
    quat.renormalize(body.constraint.qRel, rel);
  }
}

/**
 * @param {object} sim                     from createSimulation()
 * @param {object} [options]
 * @param {string} [options.bodyId]        body the session commands (default: the only body)
 * @param {object} [options.bus]           existing CommandBus (default: fresh at sim.state.tick)
 * @param {object} [options.feed]          createVehicleFeed() result (optional)
 * @param {object} [options.events]        existing EventSystem (default: fresh)
 * @param {object} [options.recorder]      existing Recorder (default: fresh, no channels)
 * @param {boolean} [options.autoChannels=true] register the standard body channels
 * @param {Function} [options.onFuelLoad]  (command, body) => void when feed has no loadTank()
 * @param {{atmosphere?:Function}} [options.environment] ambient-pressure provider (default sim)
 * @param {object} [options.separation]    S13 separation defaults (impulseNs, pusher, deltaV, toleranceRel)
 * @param {object} [options.sites]         S14 sites registry (contact surfaces; omit for no contact)
 * @param {object} [options.contact]       S14 contact options (CONTACT_DEFAULTS overrides)
 * @param {boolean} [options.hardware=true] install the S14 hardware controller (legs, fins, RCS)
 */
export function createFlightSession(sim, options = {}) {
  if (!sim || !sim.state || !sim.state.bodies) fail('bad_sim', 'createFlightSession: pass a simulation from createSimulation()');
  if (!isObject(options)) fail('bad_option', 'createFlightSession: options must be an object');

  const bus = options.bus ?? createCommandBus({ tick: sim.state.tick });
  const events = options.events ?? createEventSystem();
  const recorder = options.recorder ?? createRecorder();
  const feed = options.feed ?? null;
  const autoChannels = options.autoChannels !== false;
  const feedEngineIds = engineIdsOf(feed);

  const bodyId = options.bodyId ?? [...sim.state.bodies.keys()][0];
  const body = bodyId === undefined ? null : sim.state.bodies.get(bodyId);
  if (!body) fail('unknown_body', `createFlightSession: body "${String(bodyId)}" is not in the simulation`);

  // S13: the active body is the one the scripted attitude/clamp commands target. A lower-stage
  // separation (the stage region contains the root) moves it to the detached upper stack.
  let activeBody = body;
  const separationOptions = { feed, ...(isObject(options.separation) ? options.separation : {}) };
  const separationChecks = [];

  // S14: hardware controller (legs, grid fins, RCS) and the contact tracker. `hardware: false`
  // keeps the S12/S13 behaviour exactly (no S14 hooks are installed at all).
  const hardwareEnabled = options.hardware !== false;
  const hardware = hardwareEnabled ? createHardwareRegistry() : null;
  const contactTracker = hardwareEnabled ? createContactTracker(options.contact) : null;
  const sitesRegistry = options.sites ?? null;
  const slosh = hardwareEnabled && options.slosh !== false ? createSloshModel() : null;
  const parachute = hardwareEnabled ? createParachuteSystem() : null;
  const chuteScratch = {
    rEcef: new Float64Array(3), lla: new Float64Array(3), windEnu: new Float64Array(3),
    windEcef: new Float64Array(3), vAir: new Float64Array(3), atm: createAtmosphereState(),
  };
  if (body.assembly) body.role = classifyBodyRole(body, { initial: true });
  if (hardware && body.assembly) provisionBodyHardware(body);

  // ZADS-5D: non-throwing acks for the most recent bus drain (direct applyCommand still returns one).
  let lastCommandAcks = Object.freeze([]);

  // Per-body last-tick contact summaries (for telemetry and the settle check).
  const lastContact = new Map();

  // ZADS-5E (B3): detachment records allow snapshots to reattach a post-staging body back onto its
  // parent assembly (rewind) and to recreate detached children (forward load into a fresh session).
  const detachedAttachments = new Map();

  // ZADS-5E (B7): multi-body GNC registry. GNC never touches simulation state; it receives frozen
  // observations and emits validated commands onto the same command bus as manual/script input.
  const gncRegistry = new Map();
  let gncFactory = null;
  let pendingGuidanceAcks = [];

  /** engineId -> { engine, part, state, command, gimbal, pitch, yaw, pitchTarget, yawTarget }. */
  const controls = new Map();
  if (body.assembly) {
    for (const part of body.assembly.nodes.values()) {
      const engine = part.capabilities?.resolvedEngine;
      if (!engine) continue;
      const slotGimbal = part.capabilities?.engineSlot?.capabilities?.gimbal;
      const gimbal = Boolean(engine.gimbalCapable && slotGimbal !== false);
      let pitch = null;
      let yaw = null;
      if (gimbal) {
        try {
          const spec = engineGimbalActuatorSpec(engine);
          pitch = createActuator(spec);
          yaw = createActuator(spec);
        } catch {
          // Envelope/rate not established: keep the engine fixed rather than pretending it can steer.
        }
      }
      controls.set(part.id, {
        engine,
        part,
        stage: part.capabilities?.stage ?? null,
        state: createEngineState(),
        command: { run: false, throttle: 0 },
        failed: false,
        failMode: null,
        gimbal: pitch !== null && yaw !== null,
        pitch,
        yaw,
        pitchTarget: 0,
        yawTarget: 0,
      });
    }
  }

  /** stage -> engines on that stage (fixed after construction). */
  const stageGroups = new Map();
  for (const c of controls.values()) {
    if (c.stage == null) continue;
    if (!stageGroups.has(c.stage)) stageGroups.set(c.stage, []);
    stageGroups.get(c.stage).push(c);
  }
  /** Stages whose main engines have already been logged as cut off (G10). */
  const mecoLogged = new Set();
  /** stage -> number of recorded cutoffs, so a re-lit stage logs MECO #2, #3, ... (G13). */
  const mecoCounts = new Map();

  // Core reads the engine state flow and the gimbal positions through these two injections.
  sim.config.engineInput = (id, partId) => controls.get(partId)?.state.massFlowFraction ?? 0;
  sim.config.gimbalInput = (id, partId) => {
    const c = controls.get(partId);
    if (!c || !c.gimbal) return null;
    return { pitch: c.pitch.state.position, yaw: c.yaw.state.position };
  };

  const recordEngine = (type, c, message, data = null, severity = 'info') => {
    events.log.record(type, {
      tick: sim.state.tick,
      severity,
      message: `${message} (${c.part.id})`,
      data: { bodyId: findOwnerBody(c.part.id)?.id ?? null, engineId: c.part.id, ...(data ?? {}) },
    });
  };

  /** The body whose assembly currently owns `partId`, or null when no body holds it. */
  function findOwnerBody(partId) {
    for (const candidate of sim.state.bodies.values()) {
      if (candidate.assembly?.nodes.has(partId)) return candidate;
    }
    return null;
  }

  /** Deterministic body role for GNC/topology consumers (stack, booster, upper, side-booster, fairing). */
  function classifyBodyRole(targetBody, { initial = false } = {}) {
    const assembly = targetBody?.assembly;
    if (!assembly) return 'booster';
    const root = assembly.root;
    const rootId = root?.id ?? '';
    if (root?.kind === 'fairing' || rootId.includes('fairing')) return 'fairing';
    if (rootId === 's2-skirt' || rootId.endsWith('-s2-skirt')) return 'upper';
    if (rootId.startsWith('sl-') || rootId.startsWith('sr-')) return 'side-booster';
    const hasUpper = assembly.nodes.has('s2-skirt')
      || [...assembly.nodes.values()].some((part) => part.capabilities?.stage === 's2');
    if (initial) return hasUpper ? 'stack' : 'booster';
    return hasUpper ? 'upper' : 'booster';
  }

  function scaledRcsOverrides(scale) {
    if (!(typeof scale === 'number' && Number.isFinite(scale) && scale > 0) || scale === 1) {
      return { ...DEFAULT_BOOSTER_RCS_OVERRIDES };
    }
    return {
      ...DEFAULT_BOOSTER_RCS_OVERRIDES,
      'performance.maxMassFlow': DEFAULT_BOOSTER_RCS_OVERRIDES['performance.maxMassFlow'] * scale,
      'performance.exitArea': DEFAULT_BOOSTER_RCS_OVERRIDES['performance.exitArea'] * scale,
    };
  }

  /**
   * ZADS-5D (A12): attach hardware from data. A structure part's `capabilities.rcsSystem` supplies
   * the layout, station, thrust scale and dedicated GN2 tank binding; the live tank object is
   * owned by the part so GN2 consumption invalidates and refreshes body mass immediately.
   */
  function provisionBodyHardware(targetBody) {
    if (!hardware || !targetBody) return null;
    const ctrl = hardware.getOrCreate(targetBody, { hardwareSpecs: sim.manifest?.hardwareSpecs ?? null });
    if (!targetBody.assembly || ctrl.rcsLayout()) return ctrl;
    for (const part of targetBody.assembly.nodes.values()) {
      const rcs = part.capabilities?.rcsSystem;
      if (!rcs) continue;
      const capacityKg = Number.isFinite(rcs.capacityKg) ? rcs.capacityKg : rcs.gasMassKg;
      const gasMassKg = Number.isFinite(rcs.tank?.massKg) ? rcs.tank.massKg : rcs.gasMassKg;
      ctrl.attachRcs(rcs.layoutId, rcs.stationZ, scaledRcsOverrides(rcs.thrustScale), {
        capacityKg,
        gasMassKg,
        massPart: part,
      });
      break;
    }
    return ctrl;
  }

  /**
   * G13: ambient pressure [Pa] at the body that CURRENTLY owns `partId`.
   *
   * Before S13 there was only one body, so a single pressure served every engine. After a separation
   * the controls map still holds the engines of every stage while the bodies fly at very different
   * altitudes (the upper stage in near-vacuum, a dropped booster in the dense lower atmosphere), and
   * ambient pressure sets both thrust and the nozzle's pressure term. `cache` (bodyId -> Pa) is
   * rebuilt once per tick by the actuators hook so each body is evaluated at most once per tick.
   */
  function pressureForPart(partId, cache) {
    const byBody = cache ?? new Map();
    for (const candidate of sim.state.bodies.values()) {
      if (!candidate.assembly?.nodes.has(partId)) continue;
      if (!byBody.has(candidate.id)) byBody.set(candidate.id, ambientFor(sim, candidate, options.environment));
      return byBody.get(candidate.id);
    }
    // An engine part that is not in any body assembly keeps the historical behaviour.
    return ambientFor(sim, activeBody, options.environment);
  }

  /** Record the conservation result of every body created by a separation. */
  function recordSeparationResult(result, stageId, eventType) {
    for (const item of result.detached) {
      const partId = item.child.assembly.root.id;
      const check = item.check;
      // ZADS-5D: flight-phase latches move to the detached body, hardware is provisioned from
      // its data and its role is assigned before any script/UI command can target it.
      events.inheritBody(item.parent.id, item.child.id);
      item.child.role = classifyBodyRole(item.child, { initial: false });
      detachedAttachments.set(item.child.id, {
        childBodyId: item.child.id,
        parentBodyId: item.parent.id,
        rootPartId: partId,
        attachment: item.attachment ?? null,
      });
      if (hardware) provisionBodyHardware(item.child);
      const parentGnc = gncRegistry.get(item.parent.id);
      if (parentGnc && !parentGnc.failed) {
        try {
          parentGnc.instance.onTopologyChange?.(buildEffectorDescriptor(session, item.parent.id));
        } catch (error) {
          parentGnc.failed = true;
          parentGnc.lastError = error instanceof Error ? error.message : String(error);
          events.log.record('anomaly', {
            tick: sim.state.tick,
            severity: 'warning',
            message: `GNC topology change failed for ${item.parent.id}`,
            data: { kind: 'gnc_error', bodyId: item.parent.id, error: parentGnc.lastError },
          });
        }
      }
      if (typeof gncFactory === 'function') {
        try {
          const created = gncFactory(item.child.id, item.child.role, buildEffectorDescriptor(session, item.child.id));
          const inst = created && typeof created.step === 'function' ? created : created?.instance;
          if (inst && typeof inst.step === 'function') {
            registerGnc(item.child.id, inst, created?.options ?? created?.opts ?? {});
          }
        } catch (error) {
          events.log.record('anomaly', {
            tick: sim.state.tick,
            severity: 'warning',
            message: `GNC factory failed for ${item.child.id}`,
            data: { kind: 'gnc_error', bodyId: item.child.id, error: error instanceof Error ? error.message : String(error) },
          });
        }
      }
      separationChecks.push({
        ...check,
        tick: sim.state.tick,
        stage: item.stage ?? stageId ?? null,
        partId,
        parentBodyId: item.parent.id,
        childBodyId: item.child.id,
        massKg: item.child.mass,
      });
      events.log.record(eventType, {
        tick: sim.state.tick,
        severity: check.ok ? 'info' : 'error',
        message: `${eventType === 'fairing-split' ? 'fairing split' : 'separation'}: ${partId} (stage ${item.stage ?? stageId ?? '?'})`,
        data: {
          stage: item.stage ?? stageId ?? null,
          partId,
          parentBodyId: item.parent.id,
          childBodyId: item.child.id,
          massKg: item.child.mass,
          impulseNs: item.impulse.impulseNs,
          conservation: {
            mass: check.mass.ok,
            momentum: check.momentum.ok,
            angularMomentum: check.angularMomentum.ok,
          },
        },
      });
      if (!check.ok) {
        events.log.record('anomaly', {
          tick: sim.state.tick,
          severity: 'error',
          message: `separation conservation check failed for ${partId}`,
          data: { kind: 'separation_not_conserved', partId, childBodyId: item.child.id, check },
        });
      }
    }
  }

  function runStageSeparation(target, stageId, extra = {}) {
    if (!target.assembly) fail('no_assembly', `body "${target.id}" has no assembly to separate`);
    const result = separateStage(sim, target, stageId, { ...separationOptions, ...extra });
    recordSeparationResult(result, stageId, 'separation');
    if (target === activeBody) activeBody = result.activeBody;
    return result;
  }

  function runFairingSplit(target, extra = {}) {
    if (!target.assembly) fail('no_assembly', `body "${target.id}" has no assembly to split`);
    const result = separateParts(sim, target, (part) => part.kind === 'fairing', { ...separationOptions, ...extra });
    if (result.detached.length === 0) {
      events.log.record('anomaly', {
        tick: sim.state.tick,
        severity: 'warning',
        message: 'fairing.split: no fairing part is attached to this body',
        data: { kind: 'no_fairing', bodyId: target.id },
      });
      return result;
    }
    recordSeparationResult(result, 'fairing', 'fairing-split');
    if (target === activeBody) activeBody = result.activeBody;
    return result;
  }

  const isCrashed = (id) => Boolean(id && contactTracker?.status(id)?.crashLogged === true);

  /** Interpret one validated bus command against the session. Always returns an ack. */
  function applyCommand(command, { throwOnReject = false } = {}) {
    const source = command.source ?? 'script';
    const bodyId = command.bodyId ?? null;
    const base = { seq: command.seq ?? null, tick: sim.state.tick, type: command.type, source, bodyId };
    const finish = (accepted, reason = null, extra = {}) => {
      const ack = Object.freeze({ ...base, accepted, reason, ...extra });
      if (!accepted) {
        events.log.record('anomaly', {
          tick: sim.state.tick,
          severity: 'warning',
          message: `command "${String(command.type)}" rejected: ${reason}`,
          data: { kind: 'command_rejected', seq: ack.seq, type: command.type, source, bodyId, reason },
        });
        if (throwOnReject) {
          const error = new Error(`command "${String(command.type)}" rejected: ${reason}`);
          error.code = reason;
          throw error;
        }
      }
      return ack;
    };

    if (!IMPLEMENTED_TYPES.includes(command.type)) return finish(false, 'unknown_command');

    // Source gating (A4/A5): manual/script/cheat/guidance boundaries by command namespace.
    if (source === 'guidance') {
      if (command.type === 'attitude.set' || command.type === 'attitude.pitch'
        || command.type === 'fuel.load' || command.type === 'time.scale') {
        return finish(false, 'source_forbidden');
      }
    }
    if (command.type === 'engine.fail' && source !== 'script' && source !== 'cheat') {
      return finish(false, 'source_forbidden');
    }

    /** Resolve an engine control and strictly enforce body ownership when bodyId is present. */
    const engineFor = () => {
      const c = controls.get(command.engineId ?? command.partId);
      if (!c) return { reason: 'unknown_engine' };
      if (command.bodyId !== undefined) {
        const owner = sim.state.bodies.get(command.bodyId);
        if (!owner) return { reason: 'unknown_body' };
        if (!owner.assembly?.nodes.has(c.part.id)) return { reason: 'ownership_mismatch' };
      }
      return { c };
    };
    const targetFor = () => {
      if (command.bodyId === undefined) return { target: activeBody };
      const target = sim.state.bodies.get(command.bodyId);
      if (!target) return { reason: 'unknown_body' };
      return { target };
    };
    const engineCrashCheck = (c) => isCrashed(command.bodyId ?? findOwnerBody(c.part.id)?.id);

    switch (command.type) {
      case 'engine.throttle': {
        const found = engineFor();
        if (found.reason) return finish(false, found.reason);
        const c = found.c;
        if (engineCrashCheck(c)) return finish(false, 'vehicle_crashed');
        const fraction = command.fraction ?? command.throttle;
        c.command.throttle = fraction;
        // A8: throttle is a level command only; it never auto-ignites an off engine.
        const extra = {};
        if ((c.state.phase === 'running' || c.state.phase === 'starting')
          && c.engine.throttleMin !== null && c.engine.throttleMin !== undefined
          && fraction < c.engine.throttleMin) {
          extra.clampedTo = c.engine.throttleMin;
        }
        return finish(true, null, extra);
      }
      case 'engine.ignite': {
        const found = engineFor();
        if (found.reason) return finish(false, found.reason);
        const c = found.c;
        if (engineCrashCheck(c)) return finish(false, 'vehicle_crashed');
        if (c.failed === true) return finish(false, 'engine_failed');
        c.command.run = true;
        c.command.throttle = command.throttle ?? 1;
        return finish(true);
      }
      case 'engine.shutdown': {
        const found = engineFor();
        if (found.reason) return finish(false, found.reason);
        found.c.command.run = false;
        return finish(true);
      }
      case 'engine.fail': {
        const found = engineFor();
        if (found.reason) return finish(false, found.reason);
        const c = found.c;
        c.failed = true;
        c.failMode = command.mode ?? 'cutoff';
        c.command.run = false;
        events.log.record('anomaly', {
          tick: sim.state.tick,
          severity: 'warning',
          message: `engine failure (${c.part.id}): ${c.failMode}`,
          data: {
            kind: 'engine_failure',
            engineId: c.part.id,
            mode: c.failMode,
            bodyId: findOwnerBody(c.part.id)?.id ?? null,
          },
        });
        return finish(true, null, { mode: c.failMode });
      }
      case 'engine.gimbal': {
        const found = engineFor();
        if (found.reason) return finish(false, found.reason);
        const c = found.c;
        if (engineCrashCheck(c)) return finish(false, 'vehicle_crashed');
        if (!c.gimbal) {
          events.log.record('anomaly', {
            tick: sim.state.tick,
            severity: 'debug',
            message: `engine "${c.part.id}" is fixed; gimbal command ignored`,
            data: { engineId: c.part.id },
          });
          return finish(true, null, { ignored: true });
        }
        c.pitchTarget = command.pitch;
        c.yawTarget = command.yaw;
        return finish(true);
      }
      case 'clamp.release': {
        const resolved = targetFor();
        if (resolved.reason) return finish(false, resolved.reason);
        const target = resolved.target;
        if (target.constraint) {
          target.constraint = null;
          events.log.record('clamp-release', { tick: sim.state.tick, message: 'hold-down clamps released', data: { bodyId: target.id } });
        }
        return finish(true);
      }
      case 'fuel.load': {
        const resolved = targetFor();
        if (resolved.reason) return finish(false, resolved.reason);
        const target = resolved.target;
        // A5: guidance can never refuel; manual/script only while pad-clamped; cheat anytime.
        if (source !== 'cheat' && !target.constraint) return finish(false, 'inflight_refuel_forbidden');
        if (feed && typeof feed.loadTank === 'function') feed.loadTank(command.tankId, command.fraction);
        else if (typeof options.onFuelLoad === 'function') options.onFuelLoad(command, target);
        else {
          events.log.record('anomaly', {
            tick: sim.state.tick,
            severity: 'warning',
            message: 'fuel.load ignored: this session has no tank loader',
            data: { tankId: command.tankId },
          });
        }
        return finish(true);
      }
      case 'attitude.pitch': {
        const resolved = targetFor();
        if (resolved.reason) return finish(false, resolved.reason);
        pitchBody(resolved.target, command.pitch);
        return finish(true);
      }
      case 'attitude.set': {
        const resolved = targetFor();
        if (resolved.reason) return finish(false, resolved.reason);
        const target = resolved.target;
        // G11: keep the pad-hold relative attitude consistent with the commanded ECI attitude.
        // applyPadHold writes q = qEnu * qRel, so qRel_new = qRel_old * q_old^-1 * q_new.
        if (target.constraint?.kind === 'padHold') {
          const invBody = quat.conjugate(new Float64Array(4), target.q);
          const rel = new Float64Array(4);
          quat.multiply(rel, target.constraint.qRel, invBody);
          quat.multiply(rel, rel, command.q);
          quat.renormalize(target.constraint.qRel, rel);
        }
        target.q.set(command.q);
        quat.renormalize(target.q, target.q);
        // Open-loop attitude commands hold the commanded profile: without this the integrator
        // would keep the pre-command body rate and immediately rotate away from the target.
        target.w.fill(0);
        return finish(true);
      }
      case 'stage.separate': {
        const resolved = targetFor();
        if (resolved.reason) return finish(false, resolved.reason);
        const target = resolved.target;
        if (isCrashed(target.id)) return finish(false, 'vehicle_crashed');
        if (source === 'guidance' && command.impulseNs !== undefined) {
          return finish(false, 'impulse_override_forbidden');
        }
        const stageId = command.stageId ?? stageOf(target.assembly?.root);
        if (typeof stageId !== 'string' || stageId.length === 0) {
          return finish(false, 'bad_stage');
        }
        let impulseNs = command.impulseNs;
        if (impulseNs === undefined) {
          for (const part of target.assembly?.nodes?.values?.() ?? []) {
            if (part.capabilities?.stage !== stageId) continue;
            const pusher = part.capabilities?.separationPusher?.impulseNs;
            if (typeof pusher === 'number' && Number.isFinite(pusher)) { impulseNs = pusher; break; }
          }
          if (impulseNs === undefined) impulseNs = separationOptions.impulseNs ?? SEPARATION_DEFAULTS.impulseNs;
        }
        // M1-FIX-1: a UI click can enqueue separation while the pad clamps are still active (or
        // after the stage already left). A typed SeparationError is a recoverable operational
        // condition, not a reason to kill the fixed-tick loop: log a warning anomaly and continue.
        // The direct `session.separateStage()` API keeps throwing for S13 unit tests.
        try {
          runStageSeparation(target, stageId, { impulseNs });
          return finish(true);
        } catch (err) {
          if (err?.name !== 'SeparationError') throw err;
          events.log.record('anomaly', {
            tick: sim.state.tick,
            severity: 'warning',
            message: `${command.type} blocked: ${err.message}`,
            data: { kind: 'separation_blocked', command: command.type, code: err.code ?? 'separation_error' },
          });
          return finish(true, null, { blocked: true, blockedReason: err.code ?? 'separation_error' });
        }
      }
      case 'fairing.split': {
        const resolved = targetFor();
        if (resolved.reason) return finish(false, resolved.reason);
        const target = resolved.target;
        if (isCrashed(target.id)) return finish(false, 'vehicle_crashed');
        if (source === 'guidance' && command.impulseNs !== undefined) {
          return finish(false, 'impulse_override_forbidden');
        }
        let impulseNs = command.impulseNs;
        if (impulseNs === undefined) {
          for (const part of target.assembly?.nodes?.values?.() ?? []) {
            if (part.kind !== 'fairing') continue;
            const pusher = part.capabilities?.separationPusher?.impulseNs;
            if (typeof pusher === 'number' && Number.isFinite(pusher)) { impulseNs = pusher; break; }
          }
          if (impulseNs === undefined) impulseNs = separationOptions.impulseNs ?? SEPARATION_DEFAULTS.impulseNs;
        }
        try {
          runFairingSplit(target, { impulseNs });
          return finish(true);
        } catch (err) {
          if (err?.name !== 'SeparationError') throw err;
          events.log.record('anomaly', {
            tick: sim.state.tick,
            severity: 'warning',
            message: `${command.type} blocked: ${err.message}`,
            data: { kind: 'separation_blocked', command: command.type, code: err.code ?? 'separation_error' },
          });
          return finish(true, null, { blocked: true, blockedReason: err.code ?? 'separation_error' });
        }
      }
      case 'legs.deploy': {
        const resolved = targetFor();
        if (resolved.reason) return finish(false, resolved.reason);
        const target = resolved.target;
        if (isCrashed(target.id)) return finish(false, 'vehicle_crashed');
        if (!hardware) return finish(true);
        const ctrl = hardware.getOrCreate(target, { hardwareSpecs: sim.manifest?.hardwareSpecs ?? null });
        ctrl.applyLegDeploy(command.deploy);
        events.log.record('legs-deploy', {
          tick: sim.state.tick,
          message: command.deploy ? 'landing legs deploy commanded' : 'landing legs retract commanded',
          data: { bodyId: target.id, deploy: command.deploy },
        });
        return finish(true);
      }
      case 'fin.deploy': {
        const resolved = targetFor();
        if (resolved.reason) return finish(false, resolved.reason);
        const target = resolved.target;
        if (isCrashed(target.id)) return finish(false, 'vehicle_crashed');
        if (!hardware) return finish(true);
        const ctrl = hardware.getOrCreate(target, { hardwareSpecs: sim.manifest?.hardwareSpecs ?? null });
        ctrl.applyFinDeploy(command.deploy);
        session.finsDeployed = command.deploy;
        events.log.record('fin-deploy', {
          tick: sim.state.tick,
          message: command.deploy ? 'grid fins deploy commanded' : 'grid fins stow commanded',
          data: { bodyId: target.id, deploy: command.deploy },
        });
        return finish(true, null, { deploy: command.deploy });
      }
      case 'fin.deflect': {
        const resolved = targetFor();
        if (resolved.reason) return finish(false, resolved.reason);
        const target = resolved.target;
        if (isCrashed(target.id)) return finish(false, 'vehicle_crashed');
        if (!hardware) return finish(true);
        const ctrl = hardware.getOrCreate(target, { hardwareSpecs: sim.manifest?.hardwareSpecs ?? null });
        let result;
        if (command.deflections !== undefined) result = ctrl.applyFinDeflectBatch(command.deflections);
        else if (command.finId !== undefined && command.angle !== undefined) result = ctrl.applyFinDeflect(command.finId, command.angle);
        else return finish(false, 'unknown_fin', { unknownIds: [] });
        if (!result.ok) return finish(false, 'unknown_fin', { unknownIds: result.unknownIds ?? [] });
        events.log.record('fin-deflect', {
          tick: sim.state.tick,
          severity: 'debug',
          message: 'grid-fin deflection commanded',
          data: { bodyId: target.id, finId: command.finId ?? null, angle: command.angle ?? null, deflections: command.deflections ?? null },
        });
        return finish(true);
      }
      case 'rcs.fire': {
        const resolved = targetFor();
        if (resolved.reason) return finish(false, resolved.reason);
        const target = resolved.target;
        if (isCrashed(target.id)) return finish(false, 'vehicle_crashed');
        if (!hardware) return finish(true);
        const ctrl = hardware.getOrCreate(target, { hardwareSpecs: sim.manifest?.hardwareSpecs ?? null });
        const durationTicks = command.durationTicks ?? null;
        const result = ctrl.applyRcsFire(command.duties, durationTicks);
        if (!result.ok) return finish(false, result.reason ?? 'bad_duties', { unknownIds: result.unknownIds ?? [] });
        events.log.record('rcs-fire', {
          tick: sim.state.tick,
          severity: 'debug',
          message: 'RCS duties commanded',
          data: { bodyId: target.id, duties: command.duties, durationTicks },
        });
        return finish(true, null, { durationTicks });
      }
      case 'rcs.pulse': {
        const resolved = targetFor();
        if (resolved.reason) return finish(false, resolved.reason);
        const target = resolved.target;
        if (isCrashed(target.id)) return finish(false, 'vehicle_crashed');
        if (!hardware) return finish(false, 'no_rcs_layout', { unknownIds: [] });
        const ctrl = hardware.getOrCreate(target, { hardwareSpecs: sim.manifest?.hardwareSpecs ?? null });
        const result = ctrl.applyRcsPulse(command.duties, command.durationTicks);
        if (!result.ok) return finish(false, result.reason ?? 'bad_duties', { unknownIds: result.unknownIds ?? [] });
        events.log.record('rcs-pulse', {
          tick: sim.state.tick,
          severity: 'debug',
          message: 'RCS pulse commanded',
          data: { bodyId: target.id, duties: command.duties, durationTicks: command.durationTicks },
        });
        return finish(true, null, { durationTicks: command.durationTicks });
      }
      case 'chute.deploy': {
        const resolved = targetFor();
        if (resolved.reason) return finish(false, resolved.reason);
        if (!parachute || resolved.target.role !== 'fairing') return finish(false, 'no_parachute');
        parachute.command(resolved.target.id);
        return finish(true);
      }
      case 'time.scale':
        // The fixed-tick core has no wall clock; the scale is recorded for UI/playback consumers.
        session.timeScale = command.scale;
        return finish(true, null, { scale: command.scale });
      default:
        return finish(false, 'unknown_command');
    }
  }

  /* ───────────────────────────────────────────── GNC boundary (ZADS-5E B7) */

  function registerGnc(targetBodyId, instance, opts = {}) {
    if (typeof targetBodyId !== 'string' || !sim.state.bodies.has(targetBodyId)) {
      fail('unknown_body', `registerGnc: body "${String(targetBodyId)}" is not in the simulation`);
    }
    if (!instance || typeof instance.step !== 'function') {
      fail('bad_gnc', 'registerGnc: instance must implement step(observation)');
    }
    const periodTicks = Number.isSafeInteger(opts.periodTicks) && opts.periodTicks > 0 ? opts.periodTicks : 1;
    const phaseTicks = Number.isSafeInteger(opts.phaseTicks) && opts.phaseTicks >= 0 ? opts.phaseTicks : 0;
    const entry = {
      instance,
      periodTicks,
      phaseTicks,
      targetSiteId: typeof opts.targetSiteId === 'string' ? opts.targetSiteId : null,
      config: isObject(opts.config) ? { ...opts.config } : {},
      sensorModel: typeof opts.sensorModel === 'function' ? opts.sensorModel : null,
      failed: false,
      lastError: null,
      accDv: new Float64Array(3),
      accDtheta: new Float64Array(3),
      accTicks: 0,
      pendingObs: null,
      ackBuffer: [],
    };
    gncRegistry.set(targetBodyId, entry);
    try {
      entry.instance.init?.(buildEffectorDescriptor(session, targetBodyId), entry.config);
    } catch (error) {
      entry.failed = true;
      entry.lastError = error instanceof Error ? error.message : String(error);
      events.log.record('anomaly', {
        tick: sim.state.tick,
        severity: 'warning',
        message: `GNC init failed for ${targetBodyId}`,
        data: { kind: 'gnc_error', bodyId: targetBodyId, error: entry.lastError },
      });
    }
    return entry;
  }

  function unregisterGnc(targetBodyId) {
    return gncRegistry.delete(targetBodyId);
  }

  function gncDue(entry) {
    const tick = sim.state.tick;
    if (tick < entry.phaseTicks) return false;
    return (tick - entry.phaseTicks) % entry.periodTicks === 0;
  }

  function sortedGncIds() {
    return [...gncRegistry.keys()].sort();
  }

  const hookSense = () => {
    if (gncRegistry.size === 0) return;
    const ids = sortedGncIds();
    for (const bodyId of ids) {
      const entry = gncRegistry.get(bodyId);
      if (entry.failed) continue;
      const imu = sim.lastImu?.get(bodyId);
      if (imu && imu.valid) {
        for (let i = 0; i < 3; i += 1) {
          entry.accDv[i] += imu.dvBody[i];
          entry.accDtheta[i] += imu.dthetaBody[i];
        }
        entry.accTicks += 1;
      }
    }
    for (const bodyId of ids) {
      const entry = gncRegistry.get(bodyId);
      if (entry.failed || !gncDue(entry)) continue;
      try {
        entry.pendingObs = buildObservation(session, bodyId, {
          accDv: entry.accDv,
          accDtheta: entry.accDtheta,
          accTicks: entry.accTicks,
          targetSiteId: entry.targetSiteId,
          groundState: sim.state.groundState ?? null,
          sites: sitesRegistry,
          sensorModel: entry.sensorModel,
          commandAcks: Object.freeze(entry.ackBuffer.slice()),
        });
      } catch (error) {
        entry.pendingObs = null;
        events.log.record('anomaly', {
          tick: sim.state.tick,
          severity: 'warning',
          message: `GNC observation failed for ${bodyId}`,
          data: { kind: 'gnc_error', bodyId, error: error instanceof Error ? error.message : String(error) },
        });
      }
    }
  };

  const hookGuidance = () => {
    if (gncRegistry.size === 0 && pendingGuidanceAcks.length === 0) return;
    const ids = sortedGncIds();
    for (const bodyId of ids) {
      const entry = gncRegistry.get(bodyId);
      if (entry.failed) continue;
      const obs = entry.pendingObs;
      entry.pendingObs = null;
      if (!obs) continue;
      let commands = [];
      try {
        const result = entry.instance.step(obs);
        if (Array.isArray(result)) commands = result;
      } catch (error) {
        entry.ackBuffer.length = 0;
        entry.failed = true;
        entry.lastError = error instanceof Error ? error.message : String(error);
        events.log.record('anomaly', {
          tick: sim.state.tick,
          severity: 'error',
          message: `GNC guidance error for ${bodyId}`,
          data: { kind: 'gnc_error', bodyId, error: entry.lastError },
        });
        hardware?.get(bodyId)?.clearRcsPendingDuties();
        entry.accDv.fill(0);
        entry.accDtheta.fill(0);
        entry.accTicks = 0;
        continue;
      }
      entry.ackBuffer.length = 0;
      for (const raw of commands) {
        if (!isObject(raw)) {
          events.log.record('anomaly', {
            tick: sim.state.tick,
            severity: 'warning',
            message: `GNC command from ${bodyId} is malformed`,
            data: { kind: 'gnc_error', bodyId, reason: 'bad_guidance_command' },
          });
          continue;
        }
        if (raw.bodyId !== undefined && raw.bodyId !== bodyId) {
          const targetId = raw.bodyId;
          const ack = Object.freeze({
            seq: null,
            tick: sim.state.tick,
            type: raw.type ?? null,
            source: 'guidance',
            bodyId,
            targetBodyId: targetId,
            accepted: false,
            reason: 'cross_body_guidance_forbidden',
          });
          pendingGuidanceAcks.push(ack);
          events.log.record('anomaly', {
            tick: sim.state.tick,
            severity: 'warning',
            message: `GNC on ${bodyId} attempted a cross-body command targeting ${String(targetId)}`,
            data: { kind: 'cross_body_guidance_forbidden', bodyId: targetId, sourceBodyId: bodyId, type: raw.type ?? null, reason: 'cross_body_guidance_forbidden' },
          });
          continue;
        }
        try {
          bus.enqueue({ ...raw, bodyId, source: 'guidance', tick: sim.state.tick });
        } catch (error) {
          const reason = error?.code ?? 'bad_command';
          pendingGuidanceAcks.push(Object.freeze({
            seq: null,
            tick: sim.state.tick,
            type: raw.type ?? null,
            source: 'guidance',
            bodyId,
            accepted: false,
            reason,
          }));
          events.log.record('anomaly', {
            tick: sim.state.tick,
            severity: 'warning',
            message: `GNC command from ${bodyId} rejected on enqueue`,
            data: { kind: 'gnc_error', bodyId, reason, error: error instanceof Error ? error.message : String(error) },
          });
        }
      }
      entry.accDv.fill(0);
      entry.accDtheta.fill(0);
      entry.accTicks = 0;
    }
  };

  /* ───────────────────────────────────────────── hooks */

  const hookCommands = () => {
    const due = bus.drain(sim.state.tick);
    const acks = pendingGuidanceAcks;
    pendingGuidanceAcks = [];
    for (const command of due) {
      let ack;
      try {
        ack = applyCommand(command);
      } catch (error) {
        const reason = typeof error?.code === 'string' ? error.code : 'command_error';
        events.log.record('anomaly', {
          tick: sim.state.tick,
          severity: 'warning',
          message: `command "${String(command.type)}" rejected: ${reason}`,
          data: {
            kind: 'command_rejected',
            seq: command.seq ?? null,
            type: command.type,
            source: command.source ?? 'script',
            bodyId: command.bodyId ?? null,
            reason,
          },
        });
        ack = Object.freeze({
          seq: command.seq ?? null,
          tick: sim.state.tick,
          type: command.type,
          source: command.source ?? 'script',
          bodyId: command.bodyId ?? null,
          accepted: false,
          reason,
        });
      }
      acks.push(ack);
    }
    for (const ack of acks) {
      if (ack.bodyId && gncRegistry.has(ack.bodyId)) gncRegistry.get(ack.bodyId).ackBuffer.push(ack);
    }
    lastCommandAcks = Object.freeze(acks);
  };

  const hookActuators = () => {
    // G13: one ambient pressure per BODY per tick, resolved from the body that owns the engine part.
    const pressureByBody = new Map();
    for (const c of controls.values()) {
      const ambientPressurePa = pressureForPart(c.part.id, pressureByBody);
      if (c.state.phase === 'off' && c.command.run) {
        // Ignition is a state transition; stepEngine records the event.
        const result = stepEngine(c.engine, c.state, c.command, DT, ambientPressurePa);
        c.state = result.state;
        for (const ev of result.events) {
          if (ev.type === 'ignition') recordEngine('ignition', c, 'engine ignition', { ignitionsUsed: ev.ignitionsUsed });
          else if (ev.type === 'ignition_refused') {
            c.command.run = false; // A10: a refused ignition must not retry every tick
            recordEngine('anomaly', c, `ignition refused: ${ev.reason}`, ev, 'warning');
          } else if (ev.type === 'startup_complete') recordEngine('startup_complete', c, 'engine startup complete', { phase: 'running' }, 'debug');
          else if (ev.type === 'start_aborted') recordEngine('start_aborted', c, 'engine startup aborted', ev, 'warning');
        }
        continue;
      }
      if (c.state.phase === 'off') continue;
      const result = stepEngine(c.engine, c.state, c.command, DT, ambientPressurePa);
      c.state = result.state;
      for (const ev of result.events) {
        if (ev.type === 'shutdown_commanded') recordEngine('shutdown', c, 'engine shutdown', { ignitionsUsed: ev.ignitionsUsed ?? c.state.ignitionsUsed });
        else if (ev.type === 'shutdown_complete') recordEngine('shutdown', c, 'engine shutdown complete', { phase: 'off' }, 'debug');
        else if (ev.type === 'ignition_refused') {
          c.command.run = false;
          recordEngine('anomaly', c, `ignition refused: ${ev.reason}`, ev, 'warning');
        } else if (ev.type === 'startup_complete') recordEngine('startup_complete', c, 'engine startup complete', { phase: 'running' }, 'debug');
        else if (ev.type === 'start_aborted') recordEngine('start_aborted', c, 'engine startup aborted', ev, 'warning');
      }
    }

    // G10: MECO is a stage fact, not an engine fact. Once every engine on a stage that has lit
    // is commanded off and none is still starting/running, the stage's main engines are cut off.
    // G13: the latch is released when a stage re-ignites (boostback / entry / landing burns, or a
    // second upper-stage burn), so every burn of a multi-burn stage records its own cutoff.
    for (const [stage, list] of stageGroups) {
      const burning = list.some((c) => c.state.phase === 'starting' || c.state.phase === 'running');
      const commandedOn = list.some((c) => c.command.run === true);
      if (mecoLogged.has(stage)) {
        if (burning || commandedOn) mecoLogged.delete(stage);
        continue;
      }
      if (!list.some((c) => c.state.ignitionsUsed > 0)) continue;
      const commandedOff = list.every((c) => c.command.run === false);
      if (!burning && commandedOff) {
        mecoLogged.add(stage);
        const cutoffs = (mecoCounts.get(stage) ?? 0) + 1;
        mecoCounts.set(stage, cutoffs);
        const stageOwner = list.length > 0 ? findOwnerBody(list[0].part.id)?.id ?? null : null;
        events.log.record('meco', {
          tick: sim.state.tick,
          message: cutoffs > 1 ? `main engine cutoff #${cutoffs} (${stage})` : `main engine cutoff (${stage})`,
          data: { bodyId: stageOwner, stage, cutoffs, engines: list.map((c) => c.part.id) },
        });
      }
    }

    for (const c of controls.values()) {
      if (!c.gimbal) continue;
      const maxAngle = c.engine.gimbalMaxAngleRad;
      if (!(maxAngle > 0)) continue;
      const [pitch, yaw] = limitToEnvelope(c.engine.gimbalEnvelope, maxAngle, c.pitchTarget, c.yawTarget);
      c.pitch.command(pitch);
      c.yaw.command(yaw);
      c.pitch.step(DT);
      c.yaw.step(DT);
    }

    // S14: step the hardware actuators (legs, grid fins) every tick.
    if (hardware) hardware.stepAll(sim);
    if (parachute) stepParachutes();
  };

  function stepParachutes() {
    for (const body of sim.state.bodies.values()) {
      if (body.role !== 'fairing' || body.constraint) continue;
      const now = measureBody(sim, body, chuteScratch);
      const surface = querySurface(sitesRegistry, chuteScratch.lla[0], chuteScratch.lla[1]);
      const aglM = now.altitudeM - surface.altitudeM;
      const released = parachute.step(body.id, {
        aglM,
        verticalSpeedMps: now.verticalSpeedMps,
        mach: now.densityKgM3 > 0 ? Math.sqrt((2 * now.dynamicPressurePa) / now.densityKgM3) / chuteScratch.atm.a : 0,
        dynamicPressurePa: now.dynamicPressurePa,
        grounded: aglM <= 0 || (lastContact.get(body.id)?.contacts?.length ?? 0) > 0,
      });
      if (released) {
        events.log.record('parachute-deploy', {
          tick: sim.state.tick,
          message: 'fairing parachute deployed',
          data: { bodyId: body.id, aglM, dynamicPressurePa: now.dynamicPressurePa },
        });
      }
    }
  }

  const hookFeed = () => {
    if (!feed) return;
    sim.engineDelivery.clear();
    const states = {};
    for (const [id, c] of controls) {
      if (feedEngineIds === null || feedEngineIds.has(id)) states[id] = c.state;
    }
    const result = feed.tick(DT, states);
    for (const allocation of result.allocations) sim.engineDelivery.set(allocation.engineId, allocation.deliveredFraction);
    for (const request of result.shutdownRequests) {
      const c = controls.get(request.engineId);
      if (!c) continue;
      c.command.run = false; // latch: the engine must never demand fuel again in this session
      events.log.record('anomaly', {
        tick: sim.state.tick,
        severity: 'warning',
        message: `propellant starvation: engine "${request.engineId}" shut down`,
        data: { kind: 'propellant_starvation', engineId: request.engineId, reason: request.reason, limiting: request.limiting },
      });
    }
  };

  const hookEvents = () => {
    events.update(sim);
    if (!hardware || !contactTracker) return;
    // S14: edge-triggered contact outcomes from the last tick's contact wrenches.
    for (const body of sim.state.bodies.values()) {
      const summary = lastContact.get(body.id);
      if (!summary) continue;
      const legDeployFraction = hardware.get(body.id)?.legDeployFraction(body) ?? 0;
      // G15: contactTracker uses Earth-relative motion from contactWrench(), not inertial ECI speed.
      for (const event of contactTracker.update({ ...body, tick: sim.state.tick }, { ...summary, legDeployFraction }, summary.motion ?? {})) {
        events.log.record(event.type, {
          tick: sim.state.tick,
          severity: event.type === 'crash' ? 'error' : 'info',
          message: event.type === 'crash' ? `crash: ${event.reason}` : event.type,
          data: { bodyId: body.id, ...(event.data ?? {}) },
        });
        if (event.type === 'crash') {
          if (body.assembly) {
            for (const c of controls.values()) {
              if (body.assembly.nodes.has(c.part.id)) {
                c.failed = true;
                c.failMode = 'crash';
                c.command.run = false;
              }
            }
          }
          hardware.get(body.id)?.clearRcsPendingDuties();
        }
      }
    }
  };
  const hookRecorder = () => recorder.sample(sim);

  appendHook(sim, 'sense', hookSense);
  appendHook(sim, 'guidance', hookGuidance);
  appendHook(sim, 'commands', hookCommands);
  appendHook(sim, 'actuators', hookActuators);
  appendHook(sim, 'feed', hookFeed);
  appendHook(sim, 'events', hookEvents);
  appendHook(sim, 'recorder', hookRecorder);

  // S14: wire the RCS model into the core's force assembly always (hardware may be present without sites).
  // Wire the contact model only when a sites registry or explicit contact options are supplied,
  // so S12/S13 runs at altitude don't pay the contact cost on every tick (G17).
  if (hardware) {
    sim.config.rcs = (context) => {
      const ctrl = hardware.get(context.body.id);
      if (!ctrl) return null;
      const duties = ctrl.getRcsPendingDuties();
      if (!duties || Object.keys(duties).length === 0) return { forceBody: new Float64Array(3), torqueBody: new Float64Array(3) };
      return ctrl.computeRcsWrench(context.body, duties, context.ambientPressurePa);
    };
  }
  if (slosh) sim.config.slosh = (context) => slosh.wrench(context);
  if (parachute) sim.config.chute = (context) => parachute.wrench(context);
  // G17: only install the contact model when sites or explicit contact options are supplied.
  if (hardware && (sitesRegistry !== null || isObject(options.contact))) {
    sim.config.contact = (context) => {
      const body = context.body;
      const ctrl = hardware.get(body.id);
      const legDeployFraction = ctrl ? ctrl.legDeployFraction(body) : 0;
      const legParams = ctrl?.legActuators?.values().next().value?.params;
      const crashed = contactTracker?.status(body.id)?.crashLogged === true;
      const contactOptions = {
        ...(isObject(options.contact) ? options.contact : {}),
        legDeployFraction,
        ...(legParams ? { legParams } : {}),
        crashed,
      };
      const summary = contactOptions.solver === 'pgs'
        ? solveContactPgs(sim, body, sitesRegistry, contactOptions)
        : contactWrench(sim, body, sitesRegistry, contactOptions);
      lastContact.set(body.id, summary);
      return { forceBody: summary.forceBody, torqueBody: summary.torqueBody };
    };
  }
  if (autoChannels && typeof addBodyChannels === 'function') addBodyChannels(recorder, bodyId);

  function exportGncState() {
    const out = {};
    for (const bodyId of sortedGncIds()) {
      const entry = gncRegistry.get(bodyId);
      let state = null;
      try {
        const exported = entry.instance.exportState?.();
        state = exported === undefined ? null : exported;
      } catch {
        state = null;
      }
      out[bodyId] = {
        id: typeof entry.instance.id === 'string' ? entry.instance.id : null,
        state: state === null ? null : JSON.parse(JSON.stringify(state)),
        periodTicks: entry.periodTicks,
        phaseTicks: entry.phaseTicks,
        targetSiteId: entry.targetSiteId,
        failed: entry.failed,
        lastError: entry.lastError,
        accDv: Array.from(entry.accDv),
        accDtheta: Array.from(entry.accDtheta),
        accTicks: entry.accTicks,
        ackBuffer: entry.ackBuffer.map((ack) => ({ ...ack })),
      };
      if (entry.sensorModel?.exportState) out[bodyId].sensor = entry.sensorModel.exportState();
    }
    return out;
  }

  /**
   * S15: export every piece of session state that is not in `sim.state` but affects the next tick.
   * Engine state machines, gimbal actuators, feed delivery, stage MECO latches, hardware,
   * contact-tracker latches, event log/latches, the recorder grid and the command bus are all
   * required for a bit-identical quickload.
   */
  function exportSessionState() {
    const controlState = {};
    for (const [partId, c] of controls) {
      controlState[partId] = {
        state: { ...c.state },
        command: { ...c.command },
        failed: c.failed === true,
        failMode: c.failMode ?? null,
        pitchTarget: c.pitchTarget,
        yawTarget: c.yawTarget,
        pitch: c.pitch ? c.pitch.snapshot() : null,
        yaw: c.yaw ? c.yaw.snapshot() : null,
      };
    }
    return {
      activeBodyId: activeBody.id,
      timeScale: session.timeScale,
      finsDeployed: session.finsDeployed === true,
      engineDelivery: [...sim.engineDelivery.entries()],
      controls: controlState,
      mecoLogged: [...mecoLogged],
      mecoCounts: [...mecoCounts.entries()],
      hardware: hardware ? hardware.exportState() : null,
      contactTracker: contactTracker ? contactTracker.exportState() : null,
      contactSolver: sim.contactSolverState ? sim.contactSolverState.exportState() : null,
      slosh: slosh ? slosh.exportState() : null,
      parachute: parachute ? parachute.exportState() : null,
      gnc: exportGncState(),
      events: events.exportState(),
      recorder: recorder.exportState(),
      bus: bus.exportState(),
      lastCommandAcks: lastCommandAcks.map((ack) => ({ ...ack })),
      lastImu: sim.lastImu instanceof Map
        ? Object.fromEntries([...sim.lastImu.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([id, imu]) => [id, {
          dvBody: Array.from(imu.dvBody),
          dthetaBody: Array.from(imu.dthetaBody),
          specificForceBody: Array.from(imu.specificForceBody),
          gyroBody: Array.from(imu.gyroBody),
          valid: imu.valid === true,
        }]))
        : null,
      };
      }

  /** S15: restore a payload produced by exportSessionState(). */
  function importSessionState(snap) {
    if (!isObject(snap)) fail('bad_snapshot', 'session.importState: snapshot must be an object');
    if (snap.activeBodyId !== undefined) {
      const restored = sim.state.bodies.get(snap.activeBodyId);
      if (!restored) fail('bad_snapshot', `session.importState: active body "${snap.activeBodyId}" is not in the simulation`);
      activeBody = restored;
    }
    if (Number.isFinite(snap.timeScale)) session.timeScale = snap.timeScale;
    if (typeof snap.finsDeployed === 'boolean') session.finsDeployed = snap.finsDeployed;

    sim.engineDelivery.clear();
    for (const [id, value] of snap.engineDelivery ?? []) sim.engineDelivery.set(id, value);

    for (const [partId, entry] of Object.entries(snap.controls ?? {})) {
      const c = controls.get(partId);
      if (!c) continue;
      if (isObject(entry.state)) c.state = { ...entry.state };
      if (isObject(entry.command)) c.command = { ...entry.command };
      c.failed = entry.failed === true;
      c.failMode = typeof entry.failMode === 'string' ? entry.failMode : null;
      if (Number.isFinite(entry.pitchTarget)) c.pitchTarget = entry.pitchTarget;
      if (Number.isFinite(entry.yawTarget)) c.yawTarget = entry.yawTarget;
      if (c.pitch && entry.pitch) c.pitch.restore(entry.pitch);
      if (c.yaw && entry.yaw) c.yaw.restore(entry.yaw);
    }

    mecoLogged.clear();
    for (const stage of snap.mecoLogged ?? []) mecoLogged.add(stage);
    mecoCounts.clear();
    for (const [stage, count] of snap.mecoCounts ?? []) mecoCounts.set(stage, count);

    if (hardware && snap.hardware) hardware.importState(snap.hardware, sim, { hardwareSpecs: sim.manifest?.hardwareSpecs ?? null });
    if (contactTracker && snap.contactTracker) contactTracker.importState(snap.contactTracker);
    if (Object.prototype.hasOwnProperty.call(snap, 'contactSolver')) {
      if (snap.contactSolver) {
        if (!sim.contactSolverState) sim.contactSolverState = createContactSolverState();
        sim.contactSolverState.importState(snap.contactSolver);
      } else {
        sim.contactSolverState = null;
      }
    }
    // A snapshot without these keys predates them: start from rest rather than keep later state.
    slosh?.importState(snap.slosh ?? null);
    parachute?.importState(snap.parachute ?? null);
    if (snap.events) events.importState(snap.events);
    if (snap.recorder) recorder.importState(snap.recorder);
    if (snap.bus) bus.importState(snap.bus);
    if (isObject(snap.gnc)) {
      for (const existingId of [...gncRegistry.keys()]) {
        if (!Object.prototype.hasOwnProperty.call(snap.gnc, existingId)) gncRegistry.delete(existingId);
      }
      for (const [targetId, gncSnap] of Object.entries(snap.gnc)) {
        if (!isObject(gncSnap)) continue;
        let entry = gncRegistry.get(targetId);
        if (!entry && typeof gncFactory === 'function' && sim.state.bodies.has(targetId)) {
          try {
            const target = sim.state.bodies.get(targetId);
            const created = gncFactory(targetId, target.role ?? 'booster', buildEffectorDescriptor(session, targetId));
            const inst = created && typeof created.step === 'function' ? created : created?.instance;
            if (inst) entry = registerGnc(targetId, inst, created?.options ?? created?.opts ?? {});
          } catch {
            entry = undefined;
          }
        }
        if (!entry) continue;
        if (Number.isSafeInteger(gncSnap.periodTicks) && gncSnap.periodTicks > 0) entry.periodTicks = gncSnap.periodTicks;
        if (Number.isSafeInteger(gncSnap.phaseTicks) && gncSnap.phaseTicks >= 0) entry.phaseTicks = gncSnap.phaseTicks;
        if (typeof gncSnap.targetSiteId === 'string') entry.targetSiteId = gncSnap.targetSiteId;
        entry.failed = gncSnap.failed === true;
        entry.lastError = typeof gncSnap.lastError === 'string' ? gncSnap.lastError : null;
        if (Array.isArray(gncSnap.accDv) && gncSnap.accDv.length === 3) entry.accDv.set(gncSnap.accDv);
        if (Array.isArray(gncSnap.accDtheta) && gncSnap.accDtheta.length === 3) entry.accDtheta.set(gncSnap.accDtheta);
        if (Number.isSafeInteger(gncSnap.accTicks) && gncSnap.accTicks >= 0) entry.accTicks = gncSnap.accTicks;
        entry.ackBuffer = Array.isArray(gncSnap.ackBuffer)
          ? gncSnap.ackBuffer.filter(isObject).map((ack) => Object.freeze({ ...ack }))
          : [];
        entry.sensorModel?.importState?.(gncSnap.sensor);
        if (gncSnap.state !== null && gncSnap.state !== undefined) {
          try { entry.instance.importState?.(gncSnap.state); } catch {
            // A GNC instance that cannot accept the saved state remains isolated.
          }
        }
      }
    }
    lastCommandAcks = Array.isArray(snap.lastCommandAcks)
      ? Object.freeze(snap.lastCommandAcks.map((ack) => Object.freeze({ ...ack })))
      : Object.freeze([]);
    if (isObject(snap.lastImu) && sim.lastImu instanceof Map) {
      for (const existingId of [...sim.lastImu.keys()]) {
        if (!Object.prototype.hasOwnProperty.call(snap.lastImu, existingId)) sim.lastImu.delete(existingId);
      }
      for (const [id, saved] of Object.entries(snap.lastImu)) {
        if (!isObject(saved)) continue;
        let imu = sim.lastImu.get(id);
        if (!imu) {
          imu = {
            dvBody: new Float64Array(3),
            dthetaBody: new Float64Array(3),
            specificForceBody: new Float64Array(3),
            gyroBody: new Float64Array(3),
            valid: false,
          };
          sim.lastImu.set(id, imu);
        }
        if (Array.isArray(saved.dvBody) && saved.dvBody.length === 3) imu.dvBody.set(saved.dvBody);
        if (Array.isArray(saved.dthetaBody) && saved.dthetaBody.length === 3) imu.dthetaBody.set(saved.dthetaBody);
        if (Array.isArray(saved.specificForceBody) && saved.specificForceBody.length === 3) imu.specificForceBody.set(saved.specificForceBody);
        if (Array.isArray(saved.gyroBody) && saved.gyroBody.length === 3) imu.gyroBody.set(saved.gyroBody);
        imu.valid = saved.valid === true;
      }
    }
    lastContact.clear();
    return session;
  }

  const session = {
    sim,
    body,
    bodyId,
    sites: sitesRegistry,
    bus,
    feed,
    events,
    recorder,
    controls,
    separationChecks,
    timeScale: 1,
    finsDeployed: false,
    applyCommand,
    /** ZADS-5D (D1): full-state digest including controls, hardware, feed, bus and manifest. */
    fullStateHash(manifest = null) { return hashFullState(session, manifest); },
    /** ZADS-5D: the most recent bus-drain acks (frozen array; reset on every drain). */
    get lastCommandAcks() { return lastCommandAcks; },
    /** ZADS-5D: acks from the most recent drain, optionally filtered by bodyId. */
    commandAcks(bodyId = null) {
      if (bodyId === null || bodyId === undefined) return lastCommandAcks;
      return Object.freeze(lastCommandAcks.filter((ack) => ack.bodyId === bodyId));
    },
    /** ZADS-5D: owning body for a part id, or null when no body holds it. */
    ownerBodyOfPart(partId) { return findOwnerBody(partId); },
    /** ZADS-5E (B3): body detachment records used by cross-staging snapshot restore. */
    detachedAttachments,
    /** ZADS-5E (B3): classify and provision a restored child body (role, hardware, RCS). */
    classifyBody(targetBody, opts = {}) { return classifyBodyRole(targetBody, opts); },
    provisionBody(targetBody) {
      if (targetBody && targetBody.assembly) targetBody.role = classifyBodyRole(targetBody, { initial: false });
      if (hardware) provisionBodyHardware(targetBody);
      return targetBody;
    },
    /** ZADS-5E (B3): remove per-body session artifacts after a body is reattached. */
    removeBodyArtifacts(targetId) {
      hardware?.remove(targetId);
      slosh?.remove(targetId);
      parachute?.remove(targetId);
      gncRegistry.delete(targetId);
      lastContact.delete(targetId);
      sim.lastImu?.delete(targetId);
    },
    /** ZADS-5E (B7): multi-body GNC registry API. */
    registerGnc,
    unregisterGnc,
    setGncFactory(fn) {
      if (fn !== null && typeof fn !== 'function') fail('bad_gnc_factory', 'setGncFactory: factory must be a function or null');
      gncFactory = fn;
    },
    observe(targetBodyId, opts = {}) {
      return buildObservation(session, targetBodyId, {
        groundState: sim.state.groundState ?? null,
        sites: sitesRegistry,
        ...opts,
      });
    },
    effectorDescriptor(entityId) { return buildEffectorDescriptor(session, entityId); },
    gncStatus(targetBodyId) {
      const entry = gncRegistry.get(targetBodyId);
      if (!entry) return { registered: false, failed: false, lastError: null, periodTicks: null, phaseTicks: null };
      return {
        registered: true,
        failed: entry.failed,
        lastError: entry.lastError,
        periodTicks: entry.periodTicks,
        phaseTicks: entry.phaseTicks,
      };
    },
    get gncRegistry() { return gncRegistry; },
    get mecoLogged() { return mecoLogged; },
    get mecoCounts() { return mecoCounts; },
    get contactTracker() { return contactTracker; },
    /** The body the script/UI currently commands (changes after a lower-stage separation). */
    get activeBody() { return activeBody; },
    get activeBodyId() { return activeBody.id; },
    /** Advance the engine state machine without running the core (useful for scenario setup). */
    stepActuators: hookActuators,
    /** Engine state by part id (a copy, so callers cannot mutate the running state). */
    engineState(partId) {
      const c = controls.get(partId);
      return c ? { ...c.state } : null;
    },
    /**
     * Ambient pressure [Pa] at the body that currently owns `partId` (G13). Public counterpart of
     * the value the actuators hook feeds to stepEngine, for telemetry, UI and tests.
     */
    ambientPressureFor(partId) {
      return pressureForPart(partId, new Map());
    },
    /** Gimbal positions by part id, or null when the engine is fixed. */
    gimbal(partId) {
      const c = controls.get(partId);
      if (!c || !c.gimbal) return null;
      return { pitch: c.pitch.state.position, yaw: c.yaw.state.position };
    },
    /** Queue a command on the bus (the same path scripts and the UI use). */
    send(command) { return bus.enqueue(command); },
    /** Release every hold-down clamp on the active body now. */
    releaseClamps() {
      if (activeBody.constraint) {
        activeBody.constraint = null;
        events.log.record('clamp-release', { tick: sim.state.tick, message: 'hold-down clamps released', data: { bodyId: activeBody.id } });
      }
    },
    /**
     * Detach `stageId` programmatically (outside the command bus, e.g. a tool or test).
     * Scripted runs should send `stage.separate` on the bus so the log replays exactly.
     */
    separateStage(stageId, extra = {}) { return runStageSeparation(activeBody, stageId, extra); },
    /** Detach the fairing halves of the active body programmatically (see separateStage). */
    splitFairing(extra = {}) { return runFairingSplit(activeBody, extra); },
    /** Slosh summary of one body from the last force pass, or null (disabled / no liquid). */
    sloshSummary(targetId = activeBody.id) { return slosh?.summary(targetId) ?? null; },
    /** Fairing parachute state of one body, or null. */
    chuteState(targetId) { return parachute?.state(targetId) ?? null; },
    /** S14 hardware controller registry (null when hardware is disabled). */
    hardware,
    /** S14 per-body contact summary from the last tick (contactWrench result), or undefined. */
    contactSummary(bodyId) { return lastContact.get(bodyId); },
    /** S14 contact tracker status for one body. */
    contactStatus(bodyId) { return contactTracker ? contactTracker.status(bodyId) : null; },
    /** Attach an RCS layout to a body (S14). */
    attachRcs(bodyId, layoutId, stationZ, overrides = {}, tankOptions = null) {
      const target = hardware?.get(bodyId);
      if (!target) fail('unknown_body', `attachRcs: no hardware controller for body "${String(bodyId)}"`);
      target.attachRcs(layoutId, stationZ, overrides, tankOptions);
    },
    /** S14: expose per-body grid-fin deflections keyed by "partId/surfaceId" for aero binding. */
    finDeflections(context) {
      const body = context?.body ?? this.body;
      const ctrl = hardware?.get(body.id);
      if (!ctrl) return {};
      const all = ctrl.finDeflections(body.assembly);
      const out = {};
      for (const key of Object.keys(all)) {
        const partId = key.split('/')[0];
        if (body.assembly?.nodes.has(partId)) out[key] = all[key];
      }
      return out;
    },
    /** S14: build an aero binding whose "deflections" callback reads live fin actuator state. */
    createAeroBinding(options = {}) {
      const defaultTierB = options.tierB === false ? undefined : (options.tierB ?? createF9BoosterTierBAero());
      const stowedDragFactor = sim.manifest?.hardwareSpecs?.GRID_FIN_SPEC?.stowedDragFactor ?? GRID_FIN_SPEC.stowedDragFactor;
      return createAeroBinding({
        ...options,
        tierB: defaultTierB,
        finsDeployed: options.finsDeployed ?? ((ctx) => hardware?.get(ctx?.body?.id)?.finDeployFraction() ?? 0),
        legsDeployed: options.legsDeployed ?? ((ctx) => hardware?.get(ctx?.body?.id)?.legDeployFraction(ctx.body) ?? 0),
        srpThrustN: options.srpThrustN ?? ((ctx) => (Number.isFinite(ctx?.thrustN) ? ctx.thrustN : 0)),
        aeroScale: options.aeroScale ?? sim.manifest?.dispersions?.aeroScale ?? 1,
        deflections: (ctx) => this.finDeflections(ctx),
        surfaceScales: (context) => {
          const body = context?.body;
          const ctrl = body && hardware ? hardware.get(body.id) : null;
          if (!ctrl || !body.assembly) return undefined;
          const scales = {};
          let any = false;
          if (ctrl.finActuators?.size) {
            const deploy = ctrl.finDeployFraction();
            const scale = stowedDragFactor + (1 - stowedDragFactor) * deploy;
            for (const key of ctrl.finActuators.keys()) {
              const partId = key.split('/')[0];
              if (!body.assembly.nodes.has(partId)) continue;
              scales[key] = scale;
              any = true;
            }
          }
          let legScale = null;
          for (const part of body.assembly.nodes.values()) {
            const cap = part.capabilities?.aeroSurface;
            if (!cap) continue;
            const list = Array.isArray(cap) ? cap : [cap];
            for (const surface of list) {
              if (part.kind === 'legs' || surface.kind === 'leg') {
                if (legScale === null) {
                  const f = ctrl.legDeployFraction(body);
                  legScale = 0.35 + (1 - 0.35) * f;
                }
                scales[`${part.id}/${surface.id}`] = legScale;
                any = true;
              }
            }
          }
          return any ? scales : undefined;
        },
      });
    },
    /** Register the standard body channels if the caller brought its own recorder. */
    addBodyChannels(prefix = '') { return addBodyChannels(recorder, activeBody.id, { prefix }); },
    /** S15: JSON-safe session state for snapshots (see exportSessionState). */
    exportState: exportSessionState,
    /** S15: restore session state for snapshots (see importSessionState). */
    importState: importSessionState,
  };
  // ZADS-5D (A7): auto-wire live fin-deflection aero when hardware is on and the sim has none.
  if (hardwareEnabled && !sim.config.aero && options.autoAero !== false) {
    sim.config.aero = session.createAeroBinding();
  }
  return session;
}

/** Ambient pressure at the body, via the same atmosphere the core uses. */
function ambientFor(sim, body, environment) {
  if (environment && typeof environment.atmosphere === 'function') return environment.atmosphere(sim, body);
  // The core's evaluateEnvironment is private; the events measurement is the public equivalent.
  return measureBody(sim, body).pressurePa;
}

export { IMPLEMENTED_TYPES };