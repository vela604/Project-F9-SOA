/**
 * S19 graph math. Pure deterministic extraction, downsampling, bounds and viewport mapping for the
 * real-time multi-channel plot. No canvas/DOM access here; the panel draws what this returns.
 */

const finite = (value) => typeof value === 'number' && Number.isFinite(value);

function channelMeta(recorder, id) {
  const found = recorder.channels.find((channel) => channel.id === id);
  return found ?? Object.freeze({ id, unit: '-', label: id, rateHz: recorder.rateHz ?? 0 });
}

/**
 * Extract one series per requested channel from `recorder.rows`.
 * Windowing is relative to the newest row; downsampling is deterministic and always keeps the
 * first and last retained sample.
 */
export function extractSeries(recorder, channelIds = [], { windowSeconds = null, maxPoints = 240 } = {}) {
  if (!recorder || !Array.isArray(channelIds)) {
    throw new TypeError('extractSeries: pass a recorder and an array of channel ids');
  }
  if (!Number.isSafeInteger(maxPoints) || maxPoints < 2) {
    throw new RangeError('extractSeries: maxPoints must be an integer >= 2');
  }
  const channels = Object.freeze(channelIds.map((id) => channelMeta(recorder, id)));
  let rows = recorder.rows;
  if (rows.length === 0) {
    return Object.freeze({
      channels,
      tMin: 0,
      tMax: 0,
      sampleCount: 0,
      series: Object.freeze(channels.map((channel) => Object.freeze({ ...channel, points: Object.freeze([]) }))),
    });
  }

  if (windowSeconds !== null && windowSeconds !== undefined) {
    if (!finite(windowSeconds) || windowSeconds <= 0) {
      throw new RangeError('extractSeries: windowSeconds must be null or a finite number > 0');
    }
    const lastTimeS = rows[rows.length - 1].timeS;
    const floor = lastTimeS - windowSeconds;
    rows = rows.filter((row) => finite(row.timeS) && row.timeS >= floor);
  }

  let picked = rows;
  if (rows.length > maxPoints) {
    const stride = Math.ceil((rows.length - 1) / (maxPoints - 1));
    const sampled = [];
    for (let index = 0; index < rows.length; index += stride) sampled.push(rows[index]);
    if (sampled[sampled.length - 1] !== rows[rows.length - 1]) sampled.push(rows[rows.length - 1]);
    picked = sampled;
  }

  const series = channels.map((channel) => Object.freeze({
    id: channel.id,
    unit: channel.unit,
    label: channel.label,
    points: Object.freeze(picked.map((row) => Object.freeze({
      t: finite(row.timeS) ? row.timeS : 0,
      v: finite(row[channel.id]) ? row[channel.id] : 0,
    }))),
  }));

  return Object.freeze({
    channels,
    tMin: picked.length > 0 ? series[0]?.points[0]?.t ?? 0 : 0,
    tMax: picked.length > 0 ? series[0]?.points[series[0].points.length - 1]?.t ?? 0 : 0,
    sampleCount: picked.length,
    series: Object.freeze(series),
  });
}

/**
 * Finite min/max bounds with a flat-line guard, so no divider is ever zero.
 */
export function computeSeriesBounds(points, { padFraction = 0.08 } = {}) {
  if (!Array.isArray(points)) throw new TypeError('computeSeriesBounds: points must be an array');
  if (!finite(padFraction) || padFraction < 0) {
    throw new RangeError('computeSeriesBounds: padFraction must be a finite number >= 0');
  }
  let min = Infinity;
  let max = -Infinity;
  for (const point of points) {
    const value = finite(point?.v) ? point.v : null;
    if (value === null) continue;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return Object.freeze({ min: -1, max: 1 });
  if (min === max) return Object.freeze({ min: min - 1, max: max + 1 });
  const pad = (max - min) * padFraction;
  return Object.freeze({ min: min - pad, max: max + pad });
}

/**
 * Map time/value points to screen pixels (`y` down). A zero-span axis maps to the near edge.
 */
export function mapPointsToViewport(points, {
  tMin = 0,
  tMax = 1,
  yMin = -1,
  yMax = 1,
  width = 640,
  height = 240,
  padLeft = 48,
  padRight = 12,
  padTop = 10,
  padBottom = 22,
} = {}) {
  if (!Array.isArray(points)) throw new TypeError('mapPointsToViewport: points must be an array');
  const innerWidth = Math.max(1, width - padLeft - padRight);
  const innerHeight = Math.max(1, height - padTop - padBottom);
  const tSpan = tMax - tMin;
  const vSpan = yMax - yMin;
  return Object.freeze(points.map((point) => {
    const t = finite(point?.t) ? point.t : tMin;
    const v = finite(point?.v) ? point.v : yMin;
    const x = tSpan > 0 ? padLeft + ((t - tMin) / tSpan) * innerWidth : padLeft;
    const y = vSpan > 0 ? padTop + (1 - (v - yMin) / vSpan) * innerHeight : padTop + innerHeight;
    return Object.freeze({ x, y });
  }));
}
