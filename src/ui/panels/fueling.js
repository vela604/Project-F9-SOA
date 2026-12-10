/**
 * S18 Fueling panel: master propellant load plus one slider per tank.
 */

import { badge, el, section, slider } from './dom.js';

const tonnes = (kg) => `${(kg / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 })} t`;
const percent = (value) => `${Math.round(value * 100)}%`;

export const fuelingPanel = {
  id: 'fueling',
  title: 'Fueling',
  icon: '⛽',
  category: 'flight',
  defaultDock: 'left',
  defaultVisible: true,
  defaultCollapsed: false,
  defaultOrder: 20,
  render(container, ctx) {
    const controller = ctx.controller;

    const totals = el(container, 'div', { class: 'ui-totals' });
    const wet = el(totals, 'div', { class: 'ui-readout' });
    wet.append(el(totals, 'span', { text: 'Wet mass' }), el(totals, 'b', { text: '–' }));
    const prop = el(totals, 'div', { class: 'ui-readout' });
    prop.append(el(totals, 'span', { text: 'Propellant' }), el(totals, 'b', { text: '–' }));
    const dry = el(totals, 'div', { class: 'ui-readout' });
    dry.append(el(totals, 'span', { text: 'Dry mass' }), el(totals, 'b', { text: '–' }));
    totals.append(wet, prop, dry);
    container.append(totals);

    const master = slider(container, {
      label: 'Master load', min: 0, max: 100, step: 1, value: 100, unit: '%',
      onInput: (value) => controller.setMasterFuel(value / 100),
    });
    container.append(master.wrap);

    const tanks = section(container, 'Tanks');
    const rows = controller.getTanksSummary().map((tank) => {
      const control = slider(tanks, {
        label: `${tank.id} · ${tank.stage}`,
        min: 0, max: 100, step: 1,
        value: Math.round(tank.fillFraction * 100),
        unit: '%',
        onInput: (value) => controller.setTankFuel(tank.id, value / 100),
      });
      const detail = el(tanks, 'div', { class: 'ui-tank-detail', text: '' });
      tanks.append(control.wrap, detail);
      return { id: tank.id, control, detail };
    });
    container.append(tanks);
    container.append(badge(container, 'fuel.load · command logged', 'accent'));

    return () => {
      const state = controller.getUiState();
      wet.lastChild.textContent = tonnes(state.totalMassKg);
      prop.lastChild.textContent = tonnes(state.propellantMassKg);
      dry.lastChild.textContent = tonnes(Math.max(0, state.totalMassKg - state.propellantMassKg));
      const summary = new Map(controller.getTanksSummary().map((tank) => [tank.id, tank]));
      for (const item of rows) {
        const tank = summary.get(item.id);
        if (!tank) continue;
        item.detail.textContent = `RP-1 ${tonnes(tank.fuelMass)} · LOX ${tonnes(tank.oxidizerMass)} · ${percent(tank.fillFraction)}`;
      }
    };
  },
};

export default fuelingPanel;
