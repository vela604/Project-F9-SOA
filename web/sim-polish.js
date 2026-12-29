// Ergonomics layered over three stock panels. Each decorator only rearranges or mirrors the
// panel's own inputs, so every command still goes through the handlers the panel already has.

import { designFills } from './sim-honest.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const CAMERA_NAMES = Object.freeze({
  chase: 'Chase', orbit: 'Orbit', pad: 'Pad', onboard: 'Onboard', tracking: 'Tracking',
  'ground-tracking': 'Ground', free: 'Free', map: 'Map', planet: 'Planet', nose: 'Nose',
  engine: 'Engine', side: 'Side', top: 'Top', fpv: 'FPV', drone: 'Drone',
});
const POINTS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

const make = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
};
const titleCase = (text) => CAMERA_NAMES[text]
  ?? text.replace(/[-_]+/g, ' ').replace(/^./, (letter) => letter.toUpperCase());

/** Wind: a bearing dial above the sliders. */
function weather(body) {
  const sliders = body.querySelectorAll('input[type=range]');
  const model = body.querySelector('select');
  if (sliders.length < 2 || !model) return null;
  const [speed, azimuth] = sliders;
  const dial = make('div', 'sim-wind');
  dial.innerHTML = `<svg viewBox="-50 -50 100 100" aria-hidden="true">
    <circle class="rim" r="44"/><circle class="inner" r="28"/>
    ${Array.from({ length: 24 }, (_, i) => `<path class="tick" d="M0 -44V${i % 6 ? -41 : -38}" transform="rotate(${i * 15})"/>`).join('')}
    <text y="-29">N</text><text x="33" y="3.5">E</text><text y="36">S</text><text x="-33" y="3.5">W</text>
    <g class="needle"><path d="M0 -24L6 -12H2V18H-2V-12H-6Z"/></g></svg>`;
  const text = make('div', 'sim-wind-text');
  const big = make('b');
  const bearing = make('span');
  const state = make('span', 'sim-wind-state');
  text.append(big, bearing, state);
  dial.append(text);
  body.prepend(dial);
  const needle = dial.querySelector('.needle');
  const paint = () => {
    const degrees = Number(azimuth.value) || 0;
    const off = model.value === 'none';
    needle.setAttribute('transform', `rotate(${degrees})`);
    big.textContent = `${Number(speed.value) || 0} m/s`;
    bearing.textContent = `Azimuth ${degrees}° ${POINTS[Math.round(degrees / 45) % 8]}`;
    state.textContent = off ? 'Wind model off' : `Model: ${model.value}`;
    dial.classList.toggle('off', off);
  };
  body.addEventListener('input', paint);
  body.addEventListener('change', paint);
  paint();
  return paint;
}

/** Camera: one tap per camera instead of a drop-down. */
function camera(body) {
  const select = body.querySelector('select');
  if (!select) return null;
  const grid = make('div', 'sim-cams');
  grid.setAttribute('role', 'group');
  grid.setAttribute('aria-label', 'Camera mode');
  const chips = [...select.options].map((option) => {
    const chip = make('button', 'ui-button', titleCase(option.value));
    chip.addEventListener('click', () => {
      select.value = option.value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      paint();
    });
    grid.append(chip);
    return [option.value, chip];
  });
  const paint = () => {
    for (const [value, chip] of chips) {
      chip.classList.toggle('active', select.value === value);
      chip.setAttribute('aria-pressed', String(select.value === value));
    }
  };
  select.closest('label')?.classList.add('sim-replaced');
  body.prepend(grid);
  body.classList.add('sim-camera');
  paint();
  return paint;
}

/** Sandbox: one tool at a time, picked from a tab row. */
function sandbox(body) {
  const sections = [...body.querySelectorAll('.ui-section')];
  if (sections.length < 2) return null;
  const tabs = make('div', 'sim-tabs');
  tabs.setAttribute('role', 'tablist');
  const items = sections.map((section) => {
    const full = section.querySelector('.ui-section-title')?.textContent ?? 'Tool';
    const short = full.replace(/ to site/i, '').replace(/^set /i, '').replace(/^instant /i, '');
    const tab = make('button', '', titleCase(short.toLowerCase()));
    tab.setAttribute('role', 'tab');
    tabs.append(tab);
    return { tab, section };
  });
  const pick = (chosen) => {
    for (const { tab, section } of items) {
      tab.setAttribute('aria-selected', String(tab === chosen));
      section.classList.toggle('sim-replaced', tab !== chosen);
    }
  };
  for (const { tab } of items) tab.addEventListener('click', () => pick(tab));
  sections[0].before(tabs);
  body.classList.add('sim-sandbox');
  pick(items[0].tab);
  return null;
}

const DECORATORS = Object.freeze({ environment: weather, 'camera-view': camera, cheat: sandbox });

/** Sandbox fuel in design-full terms: 100 % is each tank's design load, as on the Propellant gauges. */
function designFuelController(controller) {
  const cheatFuel = (target) => {
    if (typeof target !== 'number') return controller.cheatFuel(target);
    const design = designFills(controller);
    return controller.cheatFuel(Object.fromEntries(
      controller.getTanksSummary().map((tank) => [tank.id, target * (design.get(tank.id) ?? 1)]),
    ));
  };
  // Inherits every other member; defineProperty semantics also work on a frozen controller.
  return Object.create(controller, { cheatFuel: { value: cheatFuel } });
}

export function polishPanel(spec) {
  const decorate = DECORATORS[spec.id];
  if (!decorate) return spec;
  return {
    ...spec,
    render(container, ctx) {
      const shown = spec.id === 'cheat' ? { ...ctx, controller: designFuelController(ctx.controller) } : ctx;
      const refresh = spec.render(container, shown);
      const paint = decorate(container);
      if (!refresh && !paint) return undefined;
      return () => { refresh?.(); paint?.(); };
    },
  };
}
