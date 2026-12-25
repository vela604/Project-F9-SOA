/**
 * Telemetry recorder (S12).
 *
 * The recorder is a channel registry, not a set of hand-wired fields (Plan 4.8):
 *   addChannel({ id, unit, getter, rateHz })
 * Every graph, CSV/JSON export and later Atlas-Prism metric reads the SAME channel list.
 *
 * A channel getter is called with a small context object:
 *   { sim, tick, timeS, state }
 * and must return one finite number. Channels may sample slower than the recorder's base rate;
 * unsampled values are carried forward so every row is rectangular.
 *
 * Sampling is deterministic: a row is written on ticks that are multiples of
 * round(SIM_HZ / rateHz), starting at tick 0 (the first call to sample() picks the grid up from
 * the current state tick). No clocks, no Math.random.
 *
 * Exports:
 *   exportCSV()  header + rows, LF line endings
 *   exportJSON() { rateHz, channels, rows }
 */

import { DEFAULTS, SECONDS, SIM_HZ } from '../config/constants.js';
import { measureBody } from './events.js';

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
const RESERVED_IDS = new Set(['tick', 'timeS']);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);

export class RecorderError extends Error {
  constructor(code, path, message) {
    super(`${path}: ${message}`);
    this.name = 'RecorderError';
    this.code = code;
    this.path = path;
  }
}

const fail = (code, path, message) => {
  throw new RecorderError(code, path, message);
};

function requireRate(value, path) {
  if (!isFiniteNumber(value) || !(value > 0)) fail('bad_rate', path, `must be a finite number > 0 Hz, got ${String(value)}`);
  return value;
}

/** Tick interval for a rate, floored at one tick. */
export function ticksForRate(rateHz) {
  requireRate(rateHz, 'rateHz');
  return Math.max(1, Math.round(SIM_HZ / rateHz));
}

export class Recorder {
  #rateHz;
  #everyTicks;
  #channels = new Map();
  #rows = [];
  #lastTick = -1;
  #maxSamples;

  constructor(options = {}) {
    if (!isObject(options)) fail('bad_option', 'options', 'must be an object');
    const { rateHz = DEFAULTS.recorder.rateHz, maxSamples = null } = options;
    this.#rateHz = requireRate(rateHz, 'rateHz');
    this.#everyTicks = ticksForRate(rateHz);
    if (maxSamples !== null && (!Number.isSafeInteger(maxSamples) || maxSamples < 0)) {
      fail('bad_max_samples', 'maxSamples', `must be null or an integer >= 0, got ${String(maxSamples)}`);
    }
    this.#maxSamples = maxSamples;
  }

