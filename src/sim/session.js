/**
 * S12 flight session: the glue between the command bus, the engine state machines, gimbal
 * actuators, the S08b feed system, the event log and the telemetry recorder.
 *
 * One call to createFlightSession(sim, ...) installs the S12 hooks in the fixed tick pipeline:
 *
 *   commands   bus.drain(tick) -> applyCommand()            (throttle, ignite, shutdown, gimbal,
 *                                                           clamp release, fuel load, attitude, time scale)
 *   actuators  stepEngine() for every engine               (startup / throttle / shutdown transients)
 *              stepActuator() for every gimbal axis        (rate and acceleration limits)
 *   feed       feed.tick(DT, engineStates)                 (draw propellant; publish deliveredFraction;
 *                                                           latch run=false on starvation)
 *   events     EventSystem.update()                        (max-Q, apogee, entry, touchdown, staging)
 *   recorder   Recorder.sample()                           (registered channels)
 *
 * The session is deliberately deterministic: no clocks, no randomness, and the bus log is enough to
 * replay the run. Engine states are plain JSON-safe objects; gimbal positions are actuator states.
 *
 * Starvation/phantom-thrust handshake (G7): the feed hook writes deliveredFraction into
 * sim.engineDelivery. core.js multiplies the engine state's massFlowFraction by that fraction, so a
 * curtailed tick produces only the impulse the propellant actually supports, and a stopping engine
 * over an empty tank produces zero thrust immediately.
 */

import { DT } from '../config/constants.js';
import * as quat from '../math/quat.js';
import { createEngineState, engineGimbalActuatorSpec, stepEngine } from '../parts/engines.js';
import { createActuator, limitToEnvelope } from '../parts/actuators.js';
import { IMPLEMENTED_TYPES, createCommandBus } from './bus.js';
import { createEventSystem, measureBody } from './events.js';
import { addBodyChannels, createRecorder } from './recorder.js';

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
    if (!c) fail('unknown_engine', `command "${command.type}" names engine "${command.engineId}", which is not on body "${bodyId}"`);
    return c;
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
        if (body.constraint) {
          body.constraint = null;
          events.log.record('clamp-release', { tick: sim.state.tick, message: 'hold-down clamps released', data: { bodyId } });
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
        pitchBody(body, command.pitch);
        break;
      case 'attitude.set': {
        // G11: keep the pad-hold relative attitude consistent with the commanded ECI attitude.
        // applyPadHold writes q = qEnu * qRel, so qRel_new = qRel_old * q_old^-1 * q_new.
        if (body.constraint?.kind === 'padHold') {
          const invBody = quat.conjugate(new Float64Array(4), body.q);
          const rel = new Float64Array(4);
          quat.multiply(rel, body.constraint.qRel, invBody);
          quat.multiply(rel, rel, command.q);
          quat.renormalize(body.constraint.qRel, rel);
        }
        body.q.set(command.q);
        quat.renormalize(body.q, body.q);
        // Open-loop attitude commands hold the commanded profile: without this the integrator
        // would keep the pre-command body rate and immediately rotate away from the target.
        body.w.fill(0);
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
    const ambientPressurePa = ambientFor(sim, body, options.environment);
    for (const c of controls.values()) {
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
    for (const [stage, list] of stageGroups) {
      if (mecoLogged.has(stage)) continue;
      if (!list.some((c) => c.state.ignitionsUsed > 0)) continue;
      const stillBurning = list.some((c) => c.state.phase === 'starting' || c.state.phase === 'running');
      const commandedOff = list.every((c) => c.command.run === false);
      if (!stillBurning && commandedOff) {
        mecoLogged.add(stage);
        events.log.record('meco', {
          tick: sim.state.tick,
          message: `main engine cutoff (${stage})`,
          data: { stage, engines: list.map((c) => c.part.id) },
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

  const hookEvents = () => events.update(sim);
  const hookRecorder = () => recorder.sample(sim);

  appendHook(sim, 'commands', hookCommands);
  appendHook(sim, 'actuators', hookActuators);
  appendHook(sim, 'feed', hookFeed);
  appendHook(sim, 'events', hookEvents);
  appendHook(sim, 'recorder', hookRecorder);

  if (autoChannels && typeof addBodyChannels === 'function') addBodyChannels(recorder, bodyId);

  const session = {
    sim,
    body,
    bodyId,
    bus,
    feed,
    events,
    recorder,
    controls,
    timeScale: 1,
    applyCommand,
    /** Advance the engine state machine without running the core (useful for scenario setup). */
    stepActuators: hookActuators,
    /** Engine state by part id (a copy, so callers cannot mutate the running state). */
    engineState(partId) {
      const c = controls.get(partId);
      return c ? { ...c.state } : null;
    },
    /** Gimbal positions by part id, or null when the engine is fixed. */
    gimbal(partId) {
      const c = controls.get(partId);
      if (!c || !c.gimbal) return null;
      return { pitch: c.pitch.state.position, yaw: c.yaw.state.position };
    },
    /** Queue a command on the bus (the same path scripts and the UI use). */
    send(command) { return bus.enqueue(command); },
    /** Release every hold-down clamp now. */
    releaseClamps() {
      if (body.constraint) {
        body.constraint = null;
        events.log.record('clamp-release', { tick: sim.state.tick, message: 'hold-down clamps released', data: { bodyId } });
      }
    },
    /** Register the standard body channels if the caller brought its own recorder. */
    addBodyChannels(prefix = '') { return addBodyChannels(recorder, bodyId, { prefix }); },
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
