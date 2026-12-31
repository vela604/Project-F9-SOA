// Strip charts: one lane per recorder channel, so unlike units never share a scale.
import { computeSeriesBounds, extractSeries, mapPointsToViewport } from '../../../src/ui/graph-math.js';
import { button, el } from '../../../src/ui/panels/dom.js';
import { frameName, isEarthFixed } from '../sim-honest.js';

const DEFAULT_CHANNELS = Object.freeze(['altitudeM', 'speedMps', 'dynamicPressurePa']);
// The recorder stores centre-of-mass altitude and inertial speed. These two lanes plot their own
// samples instead: base altitude (as the Telemetry HUD shows) and speed in the chosen frame.
const HONEST = Object.freeze(['altitudeM', 'speedMps']);
const nameOf = (channel) => {
  if (channel.id === 'altitudeM') return 'Altitude (base)';
  if (channel.id === 'speedMps') return `Speed (${frameName()})`;
  return channel.label ?? channel.id;
};
const subtitleOf = (id) => {
  if (id === 'altitudeM') return 'base of vehicle · ';
  if (id === 'speedMps') return `${frameName()} · `;
  return '';
};

const SAMPLE_MS = 200;
const MAX_SAMPLES = 6000;
const histories = new WeakMap();

/** Collect base altitude and both speeds per body. Call at boot so the charts start at liftoff. */
export function honestHistory(controller) {
  let store = histories.get(controller);
  if (store) return store;
  store = { key: '', lastS: 0, bodies: new Map() };
  store.sample = () => {
    const ui = controller.getUiState();
    const key = `${ui.vehicleId}|${ui.scenarioId}`;
    // A new vehicle, a reset or a quickload starts the history again.
    if (key !== store.key || ui.timeS < store.lastS) store.bodies.clear();
    store.key = key;
    store.lastS = ui.timeS;
    const id = ui.activeBodyId;
    if (!id) return;
    if (!store.bodies.has(id)) store.bodies.set(id, []);
    const rows = store.bodies.get(id);
    if (rows.length && rows[rows.length - 1].timeS >= ui.timeS) return;
    const ext = controller.getExtendedTelemetry();
    rows.push({ timeS: ui.timeS, base: ext.baseAltitudeM, earth: ext.speedRelativeMps, inertial: ext.speedInertialMps });
    // Thin the older half so a long flight keeps its whole shape.
    if (rows.length > MAX_SAMPLES) rows.splice(0, rows.length, ...rows.filter((_, i) => i % 2 === 0 || i > MAX_SAMPLES / 2));
  };
  histories.set(controller, store);
  setInterval(() => { if (!document.hidden) store.sample(); }, SAMPLE_MS);
  return store;
}

function honestSeries(controller, ids, windowSeconds) {
  const store = honestHistory(controller);
  store.sample();
  const key = isEarthFixed() ? 'earth' : 'inertial';
  const rows = (store.bodies.get(controller.getUiState().activeBodyId) ?? [])
    .map((row) => ({ timeS: row.timeS, altitudeM: row.base, speedMps: row[key] }));
  const channels = [{ id: 'altitudeM', unit: 'm' }, { id: 'speedMps', unit: 'm/s' }];
  return extractSeries({ channels, rows }, ids, { windowSeconds, maxPoints: 240 });
}
const WINDOWS = Object.freeze([['All', null], ['30 s', 30], ['60 s', 60], ['180 s', 180]]);
const HEIGHT = 74;
const PAD = Object.freeze({ padLeft: 2, padRight: 2, padTop: 8, padBottom: 6 });

const format = (value) => (Number.isFinite(value)
  ? value.toLocaleString('en-US', { maximumFractionDigits: Math.abs(value) < 100 ? 2 : 0 })
  : '—');

