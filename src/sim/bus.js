/**
 * Command bus (S12).
 *
 * Every control action enters the simulation through ONE typed command. Manual UI, scripts,
 * cheat tools and (later) guidance all speak this language, so the simulation has exactly one
 * deterministic input path (Plan 4.8).
 *
 * Command envelope
 *   type    one of COMMAND_TYPES
 *   source  manual | script | cheat | guidance
 *   tick    integer tick at which the command becomes effective (default: the bus's next tick)
 *   seq     assigned by the bus; commands due on the same tick run in seq order
 *
 * Commands are pure data. Validation happens on enqueue (fail fast); `drain(tick)` returns the
 * commands due at or before `tick` in stable (tick, seq) order and appends them to the command
 * log. The log alone, together with the initial state and the seed, is enough for a deterministic
 * replay.
 *
 * The bus does not know what an engine, a tank or a clamp is. Core.js/applyCommand() interprets
 * the validated command against the simulation. `stage.separate` and `fairing.split` are
 * executable from S13 onward (session.js detaches the named subtree into a new body).
 */

export const COMMAND_SOURCES = Object.freeze(['manual', 'script', 'cheat', 'guidance']);

/** Physical upper bounds on separation / fairing impulse magnitudes [N s]. */
export const MAX_SEPARATION_IMPULSE_NS = 200000;
export const MAX_FAIRING_IMPULSE_NS = 25000;

/** Command names from Plan 4.8 plus the scripted-attitude/clamp helpers S12 needs. */
export const COMMAND_TYPES = Object.freeze([
  'engine.throttle',
  'engine.gimbal',
  'engine.ignite',
  'engine.shutdown',
  'engine.fail',
  'attitude.pitch',
  'attitude.set',
  'clamp.release',
  'fuel.load',
  'time.scale',
  'stage.separate',
  'fairing.split',
  'legs.deploy',
  'fin.deflect',
  'fin.deploy',
  'rcs.fire',
  'rcs.pulse',
  'chute.deploy',
]);

/** Types the flight session can execute (S12 commands plus the S13 separations). */
export const IMPLEMENTED_TYPES = Object.freeze([
  'engine.throttle',
  'engine.gimbal',
  'engine.ignite',
  'engine.shutdown',
  'engine.fail',
  'attitude.pitch',
  'attitude.set',
  'clamp.release',
  'fuel.load',
  'time.scale',
  'stage.separate',
  'fairing.split',
  'legs.deploy',
  'fin.deflect',
  'fin.deploy',
  'rcs.fire',
  'rcs.pulse',
  'chute.deploy',
]);

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);

/** Typed validation/dispatch error. `code` is machine-readable; `path` names the field. */
export class CommandError extends Error {
  constructor(code, path, message) {
    super(`${path}: ${message}`);
    this.name = 'CommandError';
    this.code = code;
    this.path = path;
  }
}

const fail = (code, path, message) => {
  throw new CommandError(code, path, message);
};

function requireId(value, path) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    fail('bad_id', path, `must be a stable id string matching ${ID_PATTERN}, got ${String(value)}`);
  }
  return value;
}

function requireFinite(value, path) {
  if (!isFiniteNumber(value)) fail('bad_number', path, `must be a finite number, got ${String(value)}`);
  return value;
}

function requireUnitInterval(value, path) {
  requireFinite(value, path);
  if (value < 0 || value > 1) fail('bad_fraction', path, `must be in [0, 1] (a fraction, not a percent), got ${value}`);
  return value;
}

function requireAngle(value, path) {
  requireFinite(value, path);
  if (Math.abs(value) > Math.PI) fail('bad_angle', path, `must be an angle in [-pi, pi] rad, got ${value}`);
  return value;
}

