// Telemetry recorder (S12, Plan §4.8): a channel registry plus deterministic fixed-rate sampling.
//
// A channel is { id, unit, get(context) }. `context` = { sim, body, tick, seconds }. Channels are
// registered once and read at `rateHz` (default DEFAULTS.recorder.rateHz) by an integer tick
// cadence, so sampling never depends on wall-clock time and two runs produce the same rows.
//
// Rows are wide and flat: { tick, seconds, bodyId, <channel id>: value }. Values are stored as the
// channel returned them (finite numbers are required). CSV/JSON export is provided here and keeps
// the channel order, so a CSV diff between two runs is meaningful.
//
// The standard flight channels (flightChannels()) use only the frames module and the state the
// core already maintains; they add no physics.

import { DEFAULTS, SECONDS, SIM_HZ } from '../config/constants.js';
import { DEG } from '../config/units.js';
import {
  earthAngularVelocity,
  earthRotationAngle,
  ecefToGeodetic,
  eciToEcef,
  ecefToEciVector,
  enuFromEcefMatrix,
} from '../frames/frames.js';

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

const CHANNEL_ID = /^[A-Za-z][A-Za-z0-9_.-]*$/;

function finite(value, id) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail('bad_value', `channel "${id}"`, `must return a finite number, got ${String(value)}`);
  }
  return value;
}

const scratch = {
  rEcef: new Float64Array(3),
  lla: new Float64Array(3),
  m: new Float64Array(9),
  upEcef: new Float64Array(3),
  upEci: new Float64Array(3),
  omega: new Float64Array(3),
};

/** Geodetic altitude and the local up direction (ECI) of a body at the current tick. */
function localUp(sim, body) {
  const theta = earthRotationAngle(sim.state.tick, sim.state.theta0);
  eciToEcef(scratch.rEcef, body.r, theta);
  ecefToGeodetic(scratch.lla, scratch.rEcef);
  enuFromEcefMatrix(scratch.m, scratch.lla[0], scratch.lla[1]);
  scratch.upEcef[0] = scratch.m[6];
  scratch.upEcef[1] = scratch.m[7];
  scratch.upEcef[2] = scratch.m[8];
  ecefToEciVector(scratch.upEci, scratch.upEcef, theta);
  return scratch;
}

/** The standard flight channels (altitude, speed, vertical speed, mass, q, pitch). */
export function flightChannels() {
  return [
    {
      id: 'altitude', unit: 'm',
      get: ({ sim, body }) => localUp(sim, body).lla[2],
    },
    {
      id: 'speed', unit: 'm/s',
      get: ({ body }) => {
        // Ground-relative speed (ECI velocity minus the Earth-rotation velocity w x r): zero on the pad.
        const w = earthAngularVelocity(scratch.omega);
        const vx = body.v[0] - (w[1] * body.r[2] - w[2] * body.r[1]);
        const vy = body.v[1] - (w[2] * body.r[0] - w[0] * body.r[2]);
        const vz = body.v[2] - (w[0] * body.r[1] - w[1] * body.r[0]);
        return Math.hypot(vx, vy, vz);
      },
    },
    {
      id: 'verticalSpeed', unit: 'm/s',
      get: ({ sim, body }) => {
        const { upEci } = localUp(sim, body);
        return body.v[0] * upEci[0] + body.v[1] * upEci[1] + body.v[2] * upEci[2];
      },
    },
    { id: 'mass', unit: 'kg', get: ({ body }) => body.mass },
    { id: 'dynamicPressure', unit: 'Pa', get: ({ body }) => body.flight?.dynamicPressure ?? 0 },
    {
      id: 'pitch', unit: 'deg',
      get: ({ sim, body }) => {
        const { upEci } = localUp(sim, body);
        // Body +Z (nose) expressed in ECI is the third column of R(q); d = dot(nose, up).
        const m = body.q;
        const nx = 2 * (m[1] * m[3] + m[0] * m[2]);
        const ny = 2 * (m[2] * m[3] - m[0] * m[1]);
        const nz = 1 - 2 * (m[1] * m[1] + m[2] * m[2]);
        const d = Math.max(-1, Math.min(1, nx * upEci[0] + ny * upEci[1] + nz * upEci[2]));
        return Math.acos(d) / DEG;
      },
    },
  ];
}

