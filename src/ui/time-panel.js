// Time controls and fast-forward panel model (S18b, Plan §4.9, §9.2).
//
// Wraps the S15 `createTimeControls` (pause, single step, 0.1x-100x) and `fastForward` (advance the
// SAME core to a tick or +X s, optionally stopping on events). Scale changes how many whole ticks a
// real-time frame performs; the physics never sees a variable dt. Fast-forward emits planet-view
// samples through `onSample`, so the planet view stays live while the world is advanced off-screen.
//
// `runFastForward` is injectable so the panel can be tested without stepping a simulation.

import { SIM_HZ, SECONDS } from '../config/constants.js';
import { createTimeControls, fastForward } from '../sim/fastforward.js';

export const TIME_SCALES = Object.freeze([0.1, 0.5, 1, 2, 5, 10, 50, 100]);

export class TimePanelError extends Error {
  constructor(code, path, message) {
    super(`${path}: ${message}`);
    this.name = 'TimePanelError';
    this.code = code;
    this.path = path;
  }
}

const fail = (code, path, message) => {
  throw new TimePanelError(code, path, message);
};

/**
 * @param {object} options
 * @param {object} options.sim                simulation (state.tick)
 * @param {object|null} [options.controls]    S15 time controls (default: created here)
 * @param {Function} [options.runFastForward] fastForward implementation
 */
export function createTimePanel({ sim, controls = null, runFastForward = fastForward } = {}) {
  if (!sim?.state || !Number.isSafeInteger(sim.state.tick)) throw new TypeError('createTimePanel: needs a simulation');
  if (typeof runFastForward !== 'function') throw new TypeError('createTimePanel: runFastForward must be a function');
  const time = controls ?? createTimeControls(sim, { minScale: TIME_SCALES[0], maxScale: TIME_SCALES[TIME_SCALES.length - 1] });
  if (typeof time.setScale !== 'function' || typeof time.advance !== 'function') {
    throw new TypeError('createTimePanel: controls must be S15 time controls');
  }

  const panel = {
    scales: () => TIME_SCALES,

    setScale(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) fail('bad_value', 'scale', `must be a finite number, got ${String(value)}`);
      if (!TIME_SCALES.includes(value)) fail('bad_scale', 'scale', `choose one of ${TIME_SCALES.join(', ')}x, got ${value}`);
      time.setScale(value);
      return value;
    },

    pause() {
      time.pause();
      return panel;
    },

    resume() {
      time.resume();
      return panel;
    },

    togglePause() {
      if (time.paused) time.resume();
      else time.pause();
      return time.paused;
    },

    /** One simulation tick, regardless of pause or scale. */
    step() {
      return time.step();
    },

    /** Perform the ticks due for a real-time frame at the current scale. */
    advance(realSeconds) {
      if (typeof realSeconds !== 'number' || !Number.isFinite(realSeconds) || realSeconds < 0) {
        fail('bad_value', 'realSeconds', `must be a finite duration >= 0, got ${String(realSeconds)}`);
      }
      return time.advance(realSeconds);
    },

    /**
     * Advance to +durationSeconds (or a target tick) without rendering. Stops on the first of
     * `stopOn` event types when given.
     * @returns the fastForward result ({ endTick, reason, stopEvent, samples, ... })
     */
    fastForward({ durationSeconds = null, toTick = null, stopOn = [], sampleEveryS = null, maxTicks = null, onSample = null, onEvent = null } = {}) {
      if (!Array.isArray(stopOn) || stopOn.some((type) => typeof type !== 'string' || type.length === 0)) {
        fail('bad_value', 'stopOn', 'must be an array of event type strings');
      }
      const options = { stopOn, onSample, onEvent, maxTicks };
      if (toTick !== null) options.toTick = toTick;
      else {
        if (typeof durationSeconds !== 'number' || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
          fail('bad_value', 'durationSeconds', `must be a finite duration > 0, got ${String(durationSeconds)}`);
        }
        options.durationSeconds = durationSeconds;
      }
      if (sampleEveryS !== null) options.sampleEveryS = sampleEveryS;
      return runFastForward(sim, options);
    },

    /** What the HUD shows: simulation time, scale and pause state. */
    status() {
      return Object.freeze({
        tick: sim.state.tick,
        seconds: SECONDS(sim.state.tick),
        scale: time.scale,
        paused: time.paused,
        simulatedHz: SIM_HZ * time.scale,
      });
    },
  };
  return Object.freeze(panel);
}
