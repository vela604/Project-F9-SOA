// Typed, tick-stamped command bus (S12, Plan §4.8).
//
// One bus serves manual control, scripts, cheat tools and (later) guidance. A command is a plain,
// frozen record { type, tick, source, payload }; `tick` is the simulation tick at whose START the
// command takes effect (core.js runs the bus in the `commands` stage, before forces/integration).
//
// ---- Determinism -------------------------------------------------------------------------------
// `send()` validates and queues; `dispatch(sim)` applies, in send order, every queued command whose
// tick equals the simulation tick, and appends each applied command to `log`. Nothing depends on
// wall-clock time or on Map iteration of handler maps: the queue alone decides the order. Replaying
// the log into a fresh bus at the same ticks therefore reproduces the run bit-for-bit.
//
// Commands for an earlier tick are refused when sent (a run that needs one is already out of
// order). Commands for a future tick stay queued until dispatch reaches that tick. A handler may
// send a command for the current tick while dispatch is running; it is applied in the same dispatch
// (after the commands already queued), never silently dropped.
//
// The bus does not know what a command does: handlers are supplied by the owning subsystem
// (propulsion.js for the engine commands, separation/staging for S13).

export const COMMAND_SOURCES = Object.freeze(['manual', 'script', 'cheat', 'guidance']);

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

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);

function requireId(payload, key) {
  const value = payload[key];
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) {
    fail('bad_payload', key, `must be a non-empty id string without surrounding whitespace, got ${String(value)}`);
  }
  return value;
}

function requireFraction(payload, key) {
  const value = payload[key];
  if (!isFiniteNumber(value) || value < 0 || value > 1) {
    fail('bad_payload', key, `must be a finite number in [0, 1], got ${String(value)}`);
  }
  return value;
}

function requireAngle(payload, key) {
  const value = payload[key];
  if (!isFiniteNumber(value)) fail('bad_payload', key, `must be a finite angle [rad], got ${String(value)}`);
  return value;
}

/** type -> validate(payload) -> normalised plain payload. Payload keys are exact. */
const DEFINITIONS = Object.freeze({
  'engine.throttle': (payload) => {
    const out = { bodyId: requireId(payload, 'bodyId'), engineId: requireId(payload, 'engineId'), throttle: requireFraction(payload, 'throttle') };
    requireKeys(payload, ['bodyId', 'engineId', 'throttle'], 'engine.throttle');
    return out;
  },
  'engine.run': (payload) => {
    const out = { bodyId: requireId(payload, 'bodyId'), engineId: requireId(payload, 'engineId') };
    if (typeof payload.run !== 'boolean') fail('bad_payload', 'run', `must be a boolean, got ${String(payload.run)}`);
    out.run = payload.run;
    if (payload.throttle !== undefined) out.throttle = requireFraction(payload, 'throttle');
    requireKeys(payload, ['bodyId', 'engineId', 'run', 'throttle'], 'engine.run');
    return out;
  },
  'engine.gimbal': (payload) => {
    const out = { bodyId: requireId(payload, 'bodyId'), engineId: requireId(payload, 'engineId') };
    out.pitch = requireAngle(payload, 'pitch');
    out.yaw = requireAngle(payload, 'yaw');
    requireKeys(payload, ['bodyId', 'engineId', 'pitch', 'yaw'], 'engine.gimbal');
    return out;
  },
  'clamps.release': (payload) => {
    const out = { bodyId: requireId(payload, 'bodyId') };
    requireKeys(payload, ['bodyId'], 'clamps.release');
    return out;
  },
  'stage.separate': (payload) => {
    const out = { bodyId: requireId(payload, 'bodyId'), partId: requireId(payload, 'partId'), newBodyId: requireId(payload, 'newBodyId') };
    requireKeys(payload, ['bodyId', 'partId', 'newBodyId'], 'stage.separate');
    return out;
  },
  'legs.deploy': (payload) => {
    const out = { bodyId: requireId(payload, 'bodyId') };
    if (typeof payload.fraction !== 'number' || !Number.isFinite(payload.fraction) || payload.fraction < 0 || payload.fraction > 1) {
      fail('bad_payload', 'fraction', 'must be a finite number in [0, 1]');
    }
    out.fraction = payload.fraction;
    requireKeys(payload, ['bodyId', 'fraction'], 'legs.deploy');
    return out;
  },
  'gridfin.set': (payload) => {
    const out = { bodyId: requireId(payload, 'bodyId'), finId: requireId(payload, 'finId') };
    if (typeof payload.angleRad !== 'number' || !Number.isFinite(payload.angleRad)) {
      fail('bad_payload', 'angleRad', 'must be a finite number');
    }
    out.angleRad = payload.angleRad;
    requireKeys(payload, ['bodyId', 'finId', 'angleRad'], 'gridfin.set');
    return out;
  },
  'rcs.set': (payload) => {
    const out = { bodyId: requireId(payload, 'bodyId'), thrusterId: requireId(payload, 'thrusterId') };
    if (typeof payload.duty !== 'number' || !Number.isFinite(payload.duty) || payload.duty < 0 || payload.duty > 1) {
      fail('bad_payload', 'duty', 'must be a finite number in [0, 1]');
    }
    out.duty = payload.duty;
    requireKeys(payload, ['bodyId', 'thrusterId', 'duty'], 'rcs.set');
    return out;
  },
  'fairing.split': (payload) => {
    const out = { bodyId: requireId(payload, 'bodyId') };
    if (!Array.isArray(payload.partIds) || payload.partIds.length !== 2) fail('bad_payload', 'partIds', 'must be an array of two part ids');
    if (!Array.isArray(payload.newBodyIds) || payload.newBodyIds.length !== 2) fail('bad_payload', 'newBodyIds', 'must be an array of two body ids');
    out.partIds = payload.partIds.map((id) => requireId({ partId: id }, 'partId'));
    out.newBodyIds = payload.newBodyIds.map((id) => requireId({ bodyId: id }, 'bodyId'));
    requireKeys(payload, ['bodyId', 'partIds', 'newBodyIds'], 'fairing.split');
    return out;
  },
});

