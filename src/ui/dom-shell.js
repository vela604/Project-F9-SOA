/**
 * S18/S22/S23 DOM shell: simulation.html-inspired two-row mission bar, on-demand floating side
 * panels, collapsible telemetry HUD, SpaceX-style mini instruments pod (2D Canvas attitude
 * sphere + engine basal view), left/right slide-out edge toolbars, heavy 3D spacecraft flight
 * deck and centered fast-forward modal. Every flight action is routed through `controller.*`;
 * this module never mutates `sim.state`.
 */

import { PRESET_CONFIG, WORKSPACE_PRESETS } from './layouts.js';
import { createBodyWatcher } from './telemetry-store.js';
import { el } from './panels/dom.js';
import { renderAttitudeSphere, renderEngineBasalView } from './mini-instruments.js';
import { focusTargetOptions, focusTargetValue, parseFocusTargetValue } from './focus-targets.js';
import { getRcsLayout } from '../parts/rcs.js';
import { createCompassTape } from './compass-tape.js';
import { createTargetIndicator } from './target-indicator.js';

const REFRESH_MS = 120;
const DEG = Math.PI / 180;
const RCS_LAYOUT_ID = 'generic-gn2-acs-reference';

const PANEL_TOGGLES = Object.freeze([
  Object.freeze({ id: 'command-deck', label: '⚙ Cmd' }),
  Object.freeze({ id: 'fueling', label: '⛽ Fuel' }),
  Object.freeze({ id: 'environment', label: '🌬 Env' }),
  Object.freeze({ id: 'graphs', label: '📈 Graphs' }),
  Object.freeze({ id: 'bodies', label: '🛰 Bodies' }),
  Object.freeze({ id: 'timeline', label: '📋 Log' }),
  Object.freeze({ id: 'time', label: '⏱ Time' }),
  Object.freeze({ id: 'camera-view', label: '📷 Cam' }),
  Object.freeze({ id: 'glossary', label: 'ⓘ Info' }),
]);

const RES_PRESETS = Object.freeze(['low', 'medium', 'high', 'ultra']);
const CAMERA_MODES = Object.freeze([
  'chase', 'pad', 'onboard', 'orbit', 'booster-follow', 'droneship', 'cinematic', 'free',
]);
const SCALE_CYCLE = Object.freeze([1, 2, 5, 10, 50, 100]);
const PAD_TIME_PRESETS = Object.freeze([
  Object.freeze({ label: '🌅 06:00', hour: 6 }),
  Object.freeze({ label: '☀ 12:00', hour: 12 }),
  Object.freeze({ label: '🌆 18:00', hour: 18 }),
  Object.freeze({ label: '🌙 21:00', hour: 21 }),
]);
const FF_PRESETS = Object.freeze([
  Object.freeze({ label: '+30s', seconds: 30 }),
  Object.freeze({ label: '+60s', seconds: 60 }),
  Object.freeze({ label: '+5m', seconds: 300 }),
  Object.freeze({ label: '+30m', seconds: 1800 }),
  Object.freeze({ label: '+1 Orbit', seconds: 5400 }),
]);

const pad2 = (value) => String(Math.max(0, Math.floor(Math.abs(value)))).padStart(2, '0');
const fmt = (value, digits = 0) => (Number.isFinite(value) ? value.toLocaleString(undefined, { maximumFractionDigits: digits }) : '–');
const km = (value) => (Number.isFinite(value) ? `${(value / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 })} km` : '–');
const gnum = (value, digits = 2) => (Number.isFinite(value) ? value.toFixed(digits) : '–');
const clampNum = (value, lo, hi) => (value < lo ? lo : (value > hi ? hi : value));
const signed = (value, digits = 1) => `${value >= 0 ? '+' : ''}${(Number.isFinite(value) ? value : 0).toFixed(digits)}`;
const speedText = (mps) => {
  if (!Number.isFinite(mps)) return '–';
  return Math.abs(mps) >= 1000 ? `${fmt(mps / 1000, 2)} km/s` : `${fmt(mps, 0)} m/s`;
};

function missionClock(seconds) {
  const abs = Math.abs(Number.isFinite(seconds) ? seconds : 0);
  const minutes = Math.floor(abs / 60);
  const secs = Math.floor(abs % 60);
  const tenths = Math.floor((abs * 10) % 10);
  return `${seconds < 0 ? 'T-' : 'T+'}${pad2(minutes)}:${pad2(secs)}.${tenths}`;
}

function padHourText(hour) {
  if (!Number.isFinite(hour)) return '--:--';
  const normalized = ((hour % 24) + 24) % 24;
  const hours = Math.floor(normalized);
  const minutes = Math.floor((normalized - hours) * 60);
  return `${pad2(hours)}:${pad2(minutes)}`;
}

function eventPoint(event) {
  const touch = event?.touches?.[0] ?? event?.changedTouches?.[0] ?? event ?? {};
  return {
    x: Number.isFinite(Number(touch.clientX)) ? Number(touch.clientX) : 0,
    y: Number.isFinite(Number(touch.clientY)) ? Number(touch.clientY) : 0,
  };
}

function nodeRect(node, fallbackW, fallbackH) {
  try {
    if (node && typeof node.getBoundingClientRect === 'function') {
      const rect = node.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0) return rect;
    }
  } catch {
    // Fall back to nominal CSS dimensions in headless / fake DOM environments.
  }
  return { left: 0, top: 0, width: fallbackW, height: fallbackH, right: fallbackW, bottom: fallbackH };
}

function rcsDuties(layoutId) {
  const layout = getRcsLayout(layoutId);
  const ids = layout?.thrusters?.map((thruster) => thruster.id) ?? [];
  const pick = (suffix) => Object.fromEntries(ids.filter((id) => id.endsWith(suffix)).map((id) => [id, 1]));
  const radial = (layout?.thrusters ?? [])
    .filter((thruster) => thruster.id.endsWith('-out') && Number.isFinite(thruster.azimuthDeg))
    .sort((a, b) => a.azimuthDeg - b.azimuthDeg);
  const gapDeg = (a, b) => Math.abs(((b.azimuthDeg - a.azimuthDeg + 360) % 360) - 180);
  const pairs = [];
  for (const thruster of radial) {
    if (pairs.some((pair) => pair.includes(thruster))) continue;
    const opposite = radial.find((other) => other !== thruster && gapDeg(thruster, other) < 1);
    if (opposite) pairs.push([thruster, opposite]);
  }
  const pitchPair = pairs[0] ?? [];
  const yawPair = pairs[1] ?? [];
  const duty = (thruster) => (thruster ? { [thruster.id]: 1 } : {});
  return {
    rollPositive: pick('-ccw'),
    rollNegative: pick('-cw'),
    pitchPositive: duty(pitchPair[0]),
    pitchNegative: duty(pitchPair[1]),
    yawPositive: duty(yawPair[0]),
    yawNegative: duty(yawPair[1]),
  };
}

/**
 * @param {object} options
 * @param {object} options.root
 * @param {object} options.controller
 * @param {object} options.registry
 * @param {object} options.layoutManager
 * @param {object|null} [options.canvas]
 */
