/**
 * S18 Cheat & Scenario panel. Every mutation here goes through `src/sim/cheat.js` via the
 * controller, so the event log always records a `'cheat'` entry.
 */

import { SCENARIO_IDS } from '../../sim/scenarios.js';
import { badge, button, el, section, select, slider } from './dom.js';

const DEG = Math.PI / 180;
const VEHICLES = Object.freeze(['f9b5', 'fh', 'legacy']);

function numberInput(container, label, value, attrs = {}) {
  const wrap = el(container, 'label', { class: 'ui-field' });
  wrap.append(el(container, 'span', { text: label }));
  const input = el(container, 'input', { type: 'number', value, ...attrs });
  wrap.append(input);
  return { wrap, input };
}

export const cheatScenarioPanel = {
  id: 'cheat',
  title: 'Cheat & Scenario',
  icon: '🧪',
  category: 'scenario',
  defaultDock: 'left',
  defaultVisible: false,
  defaultCollapsed: false,
  defaultOrder: 60,
  render(container, ctx) {
    const controller = ctx.controller;
    container.append(badge(container, 'CHEAT — logged & auditable', 'danger'));

    const scenarioSection = section(container, 'Scenario');
    const vehicle = select(scenarioSection, {
      label: 'Vehicle',
      options: [...VEHICLES],
      value: controller.vehicleId,
      onChange: (value) => controller.loadScenario(controller.scenarioId, { vehicleId: value }),
    });
    const scenario = select(scenarioSection, {
      label: 'Scenario',
      options: [...SCENARIO_IDS],
      value: controller.scenarioId,
      onChange: (value) => controller.loadScenario(value, { vehicleId: vehicle.select.value }),
    });
    scenarioSection.append(vehicle.wrap, scenario.wrap);
    container.append(scenarioSection);

    const teleport = section(container, 'Teleport to Site');
    const siteIds = controller.sites?.sites?.map((site) => site.id) ?? ['launch-f9-fl', 'lz-fl-1', 'droneship-atlantic'];
    const site = select(teleport, { label: 'Site', options: siteIds, value: 'launch-f9-fl' });
    const altitude = numberInput(teleport, 'Altitude (m)', 0, { step: 10 });
    const vertical = numberInput(teleport, 'Vertical speed (m/s)', 0, { step: 1 });
    teleport.append(site.wrap, altitude.wrap, vertical.wrap);
    teleport.append(button(teleport, 'TELEPORT', () => {
      controller.cheatTeleport(site.select.value, {
        enu: [0, 0, Number(altitude.input.value) || 0],
        velocityEnu: [0, 0, Number(vertical.input.value) || 0],
      });
    }, 'ui-button ui-warn'));
    container.append(teleport);

    const orbit = section(container, 'Set Orbit');
    const orbitAlt = numberInput(orbit, 'Altitude (km)', 250, { step: 10, min: 1 });
    const eccentricity = numberInput(orbit, 'Eccentricity', 0, { step: 0.01, min: 0, max: 0.99 });
    const inclination = numberInput(orbit, 'Inclination (°)', 28.5, { step: 0.5, min: -180, max: 180 });
    orbit.append(orbitAlt.wrap, eccentricity.wrap, inclination.wrap);
    orbit.append(button(orbit, 'SET CIRCULAR / ELLIPTIC', () => {
      controller.cheatOrbit({
        altitudeM: (Number(orbitAlt.input.value) || 0) * 1000,
        eccentricity: Number(eccentricity.input.value) || 0,
        inclinationRad: (Number(inclination.input.value) || 0) * DEG,
      });
    }, 'ui-button ui-warn'));
    container.append(orbit);

    const fuel = section(container, 'Instant Fuel');
    const master = slider(fuel, {
      label: 'Master load', min: 0, max: 100, step: 1, value: 100, unit: '%',
      onInput: (value) => controller.cheatFuel(value / 100),
    });
    fuel.append(master.wrap);
    container.append(fuel);

    return () => {
      vehicle.set(controller.vehicleId);
      scenario.set(controller.scenarioId);
    };
  },
};

export default cheatScenarioPanel;