/** Envelope keys allowed per command type (besides type/source/tick/seq). */
const PAYLOAD = Object.freeze({
  'engine.throttle': ['bodyId', 'engineId', 'partId', 'fraction', 'throttle'],
  'engine.gimbal': ['bodyId', 'engineId', 'partId', 'pitch', 'yaw'],
  'engine.ignite': ['bodyId', 'engineId', 'partId', 'throttle'],
  'engine.shutdown': ['bodyId', 'engineId', 'partId'],
  'engine.fail': ['bodyId', 'engineId', 'partId', 'mode'],
  'attitude.pitch': ['bodyId', 'pitch'],
  'attitude.set': ['bodyId', 'q'],
  'clamp.release': ['bodyId'],
  'fuel.load': ['bodyId', 'tankId', 'fraction'],
  'time.scale': ['scale'],
  'stage.separate': ['bodyId', 'stageId', 'impulseNs'],
  'fairing.split': ['bodyId', 'impulseNs'],
  'legs.deploy': ['bodyId', 'deploy'],
  'fin.deflect': ['bodyId', 'finId', 'angle', 'deflections'],
  'fin.deploy': ['bodyId', 'deploy'],
  'chute.deploy': ['bodyId'],
  'rcs.fire': ['bodyId', 'duties', 'durationTicks'],
  'rcs.pulse': ['bodyId', 'duties', 'durationTicks'],
});

function rejectUnknownFields(input, allowed) {
  for (const key of Object.keys(input)) {
    if (['type', 'source', 'tick', 'seq'].includes(key)) continue;
    if (!allowed.includes(key)) fail('unknown_field', key, `is not a field of command "${input.type}"`);
  }
}

const engineIdOf = (input) => {
  if (input.engineId !== undefined && input.partId !== undefined && input.engineId !== input.partId) {
    fail('conflicting_id', 'engineId', 'engineId and partId disagree');
  }
  return input.engineId ?? input.partId;
};

/**
 * Validate and normalise one command. Does not assign a sequence number: the bus does that.
 * @param {object} input
 * @param {{tick?:number, seq?:number}} [options]  tick is the default when input.tick is absent.
 * @returns {object} frozen normalised command
 */