function requireKeys(payload, allowed, type) {
  for (const key of Object.keys(payload)) {
    if (!allowed.includes(key)) fail('bad_payload', `${type}.${key}`, `unknown field; allowed: ${allowed.join(', ')}`);
  }
}

/** Every command type the core knows about. */
export const COMMAND_TYPES = Object.freeze(Object.keys(DEFINITIONS));

// ---- payload copy ------------------------------------------------------------------------------
// Payloads are flat JSON-safe objects. The copy is frozen so neither the caller nor a handler can
// mutate a queued or logged command after validation.

function copyPayload(value) {
  if (Array.isArray(value)) return Object.freeze(value.map(copyPayload));
  if (isObject(value)) return Object.freeze(Object.fromEntries(Object.entries(value).map(([k, v]) => [k, copyPayload(v)])));
  return value;
}

export class CommandBus {
  #handlers;
  #queue = [];
  #log = [];
  #tick = 0;
  #nextTick = 0; // earliest tick a new command may target

  /** @param {{handlers?: Object<string, (command:object, sim:object) => void>}} [options] */
  constructor({ handlers = {} } = {}) {
    if (!isObject(handlers)) throw new TypeError('createCommandBus: handlers must be an object');
    for (const [type, handler] of Object.entries(handlers)) {
      if (!Object.hasOwn(DEFINITIONS, type)) fail('unknown_command', type, `no such command type; known: ${COMMAND_TYPES.join(', ')}`);
      if (typeof handler !== 'function') fail('bad_handler', type, 'a handler must be a function');
    }
    this.#handlers = Object.freeze({ ...handlers });
  }

