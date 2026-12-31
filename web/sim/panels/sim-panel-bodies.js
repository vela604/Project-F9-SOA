// Body cards with base-root altitude, design-relative tank fill and the chosen speed frame.
import { badge, button, el } from '../../../src/ui/panels/dom.js';
import { readExtendedTelemetry } from '../../../src/ui/telemetry-store.js';
import { frameName, isEarthFixed } from '../sim-honest.js';

const num = (value, suffix) => (Number.isFinite(value)
  ? `${value.toLocaleString('en-US', { maximumFractionDigits: 1 })} ${suffix}`
  : '—');

export const honestBodiesPanel = {
  id: 'bodies',
  title: 'Vehicles',
  icon: '',
  category: 'telemetry',
  defaultDock: 'right',
  defaultOrder: 75,
  render(container, ctx) {
    const { controller } = ctx;
    const list = el(container, 'div', { class: 'ui-body-list' });
    container.append(list);
    let signature = '';
    let cards = new Map();

    function build(summary, controlledId) {
      list.replaceChildren();
      cards = new Map();
      for (const card of summary) {
        const node = el(container, 'article', { class: `ui-body-card${card.isActive ? ' active' : ''}` });
        const head = el(container, 'div', { class: 'ui-body-head' });
        head.append(el(container, 'span', { class: 'ui-role', text: card.role }), el(container, 'b', { text: card.id }));
        if (card.id === controlledId) head.append(badge(container, 'CMD', 'accent'));
        node.append(head);
        const values = {};
        for (const label of ['Altitude', 'Speed', 'Vertical', 'Mass', 'Tank fill', 'Contact', 'Orbit']) {
          const line = el(container, 'div', { class: 'ui-readout' });
          values[label] = el(container, 'b', { text: '—' });
          line.append(el(container, 'span', { text: { Vertical: 'Vertical speed', 'Tank fill': 'Propellant', Orbit: 'Trajectory' }[label] ?? label }), values[label]);
          node.append(line);
        }
        const follow = card.role === 'STAGE 1' || card.role === 'BOOSTER' ? 'booster-follow' : 'chase';
        const act = (label, action) => button(container, label, () => {
          try { action(); } catch (error) { ctx.flash(`${label} failed: ${error.message}`); }
        }, 'ui-button ui-small');
        const actions = el(container, 'div', { class: 'ui-strip' });
        actions.append(
          act('Command', () => controller.takeControl(card.id)),
          act('Track', () => controller.setFocusBody(card.id)),
          act('Follow', () => controller.followBody(card.id, follow)),
          act('Onboard', () => controller.followBody(card.id, 'onboard')),
        );
        node.append(actions);
        list.append(node);
        cards.set(card.id, values);
      }
      if (summary.length === 0) list.append(el(container, 'p', { class: 'ui-muted', text: 'No live bodies.' }));
    }

    function refresh() {
      const summary = controller.getBodiesSummary();
      const state = controller.getUiState();
      const controlledId = state.controlledBodyId ?? state.activeBodyId ?? null;
      const next = `${controlledId}|${summary.map((card) => `${card.id}:${card.isActive}`).join(',')}`;
      if (next !== signature) {
        signature = next;
        build(summary, controlledId);
      }
      const earthFixed = isEarthFixed();
      for (const card of summary) {
        const values = cards.get(card.id);
        const body = controller.sim.state.bodies.get(card.id);
        if (!values || !body) continue;
        const own = readExtendedTelemetry(controller.sim, controller.session, null, controller.sites, body);
        values.Altitude.textContent = num(own.baseAltitudeM / 1000, 'km');
        values.Speed.textContent = `${num(earthFixed ? own.speedRelativeMps : own.speedInertialMps, 'm/s')} · ${frameName()}`;
        const vertical = earthFixed ? own.vRadialRelativeMps : own.vRadialMps;
        values.Vertical.textContent = num(Math.abs(vertical) < 0.05 ? 0 : vertical, 'm/s');
        values.Mass.textContent = num(card.massKg / 1000, 't');
        values['Tank fill'].textContent = `${(card.tankFillFraction * 100).toFixed(1)}% · ${num(card.propellantKg / 1000, 't')}`;
        values.Contact.textContent = card.contactState;
        values.Orbit.textContent = card.orbitKind;
      }
    }

    refresh();
    return refresh;
  },
};
