// Event log (S12, Plan §4.8). Every entry is tick-stamped, ordered by a monotonic sequence number
// and frozen, so a run's history can be exported, compared and replayed without extra bookkeeping.
//
// The log is a passive sink: core.js, the propulsion controller and later stages call `emit()`.
// Nothing in the log decides physics, and it holds no wall-clock time.

export const EVENT_SOURCES = Object.freeze(['sim', 'manual', 'script', 'cheat', 'guidance']);

export class EventLogError extends Error {
  constructor(code, path, message) {
    super(`${path}: ${message}`);
    this.name = 'EventLogError';
    this.code = code;
    this.path = path;
  }
}
const fail = (code, path, message) => {
  throw new EventLogError(code, path, message);
};

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

/** Plain JSON copy: events must not keep live references to simulation state. */
function snapshot(value) {
  if (value === undefined) return null;
  return deepFreeze(JSON.parse(JSON.stringify(value)));
}

export class EventLog {
  #entries = [];
  #capacity;
  #seq = 0;

  /** @param {{capacity?: number}} [options] capacity > 0 keeps only the newest entries. */
  constructor({ capacity = 0 } = {}) {
    if (!Number.isSafeInteger(capacity) || capacity < 0) throw new RangeError(`createEventLog: capacity must be a non-negative integer, got ${capacity}`);
    this.#capacity = capacity;
  }

  get size() { return this.#entries.length; }

  /** The live entry list (frozen entries; the array itself is not part of the contract). */
  get entries() { return this.#entries; }

  /** Append one event. @returns the frozen entry */
  emit(type, data = {}, { tick, source = 'sim' } = {}) {
    if (typeof type !== 'string' || type.length === 0) fail('bad_type', 'event', 'type must be a non-empty string');
    if (!Number.isSafeInteger(tick) || tick < 0) fail('bad_tick', 'event', `tick must be a non-negative safe integer, got ${String(tick)}`);
    if (!EVENT_SOURCES.includes(source)) fail('bad_source', 'event', `source must be one of ${EVENT_SOURCES.join(', ')}, got ${String(source)}`);
    if (data !== null && !isObject(data)) fail('bad_data', 'event', 'data must be a plain object');
    const entry = Object.freeze({ seq: this.#seq, tick, type, source, data: snapshot(data ?? {}) });
    this.#seq += 1;
    this.#entries.push(entry);
    if (this.#capacity > 0 && this.#entries.length > this.#capacity) this.#entries.shift();
    return entry;
  }

  /** Entries matching the filters, oldest first. */
  list({ type, source, sinceTick, untilTick } = {}) {
    return this.#entries.filter((e) => (type === undefined || (Array.isArray(type) ? type.includes(e.type) : e.type === type))
      && (source === undefined || e.source === source)
      && (sinceTick === undefined || e.tick >= sinceTick)
      && (untilTick === undefined || e.tick <= untilTick));
  }

  /** First entry of `type` at or after `tick`, or null. */
  first(type, { sinceTick = 0 } = {}) {
    return this.#entries.find((e) => e.type === type && e.tick >= sinceTick) ?? null;
  }

  count(type) {
    return type === undefined ? this.#entries.length : this.#entries.reduce((n, e) => n + (e.type === type ? 1 : 0), 0);
  }

  clear() {
    this.#entries.length = 0;
    return this;
  }

  /** Plain, JSON-safe copy (for export and snapshots). */
  toJSON() {
    return this.#entries.map((e) => ({ seq: e.seq, tick: e.tick, type: e.type, source: e.source, data: JSON.parse(JSON.stringify(e.data)) }));
  }

  /** JSON-safe log state (entries plus the next sequence number) for an S15 snapshot. */
  snapshot() {
    return { seq: this.#seq, entries: this.toJSON() };
  }

  /** Replace the log from `snapshot()`; the capacity of this log is kept. */
  restore(data) {
    if (data === null || typeof data !== 'object' || !Number.isSafeInteger(data.seq) || !Array.isArray(data.entries)) {
      throw new TypeError('eventLog.restore: snapshot must be { seq, entries }');
    }
    const entries = data.entries.map((e) => {
      if (e === null || typeof e !== 'object' || typeof e.type !== 'string' || !EVENT_SOURCES.includes(e.source) || !Number.isSafeInteger(e.tick) || !Number.isSafeInteger(e.seq)) {
        throw new TypeError('eventLog.restore: every entry needs seq, tick, type and a known source');
      }
      return Object.freeze({ seq: e.seq, tick: e.tick, type: e.type, source: e.source, data: snapshot(e.data) });
    });
    this.#entries = entries;
    this.#seq = data.seq;
    return this;
  }
}

/** Create an event log (see header). */
export function createEventLog(options) {
  return new EventLog(options);
}