  /** Last simulation tick the bus has dispatched for. */
  get tick() { return this.#tick; }

  /** Number of commands waiting for a later tick. */
  get pending() { return this.#queue.length; }

  /** Frozen copies of every applied command, in application order (the replay log). */
  get log() { return Object.freeze([...this.#log]); }

  /**
   * Validate and queue one command.
   * @param {string} type
   * @param {object} payload
   * @param {{tick?: number, source?: string}} [options] tick defaults to the current bus tick.
   * @returns {object} the frozen command
   */
  send(type, payload, { tick = this.#nextTick, source = 'manual' } = {}) {
    if (typeof type !== 'string' || !Object.hasOwn(DEFINITIONS, type)) {
      fail('unknown_command', String(type), `no such command type; known: ${COMMAND_TYPES.join(', ')}`);
    }
    if (!isObject(payload)) fail('bad_payload', type, 'payload must be an object');
    if (!Number.isSafeInteger(tick) || tick < 0) fail('bad_tick', type, `tick must be a non-negative safe integer, got ${String(tick)}`);
    if (tick < this.#nextTick) fail('late_command', type, `cannot schedule for tick ${tick}; the next dispatchable tick is ${this.#nextTick}`);
    if (!COMMAND_SOURCES.includes(source)) fail('bad_source', type, `source must be one of ${COMMAND_SOURCES.join(', ')}, got ${String(source)}`);
    if (typeof this.#handlers[type] !== 'function') fail('unhandled_command', type, 'no handler is registered for this command type');
    const command = Object.freeze({ type, tick, source, payload: copyPayload(DEFINITIONS[type](payload)) });
    this.#queue.push(command);
    return command;
  }

  /**
   * Apply every queued command for `sim.state.tick` (in order) and log it.
   * @returns {object[]} the commands applied in this call
   */
  // Bound arrow: dispatch is passed directly as a simulation hook, without a receiver.
  dispatch = (sim) => {
    const tick = sim?.state?.tick;
    if (!Number.isSafeInteger(tick) || tick < 0) fail('bad_sim', 'dispatch', 'needs a simulation with an integer state.tick');
    this.#tick = tick;
    this.#nextTick = tick; // a handler may send a command for the tick being dispatched
    const applied = [];
    while (this.#queue.length > 0) {
      const next = this.#queue[0];
      if (next.tick > tick) break;
      if (next.tick < tick) fail('late_command', next.type, `queued for tick ${next.tick} but dispatch is at tick ${tick}`);
      this.#queue.shift();
      const handler = this.#handlers[next.type];
      if (typeof handler !== 'function') fail('unhandled_command', next.type, 'no handler is registered for this command type');
      handler(next, sim);
      this.#log.push(next);
      applied.push(next);
    }
    this.#nextTick = tick + 1;
    return applied;
  };

  /** JSON-safe copy of the bus state: applied log, waiting queue and tick bookkeeping (S15 snapshots). */
  snapshot() {
    return {
      tick: this.#tick,
      nextTick: this.#nextTick,
      queue: this.#queue.map((c) => ({ type: c.type, tick: c.tick, source: c.source, payload: c.payload })),
      log: this.#log.map((c) => ({ type: c.type, tick: c.tick, source: c.source, payload: c.payload })),
    };
  }

  /**
   * Replace the bus state from `snapshot()` (S15 quickload). Payloads are re-validated through the
   * same definitions as `send`, so a damaged snapshot is refused instead of applied.
   */
  restore(data) {
    if (!isObject(data) || !Array.isArray(data.queue) || !Array.isArray(data.log)) {
      throw new TypeError('bus.restore: snapshot must be { tick, nextTick, queue, log }');
    }
    if (!Number.isSafeInteger(data.tick) || !Number.isSafeInteger(data.nextTick)) {
      fail('bad_snapshot', 'bus.restore', 'tick and nextTick must be safe integers');
    }
    const rebuild = (entry) => {
      if (!isObject(entry) || !Object.hasOwn(DEFINITIONS, entry.type)) fail('bad_snapshot', 'bus.restore', `unknown command type ${String(entry?.type)}`);
      if (!Number.isSafeInteger(entry.tick) || entry.tick < 0) fail('bad_snapshot', 'bus.restore', `bad command tick ${String(entry.tick)}`);
      if (!COMMAND_SOURCES.includes(entry.source)) fail('bad_snapshot', 'bus.restore', `bad command source ${String(entry.source)}`);
      return Object.freeze({ type: entry.type, tick: entry.tick, source: entry.source, payload: copyPayload(DEFINITIONS[entry.type](entry.payload)) });
    };
    const queue = data.queue.map(rebuild);
    for (let i = 1; i < queue.length; i += 1) {
      if (queue[i].tick < queue[i - 1].tick) fail('bad_snapshot', 'bus.restore', 'queued commands are not in tick order');
    }
    this.#queue = queue;
    this.#log = data.log.map(rebuild);
    this.#tick = data.tick;
    this.#nextTick = data.nextTick;
    return this;
  }

  /** Re-queue a log's commands (oldest first) so the run can be replayed. */
  replay(log = this.#log) {
    if (!Array.isArray(log)) throw new TypeError('replay: log must be an array of commands');
    for (const command of log) this.send(command.type, command.payload, { tick: command.tick, source: command.source });
    return this;
  }
}

/** Create a command bus (see header). */
export function createCommandBus(options) {
  return new CommandBus(options);
}
