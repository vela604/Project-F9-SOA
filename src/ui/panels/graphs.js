/**
 * S19 Graphs panel: real-time multi-channel plot over the recorder rows.
 * The panel is the only place that touches a canvas; all extraction/bounds/mapping lives in
 * `graph-math.js`.
 */

import { computeSeriesBounds, extractSeries, mapPointsToViewport } from '../graph-math.js';
import { button, el, section } from './dom.js';

const DEFAULT_CHANNELS = Object.freeze(['altitudeM', 'speedMps', 'dynamicPressurePa']);
const WINDOWS = Object.freeze([
  Object.freeze({ label: 'All', value: null }),
  Object.freeze({ label: '30s', value: 30 }),
  Object.freeze({ label: '60s', value: 60 }),
  Object.freeze({ label: '180s', value: 180 }),
]);
const COLORS = Object.freeze(['#38d9a9', '#4dabf7', '#ffa94d', '#ff6b6b', '#b197fc', '#63e6be', '#ffd43b', '#ff8787']);
const GRAPH_HEIGHT = 220;
const GRID_LINES = 4;

export const graphsPanel = {
  id: 'graphs',
  title: 'Graphs',
  icon: '📊',
  category: 'telemetry',
  defaultDock: 'bottom',
  defaultVisible: true,
  defaultCollapsed: false,
  defaultOrder: 70,
  render(container, ctx) {
    const controller = ctx.controller;
    const state = { windowSeconds: null, selected: new Set() };

    const channelBox = section(container, 'Channels');
    const pills = el(channelBox, 'div', { class: 'ui-strip ui-pills' });
    channelBox.append(pills);
    container.append(channelBox);

    const windowBox = section(container, 'Window');
    const windowStrip = el(windowBox, 'div', { class: 'ui-strip' });
    windowBox.append(windowStrip);
    container.append(windowBox);

    const canvas = el(container, 'canvas', { class: 'ui-graph' });
    container.append(canvas);
    const legend = el(container, 'div', { class: 'ui-graph-legend' });
    container.append(legend);

    let channelSignature = '';

    function allChannels() {
      return controller.getTelemetryChannels();
    }

    function colorFor(id) {
      const index = allChannels().findIndex((channel) => channel.id === id);
      return COLORS[(index < 0 ? 0 : index) % COLORS.length];
    }

    function rebuildChannels() {
      const channels = allChannels();
      const ids = channels.map((channel) => channel.id);
      channelSignature = ids.join('|');
      const available = new Set(ids);
      state.selected = new Set([...state.selected].filter((id) => available.has(id)));
      if (state.selected.size === 0) {
        for (const id of DEFAULT_CHANNELS) if (available.has(id)) state.selected.add(id);
      }
      if (state.selected.size === 0) for (const id of ids.slice(0, 3)) state.selected.add(id);

      pills.replaceChildren();
      for (const channel of channels) {
        const active = state.selected.has(channel.id);
        const node = button(pills, channel.label ?? channel.id, () => {
          if (state.selected.has(channel.id)) state.selected.delete(channel.id);
          else state.selected.add(channel.id);
          rebuildChannels();
          draw();
        }, `ui-button ui-small ui-pill${active ? ' active' : ''}`);
        node.style.borderColor = active ? colorFor(channel.id) : '';
        node.style.color = active ? colorFor(channel.id) : '';
        pills.append(node);
      }
    }

    windowStrip.replaceChildren();
    for (const option of WINDOWS) {
      const node = button(windowStrip, option.label, () => {
        state.windowSeconds = option.value;
        for (const other of windowStrip.querySelectorAll('button')) other.classList.toggle('active', other === node);
        draw();
      }, `ui-button ui-small${option.value === null ? ' active' : ''}`);
      windowStrip.append(node);
    }

    function draw() {
      const drawing = canvas.getContext?.('2d');
      if (!drawing) return;
      const rect = canvas.getBoundingClientRect?.();
      const width = Math.max(320, Math.round(rect && rect.width > 0 ? rect.width : 720));
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== GRAPH_HEIGHT) canvas.height = GRAPH_HEIGHT;
      drawing.clearRect(0, 0, width, GRAPH_HEIGHT);

      const selected = [...state.selected];
      const data = extractSeries(controller.session.recorder, selected, {
        windowSeconds: state.windowSeconds,
        maxPoints: 240,
      });

      drawing.strokeStyle = 'rgba(132, 148, 169, 0.22)';
      drawing.lineWidth = 1;
      for (let index = 0; index <= GRID_LINES; index += 1) {
        const y = 10 + (index / GRID_LINES) * (GRAPH_HEIGHT - 32);
        drawing.beginPath();
        drawing.moveTo(48, y);
        drawing.lineTo(width - 12, y);
        drawing.stroke();
      }

      if (data.sampleCount === 0) {
        drawing.fillStyle = '#8494a9';
        drawing.font = '12px monospace';
        drawing.fillText('waiting for telemetry…', 48, 28);
        legend.replaceChildren(el(legend, 'span', { class: 'ui-muted', text: 'no samples yet' }));
        return;
      }

      legend.replaceChildren();
      for (const series of data.series) {
        const color = colorFor(series.id);
        const bounds = computeSeriesBounds(series.points);
        const mapped = mapPointsToViewport(series.points, {
          tMin: data.tMin,
          tMax: data.tMax,
          yMin: bounds.min,
          yMax: bounds.max,
          width,
          height: GRAPH_HEIGHT,
        });
        if (mapped.length > 0) {
          drawing.strokeStyle = color;
          drawing.lineWidth = 1.5;
          drawing.beginPath();
          mapped.forEach((point, index) => {
            if (index === 0) drawing.moveTo(point.x, point.y);
            else drawing.lineTo(point.x, point.y);
          });
          drawing.stroke();
        }
        const latest = series.points[series.points.length - 1];
        const item = el(legend, 'span', { class: 'ui-legend-item' });
        const swatch = el(item, 'i', { class: 'ui-legend-swatch' });
        swatch.style.background = color;
        item.append(swatch, el(item, 'span', { text: `${series.label}: ${latest ? latest.v.toFixed(2) : '—'} ${series.unit}` }));
        legend.append(item);
      }
    }

    rebuildChannels();
    draw();

    return () => {
      if (controller.getTelemetryChannels().map((channel) => channel.id).join('|') !== channelSignature) {
        rebuildChannels();
      }
      draw();
    };
  },
};

export default graphsPanel;