export function validateCommand(input, { tick = 0, seq = 0 } = {}) {
  if (!isObject(input)) fail('bad_command', 'command', 'must be an object');
  const type = input.type;
  if (typeof type !== 'string' || !COMMAND_TYPES.includes(type)) {
    fail('bad_type', 'type', `must be one of ${COMMAND_TYPES.join(', ')}, got ${String(type)}`);
  }
  const source = input.source;
  if (typeof source !== 'string' || !COMMAND_SOURCES.includes(source)) {
    fail('bad_source', 'source', `must be one of ${COMMAND_SOURCES.join(', ')}, got ${String(source)}`);
  }
  const stamp = input.tick === undefined ? tick : input.tick;
  if (!Number.isSafeInteger(stamp) || stamp < 0) {
    fail('bad_tick', 'tick', `must be a non-negative safe integer, got ${String(stamp)}`);
  }
  if (!Number.isSafeInteger(seq) || seq < 0) fail('bad_seq', 'seq', `must be a non-negative safe integer, got ${String(seq)}`);

  rejectUnknownFields(input, PAYLOAD[type]);
  const out = { type, source, tick: stamp, seq };

  switch (type) {
    case 'engine.throttle': {
      out.bodyId = requireId(input.bodyId, 'bodyId');
      out.engineId = requireId(engineIdOf(input), 'engineId');
      out.fraction = requireUnitInterval(input.fraction ?? input.throttle, 'fraction');
      break;
    }
    case 'engine.gimbal': {
      out.bodyId = requireId(input.bodyId, 'bodyId');
      out.engineId = requireId(engineIdOf(input), 'engineId');
      out.pitch = requireAngle(input.pitch ?? 0, 'pitch');
      out.yaw = requireAngle(input.yaw ?? 0, 'yaw');
      break;
    }
    case 'engine.ignite': {
      out.bodyId = requireId(input.bodyId, 'bodyId');
      out.engineId = requireId(engineIdOf(input), 'engineId');
      if (input.throttle !== undefined) out.throttle = requireUnitInterval(input.throttle, 'throttle');
      break;
    }
    case 'engine.shutdown': {
      out.bodyId = requireId(input.bodyId, 'bodyId');
      out.engineId = requireId(engineIdOf(input), 'engineId');
      break;
    }
    case 'engine.fail': {
      out.bodyId = requireId(input.bodyId, 'bodyId');
      out.engineId = requireId(engineIdOf(input), 'engineId');
      if (input.mode !== undefined) {
        if (input.mode !== 'cutoff' && input.mode !== 'locked') fail('bad_field', 'mode', 'must be "cutoff" or "locked"');
        out.mode = input.mode;
      } else {
        out.mode = 'cutoff';
      }
      break;
    }
    case 'attitude.pitch': {
      out.bodyId = requireId(input.bodyId, 'bodyId');
      out.pitch = requireAngle(input.pitch, 'pitch');
      break;
    }
    case 'attitude.set': {
      out.bodyId = requireId(input.bodyId, 'bodyId');
      if (!Array.isArray(input.q) || input.q.length !== 4 || !input.q.every(isFiniteNumber)) {
        fail('bad_quaternion', 'q', 'must be an array of 4 finite numbers [w, x, y, z]');
      }
      const norm = Math.hypot(...input.q);
      if (!(norm > 0) || !Number.isFinite(norm)) fail('bad_quaternion', 'q', 'must have a finite non-zero norm');
      // Re-normalising an already-unit quaternion is not bit-idempotent, and a replay feeds the
      // logged (already normalised) q back through validation. Keep unit input untouched so a
      // command log replays to bit-identical state.
      out.q = Object.freeze(Math.abs(norm - 1) <= 1e-12 ? input.q.slice() : input.q.map((x) => x / norm));
      break;
    }
    case 'clamp.release': {
      out.bodyId = requireId(input.bodyId, 'bodyId');
      break;
    }
    case 'fuel.load': {
      if (input.bodyId !== undefined) out.bodyId = requireId(input.bodyId, 'bodyId');
      out.tankId = requireId(input.tankId, 'tankId');
      out.fraction = requireUnitInterval(input.fraction, 'fraction');
      break;
    }
    case 'time.scale': {
      requireFinite(input.scale, 'scale');
      if (!(input.scale > 0)) fail('bad_scale', 'scale', `must be > 0, got ${input.scale}`);
      if (input.scale > 100) fail('bad_scale', 'scale', `must be <= 100, got ${input.scale}`);
      out.scale = input.scale;
      break;
    }
    case 'stage.separate': {
      out.bodyId = requireId(input.bodyId, 'bodyId');
      if (input.stageId !== undefined) out.stageId = requireId(input.stageId, 'stageId');
      if (input.impulseNs !== undefined) {
        const v = requireFinite(input.impulseNs, 'impulseNs');
        if (v < 0 || v > MAX_SEPARATION_IMPULSE_NS) {
          fail('bad_impulse', 'impulseNs', `must be in [0, ${MAX_SEPARATION_IMPULSE_NS}], got ${v}`);
        }
        out.impulseNs = v;
      }
      break;
    }
    case 'chute.deploy': {
      out.bodyId = requireId(input.bodyId, 'bodyId');
      break;
    }
    case 'fairing.split': {
      out.bodyId = requireId(input.bodyId, 'bodyId');
      if (input.impulseNs !== undefined) {
        const v = requireFinite(input.impulseNs, 'impulseNs');
        if (v < 0 || v > MAX_FAIRING_IMPULSE_NS) {
          fail('bad_impulse', 'impulseNs', `must be in [0, ${MAX_FAIRING_IMPULSE_NS}], got ${v}`);
        }
        out.impulseNs = v;
      }
      break;
    }
    case 'legs.deploy': {
      out.bodyId = requireId(input.bodyId, 'bodyId');
      if (typeof input.deploy !== 'boolean') fail('bad_field', 'deploy', 'must be a boolean');
      out.deploy = input.deploy;
      break;
    }
    case 'fin.deflect': {
      out.bodyId = requireId(input.bodyId, 'bodyId');
      if (input.finId !== undefined) out.finId = requireId(input.finId, 'finId');
      if (input.angle !== undefined) out.angle = requireAngle(input.angle, 'angle');
      if (input.deflections !== undefined) {
        if (!isObject(input.deflections)) fail('bad_field', 'deflections', 'must be an object { finId: angle }');
        for (const [key, value] of Object.entries(input.deflections)) {
          if (!isFiniteNumber(value)) fail('bad_field', `deflections.${key}`, 'must be a finite number [rad]');
        }
        out.deflections = Object.freeze({ ...input.deflections });
      }
      if (input.angle === undefined && input.deflections === undefined) {
        fail('bad_field', 'angle', 'either angle (with finId) or deflections must be provided');
      }
      break;
    }
    case 'fin.deploy': {
      out.bodyId = requireId(input.bodyId, 'bodyId');
      if (typeof input.deploy !== 'boolean') fail('bad_field', 'deploy', 'must be a boolean');
      out.deploy = input.deploy;
      break;
    }
    case 'rcs.fire': {
      out.bodyId = requireId(input.bodyId, 'bodyId');
      if (!isObject(input.duties)) fail('bad_field', 'duties', 'must be an object { thrusterId: fraction }');
      for (const [key, value] of Object.entries(input.duties)) {
        if (!isFiniteNumber(value) || value < 0 || value > 1) fail('bad_field', `duties.${key}`, 'must be a finite number in [0, 1]');
      }
      out.duties = Object.freeze({ ...input.duties });
      if (input.durationTicks !== undefined) {
        if (!Number.isSafeInteger(input.durationTicks) || input.durationTicks < 1) fail('bad_duration', 'durationTicks', `must be a positive safe integer >= 1, got ${String(input.durationTicks)}`);
        out.durationTicks = input.durationTicks;
      }
      break;
    }
    case 'rcs.pulse': {
      out.bodyId = requireId(input.bodyId, 'bodyId');
      if (!isObject(input.duties)) fail('bad_field', 'duties', 'must be an object { thrusterId: fraction }');
      for (const [key, value] of Object.entries(input.duties)) {
        if (!isFiniteNumber(value) || value < 0 || value > 1) fail('bad_field', `duties.${key}`, 'must be a finite number in [0, 1]');
      }
      out.duties = Object.freeze({ ...input.duties });
      if (!Number.isSafeInteger(input.durationTicks) || input.durationTicks < 1) fail('bad_duration', 'durationTicks', `must be a positive safe integer >= 1, got ${String(input.durationTicks)}`);
      out.durationTicks = input.durationTicks;
      break;
    }
    default:
      fail('bad_type', 'type', `unsupported command "${type}"`);
  }
  return Object.freeze(out);
}

