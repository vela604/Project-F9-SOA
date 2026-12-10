/**
 * S18 Environment panel: wind model, ISA temperature offset and slosh toggle.
 */

import { badge, checkbox, select, slider } from './dom.js';

export const environmentPanel = {
  id: 'environment',
  title: 'Environment',
  icon: '🌬',
  category: 'environment',
  defaultDock: 'right',
  defaultVisible: false,
  defaultCollapsed: false,
  defaultOrder: 30,
  render(container, ctx) {
    const controller = ctx.controller;
    const config = { windMode: 'none', windSpeedMps: 0, windAzimuthDeg: 0, tempOffsetK: 0, sloshEnabled: false };
    const apply = () => controller.setEnvironment({ ...config });
    const mode = select(container, {
      label: 'Wind model',
      options: ['none', 'steady', 'profile', 'stochastic'],
      value: config.windMode,
      onChange: (value) => { config.windMode = value; apply(); },
    });
    container.append(mode.wrap);

    const speed = slider(container, {
      label: 'Wind speed', min: 0, max: 60, step: 0.5, value: 0, unit: ' m/s',
      onInput: (value) => { config.windSpeedMps = value; apply(); },
    });
    const azimuth = slider(container, {
      label: 'Wind azimuth', min: 0, max: 360, step: 1, value: 0, unit: '°',
      onInput: (value) => { config.windAzimuthDeg = value; apply(); },
    });
    const temp = slider(container, {
      label: 'ISA offset', min: -40, max: 40, step: 0.5, value: 0, unit: ' K',
      onInput: (value) => { config.tempOffsetK = value; apply(); },
    });
    container.append(speed.wrap, azimuth.wrap, temp.wrap);

    const slosh = checkbox(container, {
      label: 'Slosh model (reserved)',
      checked: false,
      onChange: (value) => { config.sloshEnabled = value; apply(); },
    });
    container.append(slosh.wrap);
    container.append(badge(container, 'sim.config.wind · live', 'accent'));
  },
};

export default environmentPanel;
