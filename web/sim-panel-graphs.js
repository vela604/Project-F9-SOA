// Strip charts: one lane per recorder channel, so unlike units never share a scale.
import { computeSeriesBounds, extractSeries, mapPointsToViewport } from '../src/ui/graph-math.js';
import { button, el } from '../src/ui/panels/dom.js';

const DEFAULT_CHANNELS = Object.freeze(['altitudeM', 'speedMps', 'dynamicPressurePa']);
// The recorder stores centre-of-mass altitude and inertial speed, so the lanes say so.
const NAMES = Object.freeze({ altitudeM: 'Altitude (CoM)', speedMps: 'Speed (inertial)' });
const nameOf = (channel) => NAMES[channel.id] ?? channel.label ?? channel.id;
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
        caption.append(el(container, 'span', { text: nameOf(channel) }), value);
        const canvas = el(container, 'canvas', { role: 'img', 'aria-label': `${nameOf(channel)} history` });
        const range = el(container, 'small', { text: 'Waiting for samples' });
        lane.append(caption, canvas, range);
        grid.append(lane);
        return { channel, canvas, value, range };
      });
      if (lanes.length === 0) grid.append(el(container, 'p', { class: 'ui-muted', text: 'Pick a channel to plot.' }));
    }

    function draw() {
      if (lanes.length === 0) return;
      const data = extractSeries(controller.session.recorder, lanes.map((lane) => lane.channel.id), { windowSeconds, maxPoints: 240 });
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
        const series = data.series?.find((entry) => entry.id === lane.channel.id);
        if (!series || series.points.length === 0) continue;
        const bounds = computeSeriesBounds(series.points);
        const points = mapPointsToViewport(series.points, {
          tMin: data.tMin, tMax: data.tMax, yMin: bounds.min, yMax: bounds.max, width, height: HEIGHT, ...PAD,
        });
        pen.strokeStyle = ink;
        pen.lineWidth = 1.6;
        pen.lineJoin = 'round';
        pen.beginPath();
        points.forEach((point, index) => (index === 0 ? pen.moveTo(point.x, point.y) : pen.lineTo(point.x, point.y)));
        pen.stroke();
        const values = series.points.map((point) => point.v).filter(Number.isFinite);
        lane.value.textContent = `${format(series.points[series.points.length - 1].v)} ${series.unit}`;
        lane.range.textContent = `min ${format(Math.min(...values))} · max ${format(Math.max(...values))}`;
      }
    }

    rebuild();
    draw();
    return draw;
  },
};
