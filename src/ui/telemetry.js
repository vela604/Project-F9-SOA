// Telemetry number panels (S19, Plan §9.2, §4.8).
//
// The panels read the S12 recorder's channel registry and its sampled rows; nothing is hand-wired
// per field. A channel added to the recorder appears in the panel with its own unit, and every value
// comes from the same deterministic rows a CSV export writes.
//
// Formatting is presentation only: metres become kilometres above 1000 m, and so on. The graph panel
// (graphs.js) always plots the raw SI values.

const DASH = '—';

function fixed(value, decimals) {
  return Number(value.toFixed(decimals)).toString();
}

/** A value and unit as a short human string. Non-finite values render as an em dash. */
export function formatValue(value, unit) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DASH;
  const abs = Math.abs(value);
  switch (unit) {
    case 'm':
      return abs >= 1000 ? `${fixed(value / 1000, 2)} km` : `${fixed(value, abs >= 100 ? 0 : 1)} m`;
    case 'm/s':
    case 'm s-1':
      return abs >= 1000 ? `${fixed(value / 1000, 2)} km/s` : `${fixed(value, abs >= 100 ? 0 : 1)} m/s`;
    case 'kg':
      return abs >= 1000 ? `${fixed(value / 1000, 1)} t` : `${fixed(value, 0)} kg`;
    case 'Pa':
      return abs >= 1000 ? `${fixed(value / 1000, 2)} kPa` : `${fixed(value, abs >= 10 ? 1 : 2)} Pa`;
    case 'deg':
      return `${fixed(value, 1)}°`;
    default:
      return `${fixed(value, 3)} ${unit}`;
  }
}

/**
 * @param {object} options
 * @param {object} options.recorder  S12 recorder (channels getter + rows)
 * @param {string[]|null} [options.bodyIds]  restrict and order the bodies (default: row order)
 */
export function createTelemetryModel({ recorder, bodyIds = null } = {}) {
  if (!recorder || typeof recorder.channels === 'undefined' || !Array.isArray(recorder.rows)) {
    throw new TypeError('createTelemetryModel: needs an S12 recorder');
  }
  if (bodyIds !== null && (!Array.isArray(bodyIds) || bodyIds.some((id) => typeof id !== 'string'))) {
    throw new TypeError('createTelemetryModel: bodyIds must be an array of strings or null');
  }

  const channels = () => recorder.channels;

  function latest(bodyId) {
    const rows = recorder.rows;
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      if (rows[index].bodyId === bodyId) return rows[index];
    }
    return null;
  }

  function knownBodies() {
    if (bodyIds) return [...bodyIds];
    const ids = [];
    for (const row of recorder.rows) if (!ids.includes(row.bodyId)) ids.push(row.bodyId);
    return ids;
  }

  function read(bodyId) {
    const row = latest(bodyId);
    return Object.freeze(channels().map((channel) => Object.freeze({
      id: channel.id,
      unit: channel.unit,
      value: row ? (row[channel.id] ?? null) : null,
      text: row ? formatValue(row[channel.id], channel.unit) : DASH,
    })));
  }

  return Object.freeze({
    channels,
    bodyIds: knownBodies,
    latest,
    read,
    /** One table row per body: { bodyId, tick, seconds, channels }. */
    table() {
      return Object.freeze(knownBodies().map((bodyId) => {
        const row = latest(bodyId);
        return Object.freeze({
          bodyId,
          tick: row?.tick ?? null,
          seconds: row?.seconds ?? null,
          channels: read(bodyId),
        });
      }));
    },
  });
}
