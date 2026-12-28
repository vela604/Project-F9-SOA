// The telemetry column and the Readouts panel, both fed from the same honest row list.
import { button, el, section } from '../src/ui/panels/dom.js';
import { TELEMETRY_ROWS, frameName, isEarthFixed, onSpeedFrame, toggleSpeedFrame } from './sim-honest.js';

const REFRESH_MS = 120;

function frameButton(doc) {
  const node = doc.createElement('button');
  node.type = 'button';
  node.className = 'sim-frame';
  node.title = 'Speed frame. Earth-fixed reads zero on the pad; inertial includes Earth rotation.';
  const paint = () => {
    node.textContent = frameName();
    node.setAttribute('aria-pressed', String(!isEarthFixed()));
  };
  node.addEventListener('click', toggleSpeedFrame);
  onSpeedFrame(paint);
  paint();
  return node;
}

/** Replace the shell's telemetry rows. Its More / Less button keeps working through the classes. */
export function mountHonestHud({ root, controller }) {
  const doc = root.ownerDocument;
  const card = root.querySelector('.cr-tele-card');
  const body = doc.createElement('div');
  body.className = 'cr-tele-body sim-tele';
  const rows = TELEMETRY_ROWS.map(([, label, extra, format]) => {
    const line = doc.createElement('div');
    line.className = `cr-tele-row${extra ? ' cr-tele-extra' : ''}`;
    const key = doc.createElement('span');
    key.className = 'cr-tele-k';
    key.textContent = label;
    const value = doc.createElement('b');
    value.className = 'cr-tele-v';
    line.append(key, value);
    body.append(line);
    return { value, format };
  });
  card.querySelector('.cr-tele-head').after(frameButton(doc));
  card.append(body);

  const refresh = () => {
    const telemetry = controller.getExtendedTelemetry();
    const earthFixed = isEarthFixed();
    for (const row of rows) {
      const text = row.format(telemetry, earthFixed);
      if (row.value.textContent !== text) row.value.textContent = text;
    }
  };
  onSpeedFrame(refresh);
  setInterval(refresh, REFRESH_MS);
  refresh();
}

export const readoutsPanel = {
  id: 'telemetry',
  title: 'Readouts',
  icon: '',
  category: 'telemetry',
  defaultDock: 'right',
  defaultOrder: 65,
  render(container, ctx) {
    const { controller } = ctx;
    container.append(button(container, 'Switch speed frame', toggleSpeedFrame, 'ui-button ui-small'));
    const frame = el(container, 'p', { class: 'ui-muted' });
    container.append(frame);
    const groups = new Map();
    const rows = TELEMETRY_ROWS.map(([group, label, , format]) => {
      if (!groups.has(group)) {
        const box = section(container, group);
        groups.set(group, box);
        container.append(box);
      }
      const line = el(container, 'div', { class: 'ui-readout' });
      const value = el(container, 'b', { text: '—' });
      line.append(el(container, 'span', { text: label }), value);
      groups.get(group).append(line);
      return { value, format };
    });
    const refresh = () => {
      const telemetry = controller.getExtendedTelemetry();
      const earthFixed = isEarthFixed();
      frame.textContent = `Speeds shown: ${frameName()} frame. Altitude is measured at the vehicle base.`;
      for (const row of rows) row.value.textContent = row.format(telemetry, earthFixed);
    };
    refresh();
    return refresh;
  },
};
