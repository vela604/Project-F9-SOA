// Engine and propellant plant for the simulation core (S12).
//
// This module owns everything between a command and a force:
//   * per-engine runtime state from the S07 state machine (ignition, startup/shutdown ramps,
//     throttle rate limits, ignition counting) stepped once per tick at DT;
//   * one rate/accel-limited actuator per gimbal axis (S07 actuator model), limited to the engine's
//     own envelope (engineGimbalActuatorSpec; the envelope shape comes from the engine record);
//   * the S08b feed tick: engine demand at the flow the engines actually reached, tank draw,
//     starvation -> shutdown request applied here, mass-cache invalidation handled by the feed;
//   * typed command handlers for the command bus.
//
// Engine identity is the assembly part id; nothing here branches on an engine, vehicle or stage id.
// Stage tags only select feed domains, exactly as the S08b feed requires.
//
// `acceptLegacyGimbal` (default true): Merlin's gimbal angle/rate/accel limits are marked 'legacy'
// in engine-data.js (not published). They are used knowingly for M1 control work and are reported
// as legacy in the engine record; pass false to refuse them (then those engines cannot gimbal).
//
// Single-feed scope (S12): one feed system serves the engine parts found in the bodies stepped by
// this plant. Multi-body fleet wiring is S13 work; the feed ids stay part-id based.

import { DT } from '../config/constants.js';
import { createEngineState, stepEngine, engineGimbalActuatorSpec } from '../parts/engines.js';
import { createActuator, limitToEnvelope } from '../parts/actuators.js';
import { getBody } from './state.js';
import { bodyEnvironment, listEngines } from './core.js';
import { CommandError } from './bus.js';

const SOURCE_EVENT_PREFIX = 'engine.';

const failCommand = (code, path, message) => {
  throw new CommandError(code, path, message);
};

