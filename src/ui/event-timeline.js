// Event timeline (S19, Plan §9.2, §4.8).
//
// The S12 event log already stamps every event with a tick and a monotonic sequence number. This
// model turns entries into display rows (mission time, human label, severity) and applies the panel's
// row cap. Labels are a presentation map over event types; an unknown type falls back to its type
// string, so a new event never disappears from the timeline.

import { DEFAULTS, SECONDS } from '../config/constants.js';

const LABELS = Object.freeze({
  liftoff: 'Liftoff',
  max_q: 'Max Q',
  clamps_released: 'Clamps released',
  meco: 'MECO',
  ignition: 'Ignition',
  shutdown: 'Engine shutdown',
  separation: 'Separation',
  fairing_split: 'Fairing split',
  legs_deployed: 'Landing legs deployed',
  touchdown: 'Touchdown',
  landed: 'Landed',
  crash: 'Crash',
  apogee: 'Apogee',
  entry_interface: 'Entry interface',
  starvation: 'Propellant starvation',
  cheat: 'Cheat applied',
  quicksave: 'Quicksave',
  quickload: 'Quickload',
});

/** severity -> colour role used by the page (theme.warn/danger/ok/accent). */
const SEVERITY = Object.freeze({
  crash: 'danger',
  anomaly: 'danger',
  starvation: 'danger',
  cheat: 'warn',
  legs_deployed: 'ok',
  touchdown: 'ok',
  landed: 'ok',
  liftoff: 'accent',
  max_q: 'accent',
  meco: 'accent',
  separation: 'accent',
  fairing_split: 'accent',
});

/** "T+00:12.5" for a mission time in seconds; "T-00:01.0" before T0. */
export function formatMissionTime(seconds, { decimals = 1 } = {}) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) throw new RangeError('formatMissionTime: seconds must be finite');
  const sign = seconds < 0 ? '-' : '+';
  const total = Math.abs(seconds);
  const minutes = Math.floor(total / 60);
  const rest = total - minutes * 60;
  return `T${sign}${String(minutes).padStart(2, '0')}:${rest.toFixed(decimals).padStart(decimals > 0 ? 3 + decimals : 2, '0')}`;
}

export function eventLabel(type) {
  if (typeof type !== 'string') return String(type);
  return LABELS[type] ?? type.replace(/_/g, ' ');
}

export function eventSeverity(type) {
  return SEVERITY[type] ?? 'info';
}

/**
 * @param {object} options
 * @param {object} options.events  S12 event log
 * @param {number} [options.maxRows]
 */
export function createEventTimeline({ events, maxRows = DEFAULTS.ui.timelineRows } = {}) {
  if (!events || typeof events.list !== 'function') throw new TypeError('createEventTimeline: needs an event log');
  if (!Number.isSafeInteger(maxRows) || maxRows < 1) throw new RangeError('createEventTimeline: maxRows must be a positive integer');

  function rows({ sinceTick = 0, types = null, newestFirst = true } = {}) {
    if (!Number.isSafeInteger(sinceTick) || sinceTick < 0) throw new RangeError('eventTimeline.rows: sinceTick must be a non-negative integer');
    if (types !== null && (!Array.isArray(types) || types.some((type) => typeof type !== 'string'))) {
      throw new TypeError('eventTimeline.rows: types must be an array of strings or null');
    }
    const matching = events.list({ sinceTick, ...(types ? { type: types } : {}) });
    const window = matching.slice(Math.max(0, matching.length - maxRows));
    const ordered = newestFirst ? [...window].reverse() : window;
    return Object.freeze(ordered.map((entry) => Object.freeze({
      seq: entry.seq,
      tick: entry.tick,
      seconds: SECONDS(entry.tick),
      time: formatMissionTime(SECONDS(entry.tick)),
      type: entry.type,
      label: eventLabel(entry.type),
      severity: eventSeverity(entry.type),
      source: entry.source,
      data: entry.data,
    })));
  }

  return Object.freeze({
    rows,
    count: () => events.size,
    summary() {
      const counts = { danger: 0, warn: 0, ok: 0, accent: 0, info: 0 };
      for (const entry of events.entries) counts[eventSeverity(entry.type)] += 1;
      return Object.freeze(counts);
    },
  });
}