export const stripChartPanel = {
  id: 'graphs',
  title: 'Strip charts',
  icon: '',
  category: 'telemetry',
  defaultDock: 'bottom',
  defaultOrder: 70,
  render(container, ctx) {
    const { controller } = ctx;
    const selected = new Set(DEFAULT_CHANNELS);
    let windowSeconds = null;
    let lanes = [];

    const windows = el(container, 'div', { class: 'ui-strip chart-windows' });
    for (const [label, value] of WINDOWS) {
      const node = button(container, label, () => {
        windowSeconds = value;
        for (const other of windows.children) other.classList.toggle('active', other === node);
        draw();
      }, `ui-button ui-small${value === null ? ' active' : ''}`);
      windows.append(node);
    }
    const picker = el(container, 'details', { class: 'chart-picker' });
    picker.append(el(container, 'summary', { text: 'Channels' }));
    const pills = el(container, 'div', { class: 'ui-strip' });
    picker.append(pills);
    const grid = el(container, 'div', { class: 'chart-grid' });
    container.append(windows, picker, grid);

    function rebuild() {
      const channels = controller.getTelemetryChannels();
      pills.replaceChildren();
      for (const channel of channels) {
        const node = button(container, nameOf(channel), () => {
          if (selected.has(channel.id)) selected.delete(channel.id);
          else selected.add(channel.id);
          rebuild();
          draw();
        }, `ui-button ui-small${selected.has(channel.id) ? ' active' : ''}`);
        node.setAttribute('aria-pressed', String(selected.has(channel.id)));
        pills.append(node);
      }
      grid.replaceChildren();
      lanes = channels.filter((channel) => selected.has(channel.id)).map((channel) => {
        const lane = el(container, 'figure', { class: 'chart-lane' });
        const caption = el(container, 'figcaption');
        const value = el(container, 'b', { text: '—' });
        const title = el(container, 'span', { text: nameOf(channel) });
        caption.append(title, value);
        const canvas = el(container, 'canvas', { role: 'img', 'aria-label': `${nameOf(channel)} history` });
        const range = el(container, 'small', { text: 'Waiting for samples' });
        lane.append(caption, canvas, range);
        grid.append(lane);
        return { channel, title, canvas, value, range };
      });
      if (lanes.length === 0) grid.append(el(container, 'p', { class: 'ui-muted', text: 'Pick a channel to plot.' }));
    }

    function draw() {
      if (lanes.length === 0) return;
      const data = extractSeries(controller.session.recorder, lanes.map((lane) => lane.channel.id), { windowSeconds, maxPoints: 240 });
      const honestIds = lanes.map((lane) => lane.channel.id).filter((id) => HONEST.includes(id));
      const honest = honestIds.length ? honestSeries(controller, honestIds, windowSeconds) : null;
      const ratio = Math.min(2, window.devicePixelRatio || 1);
      const styles = getComputedStyle(container);
      const ink = styles.getPropertyValue('--accent').trim();
      const rule = styles.getPropertyValue('--line').trim();
      for (const lane of lanes) {
        const width = Math.max(180, Math.round(lane.canvas.clientWidth || 260));
        if (lane.canvas.width !== width * ratio) {
          lane.canvas.width = width * ratio;
          lane.canvas.height = HEIGHT * ratio;
        }
        const pen = lane.canvas.getContext('2d');
        pen.setTransform(ratio, 0, 0, ratio, 0, 0);
        pen.clearRect(0, 0, width, HEIGHT);
        pen.strokeStyle = rule;
        pen.lineWidth = 1;
        for (const y of [PAD.padTop, HEIGHT / 2, HEIGHT - PAD.padBottom]) {
          pen.beginPath();
          pen.moveTo(0, y);
          pen.lineTo(width, y);
          pen.stroke();
        }
        const source = HONEST.includes(lane.channel.id) ? honest : data;
        const title = nameOf(lane.channel);
        if (lane.title.textContent !== title) lane.title.textContent = title;
        const series = source.series?.find((entry) => entry.id === lane.channel.id);
        if (!series || series.points.length === 0) continue;
        const bounds = computeSeriesBounds(series.points);
        const points = mapPointsToViewport(series.points, {
          tMin: source.tMin, tMax: source.tMax, yMin: bounds.min, yMax: bounds.max, width, height: HEIGHT, ...PAD,
        });
        pen.strokeStyle = ink;
        pen.lineWidth = 1.6;
        pen.lineJoin = 'round';
        pen.beginPath();
        points.forEach((point, index) => (index === 0 ? pen.moveTo(point.x, point.y) : pen.lineTo(point.x, point.y)));
        pen.stroke();
        const values = series.points.map((point) => point.v).filter(Number.isFinite);
        lane.value.textContent = `${format(series.points[series.points.length - 1].v)} ${series.unit}`;
        lane.range.textContent = `${subtitleOf(lane.channel.id)}min ${format(Math.min(...values))} · max ${format(Math.max(...values))}`;
      }
    }

    rebuild();
    draw();
    return draw;
  },
};
