/**
 * S19 Telemetry panel: live tabular readouts grouped into Flight, Orbit and Vehicle.
 * Every value comes from `session.recorder` through the controller; non-finite values render as —.
 */

import { formatMetric } from '../telemetry-store.js';
import { el, section } from './dom.js';

const GROUPS = Object.freeze([
  Object.freeze({
    title: 'Flight',
    ids: Object.freeze(['altitudeM', 'speedMps', 'verticalSpeedMps', 'dynamicPressurePa', 'mach', 'accelG']),
  }),
  Object.freeze({
    title: 'Orbit',
    ids: Object.freeze(['apogeeM', 'perigeeM']),
  }),
  Object.freeze({
    title: 'Vehicle',
    ids: Object.freeze(['thrustN', 'throttleAvg', 'massKg', 'propellantKg']),
  }),
]);

export const telemetryPanel = {
  id: 'telemetry',
  title: 'Telemetry',
  icon: '📈',
  category: 'telemetry',
  defaultDock: 'right',
  defaultVisible: true,
  defaultCollapsed: false,
  defaultOrder: 65,
  render(container, ctx) {
    const controller = ctx.controller;
    const channels = controller.getTelemetryChannels();
    const byId = new Map(channels.map((channel) => [channel.id, channel]));
    const readouts = new Map();

    for (const group of GROUPS) {
      const box = section(container, group.title);
      for (const id of group.ids) {
        const channel = byId.get(id);
        if (!channel) continue;
        const row = el(box, 'div', { class: 'ui-readout ui-telemetry-row' });
        row.append(el(box, 'span', { text: channel.label ?? id }));
        const value = el(box, 'b', { text: '—' });
        row.append(value);
        box.append(row);
        readouts.set(id, { node: value, channel });
      }
      container.append(box);
    }

    return () => {
      const latest = controller.getTelemetryLatest();
      const state = controller.getUiState();
      for (const [id, item] of readouts) {
        const value = latest ? latest[id] : null;
        item.node.textContent = formatMetric(value, item.channel.unit);
      }
      const orbit = readouts.get('apogeeM');
      if (orbit) {
        orbit.node.title = state.orbitKind ? `orbit: ${state.orbitKind}` : '';
      }
    };
  },
};

export default telemetryPanel;
