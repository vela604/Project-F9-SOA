// Graph panel (S19, Plan §9.2): channel series from the recorder and SVG paths for the page.
//
// Series are decimated for drawing only. The decimator keeps the first and last sample of every
// bucket and the bucket's minimum and maximum, so a spike survives at phone width instead of being
// averaged away; the plotted data is never written back into the recorder.
//
// The module returns path strings (`d` attributes), not SVG elements: the page owns the DOM, tests
// can check the geometry headlessly, and a canvas renderer could reuse the same series.

import { DEFAULTS } from '../config/constants.js';

/**
 * Reduce `points` to at most `maxPoints` samples, preserving the extremes of each bucket.
 * @param {Array<{x:number,y:number}>} points
 * @param {number} maxPoints
 */
export function decimate(points, maxPoints = DEFAULTS.ui.graphPoints) {
  if (!Array.isArray(points)) throw new TypeError('decimate: points must be an array');
  if (!Number.isSafeInteger(maxPoints) || maxPoints < 2) throw new RangeError('decimate: maxPoints must be an integer >= 2');
  if (points.length <= maxPoints) return points.map((point) => Object.freeze({ x: point.x, y: point.y }));

  const buckets = Math.max(1, Math.floor(maxPoints / 2));
  const span = (points.length - 1) / buckets;
  const out = [];
  for (let bucket = 0; bucket < buckets; bucket += 1) {
    const start = Math.round(bucket * span);
    const end = Math.min(points.length - 1, Math.round((bucket + 1) * span));
    if (start > end) continue;
    let lowIndex = start;
    let highIndex = start;
    for (let index = start + 1; index <= end; index += 1) {
      if (points[index].y < points[lowIndex].y) lowIndex = index;
      if (points[index].y > points[highIndex].y) highIndex = index;
    }
    const first = Math.min(lowIndex, highIndex);
    const second = Math.max(lowIndex, highIndex);
    out.push(Object.freeze({ x: points[first].x, y: points[first].y }));
    if (second !== first) out.push(Object.freeze({ x: points[second].x, y: points[second].y }));
  }
  const last = points[points.length - 1];
  if (out.length === 0 || out[out.length - 1].x !== last.x) out.push(Object.freeze({ x: last.x, y: last.y }));
  return out;
}

function extent(points) {
  let min = Infinity;
  let max = -Infinity;
  let xMin = Infinity;
  let xMax = -Infinity;
  for (const point of points) {
    if (point.y < min) min = point.y;
    if (point.y > max) max = point.y;
    if (point.x < xMin) xMin = point.x;
    if (point.x > xMax) xMax = point.x;
  }
  return { min, max, xMin, xMax };
}

/**
 * SVG path for a series inside a width×height box. `range` overrides the y extent ([min, max]);
 * a flat series is drawn on the middle line instead of dividing by zero.
 * @returns {{d:string, min:number, max:number, points:Array}}
 */
export function pathFor(points, { width, height, padding = 4, range = null } = {}) {
  if (!Array.isArray(points)) throw new TypeError('pathFor: points must be an array');
  if (!(typeof width === 'number' && width > 0) || !(typeof height === 'number' && height > 0)) {
    throw new RangeError('pathFor: width and height must be finite numbers > 0');
  }
  if (!(typeof padding === 'number' && padding >= 0 && padding * 2 < width && padding * 2 < height)) {
    throw new RangeError('pathFor: padding leaves no drawable area');
  }
  if (points.length === 0) return Object.freeze({ d: '', min: 0, max: 0, points: [] });
  const bounds = extent(points);
  const min = range ? range[0] : bounds.min;
  const max = range ? range[1] : bounds.max;
  const spanY = max - min || 1;
  const spanX = bounds.xMax - bounds.xMin || 1;
  const innerW = width - padding * 2;
  const innerH = height - padding * 2;
  const coords = points.map((point) => {
    const px = padding + ((point.x - bounds.xMin) / spanX) * innerW;
    const py = height - padding - ((point.y - min) / spanY) * innerH;
    return `${px.toFixed(2)} ${py.toFixed(2)}`;
  });
  const d = coords.length === 1 ? `M ${coords[0]} l 0.01 0` : `M ${coords.join(' L ')}`;
  return Object.freeze({ d, min, max, points });
}

/**
 * @param {object} options
 * @param {object} options.recorder
 * @param {number} [options.maxPoints]
 */
export function createGraphPanel({ recorder, maxPoints = DEFAULTS.ui.graphPoints } = {}) {
  if (!recorder || !Array.isArray(recorder.rows) || typeof recorder.channels === 'undefined') {
    throw new TypeError('createGraphPanel: needs an S12 recorder');
  }
  if (!Number.isSafeInteger(maxPoints) || maxPoints < 2) throw new RangeError('createGraphPanel: maxPoints must be an integer >= 2');

  /** Raw (undecimated) points for one channel/body, since `sinceTick`. */
  function series({ channelId, bodyId = null, sinceTick = 0 } = {}) {
    const channel = recorder.channels.find((entry) => entry.id === channelId);
    if (!channel) throw new RangeError(`graphPanel: no channel "${String(channelId)}"`);
    const points = [];
    for (const row of recorder.rows) {
      if (row.tick < sinceTick) continue;
      if (bodyId !== null && row.bodyId !== bodyId) continue;
      const y = row[channelId];
      if (typeof y === 'number' && Number.isFinite(y)) points.push(Object.freeze({ x: row.tick, y }));
    }
    return Object.freeze({ channelId, bodyId, unit: channel.unit, points: Object.freeze(points) });
  }

  return Object.freeze({
    channels: () => recorder.channels,
    series,
    /** Decimated points for drawing. */
    drawable(options) {
      const data = series(options);
      return Object.freeze({ ...data, points: decimate(data.points, maxPoints) });
    },
    /** One SVG path plus its drawn extent. */
    path({ width, height, padding = 4, range = null, ...query } = {}) {
      const data = series(query);
      return pathFor(decimate(data.points, maxPoints), { width, height, padding, range });
    },
  });
}
