// Fast-forward and time controls (S15, Plan §4.9).
//
// Fast-forward runs the SAME fixed-tick core with no rendering, so its result is identical to
// letting the live simulation run those ticks one by one. It accepts an absolute target tick
// ("to T+X"), a duration ("+X s"), an optional stop at the first of a set of event types, and a
// tick cap. It emits low-rate planet-view samples (position, velocity, mass, altitude, speed per
// body) at a fixed simulation cadence, never on wall-clock time.
//
// Worker use: this module imports no Node API and allocates no DOM. A worker owns the simulation
// and calls `runFastForwardJob(sim, message)` from its message handler; the returned object is
// JSON-safe, so the main thread can draw the planet view from `result.samples` and the event
// stop. Snapshots (snapshot.js) are the way to move a whole simulation between threads.
//
// Time controls (Plan §4.9): pause, single step, 0.1x-100x. Scale only decides how many integer
// ticks one call to `advance(realSeconds)` performs; the physics never sees a variable dt.

import { SECONDS, SIM_HZ, TICKS } from '../config/constants.js';
import { flightState, stepSimulation } from './core.js';

/** Default planet-view sample cadence [s]. */
export const PLANET_SAMPLE_SECONDS = 0.5;

/**
 * Cheap planet-view sample of the current state: one row per body.
 * @returns {{tick:number, seconds:number, bodies:Array<{id:string, r:number[], v:number[], massKg:number, altitudeM:number, speedMps:number}>}}
 */
export function planetSample(sim) {
  const bodies = [];
  for (const body of sim.state.bodies.values()) {
    const flight = flightState(sim, body);
    bodies.push({
      id: body.id,
      r: Array.from(body.r),
      v: Array.from(body.v),
      massKg: body.mass,
      altitudeM: flight.altitudeM,
      speedMps: flight.speedMps,
    });
  }
  return Object.freeze({ tick: sim.state.tick, seconds: SECONDS(sim.state.tick), bodies: bodies.map((body) => Object.freeze(body)) });
}

function targetTickOf(sim, { toTick = null, seconds = null, durationSeconds = null }) {
  const given = [toTick, seconds, durationSeconds].filter((value) => value !== null && value !== undefined);
  if (given.length !== 1) {
    throw new RangeError('fastForward: give exactly one of toTick, seconds or durationSeconds');
  }
  let target;
  if (toTick !== null && toTick !== undefined) {
    if (!Number.isSafeInteger(toTick) || toTick < 0) throw new RangeError(`fastForward: toTick must be a non-negative safe integer, got ${String(toTick)}`);
    target = toTick;
  } else if (seconds !== null && seconds !== undefined) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) throw new RangeError(`fastForward: seconds must be a finite number >= 0, got ${String(seconds)}`);
    target = TICKS(seconds);
  } else {
    if (typeof durationSeconds !== 'number' || !Number.isFinite(durationSeconds) || durationSeconds < 0) {
      throw new RangeError(`fastForward: durationSeconds must be a finite number >= 0, got ${String(durationSeconds)}`);
    }
    target = sim.state.tick + TICKS(durationSeconds);
  }
  return target;
}

/**
 * Advance `sim` to a target tick, optionally stopping at an event.
 *
 * @param {object} sim
 * @param {object} [options]
 * @param {number} [options.toTick]            absolute target tick
 * @param {number} [options.seconds]           absolute target time [s] (converted to a tick)
 * @param {number} [options.durationSeconds]   "+X s" from the current tick
 * @param {number|null} [options.maxTicks]     never step more than this many ticks
 * @param {string[]} [options.stopOn=[]]       event types that stop the run after the step that emitted them
 * @param {object|null} [options.events]       event log to watch (default: sim.events)
 * @param {number} [options.sampleEveryS]      planet-view sample cadence [s] (default 0.5)
 * @param {Function|null} [options.onSample]   called with every sample
 * @param {Function|null} [options.onEvent]    called with every event emitted during the run
 * @param {Function} [options.sample]          sample builder (default planetSample)
 * @returns {{startTick:number, endTick:number, ticks:number, seconds:number, reason:'target'|'event'|'maxTicks', stopEvent:object|null, samples:object[], hashTick:number}}
 */
