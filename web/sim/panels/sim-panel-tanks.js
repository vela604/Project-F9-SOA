// Propellant gauges: replaces the stock fueling panel with the same controls drawn as tanks.
import { el, slider } from '../../../src/ui/panels/dom.js';
import { designFills } from '../sim-honest.js';

const tonnes = (kg) => `${(kg / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 })} t`;
const STAGES = Object.freeze({ s1: 'Stage 1', s2: 'Stage 2', core: 'Centre core', 'sl-b': 'Left booster', 'sr-b': 'Right booster' });
const stageName = (stage) => STAGES[stage] ?? String(stage);
const fluidOf = (id) => (/lox/i.test(id) ? 'LOX' : /rp/i.test(id) ? 'RP-1' : /ch4|methane/i.test(id) ? 'CH4' : id);

export const tankGaugePanel = {
  id: 'fueling',
  title: 'Propellant',
  icon: '',
  category: 'flight',
  defaultDock: 'left',
  defaultOrder: 20,
  render(container, ctx) {
    const { controller } = ctx;
    const guard = (action) => {
      try { action(); } catch (error) { ctx.flash(`fuel failed: ${error.message}`); }
    };

    const totals = el(container, 'dl', { class: 'eng-summary' });
    const total = (label) => {
      const value = el(container, 'dd', { text: '—' });
      const wrap = el(container, 'div');
      wrap.append(el(container, 'dt', { text: label }), value);
      totals.append(wrap);
      return value;
    };
    const wet = total('Wet mass');
    const propellant = total('Propellant');
    const dry = total('Dry mass');
    container.append(totals);

    // 100 % is each tank's design full load, which leaves its ullage space.
    const loadAll = (value) => guard(() => {
      const design = designFills(controller);
      for (const tank of controller.getTanksSummary()) {
        controller.setTankFuel(tank.id, (value / 100) * (design.get(tank.id) ?? 1));
      }
    });
    const master = slider(container, {
      label: 'Load all tanks', min: 0, max: 100, step: 1, value: 100, unit: '%', onInput: loadAll,
    });
    const presets = el(container, 'div', { class: 'tank-presets' });
    for (const [label, value] of [['Empty', 0], ['Quarter', 25], ['Half', 50], ['Full', 100]]) {
      const chip = el(container, 'button', { class: 'ui-button ui-small', type: 'button', text: label });
      chip.addEventListener('click', () => { master.set(value); loadAll(value); refresh(); });
      presets.append(chip);
    }
    container.append(master.wrap, presets);

    const rack = el(container, 'div', { class: 'tank-rack' });
    container.append(rack);
    let signature = '';
    let gauges = [];

    const fillOf = (tank, design) => Math.min(1, tank.fillFraction / (design.get(tank.id) ?? 1));

    function rebuild(tanks) {
      const design = designFills(controller);
      rack.replaceChildren();
      let stage = null;
      gauges = tanks.map((tank) => {
        if (tank.stage !== stage) {
          stage = tank.stage;
          rack.append(el(container, 'h4', { class: 'tank-stage', text: stageName(stage) }));
        }
        const fluid = fluidOf(tank.id);
        const card = el(container, 'div', { class: 'tank' });
        const vessel = el(container, 'div', { class: 'tank-vessel', role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-label': `${fluid}, ${stageName(tank.stage)} fill` });
        const fill = el(container, 'i', { class: 'tank-fill' });
        const percent = el(container, 'b', { class: 'tank-pct' });
        vessel.append(fill, percent);
        const control = slider(container, {
          label: fluid, min: 0, max: 100, step: 1,
          value: Math.round(fillOf(tank, design) * 100), unit: '%',
          onInput: (value) => guard(() => controller.setTankFuel(tank.id, (value / 100) * (design.get(tank.id) ?? 1))),
        });
        const detail = el(container, 'div', { class: 'ui-tank-detail' });
        const side = el(container, 'div', { class: 'tank-side' });
        side.append(control.wrap, detail);
        card.dataset.fluid = fluid;
        card.append(vessel, side);
        rack.append(card);
        return { id: tank.id, vessel, fill, percent, control, detail };
      });
    }

    function refresh() {
      const tanks = controller.getTanksSummary();
      const next = tanks.map((tank) => tank.id).join(',');
      if (next !== signature) {
        signature = next;
        rebuild(tanks);
      }
      const state = controller.getUiState();
      wet.textContent = tonnes(state.totalMassKg);
      propellant.textContent = tonnes(state.propellantMassKg);
      dry.textContent = tonnes(Math.max(0, state.totalMassKg - state.propellantMassKg));
      const design = designFills(controller);
      const byId = new Map(tanks.map((tank) => [tank.id, tank]));
      for (const gauge of gauges) {
        const tank = byId.get(gauge.id);
        if (!tank) continue;
        const pct = Math.round(fillOf(tank, design) * 100);
        gauge.fill.style.height = `${pct}%`;
        gauge.percent.textContent = `${pct}%`;
        gauge.vessel.setAttribute('aria-valuenow', String(pct));
        gauge.vessel.classList.toggle('low', pct <= 10);
        if (document.activeElement !== gauge.control.input) gauge.control.set(pct);
        gauge.detail.textContent = tonnes(tank.fuelMass + tank.oxidizerMass);
      }
    }

    refresh();
    return refresh;
  },
};
