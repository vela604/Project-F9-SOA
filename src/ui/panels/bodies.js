/**
 * S19 Bodies panel: one live card per body, with Focus / Follow / Onboard camera actions.
 * Cards are a read-only projection built by `telemetry-store.getBodiesSummary()`.
 */

import { formatMetric } from '../telemetry-store.js';
import { badge, button, el, section } from './dom.js';

const roleClass = (role) => `ui-role ui-role-${String(role).toLowerCase().replace(/\s+/g, '-')}`;

export const bodiesPanel = {
  id: 'bodies',
  title: 'Bodies',
  icon: '🛰',
  category: 'telemetry',
  defaultDock: 'right',
  defaultVisible: true,
  defaultCollapsed: false,
  defaultOrder: 75,
  render(container, ctx) {
    const controller = ctx.controller;
    const list = el(container, 'div', { class: 'ui-body-list' });
    container.append(list);
    const footer = section(container, 'Selection');
    const selected = el(footer, 'div', { class: 'ui-muted', text: 'active body: —' });
    footer.append(selected);
    container.append(footer);

    return () => {
      const cards = controller.getBodiesSummary();
      const state = controller.getUiState();
      const controlledId = state.controlledBodyId ?? state.activeBodyId ?? null;
      selected.textContent = `controlled body: ${controlledId ?? '—'}`;
      list.replaceChildren();
      for (const card of cards) {
        const node = el(list, 'article', { class: `ui-body-card${card.isActive ? ' active' : ''}` });
        const head = el(node, 'div', { class: 'ui-body-head' });
        head.append(el(head, 'span', { class: roleClass(card.role), text: card.role }));
        head.append(el(head, 'b', { text: card.id }));
        if (card.isActive) head.append(badge(head, 'ACTIVE', 'accent'));
        if (card.id === controlledId) head.append(badge(head, 'CTRL', 'accent'));
        node.append(head);

        const grid = el(node, 'div', { class: 'ui-body-grid' });
        const line = (label, value) => {
          const row = el(grid, 'div', { class: 'ui-readout' });
          row.append(el(grid, 'span', { text: label }), el(grid, 'b', { text: value }));
          grid.append(row);
          return row;
        };
        line('Altitude', formatMetric(card.altitudeM, 'm'));
        line('Speed', formatMetric(card.speedMps, 'm/s'));
        line('Vertical', formatMetric(card.verticalSpeedMps, 'm/s'));
        line('Mass', formatMetric(card.massKg, 'kg'));
        line('Propellant', `${Math.round(card.propellantFraction * 100)}% · ${formatMetric(card.propellantKg, 'kg')}`);
        line('Contact', card.contactState);
        line('Orbit', card.orbitKind);
        node.append(grid);

        const actions = el(node, 'div', { class: 'ui-strip' });
        actions.append(
          button(actions, 'Control', () => controller.takeControl(card.id), 'ui-button ui-small ui-primary'),
          button(actions, 'Focus', () => controller.setFocusBody(card.id), 'ui-button ui-small'),
          button(actions, 'Follow', () => controller.followBody(
            card.id,
            card.role === 'STAGE 1' || card.role === 'BOOSTER' ? 'booster-follow' : 'chase',
          ), 'ui-button ui-small ui-primary'),
          button(actions, 'Onboard', () => controller.followBody(card.id, 'onboard'), 'ui-button ui-small'),
        );
        node.append(actions);
        list.append(node);
      }
      if (cards.length === 0) list.append(el(list, 'div', { class: 'ui-muted', text: 'no live bodies' }));
    };
  },
};

export default bodiesPanel;