export function mountControlRoom({ root, controller, registry, layoutManager, canvas = null }) {
  const doc = root.ownerDocument ?? globalThis.document;
  if (!doc) throw new Error('mountControlRoom: a DOM document is required');
  root.replaceChildren();
  root.classList.add('cr-root');
  if (canvas && canvas.parentNode !== root) root.append(canvas);

  const make = (parent, tag, attrs = {}) => {
    const node = el(parent ?? root, tag, attrs);
    if (parent) parent.append(node);
    return node;
  };

  const ctx = {
    controller,
    registry,
    layoutManager,
    flash: (message) => flash(message),
  };

  const bodyWatcher = createBodyWatcher(layoutManager);
  bodyWatcher.sync(controller.sim);

  const compass = createCompassTape(doc);
  root.append(compass.element);
  const targetHud = createTargetIndicator(doc, {
    onFocusControlled: () => {
      try {
        const ctrlId = controller.getUiState().controlledBodyId;
        if (ctrlId) controller.setFocusBody(ctrlId);
      } catch (error) {
        flash(`focus failed: ${error.message}`);
      }
    },
  });
  root.append(targetHud.element);

  /* ── flash toast ─────────────────────────────────────────────── */

  const toast = make(root, 'div', { class: 'cr-toast', text: '' });
  let toastTimer = 0;
  function flash(message) {
    toast.textContent = String(message);
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.classList.remove('show'); }, 1800);
  }

  /* ── two-row top control bar ─────────────────────────────────── */

  const topbar = make(root, 'header', { class: 'cr-topbar' });

  const brand = make(topbar, 'a', { class: 'cr-brand', href: 'index.html', title: 'ZADS home' });
  brand.append(make(brand, 'b', { text: 'ZADS' }), make(brand, 'span', { text: 'FLIGHT OPS' }));

  const statusWrap = make(topbar, 'div', { class: 'cr-status' });
  const statusDot = make(statusWrap, 'span', { class: 'cr-status-dot' });
  const statusLabel = make(statusWrap, 'span', { class: 'cr-status-label', text: 'PAD' });

  const clockEl = make(topbar, 'div', { class: 'cr-clock', text: 'T+00:00.0', title: 'Mission clock' });

  const resWrap = make(topbar, 'label', { class: 'cr-res' });
  resWrap.append(make(resWrap, 'span', { text: 'RES' }));
  const resSelect = make(resWrap, 'select', { 'aria-label': 'Render quality preset' });
  for (const preset of RES_PRESETS) resSelect.append(make(resSelect, 'option', { value: preset, text: preset }));
  resSelect.addEventListener('change', () => {
    try { controller.setQuality(resSelect.value); } catch (error) { flash(`quality failed: ${error.message}`); }
    dirty = true;
    flush();
  });

  const padTimeBtn = make(topbar, 'button', {
    class: 'cr-top-btn cr-padtime-btn', type: 'button', text: '☀ 12:00',
    title: 'Set local pad solar time', onClick: () => {
      timebar.classList.toggle('hidden');
    },
  });

  const quickChips = make(topbar, 'div', { class: 'cr-quick-chips' });
  let orbitalOrbits = Boolean(controller.renderEngine?.planetView?.orbitGroup?.visible ?? false);
  let orbitalTrails = Boolean(controller.renderEngine?.planetView?.trailsEnabled ?? true);
  const orbitsChip = make(quickChips, 'button', {
    class: 'cr-top-btn cr-chip', type: 'button', text: 'Orbits', title: 'Toggle predicted trajectory & orbital paths',
    onClick: () => {
      const pv = controller.renderEngine?.planetView;
      const shown = pv ? Boolean(pv.orbitGroup?.visible) : orbitalOrbits;
      orbitalOrbits = !shown;
      try { controller.setOrbitVisible?.(orbitalOrbits); } catch (error) { flash(`orbits failed: ${error.message}`); }
      dirty = true;
      flush();
    },
  });
  const trailsChip = make(quickChips, 'button', {
    class: 'cr-top-btn cr-chip', type: 'button', text: 'Trails', title: 'Toggle planet-view trails',
    onClick: () => {
      orbitalTrails = !orbitalTrails;
      try { controller.setTrailsVisible?.(orbitalTrails); } catch (error) { flash(`trails failed: ${error.message}`); }
      dirty = true;
      flush();
    },
  });
  let hudClean = false;
  const hudChip = make(quickChips, 'button', {
    class: 'cr-top-btn cr-chip', type: 'button', text: 'HUD', title: 'Clean cockpit view',
    onClick: () => toggleHudClean(),
  });

  const cheatBadge = make(topbar, 'span', { class: 'cr-badge cr-badge-danger cr-cheat-badge', text: 'CHEATED' });
  cheatBadge.style.display = 'none';

  const tbBreak = make(topbar, 'div', { class: 'cr-tb-break', 'aria-hidden': 'true' });

  const row2 = make(topbar, 'div', { class: 'cr-topbar-row2' });
  const transport = make(row2, 'div', { class: 'cr-transport' });
  const topPlayBtn = make(transport, 'button', {
    class: 'cr-top-btn cr-top-play', type: 'button', text: '▶ Start', title: 'Start / stop simulation',
    onClick: () => {
      try { controller.togglePause(); } catch (error) { flash(`play failed: ${error.message}`); }
      dirty = true;
      flush();
    },
  });
  const resetBtn = make(transport, 'button', {
    class: 'cr-top-btn cr-top-reset', type: 'button', text: '↺ Reset', title: 'Reload the current scenario',
    onClick: () => {
      try {
        const scenarioId = controller.scenarioId ?? controller.getUiState().scenarioId ?? 'pad-ready';
        controller.loadScenario(scenarioId);
        flash(`scenario reset · ${scenarioId}`);
      } catch (error) {
        flash(`reset failed: ${error.message}`);
      }
      dirty = true;
      flush();
    },
  });
  const ffOpenBtn = make(transport, 'button', {
    class: 'cr-top-btn cr-ff-open', type: 'button', text: '⏩ FF',
    title: 'Open fast-forward modal', onClick: () => openFfModal(),
  });
  const scaleBtn = make(transport, 'button', {
    class: 'cr-top-btn cr-top-scale', type: 'button', text: '⏱ 1×', title: 'Cycle time scale',
    onClick: () => cycleTimeScale(),
  });

  const panelToggleWrap = make(row2, 'div', { class: 'cr-panel-toggles' });
  const panelToggleBtns = new Map();
  for (const item of PANEL_TOGGLES) {
    const btn = make(panelToggleWrap, 'button', {
      class: 'cr-top-btn cr-ptoggle', type: 'button', text: item.label, title: `Toggle ${item.id} panel`,
      dataset: { panel: item.id },
      onClick: () => togglePanel(item.id),
    });
    panelToggleBtns.set(item.id, btn);
  }

  /* ── Pad Local Time popover ──────────────────────────────────── */

  const timebar = make(root, 'div', { class: 'cr-timebar hidden', role: 'dialog', 'aria-label': 'Pad local solar time' });
  const timebarHead = make(timebar, 'div', { class: 'cr-timebar-head' });
  timebarHead.append(make(timebarHead, 'b', { text: '☀ PAD LOCAL TIME' }));
  const timebarReadout = make(timebarHead, 'span', { class: 'cr-timebar-readout', text: '--:--' });
  const timebarClose = make(timebarHead, 'button', {
    class: 'cr-mini-close', type: 'button', text: '✕', title: 'Close pad time',
    onClick: () => timebar.classList.add('hidden'),
  });
  timebarHead.append(timebarClose);
  const timeSlider = make(timebar, 'input', {
    class: 'cr-time-slider', type: 'range', min: '0', max: '24', step: '0.25', value: '12',
    'aria-label': 'Local pad solar hour',
  });
  const timePresets = make(timebar, 'div', { class: 'cr-time-presets' });
  const timePresetButtons = [];
  const applyPadHour = (hour) => {
    const value = Number.isFinite(hour) ? ((hour % 24) + 24) % 24 : null;
    if (value === null) return;
    try { controller.setLocalSolarHour?.(value); } catch (error) { flash(`pad time failed: ${error.message}`); }
    timebarReadout.textContent = padHourText(value);
    padTimeBtn.textContent = `☀ ${padHourText(value)}`;
    syncPadTimeUi();
    dirty = true;
    flush();
  };
  timeSlider.addEventListener('input', () => { applyPadHour(Number(timeSlider.value)); });
  for (const preset of PAD_TIME_PRESETS) {
    const btn = make(timePresets, 'button', {
      class: 'cr-chip-btn', type: 'button', text: preset.label,
      onClick: () => applyPadHour(preset.hour),
    });
    timePresetButtons.push({ btn, hour: preset.hour });
  }

  /* ── SpaceX-style mini instruments pod (2D Canvas, zero WebGL) ── */

  const instruments = make(root, 'aside', { class: 'cr-instruments', 'aria-label': 'Mini flight instruments' });
  let instCollapsed = false;
  const instToggle = make(instruments, 'button', {
    class: 'cr-inst-toggle', type: 'button', text: '×', title: 'Collapse or expand mini instruments',
    onClick: () => {
      instCollapsed = !instCollapsed;
      instruments.classList.toggle('inst-collapsed', instCollapsed);
      instToggle.textContent = instCollapsed ? '◉ INST' : '×';
      dirty = true;
      flush();
    },
  });
  const instBody = make(instruments, 'div', { class: 'cr-inst-body' });
  const attWrap = make(instBody, 'div', { class: 'cr-att-wrap', title: 'Mini 3D attitude sphere · double-click for hidden cheats' });
  const attCanvas = make(attWrap, 'canvas', { class: 'cr-att-canvas', width: '116', height: '116', 'aria-label': 'Mini 3D attitude sphere' });
  const basalWrap = make(instBody, 'div', { class: 'cr-basal-wrap', title: 'Engine basal view' });
  const basalCanvas = make(basalWrap, 'canvas', { class: 'cr-basal-canvas', width: '116', height: '116', 'aria-label': 'Engine basal view' });

  function toggleHiddenCheat() {
    togglePanel('cheat');
    flash('Cheat & Scenario panel toggled');
  }
  attWrap.addEventListener('dblclick', (event) => {
    event?.preventDefault?.();
    toggleHiddenCheat();
  });
  let lastTouchTapMs = -Infinity;
  attWrap.addEventListener('pointerup', (event) => {
    if (event?.pointerType !== 'touch') return;
    event?.preventDefault?.();
    const now = Date.now();
    const dt = now - lastTouchTapMs;
    if (dt > 45 && dt < 340) {
      lastTouchTapMs = -Infinity;
      toggleHiddenCheat();
    } else {
      lastTouchTapMs = now;
    }
  });

  /* ── docks + float + phone sheet + hidden legacy tabbar ─────── */

  const dockLeft = make(root, 'div', { class: 'cr-dock left' });
  const dockRight = make(root, 'div', { class: 'cr-dock right' });
  const dockBottom = make(root, 'div', { class: 'cr-dock bottom' });
  const floatLayer = make(root, 'div', { class: 'cr-float-layer' });
  const tabbar = make(root, 'nav', { class: 'cr-tabbar' });
  const sheet = make(root, 'section', { class: 'cr-sheet hidden' });
  const sheetHead = make(sheet, 'div', { class: 'cr-sheet-head' });
  const sheetTitle = make(sheetHead, 'span', { text: '' });
  const sheetBody = make(sheet, 'div', { class: 'cr-sheet-body' });
  const sheetClose = make(sheetHead, 'button', {
    class: 'cr-mini-close cr-sheet-close', type: 'button', text: '✕', title: 'Close panel', 'aria-label': 'Close panel',
    onClick: () => layoutManager.setActiveSheet(null),
  });
  sheetHead.append(sheetTitle, sheetClose);
  sheet.append(sheetHead, sheetBody);

  const dockToggleLeft = make(root, 'button', {
    class: 'cr-dock-toggle left', type: 'button', text: '◀',
    title: 'Collapse left dock', 'aria-label': 'Collapse left dock',
    onClick: () => toggleDock('left'),
  });
  const dockToggleRight = make(root, 'button', {
    class: 'cr-dock-toggle right', type: 'button', text: '▶',
    title: 'Collapse right dock', 'aria-label': 'Collapse right dock',
    onClick: () => toggleDock('right'),
  });

  /* ── top-left collapsible telemetry HUD ──────────────────────── */

  const teleHud = make(root, 'aside', { class: 'cr-tele-hud compact' });
  const teleHandle = make(root, 'button', {
    class: 'cr-tele-handle', type: 'button', text: '◀', title: 'Collapse telemetry',
    onClick: () => {
      const collapsed = teleHud.classList.toggle('tele-collapsed');
      root.classList.toggle('cr-tele-collapsed', collapsed);
      teleHandle.textContent = collapsed ? '▶' : '◀';
      teleHandle.title = collapsed ? 'Show telemetry' : 'Collapse telemetry';
    },
  });
  const teleCard = make(teleHud, 'div', { class: 'cr-tele-card' });
  const teleHead = make(teleCard, 'div', { class: 'cr-tele-head' });
  const teleTitle = make(teleHead, 'span', { class: 'cr-tele-title', text: 'TELEMETRY · —' });
  let teleExpanded = false;
  const teleMoreBtn = make(teleHead, 'button', {
    class: 'cr-tele-more', type: 'button', text: 'More', title: 'Show extended telemetry rows',
    onClick: () => {
      teleExpanded = !teleExpanded;
      teleHud.classList.toggle('compact', !teleExpanded);
      teleMoreBtn.textContent = teleExpanded ? 'Less' : 'More';
    },
  });
  const teleBody = make(teleCard, 'div', { class: 'cr-tele-body' });
  const TELE_ROWS = Object.freeze([
    // 10 compact rows
    Object.freeze({ key: 'altitude', label: 'Altitude', extra: false }),
    Object.freeze({ key: 'downrange', label: 'Downrange', extra: false }),
    Object.freeze({ key: 'apogee', label: 'Apogee', extra: false }),
    Object.freeze({ key: 'perigee', label: 'Perigee', extra: false }),
    Object.freeze({ key: 'velocity', label: 'Velocity', extra: false }),
    Object.freeze({ key: 'thrust', label: 'Thrust', extra: false }),
    Object.freeze({ key: 'gforce', label: 'G-Force', extra: false }),
    Object.freeze({ key: 'throttle', label: 'Throttle', extra: false }),
    Object.freeze({ key: 'fuel', label: 'Fuel', extra: false }),
    Object.freeze({ key: 'twr', label: 'TWR', extra: false }),
    // 22 extended rows (Full 2D-parity + 3D attitude telemetry)
    Object.freeze({ key: 'inertialSpeed', label: 'Inertial v', extra: true }),
    Object.freeze({ key: 'radialSpeed', label: 'Radial vr', extra: true }),
    Object.freeze({ key: 'tangentialSpeed', label: 'Tangential vt', extra: true }),
    Object.freeze({ key: 'eastRel', label: 'East v', extra: true }),
    Object.freeze({ key: 'northRel', label: 'North v', extra: true }),
    Object.freeze({ key: 'downrangeDeg', label: 'DN°', extra: true }),
    Object.freeze({ key: 'orbitKind', label: 'Orbit', extra: true }),
    Object.freeze({ key: 'eccentricity', label: 'Ecc e', extra: true }),
    Object.freeze({ key: 'inclination', label: 'Incl i', extra: true }),
    Object.freeze({ key: 'period', label: 'Period', extra: true }),
    Object.freeze({ key: 'specificEnergy', label: 'Energy ε', extra: true }),
    Object.freeze({ key: 'apogeeSpeed', label: 'Apogee va', extra: true }),
    Object.freeze({ key: 'nextApsis', label: 'Next apsis', extra: true }),
    Object.freeze({ key: 'pitch', label: 'Pitch', extra: true }),
    Object.freeze({ key: 'tilt', label: 'Tilt θ', extra: true }),
    Object.freeze({ key: 'heading', label: 'Heading', extra: true }),
    Object.freeze({ key: 'roll', label: 'Roll φ', extra: true }),
    Object.freeze({ key: 'omega', label: 'Omega ω', extra: true }),
    Object.freeze({ key: 'aoa', label: 'AoA α', extra: true }),
    Object.freeze({ key: 'mach', label: 'Mach', extra: true }),
    Object.freeze({ key: 'density', label: 'Density ρ', extra: true }),
    Object.freeze({ key: 'gravity', label: 'Gravity g', extra: true }),
    // 7 extra 2D-parity rows (dynamic Q, mass/com, inertia, Δv, gimbal, clamps)
    Object.freeze({ key: 'dynamicQ', label: 'Dynamic Q', extra: true }),
    Object.freeze({ key: 'mass', label: 'Mass (dry)', extra: true }),
    Object.freeze({ key: 'comHeight', label: 'CoM hc', extra: true }),
    Object.freeze({ key: 'inertia', label: 'Inertia I', extra: true }),
    Object.freeze({ key: 'deltaV', label: 'Est. Δv', extra: true }),
    Object.freeze({ key: 'gimbal', label: 'Gimbal γ', extra: true }),
    Object.freeze({ key: 'clamps', label: 'Clamps', extra: true }),
  ]);
  const teleValues = new Map();
  for (const row of TELE_ROWS) {
    const line = make(teleBody, 'div', { class: `cr-tele-row${row.extra ? ' cr-tele-extra' : ''}` });
    line.append(make(line, 'span', { class: 'cr-tele-k', text: row.label }), make(line, 'b', { class: 'cr-tele-v', text: '–' }));
    teleValues.set(row.key, line.children[1]);
  }
  const narrowBoot = layoutManager.mode === 'phone' && Number(layoutManager.viewportWidth) <= 520;
  if (narrowBoot) {
    teleHud.classList.add('tele-collapsed');
    root.classList.add('cr-tele-collapsed');
    teleHandle.textContent = '▶';
  }

  /* ── left slide-out edge toolbar ─────────────────────────────── */

  const leftRail = make(root, 'aside', { class: 'cr-left-rail', 'aria-label': 'Left view and hardware toolbar' });
  const leftHandle = make(root, 'button', {
    class: 'cr-rail-handle left', type: 'button', text: '›', title: 'Toggle left toolbar',
    onClick: () => toggleRail('left'),
  });
  const leftHead = make(leftRail, 'div', { class: 'cr-rail-head' });
  leftHead.append(make(leftHead, 'b', { text: 'VIEW & HARDWARE' }), make(leftHead, 'span', { class: 'cr-rail-sub', text: 'pad' }));
  const leftViews = make(leftRail, 'div', { class: 'cr-rail-section' });
  const localViewBtn = make(leftViews, 'button', {
    class: 'cr-rail-btn cr-view-btn', type: 'button', text: 'Local View',
    onClick: () => setViewModeSafe('local'),
  });
  const planetViewBtn = make(leftViews, 'button', {
    class: 'cr-rail-btn cr-view-btn', type: 'button', text: 'Planet View',
    onClick: () => setViewModeSafe('planet'),
  });
  const zoomRow = make(leftViews, 'div', { class: 'cr-zoom-row' });
  make(zoomRow, 'button', {
    class: 'cr-rail-btn cr-zoom-btn', type: 'button', text: '−', title: 'Zoom out',
    onClick: () => { try { controller.zoomBy?.(1.25); } catch (error) { flash(`zoom failed: ${error.message}`); } },
  });
  make(zoomRow, 'button', {
    class: 'cr-rail-btn cr-zoom-btn', type: 'button', text: '+', title: 'Zoom in',
    onClick: () => { try { controller.zoomBy?.(0.8); } catch (error) { flash(`zoom failed: ${error.message}`); } },
  });
  const followLabel = make(leftRail, 'label', { class: 'cr-rail-field' });
  followLabel.append(make(followLabel, 'span', { text: 'Focus target' }));
  const followSelect = make(followLabel, 'select', { class: 'cr-rail-select', 'aria-label': 'Focus target' });
  followSelect.addEventListener('change', () => {
    const target = parseFocusTargetValue(followSelect.value);
    if (!target.id) return;
    try {
      if (target.kind === 'site') {
        controller.setFocusSite?.(target.id);
        flash(`focus: ${target.id}`);
      } else {
        controller.setFocusBody?.(target.id);
      }
    } catch (error) {
      flash(`focus failed: ${error.message}`);
    }
    dirty = true;
    flush();
  });
  const takeControlBtn = make(leftRail, 'button', {
    class: 'cr-rail-btn cr-rail-primary cr-take-control', type: 'button', text: 'Take Control',
    title: 'Take control of the selected body (telemetry + flight deck + camera focus)',
    onClick: () => {
      const target = parseFocusTargetValue(followSelect.value);
      const state = controller.getUiState();
      const selected = target.kind === 'body'
        ? target.id
        : (state.focusBodyId ?? state.activeBodyId);
      if (!selected) return;
      try {
        const result = controller.takeControl?.(selected);
        flash(`controlled & focused: ${result?.controlledBodyId ?? selected}`);
      } catch (error) {
        flash(`control failed: ${error.message}`);
      }
      dirty = true;
      flush();
    },
  });
  const ctrlReadout = make(leftRail, 'div', { class: 'cr-rail-sub cr-ctrl-readout', text: 'CTRL: — | CAM: —' });
  const hardwareSection = make(leftRail, 'div', { class: 'cr-rail-section' });
  hardwareSection.append(make(hardwareSection, 'div', { class: 'cr-rail-title', text: 'HARDWARE & STAGING' }));
  const hardwareBtn = (label, className, handler) => make(hardwareSection, 'button', {
    class: `cr-rail-btn ${className}`.trim(), type: 'button', text: label, onClick: handler,
  });
  const legsToggleBtn = hardwareBtn('Deploy Legs', 'cr-legs-toggle', () => {
    const state = controller.getUiState();
    if (state.crashed) { flash('⚠ vehicle crashed — click ↺ Reset'); dirty = true; flush(); return; }
    const deploy = !(state.legsDeploy > 0.5);
    try {
      controller.setLegsDeploy(deploy);
      flash(state.paused
        ? (deploy ? 'legs deploy queued — press ▶ Start' : 'legs stow queued — press ▶ Start')
        : (deploy ? 'deploying landing legs' : 'stowing landing legs'));
    } catch (error) { flash(`legs failed: ${error.message}`); }
    dirty = true;
    flush();
  });
  const finsToggleBtn = hardwareBtn('Deploy Grid Fins', 'cr-fins-toggle', () => {
    const state = controller.getUiState();
    const deploy = !state.finsDeployed;
    try { controller.setFinsDeploy(deploy); flash(deploy ? 'grid fins deployed' : 'grid fins stowed'); } catch (error) { flash(`fins failed: ${error.message}`); }
    dirty = true;
    flush();
  });
  hardwareBtn('Separate Stage', 'cr-rail-danger', () => quickStage());
  hardwareBtn('Split Fairing', 'cr-rail-warn', () => {
    try {
      const st = controller.getUiState();
      if (st.clampsEngaged) controller.releaseClamps();
      controller.splitFairing();
      if (st.paused) controller.stepOnce();
      flash(st.clampsEngaged ? 'clamps unlocked · fairing split' : 'fairing split');
    } catch (error) {
      flash(`fairing split failed: ${error.message}`);
    }
    dirty = true;
    flush();
  });

  function setRailCollapsed(side, collapsed) {
    const rail = side === 'left' ? leftRail : rightRail;
    const handle = side === 'left' ? leftHandle : rightHandle;
    rail.classList.toggle('rail-collapsed', collapsed);
    root.classList.toggle(side === 'left' ? 'cr-left-collapsed' : 'cr-right-collapsed', collapsed);
    if (side === 'left') handle.textContent = collapsed ? '›' : '‹';
    else handle.textContent = collapsed ? '‹' : '›';
    handle.title = collapsed ? `Show ${side} toolbar` : `Hide ${side} toolbar`;
  }
  function toggleRail(side) {
    const rail = side === 'left' ? leftRail : rightRail;
    setRailCollapsed(side, !rail.classList.contains('rail-collapsed'));
    dirty = true;
    flush();
  }

  /* ── right slide-out edge toolbar ────────────────────────────── */

  const rightRail = make(root, 'aside', { class: 'cr-right-rail', 'aria-label': 'Right camera and layout toolbar' });
  const rightHandle = make(root, 'button', {
    class: 'cr-rail-handle right', type: 'button', text: '‹', title: 'Toggle right toolbar',
    onClick: () => toggleRail('right'),
  });
  const rightHead = make(rightRail, 'div', { class: 'cr-rail-head' });
  rightHead.append(make(rightHead, 'b', { text: 'CAMERA & LAYOUT' }), make(rightHead, 'span', { class: 'cr-rail-sub', text: 'view' }));
  const camField = make(rightRail, 'label', { class: 'cr-rail-field' });
  camField.append(make(camField, 'span', { text: 'Camera Mode' }));
  const railCamSelect = make(camField, 'select', { class: 'cr-rail-select', 'aria-label': 'Camera mode' });
  for (const mode of CAMERA_MODES) railCamSelect.append(make(railCamSelect, 'option', { value: mode, text: mode }));
  railCamSelect.addEventListener('change', () => {
    try { controller.setCameraMode(railCamSelect.value); } catch (error) { flash(`camera failed: ${error.message}`); }
    dirty = true;
    flush();
  });
  const presetField = make(rightRail, 'label', { class: 'cr-rail-field' });
  presetField.append(make(presetField, 'span', { text: 'Workspace Preset' }));
  const presetSelect = make(presetField, 'select', { class: 'cr-rail-select', 'aria-label': 'Workspace preset' });
  for (const preset of WORKSPACE_PRESETS) presetSelect.append(make(presetSelect, 'option', { value: preset, text: preset }));
  presetSelect.addEventListener('change', () => {
    try {
      layoutManager.applyPreset(presetSelect.value);
      const overlays = PRESET_CONFIG[presetSelect.value]?.overlays;
      if (overlays) controller.setOverlays(overlays);
      flash(`workspace preset: ${presetSelect.value}`);
    } catch (error) {
      flash(`preset failed: ${error.message}`);
    }
    dirty = true;
    flush();
  });
  const layoutRow = make(rightRail, 'div', { class: 'cr-rail-row' });
  make(layoutRow, 'button', {
    class: 'cr-rail-btn', type: 'button', text: 'Export', title: 'Copy layout JSON',
    onClick: () => {
      const json = layoutManager.exportJson();
      if (globalThis.navigator?.clipboard) void globalThis.navigator.clipboard.writeText(json);
      flash('layout copied to clipboard');
    },
  });
  make(layoutRow, 'button', {
    class: 'cr-rail-btn', type: 'button', text: 'Import', title: 'Paste layout JSON',
    onClick: () => {
      const promptFn = doc?.defaultView?.prompt ?? globalThis.prompt;
      const json = typeof promptFn === 'function' ? promptFn.call(doc?.defaultView ?? globalThis, 'Paste layout JSON') : null;
      if (!json) return;
      try {
        layoutManager.importJson(json);
        flash('layout imported');
      } catch (error) {
        flash(`import failed: ${error.message}`);
      }
    },
  });
  make(layoutRow, 'button', {
    class: 'cr-rail-btn cr-rail-danger', type: 'button', text: 'Reset Layout', title: 'Restore default layout',
    onClick: () => { layoutManager.reset(); flash('layout reset'); },
  });
  const railStatus = make(rightRail, 'div', { class: 'cr-rail-status' });
  railStatus.append(make(railStatus, 'div', { class: 'cr-rail-title', text: 'MISSION STATUS' }));
  const railStatusValues = {};
  for (const [key, label] of [['ctrlBody', 'Ctrl Body'], ['camTarget', 'Cam Target'], ['clamps', 'Clamps'], ['bodies', 'Bodies']]) {
    const line = make(railStatus, 'div', { class: 'cr-rail-status-row' });
    line.append(make(line, 'span', { text: label }), make(line, 'b', { text: '–' }));
    railStatusValues[key] = line.children[1];
  }
  const proLink = make(rightRail, 'a', { class: 'cr-rail-btn cr-rail-pro', href: 'sim-minimal.html', text: '🎬 Guided Pro' });

  /* ── bottom-center HEAVY 3D SPACECRAFT FLIGHT DECK ───────────── */

  const pilot = make(root, 'section', { class: 'cr-pilot-cluster', role: 'toolbar', 'aria-label': 'Heavy 3D spacecraft flight deck' });
  const pilotToggle = make(pilot, 'button', {
    class: 'cr-pilot-toggle', type: 'button', text: '▼ FLIGHT DECK', title: 'Collapse or expand flight deck',
    onClick: () => {
      const collapsed = pilot.classList.toggle('pilot-collapsed');
      pilotToggle.textContent = collapsed ? '▲ FLIGHT DECK' : '▼ FLIGHT DECK';
    },
  });
  const pilotBody = make(pilot, 'div', { class: 'cr-pilot-body' });

  const deckHeader = (station, title) => {
    const head = make(station, 'div', { class: 'cr-deck-head' });
    head.append(make(head, 'span', { class: 'cr-deck-title', text: title }));
    return head;
  };

  /* Station 1 — 2-axis TVC gimbal joystick */
  let tvcPitchDeg = 0;
  let tvcYawDeg = 0;
  let tvcAutoReturn = true;
  let joyPointerActive = false;
  const tvcStation = make(pilotBody, 'div', { class: 'cr-deck-station tvc' });
  const tvcHead = deckHeader(tvcStation, 'TVC GIMBAL');
  const tvcModeBtn = make(tvcHead, 'button', {
    class: 'cr-deck-pill cr-tvc-mode', type: 'button', text: 'AUTO', title: 'Toggle auto-return (AUTO / FIXED)',
    onClick: () => {
      tvcAutoReturn = !tvcAutoReturn;
      tvcModeBtn.textContent = tvcAutoReturn ? 'AUTO' : 'FIXED';
      if (tvcAutoReturn) { tvcPitchDeg = 0; tvcYawDeg = 0; applyGimbal(); }
      updateJoyUi();
      dirty = true;
      flush();
    },
  });
  const tvcBody = make(tvcStation, 'div', { class: 'cr-deck-body cr-tvc-body' });
  const joyPad = make(tvcBody, 'div', { class: 'cr-joy-pad', role: 'application', 'aria-label': 'TVC gimbal joystick' });
  const joyRing = make(joyPad, 'span', { class: 'cr-joy-rings', 'aria-hidden': 'true' });
  const joyCross = make(joyPad, 'span', { class: 'cr-joy-cross', 'aria-hidden': 'true' });
  const joyKnob = make(joyPad, 'span', { class: 'cr-joy-knob', 'aria-hidden': 'true' });
  const tvcSide = make(tvcBody, 'div', { class: 'cr-deck-col' });
  const joyReadout = make(tvcSide, 'b', { class: 'cr-deck-readout cr-joy-readout', text: 'P +0.0° · Y +0.0°' });
  make(tvcSide, 'span', { class: 'cr-deck-note', text: '±10° · pitch / yaw' });
  const tvcZeroBtn = make(tvcSide, 'button', {
    class: 'cr-deck-btn', type: 'button', text: '0 CENTER', title: 'Center gimbal at 0°/0°',
    onClick: () => { tvcPitchDeg = 0; tvcYawDeg = 0; applyGimbal(); updateJoyUi(); dirty = true; flush(); },
  });
  const joyToAngles = () => {
    const limit = 10;
    joyKnob.style.transform = `translate(${(tvcYawDeg / limit) * 30}px, ${(-tvcPitchDeg / limit) * 30}px)`;
    joyReadout.textContent = `P ${signed(tvcPitchDeg)}° · Y ${signed(tvcYawDeg)}°`;
  };
  joyToAngles();
  function updateJoyUi() { joyToAngles(); }
  function applyGimbal() {
    try {
      controller.setGimbal(tvcPitchDeg * DEG, tvcYawDeg * DEG);
    } catch (error) {
      flash(`gimbal failed: ${error.message}`);
    }
  }
  const joyFromEvent = (event) => {
    const rect = nodeRect(joyPad, 96, 96);
    const point = eventPoint(event);
    const nx = clampNum((point.x - (rect.left + rect.width / 2)) / (rect.width / 2 || 1), -1, 1);
    const ny = clampNum(-(point.y - (rect.top + rect.height / 2)) / (rect.height / 2 || 1), -1, 1);
    const length = Math.hypot(nx, ny);
    const k = length > 1 ? 1 / length : 1;
    tvcPitchDeg = clampNum(ny * k * 10, -10, 10);
    tvcYawDeg = clampNum(nx * k * 10, -10, 10);
    updateJoyUi();
    applyGimbal();
  };
  joyPad.addEventListener('pointerdown', (event) => {
    event?.preventDefault?.();
    joyPointerActive = true;
    joyPad.setPointerCapture?.(event?.pointerId);
    joyFromEvent(event);
  });
  joyPad.addEventListener('pointermove', (event) => {
    if (!joyPointerActive) return;
    event?.preventDefault?.();
    joyFromEvent(event);
  });
  const releaseJoy = (event) => {
    if (!joyPointerActive) return;
    joyPointerActive = false;
    if (tvcAutoReturn) {
      tvcPitchDeg = 0;
      tvcYawDeg = 0;
      applyGimbal();
      updateJoyUi();
    } else {
      joyFromEvent(event);
    }
    dirty = true;
    flush();
  };
  joyPad.addEventListener('pointerup', releaseJoy);
  joyPad.addEventListener('pointercancel', releaseJoy);

  /* Station 2 — vertical main throttle lever & launch switches */
  let throttlePct = 0;
  let throttlePointerActive = false;
  let lastControlledId = null;
  const propStation = make(pilotBody, 'div', { class: 'cr-deck-station propulsion' });
  const propHead = deckHeader(propStation, 'PROPULSION');
  const propStageBadge = make(propHead, 'span', {
    class: 'cr-deck-pill active cr-prop-stage', text: 'S1 · 9 ENG', title: 'Controlled body active primary stage',
  });
  const propBody = make(propStation, 'div', { class: 'cr-deck-body cr-prop-body' });
  const throttleCol = make(propBody, 'div', { class: 'cr-vthr-col' });
  const vthrTrack = make(throttleCol, 'div', { class: 'cr-vthr-track', role: 'slider', 'aria-label': 'Main throttle lever', 'aria-valuemin': '0', 'aria-valuemax': '100' });
  const vthrTicks = make(vthrTrack, 'span', { class: 'cr-vthr-ticks', 'aria-hidden': 'true' });
  const vthrFill = make(vthrTrack, 'span', { class: 'cr-vthr-fill', 'aria-hidden': 'true' });
  const vthrThumb = make(vthrTrack, 'span', { class: 'cr-vthr-thumb', 'aria-hidden': 'true' });
  const vthrReadout = make(throttleCol, 'b', { class: 'cr-deck-readout cr-vthr-readout', text: '0%' });
  const propSide = make(propBody, 'div', { class: 'cr-deck-col' });
  const vthrBtns = make(propSide, 'div', { class: 'cr-deck-row' });
  const vthrMaxBtn = make(vthrBtns, 'button', {
    class: 'cr-deck-btn cr-vthr-max', type: 'button', text: 'MAX', title: 'Throttle 100%',
    onClick: () => setThrottlePct(100, true),
  });
  const vthrZeroBtn = make(vthrBtns, 'button', {
    class: 'cr-deck-btn cr-vthr-zero', type: 'button', text: '0%', title: 'Throttle 0%',
    onClick: () => setThrottlePct(0, true),
  });
  const fireRow = make(propSide, 'div', { class: 'cr-deck-row cr-fire-row' });
  const igniteBtn = make(fireRow, 'button', {
    class: 'cr-deck-btn cr-deck-ignite cr-ignite-btn', type: 'button', text: '🔥 IGNITE', title: 'Ignite controlled primary engines',
    onClick: () => igniteDeck(),
  });
  const cutBtn = make(fireRow, 'button', {
    class: 'cr-deck-btn cr-deck-cut cr-cut-btn', type: 'button', text: '⏹ CUT', title: 'Cut controlled primary engines',
    onClick: () => cutDeck(),
  });
  const clampBtn = make(propSide, 'button', {
    class: 'cr-deck-btn cr-deck-clamp cr-clamp-btn', type: 'button', text: '🔓 CLAMPS · LOCKED', title: 'Release launch clamps',
    onClick: () => {
      const state = controller.getUiState();
      if (state.crashed) { flash('⚠ vehicle crashed — click ↺ Reset'); dirty = true; flush(); return; }
      if (!state.clampsEngaged) { flash('clamps already free'); dirty = true; flush(); return; }
      try {
        controller.releaseClamps();
        flash(state.paused ? 'clamp release queued — press ▶ Start' : 'clamps released');
      } catch (error) { flash(`clamps failed: ${error.message}`); }
      dirty = true;
      flush();
    },
  });
  void vthrTicks; void vthrMaxBtn; void vthrZeroBtn;
  function setThrottlePct(pct, send) {
    throttlePct = clampNum(Math.round(Number.isFinite(pct) ? pct : 0), 0, 100);
    vthrFill.style.height = `${throttlePct}%`;
    vthrThumb.style.bottom = `calc(${throttlePct}% - 6px)`;
    vthrReadout.textContent = `${throttlePct}%`;
    vthrTrack.setAttribute('aria-valuenow', String(throttlePct));
    if (send) {
      try { controller.setThrottle(throttlePct / 100); } catch (error) { flash(`throttle failed: ${error.message}`); }
    }
  }
  const throttleFromEvent = (event) => {
    const rect = nodeRect(vthrTrack, 34, 104);
    const point = eventPoint(event);
    const frac = clampNum(1 - (point.y - rect.top) / (rect.height || 104), 0, 1);
    setThrottlePct(Math.round(frac * 100), true);
  };
  vthrTrack.addEventListener('pointerdown', (event) => {
    event?.preventDefault?.();
    throttlePointerActive = true;
    vthrTrack.setPointerCapture?.(event?.pointerId);
    throttleFromEvent(event);
  });
  vthrTrack.addEventListener('pointermove', (event) => {
    if (!throttlePointerActive) return;
    event?.preventDefault?.();
    throttleFromEvent(event);
  });
  const releaseThrottle = () => { throttlePointerActive = false; };
  vthrTrack.addEventListener('pointerup', releaseThrottle);
  vthrTrack.addEventListener('pointercancel', releaseThrottle);
  setThrottlePct(0, false);

  function igniteDeck() {
    const state = controller.getUiState();
    if (state.crashed) {
      flash('⚠ vehicle crashed — click ↺ Reset to fly again');
      dirty = true;
      flush();
      return;
    }
    try {
      if (throttlePct <= 0) setThrottlePct(100, false);
      const targetThrottle = clampNum(throttlePct / 100, 0.01, 1);
      controller.ignite({ throttle: targetThrottle });
      flash(state.paused ? 'ignite queued — press ▶ Start to run' : `igniting engines (${Math.round(targetThrottle * 100)}%)`);
    } catch (error) {
      flash(`ignite failed: ${error.message}`);
    }
    dirty = true;
    flush();
  }

  function cutDeck() {
    try {
      controller.shutdown();
      flash('engines cut');
    } catch (error) {
      flash(`cutoff failed: ${error.message}`);
    }
    dirty = true;
    flush();
  }

  /* Station 3 — dual-pair grid fin controllers + AUTO-STABLE / FIXED */
  let finAutoStable = true;
  let finRollDeg = 0;
  const finsStation = make(pilotBody, 'div', { class: 'cr-deck-station fins' });
  const finsHead = deckHeader(finsStation, 'GRID FINS');
  const finsModeBtn = make(finsHead, 'button', {
    class: 'cr-deck-pill cr-fins-mode', type: 'button', text: 'AUTO-STABLE', title: 'Toggle fin auto-stable / fixed',
    onClick: () => {
      finAutoStable = !finAutoStable;
      finsModeBtn.textContent = finAutoStable ? 'AUTO-STABLE' : 'FIXED';
      if (finAutoStable) snapFins();
      dirty = true;
      flush();
    },
  });
  const finsBody = make(finsStation, 'div', { class: 'cr-deck-body cr-fins-body' });
  const finPairA = make(finsBody, 'label', { class: 'cr-fin-row' });
  const finALabel = make(finPairA, 'span', { class: 'cr-fin-name', text: 'Pair A Pitch' });
  const finAReadout = make(finPairA, 'b', { class: 'cr-deck-readout cr-fin-readout', text: 'P +0.0°' });
  const finPitchSlider = make(finPairA, 'input', {
    class: 'cr-fin-slider cr-fin-pitch', type: 'range', min: '-20', max: '20', step: '0.5', value: '0',
    'aria-label': 'Grid fin pair A pitch',
  });
  const finPairB = make(finsBody, 'label', { class: 'cr-fin-row' });
  const finBLabel = make(finPairB, 'span', { class: 'cr-fin-name', text: 'Pair B Yaw' });
  const finBReadout = make(finPairB, 'b', { class: 'cr-deck-readout cr-fin-readout', text: 'Y +0.0°' });
  const finYawSlider = make(finPairB, 'input', {
    class: 'cr-fin-slider cr-fin-yaw', type: 'range', min: '-20', max: '20', step: '0.5', value: '0',
    'aria-label': 'Grid fin pair B yaw',
  });
  void finALabel; void finBLabel;
  const finRollRow = make(finsBody, 'div', { class: 'cr-fin-roll-row' });
  finRollRow.append(make(finRollRow, 'span', { class: 'cr-fin-name', text: 'Roll trim' }));
  const finRollMinus = make(finRollRow, 'button', {
    class: 'cr-deck-btn cr-fin-roll-minus', type: 'button', text: '⟲ −', title: 'Roll trim negative',
    onClick: () => { finRollDeg = clampNum(finRollDeg - 3, -20, 20); applyFins(); },
  });
  const finRollZero = make(finRollRow, 'button', {
    class: 'cr-deck-btn cr-fin-roll-zero', type: 'button', text: '0', title: 'Zero all fin deflections',
    onClick: () => { snapFins(); },
  });
  const finRollPlus = make(finRollRow, 'button', {
    class: 'cr-deck-btn cr-fin-roll-plus', type: 'button', text: '⟳ +', title: 'Roll trim positive',
    onClick: () => { finRollDeg = clampNum(finRollDeg + 3, -20, 20); applyFins(); },
  });
  const finRollReadout = make(finRollRow, 'b', { class: 'cr-deck-readout cr-fin-roll-readout', text: 'R +0.0°' });
  void finRollMinus; void finRollZero; void finRollPlus;
  function finPitch() { return Number(finPitchSlider.value) || 0; }
  function finYaw() { return Number(finYawSlider.value) || 0; }
  function updateFinUi() {
    finAReadout.textContent = `P ${signed(finPitch())}°`;
    finBReadout.textContent = `Y ${signed(finYaw())}°`;
    finRollReadout.textContent = `R ${signed(finRollDeg)}°`;
  }
  function applyFins() {
    updateFinUi();
    try {
      controller.setFinCollective({
        rollRad: finRollDeg * DEG,
        pitchRad: finPitch() * DEG,
        yawRad: finYaw() * DEG,
      });
    } catch (error) {
      flash(`fins failed: ${error.message}`);
    }
  }
  function snapFins() {
    finPitchSlider.value = '0';
    finYawSlider.value = '0';
    finRollDeg = 0;
    applyFins();
    dirty = true;
    flush();
  }
  for (const slider of [finPitchSlider, finYawSlider]) {
    slider.addEventListener('input', () => {
      try { controller.setFinsDeploy?.(true); } catch { /* deploy hint only */ }
      applyFins();
    });
    slider.addEventListener('change', () => {
      if (finAutoStable) { slider.value = '0'; applyFins(); dirty = true; flush(); }
    });
    slider.addEventListener('pointerup', () => {
      if (finAutoStable) { slider.value = '0'; applyFins(); dirty = true; flush(); }
    });
    slider.addEventListener('pointercancel', () => {
      if (finAutoStable) { slider.value = '0'; applyFins(); dirty = true; flush(); }
    });
  }
  updateFinUi();

  /* Station 4 — hold-to-fire 3-axis RCS thruster pad */
  const rcsDutyMap = rcsDuties(RCS_LAYOUT_ID);
  const rcsStation = make(pilotBody, 'div', { class: 'cr-deck-station rcs' });
  const rcsHead = deckHeader(rcsStation, 'RCS ACS');
  const rcsStopBtn = make(rcsHead, 'button', {
    class: 'cr-deck-pill cr-rcs-stop', type: 'button', text: 'STOP', title: 'Stop all RCS thrusters',
    onClick: () => fireRcsSafe({}),
  });
  void rcsStopBtn;
  const rcsPad = make(rcsStation, 'div', { class: 'cr-rcs-pad', role: 'group', 'aria-label': 'Hold-to-fire RCS pad' });
  const rcsCells = [
    { label: '⟲ R−', duty: rcsDutyMap.rollNegative },
    { label: '▲ P+', duty: rcsDutyMap.pitchPositive },
    { label: '⟳ R+', duty: rcsDutyMap.rollPositive },
    { label: '◀ Y−', duty: rcsDutyMap.yawNegative },
    { label: '●', stop: true },
    { label: '▶ Y+', duty: rcsDutyMap.yawPositive },
    { label: '', spacer: true },
    { label: '▼ P−', duty: rcsDutyMap.pitchNegative },
    { label: '', spacer: true },
  ];
  function fireRcsSafe(duties) {
    try { controller.fireRcs(duties); } catch (error) { flash(`rcs failed: ${error.message}`); }
  }
  for (const cell of rcsCells) {
    if (cell.spacer) {
      make(rcsPad, 'span', { class: 'cr-rcs-cell cr-rcs-spacer', 'aria-hidden': 'true' });
      continue;
    }
    const btn = make(rcsPad, 'button', {
      class: `cr-rcs-cell cr-rcs-btn${cell.stop ? ' cr-rcs-center' : ''}`, type: 'button', text: cell.label,
      title: cell.stop ? 'Stop RCS' : `Hold to fire RCS ${cell.label}`,
    });
    if (cell.stop) {
      btn.addEventListener('click', () => fireRcsSafe({}));
      continue;
    }
    let pointerHeld = false;
    let suppressClick = false;
    btn.addEventListener('pointerdown', (event) => {
      event?.preventDefault?.();
      pointerHeld = true;
      suppressClick = true;
      btn.classList.add('active');
      fireRcsSafe(cell.duty);
    });
    const release = () => {
      if (!pointerHeld) return;
      pointerHeld = false;
      btn.classList.remove('active');
      fireRcsSafe({});
      setTimeout(() => { suppressClick = false; }, 0)?.unref?.();
    };
    btn.addEventListener('pointerup', release);
    btn.addEventListener('pointercancel', release);
    btn.addEventListener('pointerleave', release);
    btn.addEventListener('click', () => {
      if (suppressClick) return;
      fireRcsSafe(cell.duty);
      fireRcsSafe({});
    });
  }

  /* ── centered fast-forward modal ─────────────────────────────── */

  const ffModal = make(root, 'div', { class: 'cr-ff-modal hidden', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Fast forward' });
  const ffCard = make(ffModal, 'div', { class: 'cr-ff-card' });
  const ffHead = make(ffCard, 'div', { class: 'cr-ff-head' });
  ffHead.append(make(ffHead, 'b', { text: '⏩ FAST FORWARD' }));
  make(ffHead, 'button', {
    class: 'cr-mini-close cr-ff-x', type: 'button', text: '✕', title: 'Close fast forward',
    onClick: () => closeFfModal(),
  });

  const ffInputState = make(ffCard, 'div', { class: 'cr-ff-state cr-ff-input' });
  const ffSecondsField = make(ffInputState, 'label', { class: 'cr-ff-seconds-field' });
  ffSecondsField.append(make(ffSecondsField, 'span', { text: 'Forward by' }));
  const ffSecondsInput = make(ffSecondsField, 'input', {
    class: 'cr-ff-seconds', type: 'number', min: '1', max: '86400', step: '10', value: '60',
    'aria-label': 'Fast-forward seconds',
  });
  ffSecondsField.append(make(ffSecondsField, 'span', { class: 'cr-ff-seconds-unit', text: 'seconds' }));
  const ffPresetRow = make(ffInputState, 'div', { class: 'cr-ff-presets' });
  for (const preset of FF_PRESETS) {
    make(ffPresetRow, 'button', {
      class: 'cr-chip-btn', type: 'button', text: preset.label,
      onClick: () => { ffSecondsInput.value = String(preset.seconds); },
    });
  }
  const ffAutoLabel = make(ffInputState, 'label', { class: 'cr-ff-auto' });
  const ffAutoInput = make(ffAutoLabel, 'input', { type: 'checkbox', checked: true });
  ffAutoLabel.append(make(ffAutoLabel, 'span', { text: 'Auto Planet View' }));
  const ffInputActions = make(ffInputState, 'div', { class: 'cr-ff-actions' });
  make(ffInputActions, 'button', {
    class: 'cr-rail-btn', type: 'button', text: 'Cancel', onClick: () => closeFfModal(),
  });
  make(ffInputActions, 'button', {
    class: 'cr-rail-btn cr-ff-go', type: 'button', text: 'Forward →', title: 'Start fast-forward',
    onClick: () => { startFf(Number(ffSecondsInput.value)); },
  });

  const ffRunningState = make(ffCard, 'div', { class: 'cr-ff-state cr-ff-running hidden' });
  const ffClock = make(ffRunningState, 'div', { class: 'cr-ff-clock', text: 'T+00:00.0' });
  const ffProgressLabel = make(ffRunningState, 'div', { class: 'cr-ff-progress-label', text: 'Forwarding…' });
  const ffProgressWrap = make(ffRunningState, 'div', { class: 'cr-ff-progress' });
  const ffFill = make(ffProgressWrap, 'div', { class: 'cr-ff-fill' });
  const ffContinueBtn = make(ffRunningState, 'button', {
    class: 'cr-rail-btn cr-ff-continue', type: 'button', text: '⏸ Continue from here', title: 'Stop fast-forward at the current state',
    onClick: () => {
      try { controller.cancelFastForward(); flash('continue from here requested'); } catch (error) { flash(`cancel failed: ${error.message}`); }
    },
  });
  void ffContinueBtn;

  const ffCompleteState = make(ffCard, 'div', { class: 'cr-ff-state cr-ff-complete hidden' });
  ffCompleteState.append(make(ffCompleteState, 'div', { class: 'cr-ff-complete-title', text: '✓ Forwarding complete' }));
  const ffCompleteDetail = make(ffCompleteState, 'div', { class: 'cr-ff-complete-detail', text: '' });
  const ffCompleteActions = make(ffCompleteState, 'div', { class: 'cr-ff-actions' });
  make(ffCompleteActions, 'button', {
    class: 'cr-rail-btn', type: 'button', text: 'Close', onClick: () => closeFfModal(),
  });
  make(ffCompleteActions, 'button', {
    class: 'cr-rail-btn cr-ff-again', type: 'button', text: 'Forward Again →',
    onClick: () => { showFfState('input'); },
  });

  let ffPhase = 'input';
  let ffProgressInfo = null;
  let ffLastSeconds = 60;

  function showFfState(phase) {
    ffPhase = phase;
    ffInputState.classList.toggle('hidden', phase !== 'input');
    ffRunningState.classList.toggle('hidden', phase !== 'running');
    ffCompleteState.classList.toggle('hidden', phase !== 'complete');
  }
  function openFfModal() {
    const ui = controller.getUiState();
    if (ui.fastForwarding) showFfState('running');
    else showFfState('input');
    ffModal.classList.remove('hidden');
    ffProgressInfo = ui.fastForwardProgress ?? null;
    updateFfRunningUi(ui);
  }
  function closeFfModal() {
    if (controller.getUiState().fastForwarding) {
      flash('fast-forward still running — use Continue from here');
      return;
    }
    ffModal.classList.add('hidden');
  }
  function updateFfRunningUi(info = {}) {
    const elapsed = Number(info?.elapsedS ?? ffProgressInfo?.elapsedS ?? 0);
    const target = Number(info?.targetS ?? ffProgressInfo?.targetS ?? ffLastSeconds);
    const fraction = Number(info?.fraction ?? ffProgressInfo?.fraction ?? 0);
    ffProgressLabel.textContent = `Forwarding… ${elapsed.toFixed(1)}s / ${(Number.isFinite(target) ? target : ffLastSeconds).toFixed(1)}s`;
    const pct = Math.max(0, Math.min(100, Math.round(fraction * 100)));
    ffFill.style.width = `${pct}%`;
    try { ffClock.textContent = missionClock(controller.getUiState().timeS); } catch { /* keep last clock */ }
  }
  function startFf(rawSeconds) {
    const seconds = readFfSeconds(rawSeconds);
    if (!Number.isFinite(seconds)) return;
    ffLastSeconds = seconds;
    ffSecondsInput.value = String(seconds);
    const before = controller.getUiState();
    if (before.fastForwarding) {
      flash('fast-forward already running');
      showFfState('running');
      return;
    }
    ffProgressInfo = { elapsedS: 0, targetS: seconds, fraction: 0 };
    showFfState('running');
    ffProgressLabel.textContent = `Forwarding… 0.0s / ${seconds.toFixed(1)}s`;
    ffFill.style.width = '0%';
    void controller.runFastForward({
      seconds,
      autoPlanetView: Boolean(ffAutoInput.checked),
      onProgress: (info) => {
        ffProgressInfo = info;
        updateFfRunningUi(info);
      },
    }).then((result) => {
      if (!result || result.stoppedBy === 'busy') {
        flash('fast-forward already running');
        showFfState('input');
        return;
      }
      const ticks = Number.isFinite(result.ticksRun) ? result.ticksRun : 0;
      ffCompleteDetail.textContent = `+${seconds}s · ${ticks} ticks (${result.stoppedBy ?? 'complete'})`;
      showFfState('complete');
      dirty = true;
      flush();
    }).catch((error) => {
      flash(`fast-forward failed: ${error.message}`);
      showFfState('input');
    });
    dirty = true;
    flush();
  }

  /* ── panel rendering & layout ───────────────────────────────── */

  const refreshers = new Map();
  function panelSpec(id) {
    return registry.get(id);
  }
  function renderPanel(id) {
    const spec = panelSpec(id);
    if (!spec) return null;
    const panel = make(null, 'article', { class: 'cr-panel', dataset: { panel: id } });
    const head = make(panel, 'header', { class: 'cr-panel-head' });
    head.append(make(panel, 'span', { class: 'cr-icon', text: spec.icon || '▦' }), make(panel, 'b', { text: spec.title }));
    const tools = make(head, 'div', { class: 'cr-panel-tools' });
    const state = layoutManager.get(id);
    tools.append(
      make(tools, 'button', {
        type: 'button', title: 'Collapse', text: state?.collapsed ? '▢' : '—',
        onClick: () => layoutManager.toggleCollapsed(id),
      }),
      make(tools, 'button', {
        type: 'button', title: state?.dock === 'float' ? 'Dock' : 'Float',
        text: state?.dock === 'float' ? '⇤' : '⇱',
        onClick: () => {
          const current = layoutManager.get(id);
          if (current?.dock === 'float') layoutManager.dock(id, spec.defaultDock === 'float' ? 'left' : spec.defaultDock);
          else layoutManager.float(id, { x: 120, y: 120, w: 360, h: 460 });
        },
      }),
      make(tools, 'button', { type: 'button', title: 'Hide', text: '×', onClick: () => layoutManager.setVisible(id, false) }),
    );
    head.append(tools);
    const body = make(panel, 'div', { class: 'cr-panel-body' });
    const refresh = spec.render(body, ctx);
    if (typeof refresh === 'function') refreshers.set(id, refresh);
    else refreshers.delete(id);
    if (state?.collapsed) panel.classList.add('collapsed');
    panel.append(head, body);
    return panel;
  }

  function orderedRows(state) {
    return [...state.panels].sort((a, b) => (
      a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    ));
  }

  function renderLayout() {
    dockLeft.replaceChildren();
    dockRight.replaceChildren();
    dockBottom.replaceChildren();
    floatLayer.replaceChildren();
    sheetBody.replaceChildren();
    refreshers.clear();

    const state = layoutManager.snapshot();
    const rows = orderedRows(state);
    if (state.mode === 'phone') {
      const activeId = state.activeSheet;
      for (const row of rows) {
        // Always render the active sheet panel even when its layout row is hidden so tapping a
        // panel button on a phone never opens an empty sheet.
        if (!row.visible && row.id !== activeId) continue;
        const panel = renderPanel(row.id);
        if (panel) {
          panel.classList.add('sheet-panel');
          sheetBody.append(panel);
        }
      }
      if (activeId && !panelSpec(activeId)) {
        sheetBody.append(make(sheetBody, 'div', { class: 'ui-muted', text: `unknown panel: ${activeId}` }));
      }
      dockToggleLeft.style.display = 'none';
      dockToggleRight.style.display = 'none';
      renderTabbar(state);
      return;
    }

    for (const row of rows) {
      if (!row.visible) continue;
      const spec = panelSpec(row.id);
      if (!spec) continue;
      const panel = renderPanel(row.id);
      if (!panel) continue;
      if (row.dock === 'float') {
        panel.style.left = `${row.float.x}px`;
        panel.style.top = `${row.float.y}px`;
        panel.style.width = `${row.float.w}px`;
        panel.style.height = `${row.float.h}px`;
        floatLayer.append(panel);
      } else if (row.dock === 'right') dockRight.append(panel);
      else if (row.dock === 'bottom') dockBottom.append(panel);
      else dockLeft.append(panel);
    }
    dockToggleLeft.style.display = dockLeft.children.length > 0 ? '' : 'none';
    dockToggleRight.style.display = dockRight.children.length > 0 ? '' : 'none';
    renderTabbar(state);
  }

  function renderTabbar(state) {
    tabbar.replaceChildren();
    const active = state.mode === 'phone' ? state.activeSheet : null;
    if (active) {
      const spec = panelSpec(active);
      sheetTitle.textContent = spec?.title ?? active;
      sheet.classList.remove('hidden');
      sheetBody.querySelectorAll('.cr-panel').forEach((node) => {
        if (node.dataset.panel !== active) node.remove();
      });
    } else {
      sheetTitle.textContent = '';
      sheet.classList.add('hidden');
    }
  }

  /* ── cockpit actions (all through controller.*) ─────────────── */

  function toggleHudClean() {
    hudClean = !hudClean;
    root.classList.toggle('cr-hud-clean', hudClean);
    hudChip.classList.toggle('active', hudClean);
    dirty = true;
    flush();
  }

  function toggleDock(side) {
    const dock = side === 'left' ? dockLeft : dockRight;
    const toggle = side === 'left' ? dockToggleLeft : dockToggleRight;
    const collapsed = dock.classList.toggle('dock-collapsed');
    root.classList.toggle(side === 'left' ? 'cr-dock-left-collapsed' : 'cr-dock-right-collapsed', collapsed);
    toggle.textContent = side === 'left' ? (collapsed ? '▶' : '◀') : (collapsed ? '◀' : '▶');
    dirty = true;
    flush();
  }

  function setViewModeSafe(mode) {
    try {
      controller.setViewMode(mode);
      const engine = controller.renderEngine;
      if (engine && typeof engine.sync === 'function') engine.sync(controller.sim, controller.session);
    } catch (error) {
      flash(`view switch failed: ${error.message}`);
    }
    dirty = true;
    flush();
  }

  function cycleTimeScale() {
    const current = controller.getUiState().timeScale;
    const index = SCALE_CYCLE.indexOf(current);
    const next = SCALE_CYCLE[(index + 1) % SCALE_CYCLE.length];
    try { controller.setTimeScale(next); } catch (error) { flash(`time scale failed: ${error.message}`); }
    dirty = true;
    flush();
  }

  function readFfSeconds(raw) {
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) return 60;
    return Math.min(86400, Math.max(1, value));
  }

  function quickStage() {
    try {
      const st = controller.getUiState();
      const stageId = st.controlledPrimaryStage || 's1';
      if (st.clampsEngaged) controller.releaseClamps();
      controller.separateStage(stageId);
      if (st.paused) controller.stepOnce();
      flash(`stage ${stageId} separated`);
    } catch (error) {
      flash(`stage separation failed: ${error.message}`);
    }
    dirty = true;
    flush();
  }

  function togglePanel(id) {
    if (layoutManager.mode === 'phone') {
      const activeSheet = layoutManager.activeSheet;
      layoutManager.setActiveSheet(activeSheet === id ? null : id);
    } else {
      const state = layoutManager.get(id);
      if (state) layoutManager.setVisible(id, !state.visible);
    }
    dirty = true;
    flush();
  }

  function syncPadTimeUi() {
    let hour = null;
    try { hour = controller.getLocalSolarHour?.(); } catch { hour = null; }
    if (Number.isFinite(hour)) {
      timeSlider.value = String(hour);
      timebarReadout.textContent = padHourText(hour);
      padTimeBtn.textContent = `☀ ${padHourText(hour)}`;
      for (const item of timePresetButtons) item.btn.classList.toggle('active', Math.abs(item.hour - hour) < 0.01);
    } else {
      timebarReadout.textContent = '--:--';
      padTimeBtn.textContent = '☀ --:--';
      for (const item of timePresetButtons) item.btn.classList.remove('active');
    }
  }

  let focusSig = '';
  function syncFocusOptions(state) {
    let summary = [];
    try { summary = controller.getBodiesSummary?.() ?? []; } catch { summary = []; }
    const ids = summary.length > 0 ? summary.map((card) => card.id) : (state.bodyIds ?? []);
    const siteTargets = state.siteTargets ?? [];
    const sig = `${ids.join('|')}::${siteTargets.map((site) => `${site.type}:${site.id}`).join('|')}`;
    if (sig === focusSig) return;
    focusSig = sig;
    followSelect.replaceChildren();
    for (const option of focusTargetOptions(ids, siteTargets)) {
      followSelect.append(make(followSelect, 'option', { value: option.value, text: option.label }));
    }
    const wanted = focusTargetValue(state);
    if (wanted && followSelect.children.length > 0) followSelect.value = wanted;
  }

  function humanAckReason(reason) {
    switch (reason) {
      case 'vehicle_crashed': return 'vehicle crashed (click ↺ Reset)';
      case 'engine_failed': return 'engine failed (click ↺ Reset)';
      case 'inflight_refuel_forbidden': return 'refuel only allowed while clamped on pad';
      case 'ownership_mismatch': return 'engine belongs to another stage/body';
      case 'unknown_engine': return 'engine not found on controlled body';
      case 'source_forbidden': return 'command forbidden from this source';
      default: return String(reason || 'rejected');
    }
  }

  function phaseLabel(state, events) {
    if (state.crashed) return 'CRASHED';
    const types = new Set(events.map((event) => event.type));
    if (types.has('landed') || types.has('splashdown')) return 'LANDED';
    const onPad = !types.has('liftoff') && state.timeS <= 0.001;
    if (onPad) return 'PAD';
    if (state.paused) return 'PAUSED';
    return 'FLYING';
  }

  /* ── refresh loop ───────────────────────────────────────────── */

  function syncHudOverlays(state) {
    const engine = controller.renderEngine;
    const showCompass = !hudClean && state.viewMode !== 'planet' && Boolean(engine?.getCameraHeadingDeg);
    if (showCompass) compass.update(engine.getCameraHeadingDeg());
    compass.setVisible(showCompass);
    const ctrlId = state.controlledBodyId ?? state.activeBodyId ?? null;
    const showTarget = Boolean(ctrlId)
      && Boolean(engine?.projectBodyToScreen)
      && (state.focusSiteId !== null || (state.focusBodyId !== null && state.focusBodyId !== ctrlId));
    const projection = showTarget ? engine.projectBodyToScreen(controller.sim, ctrlId) : null;
    targetHud.update(projection, { label: ctrlId ?? '', visible: showTarget && Boolean(projection) });
  }

  let dirty = true;
  let timer = 0;
  let lastSeenRejectedCount = 0;
  function flush() {
    if (!dirty) return;
    dirty = false;
    const state = controller.getUiState();
    syncHudOverlays(state);
    if ((state.rejectedAckCount ?? 0) > lastSeenRejectedCount && state.lastRejectedAck) {
      lastSeenRejectedCount = state.rejectedAckCount;
      const ack = state.lastRejectedAck;
      flash(`⚠ ${ack.type} rejected: ${humanAckReason(ack.reason)}`);
    }
    const latest = controller.getTelemetryLatest?.() ?? {};
    let events = [];
    try { events = controller.getEvents?.() ?? []; } catch { events = []; }
    let ext = null;
    try { ext = controller.getExtendedTelemetry?.() ?? null; } catch { ext = null; }
    let basal = null;
    try { basal = controller.getEngineBasalSnapshot?.() ?? null; } catch { basal = null; }
    void latest;

    clockEl.textContent = missionClock(state.timeS);
    const phase = phaseLabel(state, events);
    statusLabel.textContent = phase;
    statusDot.classList.toggle('running', phase === 'FLYING');
    statusDot.classList.toggle('paused', phase === 'PAUSED' || phase === 'PAD');
    statusDot.classList.toggle('landed', phase === 'LANDED');
    statusDot.classList.toggle('crashed', phase === 'CRASHED');
    statusLabel.classList.toggle('crashed', phase === 'CRASHED');
    statusWrap.title = state.crashed
      ? `Vehicle crashed (${state.crashReason ?? 'impact'}) — click ↺ Reset`
      : '';
    cheatBadge.style.display = state.cheated ? 'inline-flex' : 'none';

    resSelect.value = controller.renderEngine?.quality?.preset ?? resSelect.value ?? 'medium';

    topPlayBtn.textContent = state.paused ? '▶ Start' : '⏸ Stop';
    topPlayBtn.classList.toggle('active', !state.paused);
    scaleBtn.textContent = `⏱ ${state.timeScale}×`;

    const pv = controller.renderEngine?.planetView;
    const orbitsShown = pv ? Boolean(pv.orbitGroup?.visible) : orbitalOrbits;
    const trailsShown = pv ? Boolean(pv.trailsEnabled) : orbitalTrails;
    orbitalOrbits = orbitsShown;
    orbitalTrails = trailsShown;
    orbitsChip.classList.toggle('active', orbitsShown);
    trailsChip.classList.toggle('active', trailsShown);
    hudChip.classList.toggle('active', hudClean);
    syncPadTimeUi();

    for (const item of PANEL_TOGGLES) {
      const btn = panelToggleBtns.get(item.id);
      if (!btn) continue;
      let active = false;
      if (layoutManager.mode === 'phone') active = layoutManager.activeSheet === item.id;
      else active = Boolean(layoutManager.get(item.id)?.visible);
      btn.classList.toggle('active', active);
    }

    // Mini instruments pod: canvas 2D redraw + auto-tuck when a phone sheet is open.
    const sheetOpen = layoutManager.mode === 'phone' && layoutManager.activeSheet !== null;
    instruments.classList.toggle('cr-inst-tucked', sheetOpen);
    if (!instCollapsed) instruments.classList.remove('inst-collapsed');
    const controlledId = state.controlledBodyId ?? state.activeBodyId ?? null;
    if (controlledId !== lastControlledId) {
      lastControlledId = controlledId;
      setThrottlePct(Math.round((state.commandedThrottleAvg ?? 0) * 100), false);
    }
    if (teleTitle) teleTitle.textContent = `TELEMETRY · ${controlledId ?? '—'}`;
    if (ext) {
      try { renderAttitudeSphere(attCanvas, ext); } catch { /* instrument must never break shell */ }
    }
    if (basal) {
      try { renderEngineBasalView(basalCanvas, basal); } catch { /* instrument must never break shell */ }
    }

    localViewBtn.classList.toggle('active', state.viewMode !== 'planet');
    planetViewBtn.classList.toggle('active', state.viewMode === 'planet');
    syncFocusOptions(state);
    if (followSelect.children.length > 0) {
      const wanted = focusTargetValue(state);
      if (wanted && wanted !== followSelect.value) followSelect.value = wanted;
    }
    const focusLabel = state.focusSiteId ?? state.focusBodyId ?? '—';
    ctrlReadout.textContent = `CTRL: ${controlledId ?? '—'} | CAM: ${focusLabel}`;

    const legsDeployed = (state.legsDeploy ?? 0) > 0.5;
    legsToggleBtn.textContent = legsDeployed ? 'Stow Legs' : 'Deploy Legs';
    legsToggleBtn.classList.toggle('active', legsDeployed);
    legsToggleBtn.setAttribute('aria-pressed', legsDeployed ? 'true' : 'false');
    finsToggleBtn.textContent = state.finsDeployed ? 'Stow Grid Fins' : 'Deploy Grid Fins';
    finsToggleBtn.classList.toggle('active', Boolean(state.finsDeployed));
    finsToggleBtn.setAttribute('aria-pressed', state.finsDeployed ? 'true' : 'false');

    railCamSelect.value = CAMERA_MODES.includes(state.cameraMode) ? state.cameraMode : (railCamSelect.value || 'chase');
    railStatusValues.ctrlBody.textContent = controlledId ?? '–';
    railStatusValues.camTarget.textContent = state.focusSiteId ?? state.focusBodyId ?? '–';
    railStatusValues.clamps.textContent = state.clampsEngaged ? 'LOCKED' : 'FREE';
    railStatusValues.bodies.textContent = `${state.bodyIds?.length ?? 0} active`;
    if (layoutManager.activePreset && presetSelect.value !== layoutManager.activePreset) {
      presetSelect.value = layoutManager.activePreset;
    }

    // Flight deck live labels.
    const engineCount = state.controlledEngineCount ?? 0;
    const primaryStage = state.controlledPrimaryStage ? String(state.controlledPrimaryStage).toUpperCase() : '';
    propStageBadge.textContent = engineCount === 0
      ? 'NO ENG'
      : (primaryStage === 'S1' || primaryStage === 'S2' ? `${primaryStage} · ${engineCount} ENG` : `${engineCount} ENG`);
    const hasEngines = engineCount > 0;
    const hasFins = Boolean(ext?.hasFins);
    tvcStation.classList.toggle('station-disabled', !hasEngines);
    propStation.classList.toggle('station-disabled', !hasEngines);
    finsStation.classList.toggle('station-disabled', !hasFins);
    tvcModeBtn.textContent = tvcAutoReturn ? 'AUTO' : 'FIXED';
    tvcModeBtn.classList.toggle('active', tvcAutoReturn);
    const crashed = Boolean(state.crashed);
    const enginesActive = (state.enginesRunning ?? 0) > 0 || (state.enginesCommandedRunning ?? 0) > 0;
    igniteBtn.textContent = crashed ? '✕ CRASHED' : (enginesActive ? '🔥 LIT' : '🔥 IGNITE');
    igniteBtn.classList.toggle('active', !crashed && enginesActive);
    igniteBtn.classList.toggle('crashed', crashed);
    cutBtn.classList.toggle('active', !crashed && enginesActive);
    const clampsLocked = Boolean(state.clampsEngaged);
    clampBtn.textContent = `🔓 CLAMPS · ${clampsLocked ? 'LOCKED' : 'FREE'}`;
    clampBtn.classList.toggle('locked', clampsLocked);
    clampBtn.classList.toggle('free', !clampsLocked);
    clampBtn.setAttribute('aria-pressed', clampsLocked ? 'true' : 'false');
    finsModeBtn.textContent = finAutoStable ? 'AUTO-STABLE' : 'FIXED';
    finsModeBtn.classList.toggle('active', finAutoStable);
    updateFinUi();
    void proLink;

    // Telemetry HUD rows strictly from getExtendedTelemetry().
    const teleText = ext ? {
      altitude: km(ext.altitudeM),
      downrange: km(ext.downrangeM),
      apogee: km(ext.apogeeM),
      perigee: km(ext.perigeeM),
      velocity: speedText(ext.speedRelativeMps),
      thrust: `${fmt((ext.thrustN ?? 0) / 1000, 1)} kN`,
      gforce: `${gnum(ext.accelG, 2)} g`,
      throttle: `${Math.round((ext.throttleAvg ?? 0) * 100)}%`,
      fuel: `${Math.round((ext.propellantFraction ?? 0) * 100)}% · ${fmt((ext.propellantKg ?? 0) / 1000, 1)} t`,
      twr: `${gnum(ext.twrLive, 2)} (${gnum(ext.twrMax, 2)})`,
      inertialSpeed: speedText(ext.speedInertialMps),
      radialSpeed: `${fmt(ext.vRadialMps, 0)} m/s`,
      tangentialSpeed: `${fmt(ext.vTangentialRelativeMps, 0)} m/s`,
      eastRel: `${fmt(ext.vEastRelMps, 0)} m/s`,
      northRel: `${fmt(ext.vNorthRelMps, 0)} m/s`,
      downrangeDeg: `${gnum(ext.downrangeDeg, 2)}°`,
      orbitKind: String(ext.orbitKind ?? '–'),
      eccentricity: gnum(ext.eccentricity, 4),
      inclination: `${gnum(ext.inclinationDeg, 1)}°`,
      period: Number.isFinite(ext.periodS) && ext.periodS > 0 ? `${(ext.periodS / 60).toFixed(1)} min` : '–',
      specificEnergy: `${gnum((ext.specificEnergyJkg ?? 0) / 1e6, 3)} MJ/kg`,
      apogeeSpeed: `${fmt(ext.velAtApogeeMps, 0)} m/s`,
      nextApsis: `${ext.nextApsisLabel ?? '—'} ${fmt(ext.timeToNextApsisS, 0)}s`,
      pitch: `${gnum(ext.pitchDeg, 1)}°`,
      tilt: `${gnum(ext.tiltFromVerticalDeg, 1)}°`,
      heading: `${gnum(ext.headingDeg, 1)}°`,
      roll: `${gnum(ext.rollDeg, 1)}°`,
      omega: `${gnum(ext.omegaRelativeDegS, 2)}°/s`,
      aoa: `${gnum(ext.aoaDeg, 1)}°`,
      mach: gnum(ext.mach, 2),
      density: `${Number.isFinite(ext.densityKgM3) ? ext.densityKgM3.toExponential(2) : '–'} kg/m³`,
      gravity: `${gnum(ext.gravityMps2, 2)} m/s²`,
      dynamicQ: `${fmt((ext.dynamicPressurePa ?? 0) / 1000, 2)} kPa`,
      mass: `${fmt((ext.massKg ?? 0) / 1000, 1)} t (${fmt((ext.dryMassKg ?? 0) / 1000, 1)} t)`,
      comHeight: `${gnum(ext.comHeightM, 2)} m`,
      inertia: `${Number.isFinite(ext.inertiaKgM2) && ext.inertiaKgM2 > 0 ? ext.inertiaKgM2.toExponential(2) : '–'} kg·m²`,
      deltaV: `${fmt(ext.deltaVRemainingMps, 0)} m/s`,
      gimbal: `P ${signed(ext.gimbalPitchDeg)}° · Y ${signed(ext.gimbalYawDeg)}°`,
      clamps: `${ext.clampsEngaged ? 'LOCKED' : 'FREE'} · ${ext.totalBodies ?? 1} body`,
    } : {};
    for (const [key, node] of teleValues) node.textContent = teleText[key] ?? '–';

    if (ffPhase === 'running') updateFfRunningUi(state.fastForwardProgress ?? ffProgressInfo ?? {});

    for (const refresh of refreshers.values()) {
      try { refresh(); } catch { /* one panel must not break the shell */ }
    }

    // Body watcher keeps auto-opening new bodies after staging / fairing split.
    try { bodyWatcher.sync(controller.sim); } catch { /* non-fatal */ }
  }

  const unsubscribeLayout = layoutManager.subscribe(() => {
    renderLayout();
    dirty = true;
    flush();
  });
  const unsubscribeController = controller.subscribe(({ reason } = {}) => {
    if (reason === 'scenario') bodyWatcher.reset(controller.sim);
    else bodyWatcher.sync(controller.sim);
    if (reason === 'scenario' || reason === 'quickload') lastSeenRejectedCount = 0;
    dirty = true;
    flush();
  });

  // Initial rail state: left and right toolbars open on desktop, collapsed on phones.
  const phoneBoot = layoutManager.mode === 'phone';
  setRailCollapsed('left', phoneBoot);
  setRailCollapsed('right', phoneBoot);

  renderLayout();
  dirty = true;
  flush();
  timer = setInterval(flush, REFRESH_MS);
  timer?.unref?.();

  let hudRaf = 0;
  let hudDisposed = false;
  function hudFrame() {
    if (hudDisposed) return;
    try {
      syncHudOverlays(controller.getUiState());
    } catch {
      // HUD overlays must never break the render loop.
    }
    if (typeof globalThis.requestAnimationFrame === 'function') {
      hudRaf = globalThis.requestAnimationFrame(hudFrame);
    }
  }
  if (typeof globalThis.requestAnimationFrame === 'function') {
    hudRaf = globalThis.requestAnimationFrame(hudFrame);
  }

  return {
    root,
    flash,
    refresh: flush,
    destroy() {
      hudDisposed = true;
      if (hudRaf && typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(hudRaf);
      }
      hudRaf = 0;
      clearInterval(timer);
      clearTimeout(toastTimer);
      unsubscribeLayout();
      unsubscribeController();
      compass.dispose();
      targetHud.dispose();
      root.replaceChildren();
      root.classList.remove('cr-root');
      root.classList.remove('cr-hud-clean');
      root.classList.remove('cr-tele-collapsed');
      root.classList.remove('cr-left-collapsed');
      root.classList.remove('cr-right-collapsed');
    },
  };
}

export { mountControlRoom as default };
