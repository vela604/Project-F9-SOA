/**
 * S15 deterministic fast-forward.
 *
 * `fastForward()` runs the fixed-tick core synchronously with no clocks or randomness, so its
 * result is exactly the live run. `fastForwardYielding()` is the same loop in fixed-size chunks,
 * yielding to the event loop between chunks; because the simulation is still stepped one tick at a
 * time, the final tick and hash match the synchronous version exactly.
 */

import { TICKS } from '../config/constants.js';
import { stepSimulation } from './core.js';
import { hashState } from './state.js';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Yield a full macrotask so browser paint, timers and Cancel clicks can run between chunks. */
function yieldMacrotask() {
  if (typeof setTimeout === 'function') {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }
  return Promise.resolve();
}

const fail = (code, message) => {
  const error = new Error(message);
  error.code = code;
  throw error;
};

function validateOptions(options) {
  if (!isObject(options)) fail('bad_option', 'fastForward: options must be an object');
  const maxTicks = options.maxTicks;
  if (!Number.isSafeInteger(maxTicks) || maxTicks < 1) fail('bad_max_ticks', `fastForward: maxTicks must be a positive safe integer, got ${String(maxTicks)}`);
  const stopOnEvent = options.stopOnEvent ?? null;
  if (stopOnEvent !== null && typeof stopOnEvent !== 'string' && !Array.isArray(stopOnEvent)) {
    fail('bad_stop_event', 'fastForward: stopOnEvent must be a string, an array of strings, or null');
  }
  if (Array.isArray(stopOnEvent) && stopOnEvent.some((type) => typeof type !== 'string' || type.length === 0)) {
    fail('bad_stop_event', 'fastForward: every stopOnEvent entry must be a non-empty string');
  }
  if (options.stopWhen !== undefined && typeof options.stopWhen !== 'function') fail('bad_stop_when', 'fastForward: stopWhen must be a function');
  if (options.shouldStop !== undefined && options.shouldStop !== null && typeof options.shouldStop !== 'function') fail('bad_stop_when', 'fastForward: shouldStop must be a function');
  if (options.onProgress !== undefined && typeof options.onProgress !== 'function') fail('bad_progress', 'fastForward: onProgress must be a function');
  const progressIntervalTicks = options.progressIntervalTicks ?? TICKS(10);
  if (!Number.isSafeInteger(progressIntervalTicks) || progressIntervalTicks < 1) {
    fail('bad_progress_interval', 'fastForward: progressIntervalTicks must be a positive safe integer');
  }
  return {
    maxTicks,
    stopOnEvent: stopOnEvent === null ? null : new Set(Array.isArray(stopOnEvent) ? stopOnEvent : [stopOnEvent]),
    stopWhen: options.stopWhen ?? null,
    shouldStop: options.shouldStop ?? null,
    onProgress: options.onProgress ?? null,
    progressIntervalTicks,
  };
}

function newEvents(log, seen) {
  return log.slice(seen);
}

/**
 * Run up to `maxTicks` fixed steps.
 * @param {object} session
 * @param {object} options
 * @param {number} options.maxTicks
 * @param {string|string[]|null} [options.stopOnEvent]
 * @param {Function} [options.stopWhen]
 * @param {Function} [options.shouldStop]  cooperative cancel check evaluated every tick
 * @param {Function} [options.onProgress]
 * @param {number} [options.progressIntervalTicks]
 * @returns {{ticksRun:number, startTick:number, endTick:number, stoppedBy:'event'|'predicate'|'cancelled'|'max_ticks', event:object|null, hash:string}}
 */
export function fastForward(session, options = {}) {
  if (!session || !session.sim) fail('bad_session', 'fastForward: pass a flight session');
  const o = validateOptions(options);
  const sim = session.sim;
  const log = session.events.log;
  const startTick = sim.state.tick;
  let seen = log.length;
  let ticksRun = 0;
  let stoppedBy = 'max_ticks';
  let event = null;

  while (ticksRun < o.maxTicks) {
    stepSimulation(sim);
    ticksRun += 1;
    const added = newEvents(log, seen);
    seen = log.length;
    if (o.stopOnEvent) {
      const match = added.find((entry) => o.stopOnEvent.has(entry.type));
      if (match) {
        event = match;
        stoppedBy = 'event';
        break;
      }
    }
    if (o.stopWhen && o.stopWhen(sim, session)) {
      stoppedBy = 'predicate';
      break;
    }
    if (o.shouldStop && o.shouldStop(sim, session)) {
      stoppedBy = 'cancelled';
      break;
    }
    if (o.onProgress && ticksRun % o.progressIntervalTicks === 0) o.onProgress(sim.state.tick, ticksRun);
  }

  return { ticksRun, startTick, endTick: sim.state.tick, stoppedBy, event, hash: hashState(sim.state) };
}

/**
 * Chunked asynchronous wrapper with the same final tick/hash as `fastForward()`.
 * @param {object} session
 * @param {object} options  same as fastForward(), plus `chunkTicks` (default TICKS(5))
 */
export async function fastForwardYielding(session, options = {}) {
  if (!session || !session.sim) fail('bad_session', 'fastForwardYielding: pass a flight session');
  const o = validateOptions(options);
  const chunkTicks = options.chunkTicks ?? TICKS(5);
  if (!Number.isSafeInteger(chunkTicks) || chunkTicks < 1) fail('bad_chunk', 'fastForwardYielding: chunkTicks must be a positive safe integer');

  let ticksRun = 0;
  let stoppedBy = 'max_ticks';
  let event = null;
  const startTick = session.sim.state.tick;

  while (ticksRun < o.maxTicks) {
    const chunk = Math.min(chunkTicks, o.maxTicks - ticksRun);
    const result = fastForward(session, {
      maxTicks: chunk,
      stopOnEvent: options.stopOnEvent ?? null,
      stopWhen: o.stopWhen ?? undefined,
      shouldStop: o.shouldStop ?? undefined,
      progressIntervalTicks: o.progressIntervalTicks,
    });
    ticksRun += result.ticksRun;
    if (result.stoppedBy !== 'max_ticks') {
      stoppedBy = result.stoppedBy;
      event = result.event;
      break;
    }
    if (o.onProgress) o.onProgress(session.sim.state.tick, ticksRun);
    // Yield a full macrotask per chunk without introducing timing or randomness.
    await yieldMacrotask();
    if (ticksRun >= o.maxTicks) break;
  }

  return { ticksRun, startTick, endTick: session.sim.state.tick, stoppedBy, event, hash: hashState(session.sim.state) };
}