export function fastForward(sim, {
  toTick = null,
  seconds = null,
  durationSeconds = null,
  maxTicks = null,
  stopOn = [],
  events = sim.events ?? null,
  sampleEveryS = PLANET_SAMPLE_SECONDS,
  onSample = null,
  onEvent = null,
  sample = planetSample,
} = {}) {
  if (!sim?.state || !Number.isSafeInteger(sim.state.tick)) throw new TypeError('fastForward: needs a simulation with an integer state.tick');
  if (!Array.isArray(stopOn) || stopOn.some((type) => typeof type !== 'string' || type.length === 0)) {
    throw new TypeError('fastForward: stopOn must be an array of event type strings');
  }
  if (maxTicks !== null && (!Number.isSafeInteger(maxTicks) || maxTicks < 0)) {
    throw new RangeError(`fastForward: maxTicks must be a non-negative safe integer or null, got ${String(maxTicks)}`);
  }
  if (typeof sampleEveryS !== 'number' || !Number.isFinite(sampleEveryS) || !(sampleEveryS > 0)) {
    throw new RangeError(`fastForward: sampleEveryS must be a finite number > 0, got ${String(sampleEveryS)}`);
  }
  if (typeof sample !== 'function') throw new TypeError('fastForward: sample must be a function');
  const targetTick = targetTickOf(sim, { toTick, seconds, durationSeconds });
  const everyTicks = Math.max(1, TICKS(sampleEveryS));
  const startTick = sim.state.tick;
  const samples = [];
  let reason = 'target';
  let stopEvent = null;
  let steps = 0;

  const emitSample = () => {
    const value = sample(sim);
    samples.push(value);
    if (onSample) onSample(value);
  };
  emitSample();

  const seen = events ? events.size : 0;
  let consumed = 0;
  while (sim.state.tick < targetTick) {
    if (maxTicks !== null && steps >= maxTicks) {
      reason = 'maxTicks';
      break;
    }
    stepSimulation(sim);
    steps += 1;
    if (events && (stopOn.length > 0 || onEvent)) {
      const newEntries = events.entries.slice(seen + consumed);
      consumed += newEntries.length;
      if (onEvent) for (const entry of newEntries) onEvent(entry);
      if (stopOn.length > 0) {
        const hit = newEntries.find((entry) => stopOn.includes(entry.type));
        if (hit) {
          reason = 'event';
          stopEvent = hit;
          break;
        }
      }
    }
    if (sim.state.tick % everyTicks === 0) emitSample();
  }
  if (samples[samples.length - 1].tick !== sim.state.tick) emitSample();

  return Object.freeze({
    startTick,
    endTick: sim.state.tick,
    ticks: sim.state.tick - startTick,
    seconds: SECONDS(sim.state.tick),
    reason,
    stopEvent,
    samples,
    hashTick: sim.state.tick,
  });
}

/**
 * Worker-style job entry: a worker that owns `sim` calls this from its message handler with a
 * plain message and posts the (JSON-safe) result back. Supported message fields are the
 * `fastForward` options; `ticks` is refused so a job always names a target.
 */
export function runFastForwardJob(sim, message = {}) {
  if (message === null || typeof message !== 'object') throw new TypeError('runFastForwardJob: message must be an object');
  for (const key of ['tick', 'hash', 'type']) {
    if (Object.hasOwn(message, key)) throw new TypeError(`runFastForwardJob: message field "${key}" is not a fast-forward option`);
  }
  const result = fastForward(sim, message);
  return Object.freeze({ type: 'fast-forward', result });
}

/**
 * Time controls: pause, single step, 0.1x-100x. `advance(realSeconds)` performs whole simulation
 * ticks at the current scale and keeps the fractional remainder, so a slow scale never loses time
 * and the tick sequence stays deterministic.
 */
export function createTimeControls(sim, { maxScale = 100, minScale = 0.1, initialScale = 1 } = {}) {
  if (!sim?.state || !Number.isSafeInteger(sim.state.tick)) throw new TypeError('createTimeControls: needs a simulation');
  const check = (value, name) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new RangeError(`createTimeControls: ${name} must be finite, got ${String(value)}`);
  };
  check(minScale, 'minScale');
  check(maxScale, 'maxScale');
  if (!(minScale > 0) || !(maxScale >= minScale)) throw new RangeError('createTimeControls: need 0 < minScale <= maxScale');
  check(initialScale, 'initialScale');
  if (initialScale < minScale || initialScale > maxScale) throw new RangeError('createTimeControls: initialScale is outside [minScale, maxScale]');

  let scale = initialScale;
  let paused = false;
  let remainder = 0;

  const controls = {
    get scale() { return scale; },
    get paused() { return paused; },
    get remainder() { return remainder; },
    setScale(value) {
      check(value, 'scale');
      if (value < minScale || value > maxScale) throw new RangeError(`timeControls.setScale: scale must be in [${minScale}, ${maxScale}], got ${value}`);
      scale = value;
      return controls;
    },
    pause() { paused = true; return controls; },
    resume() { paused = false; remainder = 0; return controls; },
    /** One tick regardless of pause or scale. */
    step() { stepSimulation(sim); return sim.state.tick; },
    /** Perform the ticks due for `realSeconds` at the current scale; returns the tick count. */
    advance(realSeconds) {
      if (typeof realSeconds !== 'number' || !Number.isFinite(realSeconds) || realSeconds < 0) {
        throw new RangeError(`timeControls.advance: realSeconds must be finite >= 0, got ${String(realSeconds)}`);
      }
      if (paused) return 0;
      const due = realSeconds * SIM_HZ * scale + remainder;
      const ticks = Math.floor(due);
      remainder = due - ticks;
      for (let i = 0; i < ticks; i += 1) stepSimulation(sim);
      return ticks;
    },
    /** Planned ticks for `realSeconds` without advancing (UI look-ahead). */
    ticksFor(realSeconds) {
      if (typeof realSeconds !== 'number' || !Number.isFinite(realSeconds) || realSeconds < 0) {
        throw new RangeError(`timeControls.ticksFor: realSeconds must be finite >= 0, got ${String(realSeconds)}`);
      }
      return paused ? 0 : Math.floor(realSeconds * SIM_HZ * scale + remainder);
    },
    snapshot() { return { scale, paused, remainder }; },
    restore(data) {
      if (data === null || typeof data !== 'object') throw new TypeError('timeControls.restore: snapshot must be an object');
      check(data.scale, 'scale');
      if (data.scale < minScale || data.scale > maxScale) throw new RangeError('timeControls.restore: saved scale is outside the limits');
      if (typeof data.paused !== 'boolean' || typeof data.remainder !== 'number' || !Number.isFinite(data.remainder)) {
        throw new TypeError('timeControls.restore: snapshot must be { scale, paused, remainder }');
      }
      scale = data.scale;
      paused = data.paused;
      remainder = data.remainder;
      return controls;
    },
  };
  return Object.freeze(controls);
}