export class Recorder {
  #channels = new Map();
  #rows = [];
  #everyTicks;
  #lastTick = -1;

  /** @param {{rateHz?: number, channels?: Array<{id:string, unit:string, get:Function}>}} [options] */
  constructor({ rateHz = DEFAULTS.recorder.rateHz, channels = [] } = {}) {
    if (typeof rateHz !== 'number' || !Number.isFinite(rateHz) || !(rateHz > 0)) {
      throw new RangeError(`createRecorder: rateHz must be a finite number > 0, got ${String(rateHz)}`);
    }
    this.#everyTicks = Math.max(1, Math.round(SIM_HZ / rateHz));
    for (const channel of channels) this.registerChannel(channel);
  }

  /** Ticks between samples (integer; derived from SIM_HZ and rateHz). */
  get everyTicks() { return this.#everyTicks; }

  get channels() { return Object.freeze([...this.#channels.values()].map((c) => Object.freeze({ id: c.id, unit: c.unit }))); }

  get rows() { return this.#rows; }

  registerChannel({ id, unit, get } = {}) {
    if (typeof id !== 'string' || !CHANNEL_ID.test(id)) fail('bad_id', 'channel', `id must match ${CHANNEL_ID}, got ${String(id)}`);
    if (this.#channels.has(id)) fail('duplicate', `channel "${id}"`, 'already registered');
    if (typeof unit !== 'string' || unit.length === 0) fail('bad_unit', `channel "${id}"`, 'unit must be a non-empty string');
    if (typeof get !== 'function') fail('bad_getter', `channel "${id}"`, 'get must be a function');
    this.#channels.set(id, Object.freeze({ id, unit, get }));
    return this;
  }

  registerChannels(list) {
    for (const channel of list) this.registerChannel(channel);
    return this;
  }

  /** Recorder hook: sample once per cadence tick. Bound arrow, so it can be passed as a hook. */
  sample = (sim) => {
    const tick = sim?.state?.tick;
    if (!Number.isSafeInteger(tick) || tick < 0) fail('bad_sim', 'sample', 'needs a simulation with an integer state.tick');
    if (tick === this.#lastTick || tick % this.#everyTicks !== 0) return this.#rows;
    this.#lastTick = tick;
    const seconds = SECONDS(tick);
    for (const body of sim.state.bodies.values()) {
      const context = { sim, body, tick, seconds };
      const row = { tick, seconds, bodyId: body.id };
      for (const channel of this.#channels.values()) row[channel.id] = finite(channel.get(context), channel.id);
      this.#rows.push(Object.freeze(row));
    }
    return this.#rows;
  };

  reset() {
    this.#rows.length = 0;
    this.#lastTick = -1;
    return this;
  }

  /** JSON-safe export: channel list plus flat rows. */
  toJSON() {
    return {
      channels: this.channels.map((c) => ({ id: c.id, unit: c.unit })),
      sampleEveryTicks: this.#everyTicks,
      rows: this.#rows.map((row) => ({ ...row })),
    };
  }
}

/** Create a recorder (see header). */
export function createRecorder(options) {
  return new Recorder(options);
}

const csvCell = (value) => {
  const text = typeof value === 'number' ? String(value) : String(value ?? '');
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

/** CSV text: `tick,seconds,body,<channel ids...>`; one row per body per sample. */
export function recorderToCsv(recorder) {
  if (!(recorder instanceof Recorder)) throw new TypeError('recorderToCsv: needs a recorder');
  const ids = recorder.channels.map((c) => c.id);
  const lines = [['tick', 'seconds', 'body', ...ids].join(',')];
  for (const row of recorder.rows) {
    lines.push([row.tick, row.seconds, row.bodyId, ...ids.map((id) => row[id])].map(csvCell).join(','));
  }
  return `${lines.join('\n')}\n`;
}

/** JSON text (deterministic key order from toJSON()). */
export function recorderToJson(recorder, space = 0) {
  if (!(recorder instanceof Recorder)) throw new TypeError('recorderToJson: needs a recorder');
  return JSON.stringify(recorder.toJSON(), null, space);
}