export function createPropulsion({ feed = null, acceptLegacyGimbal = true } = {}) {
  if (feed !== null && (typeof feed.tick !== 'function' || typeof feed.snapshot !== 'function')) {
    throw new TypeError('createPropulsion: feed must be an S08b feed system (or null)');
  }
  /** bodyId -> Map(engineId -> runtime) */
  const byBody = new Map();
  const gimbalSpecs = new Map();

  function gimbalSpecFor(engine) {
    const key = `${engine.id}|${acceptLegacyGimbal}`;
    if (gimbalSpecs.has(key)) return gimbalSpecs.get(key);
    let spec = null;
    try {
      spec = engineGimbalActuatorSpec(engine, { acceptLegacy: acceptLegacyGimbal });
    } catch {
      spec = null; // no gimbal, or a limit that is not established: a fixed engine, not a silent guess
    }
    gimbalSpecs.set(key, spec);
    return spec;
  }

  function makeRuntime(body, entry) {
    const spec = gimbalSpecFor(entry.engine);
    const throttle = entry.engine.throttleMax ?? 1;
    return {
      bodyId: body.id,
      engineId: entry.id,
      engine: entry.engine,
      state: createEngineState(),
      run: false,
      starved: false,
      throttle,
      gimbalSpec: spec,
      pitch: spec ? createActuator(spec) : null,
      yaw: spec ? createActuator(spec) : null,
    };
  }

  /** Create runtimes for every engine part of `body` (idempotent). */
  function ensure(body) {
    if (!body || !body.assembly) return;
    let engines = byBody.get(body.id);
    if (!engines) {
      engines = new Map();
      byBody.set(body.id, engines);
    }
    for (const entry of listEngines(body)) {
      if (!engines.has(entry.id)) engines.set(entry.id, makeRuntime(body, entry));
    }
  }

  function runtimeOf(bodyId, engineId) {
    return byBody.get(bodyId)?.get(engineId) ?? null;
  }

  function requireRuntime(sim, bodyId, engineId) {
    let body;
    try {
      body = getBody(sim.state, bodyId);
    } catch {
      failCommand('unknown_body', 'engine', `no body "${String(bodyId)}"`);
    }
    ensure(body);
    const runtime = runtimeOf(bodyId, engineId);
    if (!runtime) failCommand('unknown_engine', 'engine', `body "${bodyId}" has no engine part "${String(engineId)}"`);
    return runtime;
  }

  /** Command handlers for createCommandBus({ handlers: { ...coreCommandHandlers(), ...plant.handlers } }). */
  const handlers = Object.freeze({
    'engine.throttle': (command, sim) => {
      const { bodyId, engineId, throttle } = command.payload;
      requireRuntime(sim, bodyId, engineId).throttle = throttle;
    },
    'engine.run': (command, sim) => {
      const { bodyId, engineId, run, throttle } = command.payload;
      const runtime = requireRuntime(sim, bodyId, engineId);
      if (throttle !== undefined) runtime.throttle = throttle;
      runtime.run = run;
    },
    'engine.gimbal': (command, sim) => {
      const { bodyId, engineId, pitch, yaw } = command.payload;
      const runtime = requireRuntime(sim, bodyId, engineId);
      if (!runtime.gimbalSpec) failCommand('no_gimbal', 'engine.gimbal', `engine "${engineId}" has no gimbal with established limits`);
      const [p, y] = limitToEnvelope(runtime.engine.gimbalEnvelope, runtime.gimbalSpec.max, pitch, yaw);
      runtime.pitch.command(p);
      runtime.yaw.command(y);
    },
  });

  /** Tick stage `actuators`: gimbal actuators and engine transients at the current state. */
  function actuators(sim) {
    for (const body of sim.state.bodies.values()) {
      if (!body.assembly) continue;
      ensure(body);
      const engines = byBody.get(body.id);
      if (!engines || engines.size === 0) continue;
      const env = bodyEnvironment(sim, body);
      const ambientPressurePa = env.atm.p;
      for (const runtime of engines.values()) {
        if (runtime.pitch) runtime.pitch.step(DT);
        if (runtime.yaw) runtime.yaw.step(DT);
        const result = stepEngine(runtime.engine, runtime.state, { run: runtime.run, throttle: runtime.throttle }, DT, ambientPressurePa);
        runtime.state = result.state;
        for (const event of result.events) {
          const { type, ...data } = event;
          emit(sim, `${SOURCE_EVENT_PREFIX}${type}`, { bodyId: body.id, engineId: runtime.engineId, ...data }, 'sim');
        }
      }
    }
  }

  /** Tick stage `feed`: charge the propellant the engines actually flowed; apply starvation shutdown. */
  function feedTick(sim) {
    if (feed === null) return null;
    const states = {};
    for (const [bodyId, engines] of byBody) {
      void bodyId;
      for (const runtime of engines.values()) states[runtime.engineId] = runtime.state;
    }
    const result = feed.tick(DT, states);
    const byEngine = new Map();
    for (const engines of byBody.values()) for (const runtime of engines.values()) byEngine.set(runtime.engineId, runtime);
    for (const event of result.events) {
      if (event.type === 'starvation') continue; // reported once per starvation episode below
      emit(sim, `propellant.${event.type}`, event.data ?? event, 'sim');
    }
    for (const allocation of result.allocations) {
      const runtime = byEngine.get(allocation.engineId);
      if (!runtime) continue;
      if (allocation.status === 'starved') {
        if (!runtime.starved) {
          runtime.starved = true;
          emit(sim, 'propellant.starvation', {
            engineId: allocation.engineId, bodyId: runtime.bodyId,
            deliveredFraction: allocation.deliveredFraction,
            requested: allocation.requested, delivered: allocation.delivered,
          }, 'sim');
        }
      } else if (runtime.starved) {
        runtime.starved = false;
      }
    }
    for (const request of result.shutdownRequests) {
      const engineId = request.engineId;
      for (const engines of byBody.values()) {
        const runtime = engines.get(engineId);
        if (!runtime) continue;
        if (runtime.run) {
          runtime.run = false;
          emit(sim, 'engine.shutdown_requested', { bodyId: runtime.bodyId, engineId, reason: request.reason, limiting: request.limiting ?? [] }, 'sim');
        }
      }
    }
    return result;
  }

  function emit(sim, type, data, source) {
    sim.events?.emit(type, data, { tick: sim.state.tick, source });
  }

  /** Move engine runtimes to another body id (separation, S13), keeping their states. */
  function moveEngines(fromBodyId, toBodyId, engineIds) {
    const from = byBody.get(fromBodyId);
    if (!from) return [];
    let to = byBody.get(toBodyId);
    if (!to) {
      to = new Map();
      byBody.set(toBodyId, to);
    }
    const moved = [];
    for (const engineId of engineIds) {
      const runtime = from.get(engineId);
      if (!runtime) continue;
      from.delete(engineId);
      runtime.bodyId = toBodyId;
      to.set(engineId, runtime);
      moved.push(engineId);
    }
    if (from.size === 0) byBody.delete(fromBodyId);
    return moved;
  }

  /** Core engineInput: the flow fraction the engine reached in this tick's actuator stage. */
  function throttle(bodyId, engineId) {
    return runtimeOf(bodyId, engineId)?.state.massFlowFraction ?? 0;
  }

  /** Core engineGimbal: actual gimbal angles [rad] of the two axes, or null for a fixed engine. */
  function gimbal(bodyId, engineId) {
    const runtime = runtimeOf(bodyId, engineId);
    if (!runtime || !runtime.gimbalSpec) return null;
    return { pitch: runtime.pitch.state.position, yaw: runtime.yaw.state.position };
  }

  /** Plain, frozen diagnostic snapshot (sorted by body then engine id). */
  function snapshot() {
    const rows = [];
    for (const bodyId of [...byBody.keys()].sort()) {
      const engines = byBody.get(bodyId);
      for (const engineId of [...engines.keys()].sort()) {
        const r = engines.get(engineId);
        rows.push({
          bodyId, engineId: r.engineId, engineTypeId: r.engine.id,
          phase: r.state.phase, massFlowFraction: r.state.massFlowFraction,
          ignitionsUsed: r.state.ignitionsUsed, run: r.run, throttleTarget: r.throttle,
          gimbal: r.gimbalSpec ? { pitch: r.pitch.state.position, yaw: r.yaw.state.position } : null,
        });
      }
    }
    return Object.freeze(rows.map((row) => Object.freeze(row)));
  }

  /**
   * Full runtime state for an S15 snapshot: engine state machine, run/throttle flags, starvation and
   * both gimbal actuator states (position, velocity, elapsed time, command target).
   */
  function capture() {
    const engines = [];
    for (const bodyId of [...byBody.keys()].sort()) {
      const runtimes = byBody.get(bodyId);
      for (const engineId of [...runtimes.keys()].sort()) {
        const r = runtimes.get(engineId);
        engines.push({
          bodyId,
          engineId,
          state: { ...r.state },
          run: r.run,
          starved: r.starved,
          throttle: r.throttle,
          pitch: r.pitch ? r.pitch.snapshot() : null,
          yaw: r.yaw ? r.yaw.snapshot() : null,
        });
      }
    }
    return { engines };
  }

  /** Restore `capture()` into the runtimes of `sim` (missing runtimes are created from the body). */
  function restore(sim, data) {
    if (!data || !Array.isArray(data.engines)) throw new TypeError('plant.restore: snapshot must be { engines: [...] }');
    for (const entry of data.engines) {
      const body = getBody(sim.state, entry.bodyId);
      ensure(body);
      const runtime = runtimeOf(entry.bodyId, entry.engineId);
      if (!runtime) throw new RangeError(`plant.restore: body "${entry.bodyId}" has no engine "${entry.engineId}"`);
      if ((entry.pitch === null) !== (runtime.pitch === null) || (entry.yaw === null) !== (runtime.yaw === null)) {
        throw new RangeError(`plant.restore: gimbal fit of "${entry.engineId}" does not match this engine`);
      }
      runtime.state = createEngineState(entry.state);
      runtime.run = entry.run === true;
      runtime.starved = entry.starved === true;
      runtime.throttle = entry.throttle;
      if (runtime.pitch) runtime.pitch.restore(entry.pitch);
      if (runtime.yaw) runtime.yaw.restore(entry.yaw);
    }
    return sim;
  }

  return Object.freeze({ handlers, actuators, feedTick, throttle, gimbal, snapshot, capture, restore, ensure, runtimeOf, moveEngines });
}
