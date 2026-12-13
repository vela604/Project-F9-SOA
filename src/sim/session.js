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
import { separateParts, separateStage, stageOf } from './separation.js';
import { createHardwareRegistry } from './hardware.js';
import { GRID_FIN_SPEC } from '../config/hardware-specs.js';
import { createContactTracker, contactWrench } from './contact.js';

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
  if (hardware && body.assembly) hardware.getOrCreate(body);

  // Per-body last-tick contact summaries (for telemetry and the settle check).
  const lastContact = new Map();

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
      data: { engineId: c.part.id, ...(data ?? {}) },
    });
  };

  function controlFor(command) {
    const c = controls.get(command.engineId ?? command.partId);
    if (!c) fail('unknown_engine', `command "${command.type}" names engine "${command.engineId}", which is not in this session`);
    return c;
  }

  /** Body named by a command, or the active body when the command omits bodyId. */
  function targetBodyFor(command) {
    if (command.bodyId === undefined) return activeBody;
    const target = sim.state.bodies.get(command.bodyId);
    if (!target) fail('unknown_body', `command "${command.type}" names body "${command.bodyId}", which is not in the simulation`);
    return target;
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

  /** Interpret one validated bus command against the session. */
  function applyCommand(command) {
    if (!IMPLEMENTED_TYPES.includes(command.type)) {
      events.log.record('anomaly', {
        tick: sim.state.tick,
        severity: 'warning',
        message: `command "${command.type}" is reserved for a later milestone and was ignored`,
        data: { type: command.type, source: command.source },
      });
      return;
    }
    switch (command.type) {
      case 'engine.throttle': {
        const c = controlFor(command);
        c.command.throttle = command.fraction;
        if (c.command.throttle > 0 && c.state.phase === 'off') c.command.run = true;
        break;
      }
      case 'engine.ignite': {
        const c = controlFor(command);
        c.command.run = true;
        c.command.throttle = command.throttle ?? 1;
        break;
      }
      case 'engine.shutdown': {
        controlFor(command).command.run = false;
        break;
      }
      case 'engine.gimbal': {
        const c = controlFor(command);
        if (!c.gimbal) {
          events.log.record('anomaly', {
            tick: sim.state.tick,
            severity: 'debug',
            message: `engine "${c.part.id}" is fixed; gimbal command ignored`,
            data: { engineId: c.part.id },
          });
          break;
        }
        c.pitchTarget = command.pitch;
        c.yawTarget = command.yaw;
        break;
      }
      case 'clamp.release': {
        const target = targetBodyFor(command);
        if (target.constraint) {
          target.constraint = null;
          events.log.record('clamp-release', { tick: sim.state.tick, message: 'hold-down clamps released', data: { bodyId: target.id } });
        }
        break;
      }
      case 'fuel.load': {
        if (feed && typeof feed.loadTank === 'function') feed.loadTank(command.tankId, command.fraction);
        else if (typeof options.onFuelLoad === 'function') options.onFuelLoad(command, body);
        else {
          events.log.record('anomaly', {
            tick: sim.state.tick,
            severity: 'warning',
            message: 'fuel.load ignored: this session has no tank loader',
            data: { tankId: command.tankId },
          });
        }
        break;
      }
      case 'attitude.pitch':
        pitchBody(targetBodyFor(command), command.pitch);
        break;
      case 'attitude.set': {
        const target = targetBodyFor(command);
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
        break;
      }
      case 'stage.separate': {
        const target = targetBodyFor(command);
        const stageId = command.stageId ?? stageOf(target.assembly?.root);
        if (typeof stageId !== 'string' || stageId.length === 0) {
          fail('bad_stage', `stage.separate: body "${target.id}" has no root stage tag; give command.stageId`);
        }
        // M1-FIX-1: a UI click can enqueue separation while the pad clamps are still active (or
        // after the stage already left). A typed SeparationError is a recoverable operational
        // condition, not a reason to kill the fixed-tick loop: log a warning anomaly and continue.
        // The direct `session.separateStage()` API keeps throwing for S13 unit tests.
        try {
          runStageSeparation(target, stageId);
        } catch (err) {
          if (err?.name !== 'SeparationError') throw err;
          events.log.record('anomaly', {
            tick: sim.state.tick,
            severity: 'warning',
            message: `${command.type} blocked: ${err.message}`,
            data: { kind: 'separation_blocked', command: command.type, code: err.code ?? 'separation_error' },
          });
        }
        break;
      }
      case 'fairing.split': {
        const target = targetBodyFor(command);
        try {
          runFairingSplit(target);
        } catch (err) {
          if (err?.name !== 'SeparationError') throw err;
          events.log.record('anomaly', {
            tick: sim.state.tick,
            severity: 'warning',
            message: `${command.type} blocked: ${err.message}`,
            data: { kind: 'separation_blocked', command: command.type, code: err.code ?? 'separation_error' },
          });
        }
        break;
      }
      case 'legs.deploy': {
        const target = targetBodyFor(command);
        if (!hardware) break;
        const ctrl = hardware.getOrCreate(target);
        ctrl.applyLegDeploy(command.deploy);
        events.log.record('legs-deploy', {
          tick: sim.state.tick,
          message: command.deploy ? 'landing legs deploy commanded' : 'landing legs retract commanded',
          data: { bodyId: target.id, deploy: command.deploy },
        });
        break;
      }
      case 'fin.deflect': {
        const target = targetBodyFor(command);
        if (!hardware) break;
        const ctrl = hardware.getOrCreate(target);
        if (command.deflections !== undefined) ctrl.applyFinDeflectBatch(command.deflections);
        else if (command.finId !== undefined && command.angle !== undefined) ctrl.applyFinDeflect(command.finId, command.angle);
        events.log.record('fin-deflect', {
          tick: sim.state.tick,
          severity: 'debug',
          message: 'grid-fin deflection commanded',
          data: { bodyId: target.id, finId: command.finId ?? null, angle: command.angle ?? null, deflections: command.deflections ?? null },
        });
        break;
      }
      case 'rcs.fire': {
        const target = targetBodyFor(command);
        if (!hardware) break;
        const ctrl = hardware.getOrCreate(target);
        ctrl.applyRcsFire(command.duties);
        events.log.record('rcs-fire', {
          tick: sim.state.tick,
          severity: 'debug',
          message: 'RCS duties commanded',
          data: { bodyId: target.id, duties: command.duties },
        });
        break;
      }
      case 'time.scale':
        // The fixed-tick core has no wall clock; the scale is recorded for UI/playback consumers.
        session.timeScale = command.scale;
        break;
      default:
        fail('bad_command', `unhandled command "${command.type}"`);
    }
  }

  /* ───────────────────────────────────────────── hooks */

  const hookCommands = () => {
    for (const command of bus.drain(sim.state.tick)) applyCommand(command);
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
          else if (ev.type === 'ignition_refused') recordEngine('anomaly', c, `ignition refused: ${ev.reason}`, ev, 'warning');
          else if (ev.type === 'startup_complete') recordEngine('startup_complete', c, 'engine startup complete', { phase: 'running' }, 'debug');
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
        else if (ev.type === 'startup_complete') recordEngine('startup_complete', c, 'engine startup complete', { phase: 'running' }, 'debug');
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
        events.log.record('meco', {
          tick: sim.state.tick,
          message: cutoffs > 1 ? `main engine cutoff #${cutoffs} (${stage})` : `main engine cutoff (${stage})`,
          data: { stage, cutoffs, engines: list.map((c) => c.part.id) },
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
  };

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
      }
    }
  };
  const hookRecorder = () => recorder.sample(sim);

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
  // G17: only install the contact model when sites or explicit contact options are supplied.
  if (hardware && (sitesRegistry !== null || isObject(options.contact))) {
    sim.config.contact = (context) => {
      const body = context.body;
      const ctrl = hardware.get(body.id);
      const legDeployFraction = ctrl ? ctrl.legDeployFraction(body) : 0;
      const summary = contactWrench(sim, body, sitesRegistry, {
        ...(isObject(options.contact) ? options.contact : {}),
        legDeployFraction,
      });
      lastContact.set(body.id, summary);
      return { forceBody: summary.forceBody, torqueBody: summary.torqueBody };
    };
  }
  if (autoChannels && typeof addBodyChannels === 'function') addBodyChannels(recorder, bodyId);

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
        pitchTarget: c.pitchTarget,
        yawTarget: c.yawTarget,
        pitch: c.pitch ? c.pitch.snapshot() : null,
        yaw: c.yaw ? c.yaw.snapshot() : null,
      };
    }
    return {
      activeBodyId: activeBody.id,
      timeScale: session.timeScale,
      engineDelivery: [...sim.engineDelivery.entries()],
      controls: controlState,
      mecoLogged: [...mecoLogged],
      mecoCounts: [...mecoCounts.entries()],
      hardware: hardware ? hardware.exportState() : null,
      contactTracker: contactTracker ? contactTracker.exportState() : null,
      events: events.exportState(),
      recorder: recorder.exportState(),
      bus: bus.exportState(),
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

    sim.engineDelivery.clear();
    for (const [id, value] of snap.engineDelivery ?? []) sim.engineDelivery.set(id, value);

    for (const [partId, entry] of Object.entries(snap.controls ?? {})) {
      const c = controls.get(partId);
      if (!c) continue;
      if (isObject(entry.state)) c.state = { ...entry.state };
      if (isObject(entry.command)) c.command = { ...entry.command };
      if (Number.isFinite(entry.pitchTarget)) c.pitchTarget = entry.pitchTarget;
      if (Number.isFinite(entry.yawTarget)) c.yawTarget = entry.yawTarget;
      if (c.pitch && entry.pitch) c.pitch.restore(entry.pitch);
      if (c.yaw && entry.yaw) c.yaw.restore(entry.yaw);
    }

    mecoLogged.clear();
    for (const stage of snap.mecoLogged ?? []) mecoLogged.add(stage);
    mecoCounts.clear();
    for (const [stage, count] of snap.mecoCounts ?? []) mecoCounts.set(stage, count);

    if (hardware && snap.hardware) hardware.importState(snap.hardware, sim);
    if (contactTracker && snap.contactTracker) contactTracker.importState(snap.contactTracker);
    if (snap.events) events.importState(snap.events);
    if (snap.recorder) recorder.importState(snap.recorder);
    if (snap.bus) bus.importState(snap.bus);
    lastContact.clear();
    return session;
  }

  const session = {
    sim,
    body,
    bodyId,
    bus,
    feed,
    events,
    recorder,
    controls,
    separationChecks,
    timeScale: 1,
    applyCommand,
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
    /** S14 hardware controller registry (null when hardware is disabled). */
    hardware,
    /** S14 per-body contact summary from the last tick (contactWrench result), or undefined. */
    contactSummary(bodyId) { return lastContact.get(bodyId); },
    /** S14 contact tracker status for one body. */
    contactStatus(bodyId) { return contactTracker ? contactTracker.status(bodyId) : null; },
    /** Attach an RCS layout to a body (S14). */
    attachRcs(bodyId, layoutId, stationZ, overrides = {}) {
      const target = hardware?.get(bodyId);
      if (!target) fail('unknown_body', `attachRcs: no hardware controller for body "${String(bodyId)}"`);
      target.attachRcs(layoutId, stationZ, overrides);
    },
    /** S14: expose per-body grid-fin deflections keyed by "partId/surfaceId" for aero binding. */
    finDeflections(context) {
      const body = context?.body ?? this.body;
      const ctrl = hardware?.get(body.id);
      return ctrl ? ctrl.finDeflections(body.assembly) : {};
    },
    /** S14: build an aero binding whose "deflections" callback reads live fin actuator state. */
    createAeroBinding(options = {}) {
      return createAeroBinding({
        ...options,
        deflections: (ctx) => this.finDeflections(ctx),
        surfaceScales: (context) => {
          const body = context?.body;
          const ctrl = body && hardware ? hardware.get(body.id) : null;
          if (!ctrl || !ctrl.finActuators?.size) return undefined;
          const deploy = ctrl.finDeployFraction();
          const scale = GRID_FIN_SPEC.stowedDragFactor + (1 - GRID_FIN_SPEC.stowedDragFactor) * deploy;
          const scales = {};
          for (const key of ctrl.finActuators.keys()) scales[key] = scale;
          return scales;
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
  return session;
}

/** Ambient pressure at the body, via the same atmosphere the core uses. */
function ambientFor(sim, body, environment) {
  if (environment && typeof environment.atmosphere === 'function') return environment.atmosphere(sim, body);
  // The core's evaluateEnvironment is private; the events measurement is the public equivalent.
  return measureBody(sim, body).pressurePa;
}

export { IMPLEMENTED_TYPES };