/**
 * Deterministic command queue and replay log.
 *
 * `currentTick` is the tick that a command with no explicit stamp targets: initially 0; after
 * `drain(t)` it becomes t + 1. Commands enqueued from outside the tick loop therefore default to
 * the next step, while a script may schedule any future tick explicitly.
 */
export class CommandBus {
  #queue = [];
  #log = [];
  #seq = 0;
  #currentTick;

  constructor({ tick = 0 } = {}) {
    if (!Number.isSafeInteger(tick) || tick < 0) throw new CommandError('bad_tick', 'tick', `must be a non-negative safe integer, got ${String(tick)}`);
    this.#currentTick = tick;
  }

  get currentTick() { return this.#currentTick; }
  get pendingCount() { return this.#queue.length; }
  get pending() { return Object.freeze(this.#queue.slice()); }
  get log() { return Object.freeze(this.#log.slice()); }

  /** Validate, stamp and enqueue one command. Returns the frozen normalised command. */
  enqueue(command) {
    const explicit = isObject(command) ? command.tick : undefined;
    const tick = explicit === undefined ? this.#currentTick : explicit;
    if (!Number.isSafeInteger(tick) || tick < 0) fail('bad_tick', 'tick', `must be a non-negative safe integer, got ${String(tick)}`);
    if (tick < this.#currentTick) fail('past_tick', 'tick', `tick ${tick} is past the bus tick ${this.#currentTick}`);
    this.#seq += 1;
    const normalised = validateCommand(command, { tick: this.#currentTick, seq: this.#seq });
    if (normalised.tick < this.#currentTick) fail('past_tick', 'tick', `tick ${normalised.tick} is past the bus tick ${this.#currentTick}`);
    this.#queue.push(normalised);
    return normalised;
  }

  /** Alias for enqueue, for callers that read better as `bus.send(...)`. */
  send(command) { return this.enqueue(command); }

  /** Schedule a command at an explicit tick. */
  schedule(tick, command) {
    if (!isObject(command)) fail('bad_command', 'command', 'must be an object');
    return this.enqueue({ ...command, tick });
  }

  /** Return commands due at or before `tick` in (tick, seq) order and append them to the log. */
  drain(tick) {
    if (!Number.isSafeInteger(tick) || tick < 0) fail('bad_tick', 'tick', `must be a non-negative safe integer, got ${String(tick)}`);
    const due = [];
    const future = [];
    for (const command of this.#queue) (command.tick <= tick ? due : future).push(command);
    due.sort((a, b) => a.tick - b.tick || a.seq - b.seq);
    this.#queue = future;
    this.#log.push(...due);
    this.#currentTick = tick + 1;
    return Object.freeze(due);
  }

  /** Alias for drain. */
  dispatch(tick) { return this.drain(tick); }

  /** Replace the queue with commands (for replay). The log is cleared. */
  load(commands) {
    if (!Array.isArray(commands)) fail('bad_command', 'commands', 'must be an array');
    this.#queue = [];
    this.#log = [];
    this.#seq = 0;
    for (const command of commands) this.enqueue(command);
    return this;
  }

  /** The dispatched command log; a fresh array, ready for JSON. */
  exportLog() { return this.#log.map((command) => ({ ...command })); }

  reset({ tick = 0 } = {}) {
    this.#queue = [];
    this.#log = [];
    this.#seq = 0;
    this.#currentTick = tick;
    return this;
  }

  toJSON() {
    return { tick: this.#currentTick, pending: this.#queue.map((command) => ({ ...command })), log: this.exportLog() };
  }

  /** S15: snapshot alias for the queue cursor, pending commands and dispatched log. */
  exportState() { return this.toJSON(); }

  /** S15: restore from exportState() / toJSON() (queue ordering and sequence numbers preserved). */
  importState(snap) {
    if (!isObject(snap) || !Number.isSafeInteger(snap.tick) || snap.tick < 0) {
      fail('bad_snapshot', 'bus', 'must be { tick, pending, log } with a non-negative integer tick');
    }
    const pending = snap.pending ?? [];
    const log = snap.log ?? [];
    if (!Array.isArray(pending) || !Array.isArray(log)) fail('bad_snapshot', 'bus', 'pending and log must be arrays');
    this.#queue = pending.map((command) => ({ ...command }));
    this.#log = log.map((command) => ({ ...command }));
    this.#currentTick = snap.tick;
    let maxSeq = 0;
    for (const command of [...this.#log, ...this.#queue]) {
      if (Number.isSafeInteger(command.seq) && command.seq > maxSeq) maxSeq = command.seq;
    }
    this.#seq = maxSeq;
    return this;
  }
}

/** Create a command bus. `tick` is the first tick that un-stamped commands target. */
export function createCommandBus(options = {}) { return new CommandBus(options); }

/** Rebuild a bus from a previously exported command log (deterministic replay). */
export function replayCommandBus(commands, options = {}) { return new CommandBus(options).load(commands); }