  get rateHz() { return this.#rateHz; }
  get everyTicks() { return this.#everyTicks; }
  get sampleCount() { return this.#rows.length; }

  /** Frozen channel metadata (no getters, safe for JSON/UI). */
  get channels() {
    return Object.freeze([...this.#channels.values()].map((c) => Object.freeze({ id: c.id, unit: c.unit, label: c.label, rateHz: c.rateHz })));
  }

  hasChannel(id) { return this.#channels.has(id); }

  /**
   * Register a channel.
   * @param {object} spec
   * @param {string} spec.id stable, unique, not `tick`/`timeS`
   * @param {string} spec.unit SI unit text, e.g. 'm', 'm/s', 'Pa', 'kg', '-'
   * @param {Function} spec.getter context -> finite number
   * @param {number} [spec.rateHz] sampling rate, defaults to the recorder rate
   * @param {string} [spec.label] human-readable label
   */
  addChannel(spec) {
    if (!isObject(spec)) fail('bad_channel', 'channel', 'must be an object');
    const { id } = spec;
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) fail('bad_id', 'channel.id', `must match ${ID_PATTERN}, got ${String(id)}`);
    if (RESERVED_IDS.has(id)) fail('reserved_id', 'channel.id', `"${id}" is reserved by the recorder`);
    if (this.#channels.has(id)) fail('duplicate_id', `channel "${id}"`, 'already registered');
    if (typeof spec.unit !== 'string' || spec.unit.length === 0) fail('bad_unit', `channel "${id}".unit`, 'must be a non-empty string');
    if (typeof spec.getter !== 'function') fail('bad_getter', `channel "${id}".getter`, 'must be a function');
    const rateHz = spec.rateHz === undefined ? this.#rateHz : requireRate(spec.rateHz, `channel "${id}".rateHz`);
    if (spec.label !== undefined && (typeof spec.label !== 'string' || spec.label.length === 0)) {
      fail('bad_label', `channel "${id}".label`, 'must be a non-empty string');
    }
    const everyTicks = ticksForRate(rateHz);
    this.#channels.set(id, {
      id,
      unit: spec.unit,
      label: spec.label ?? id,
      rateHz,
      everyTicks,
      getter: spec.getter,
      nextDue: null,
      last: null,
    });
    return this;
  }

  removeChannel(id) {
    this.#channels.delete(id);
    return this;
  }

  /** Sample every channel that is due on the current tick. Returns the row or null. */
  sample(sim) {
    const tick = sim?.state?.tick;
    if (!Number.isSafeInteger(tick) || tick < 0) fail('bad_sim', 'sample', 'needs a simulation with a non-negative integer state.tick');
    if (tick === this.#lastTick) return null;
    this.#lastTick = tick;
    if (tick % this.#everyTicks !== 0) return null;

    const context = Object.freeze({ sim, tick, timeS: SECONDS(tick), state: sim.state });
    const row = { tick, timeS: context.timeS };
    for (const channel of this.#channels.values()) {
      if (channel.nextDue === null || tick >= channel.nextDue) {
        const value = channel.getter(context);
        if (!isFiniteNumber(value)) fail('bad_value', `channel "${channel.id}"`, `getter returned ${String(value)}; channels must return finite numbers`);
        channel.last = value;
        channel.nextDue = tick + channel.everyTicks;
      }
      row[channel.id] = channel.last;
    }
    if (this.#maxSamples === 0) return null;
    this.#rows.push(Object.freeze(row));
    if (this.#maxSamples !== null && this.#rows.length > this.#maxSamples) this.#rows.shift();
    return row;
  }

  /** Frozen snapshot of rows (a shallow copy of the row array). */
  get rows() { return Object.freeze(this.#rows.slice()); }

  clear() {
    this.#rows = [];
    this.#lastTick = -1;
    for (const channel of this.#channels.values()) {
      channel.nextDue = null;
      channel.last = null;
    }
    return this;
  }

  /** CSV text: `tick,timeS,<channel ids>` with LF endings. */
  exportCSV({ includeUnits = false } = {}) {
    const channels = [...this.#channels.values()];
    const header = ['tick', 'timeS', ...channels.map((c) => c.id)];
    const lines = [header.join(',')];
    if (includeUnits) lines.push(['-', 's', ...channels.map((c) => c.unit)].join(','));
    for (const row of this.#rows) {
      lines.push(['tick', 'timeS', ...channels.map((c) => c.id)].map((key) => String(row[key] ?? '')).join(','));
    }
    return `${lines.join('\n')}\n`;
  }

  /** JSON text: { rateHz, channels: [{id,unit,label,rateHz}], rows }. */
  exportJSON({ space = 2 } = {}) {
    return JSON.stringify({ rateHz: this.#rateHz, channels: this.channels, rows: this.#rows }, null, space);
  }

  toJSON() {
    return { rateHz: this.#rateHz, everyTicks: this.#everyTicks, channels: this.channels, rows: this.#rows };
  }

  /** S15: rows, the tick cursor and each channel's carried-forward sample. */
  exportState() {
    const channels = {};
    for (const [id, channel] of this.#channels) channels[id] = { nextDue: channel.nextDue, last: channel.last };
    return { lastTick: this.#lastTick, rows: this.#rows.map((row) => ({ ...row })), channels };
  }

  /** S15: restore exportState() so a quickload resumes the exact sampling grid. */
  importState(snap) {
    if (!isObject(snap) || !Number.isSafeInteger(snap.lastTick) || !Array.isArray(snap.rows)) {
      fail('bad_snapshot', 'recorder', 'must be { lastTick, rows, channels }');
    }
    this.#rows = snap.rows.map((row) => Object.freeze({ ...row }));
    this.#lastTick = snap.lastTick;
    const channels = isObject(snap.channels) ? snap.channels : {};
    for (const [id, channel] of this.#channels) {
      const saved = channels[id];
      channel.nextDue = saved && Number.isSafeInteger(saved.nextDue) ? saved.nextDue : null;
      channel.last = saved && isFiniteNumber(saved.last) ? saved.last : null;
    }
    return this;
  }
}

export function createRecorder(options = {}) { return new Recorder(options); }

/**
 * Register the standard trajectory channels for one body. The measurement is cached per tick so
 * six channels cost one atmosphere/frame evaluation, not six.
 * @param {Recorder} recorder
 * @param {string} bodyId
 * @param {{prefix?: string, rateHz?: number}} [options]
 */
export function addBodyChannels(recorder, bodyId, { prefix = '', rateHz } = {}) {
  let cacheTick = -1;
  let cache = null;
  const measure = (sim) => {
    if (cacheTick !== sim.state.tick) {
      const body = sim.state.bodies.get(bodyId);
      if (!body) fail('unknown_body', `body "${bodyId}"`, 'is not in the simulation state');
      cache = measureBody(sim, body);
      cacheTick = sim.state.tick;
    }
    return cache;
  };
  const add = (id, unit, getter, label) => recorder.addChannel({ id: `${prefix}${id}`, unit, getter, label, ...(rateHz === undefined ? {} : { rateHz }) });
  add('altitudeM', 'm', (ctx) => measure(ctx.sim).altitudeM, 'geodetic altitude');
  add('speedMps', 'm/s', (ctx) => measure(ctx.sim).speedMps, 'inertial speed');
  add('verticalSpeedMps', 'm/s', (ctx) => measure(ctx.sim).verticalSpeedMps, 'radial speed');
  add('dynamicPressurePa', 'Pa', (ctx) => measure(ctx.sim).dynamicPressurePa, 'dynamic pressure');
  add('densityKgM3', 'kg/m^3', (ctx) => measure(ctx.sim).densityKgM3, 'air density');
  add('massKg', 'kg', (ctx) => {
    const body = ctx.sim.state.bodies.get(bodyId);
    return body.mass;
  }, 'body mass');
  return recorder;
}
