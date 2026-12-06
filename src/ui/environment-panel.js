// Environment panel model (S18b, Plan §6, §9.2).
//
// Wind mode/speed/direction, the atmosphere temperature offset and the slosh switch. These are
// simulation *construction* inputs: the wind model and atmosphere offset are baked into the core
// when it is created, so the panel reports `restartRequired` until the page rebuilds the world.
// It never pretends a live change reached the physics.
//
// Wind direction is entered as a meteorological bearing-from in degrees and handed to the wind model
// as radians. SI values stay SI in the model; the panel only converts at its edges.

import { DEG } from '../config/units.js';
import { WIND_MODES } from '../world/wind.js';

export const ENVIRONMENT_DEFAULTS = Object.freeze({
  mode: 'none',
  speedMps: 0,
  fromDeg: 0,
  temperatureOffsetK: 0,
  sloshEnabled: false,
});

/**
 * UI field metadata. The bounds are presentation limits for a manual control panel, not physical
 * constants; the core's own validators remain authoritative.
 */
export const ENVIRONMENT_FIELDS = Object.freeze([
  Object.freeze({ key: 'mode', label: 'Wind mode', type: 'enum', options: WIND_MODES }),
  Object.freeze({ key: 'speedMps', label: 'Wind speed', type: 'number', unit: 'm/s', min: 0, max: 150 }),
  Object.freeze({ key: 'fromDeg', label: 'Wind from', type: 'number', unit: 'deg', min: 0, max: 360 }),
  Object.freeze({ key: 'temperatureOffsetK', label: 'Temperature offset', type: 'number', unit: 'K', min: -50, max: 50 }),
  Object.freeze({ key: 'sloshEnabled', label: 'Slosh model', type: 'boolean' }),
]);

export class EnvironmentError extends Error {
  constructor(code, path, message) {
    super(`${path}: ${message}`);
    this.name = 'EnvironmentError';
    this.code = code;
    this.path = path;
  }
}

const fail = (code, path, message) => {
  throw new EnvironmentError(code, path, message);
};

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function checkField(key, value) {
  const field = ENVIRONMENT_FIELDS.find((entry) => entry.key === key);
  if (!field) fail('unknown_field', 'environment', `no field "${String(key)}"`);
  if (field.type === 'enum') {
    if (!field.options.includes(value)) fail('bad_value', key, `must be one of ${field.options.join(', ')}, got ${String(value)}`);
    return value;
  }
  if (field.type === 'boolean') {
    if (typeof value !== 'boolean') fail('bad_value', key, `must be true or false, got ${String(value)}`);
    return value;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) fail('bad_value', key, `must be a finite number, got ${String(value)}`);
  if (value < field.min || value > field.max) fail('bad_range', key, `must be in [${field.min}, ${field.max}] ${field.unit}`);
  return value;
}

/**
 * @param {object} [options]
 * @param {object} [options.initial]  starting settings (same shape as ENVIRONMENT_DEFAULTS)
 * @param {Function|null} [options.onChange] called with (key, value) after every accepted change
 */
export function createEnvironmentPanel({ initial = {}, onChange = null } = {}) {
  if (!isObject(initial)) throw new TypeError('createEnvironmentPanel: initial must be an object');
  if (onChange !== null && typeof onChange !== 'function') throw new TypeError('createEnvironmentPanel: onChange must be a function');

  const state = { ...ENVIRONMENT_DEFAULTS };
  for (const [key, value] of Object.entries(initial)) state[key] = checkField(key, value);
  let applied = { ...state };

  const panel = {
    fields() {
      return Object.freeze(ENVIRONMENT_FIELDS.map((field) => Object.freeze({ ...field, value: state[field.key] })));
    },
    get(key) {
      if (!Object.hasOwn(state, key)) fail('unknown_field', 'environment', `no field "${String(key)}"`);
      return state[key];
    },
    set(key, value) {
      const next = checkField(key, value);
      state[key] = next;
      onChange?.(key, next);
      return panel;
    },
    snapshot() {
      return Object.freeze({ ...state });
    },
    restore(data) {
      if (!isObject(data)) throw new TypeError('environment.restore: snapshot must be an object');
      const next = { ...ENVIRONMENT_DEFAULTS };
      for (const [key, value] of Object.entries(data)) next[key] = checkField(key, value);
      Object.assign(state, next);
      return panel;
    },
    /** Config for createWind(): steady mode takes speed [m/s] and bearing-from [rad]. */
    windConfig() {
      return Object.freeze({
        mode: state.mode,
        steady: Object.freeze({ speed: state.speedMps, from: state.fromDeg * DEG }),
      });
    },
    /** Construction options for the core (wind model, atmosphere offset) plus the slosh switch. */
    simConfig() {
      return Object.freeze({
        wind: panel.windConfig(),
        deltaT: state.temperatureOffsetK,
        sloshEnabled: state.sloshEnabled,
      });
    },
    /** True while the settings differ from what the running simulation was built with. */
    get restartRequired() {
      return Object.keys(state).some((key) => state[key] !== applied[key]);
    },
    /** Mark the current settings as applied (the page just rebuilt the world). */
    markApplied() {
      applied = { ...state };
      return panel;
    },
  };
  return Object.freeze(panel);
}
