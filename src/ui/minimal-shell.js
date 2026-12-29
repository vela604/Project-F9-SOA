/**
 * S21/S22 Pro Broadcast shell — guided-mission-pro.html-inspired OLED pill dock.
 *
 * The 3D canvas owns the screen and every overlay is a floating obsidian glass capsule: a rounded
 * top brand + pill dock, frosted popovers nested inside the dock, and a floating SpaceX webcast
 * telemetry capsule along the bottom edge. Every flight action routes through `controller` (manual
 * bus commands); this module never mutates `sim.state`.
 */

import { el } from './panels/dom.js';
import { renderEngineBasalView } from './mini-instruments.js';
import { focusTargetOptions, focusTargetValue, parseFocusTargetValue } from './focus-targets.js';
import { createCompassTape } from './compass-tape.js';
import { createTargetIndicator } from './target-indicator.js';

const REFRESH_MS = 120;

const CAMERA_MODES = Object.freeze([
  'cinematic', 'chase', 'pad', 'onboard', 'booster-follow', 'droneship', 'orbit',
]);
const QUALITY_PRESETS = Object.freeze(['low', 'medium', 'high', 'ultra']);
const PAD_TIME_PRESETS = Object.freeze([
  Object.freeze({ label: '06:00', hour: 6 }),
  Object.freeze({ label: '12:00', hour: 12 }),
  Object.freeze({ label: '18:00', hour: 18 }),
  Object.freeze({ label: '21:00', hour: 21 }),
]);
const MILESTONES = Object.freeze([
  Object.freeze({ id: 'liftoff', label: 'LIFTOFF', types: ['liftoff'] }),
  Object.freeze({ id: 'max-q', label: 'MAX-Q', types: ['max-q'] }),
  Object.freeze({ id: 'meco', label: 'MECO', types: ['meco'] }),
  Object.freeze({ id: 'stage-sep', label: 'STAGE SEP', types: ['separation', 'stage-separate'] }),
  Object.freeze({ id: 'fairing', label: 'FAIRING', types: ['fairing-split'] }),
  Object.freeze({ id: 'landing', label: 'LANDING', types: ['landed', 'touchdown', 'splashdown'] }),
]);

// Guided Mission Pro curved mission trajectory arc (quadratic Bézier in the 320×42 viewBox).
const ARC_P0 = Object.freeze({ x: 4, y: 36 });
const ARC_P1 = Object.freeze({ x: 160, y: -10 });
const ARC_P2 = Object.freeze({ x: 316, y: 8 });
const ARC_PATH = `M ${ARC_P0.x} ${ARC_P0.y} Q ${ARC_P1.x} ${ARC_P1.y} ${ARC_P2.x} ${ARC_P2.y}`;

function arcPoint(t) {
  const u = 1 - t;
  return {
    x: u * u * ARC_P0.x + 2 * u * t * ARC_P1.x + t * t * ARC_P2.x,
    y: u * u * ARC_P0.y + 2 * u * t * ARC_P1.y + t * t * ARC_P2.y,
  };
}

const int = (value) => (Number.isFinite(value) ? Math.round(value) : 0);
const group = (value) => int(value).toLocaleString(undefined, { maximumFractionDigits: 0 });
const fixed = (value, digits = 1) => (Number.isFinite(value) ? value.toFixed(digits) : '–');

function pad2(value) {
  return String(Math.floor(Math.abs(value))).padStart(2, '0');
}

/** `T+ 01:23:45` / `T- 00:00:00` from a signed second count. */
function clockText(seconds, sign) {
  const total = Math.max(0, Math.floor(Math.abs(seconds)));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return `${sign} ${pad2(hours)}:${pad2(minutes)}:${pad2(total % 60)}`;
}

/**
 * @param {object} options
 * @param {object} options.root              container element
 * @param {object} options.controller        `createMissionController()` result
 * @param {object|null} [options.renderEngine] render engine (camera/quality/scenery controls)
 * @param {string} [options.initialMissionTitle]
 */
export function mountMinimalShell({
  root,
  controller,
  renderEngine = null,
  initialMissionTitle = 'FALCON 9 · LAUNCH',
}) {
  const doc = root?.ownerDocument ?? globalThis.document;
  if (!doc) throw new Error('mountMinimalShell: a DOM document is required');
  if (!controller) throw new TypeError('mountMinimalShell: a controller is required');

  root.replaceChildren();
  root.classList.add('minimal-root');

  /* ── helpers ─────────────────────────────────────────────────────── */

  const appendEl = (parent, tag, attrs = {}) => {
    const node = el(parent, tag, attrs);
    parent.append(node);
    return node;
  };

  let hudVisible = true;
  let speedUnit = 'kmh';
  let toastTimer = 0;

  /* ── top floating pill dock ──────────────────────────────────────── */

  const hud = appendEl(root, 'div', { class: 'minimal-hud' });
  const top = appendEl(hud, 'header', { class: 'minimal-top' });

  const brand = appendEl(top, 'div', { class: 'minimal-brand' });
  appendEl(brand, 'b', { class: 'minimal-zads', text: 'ZADS' });
  appendEl(brand, 'b', { class: 'minimal-title', text: initialMissionTitle });
  const vehicleBadge = appendEl(brand, 'span', { class: 'minimal-badge', text: 'VEHICLE' });
  const cheatedBadge = appendEl(brand, 'span', { class: 'minimal-badge minimal-badge-warn', text: 'CHEATED' });
  cheatedBadge.hidden = true;

  const controls = appendEl(top, 'div', { class: 'minimal-controls' });

  const playBtn = appendEl(controls, 'button', { class: 'minimal-btn minimal-btn-play', type: 'button', text: '▶ Play', title: 'Play / pause' });
  const launchBtn = appendEl(controls, 'button', { class: 'minimal-btn minimal-btn-launch', type: 'button', text: '🚀 Launch', title: 'Ignite, release clamps and play' });
  const stageBtn = appendEl(controls, 'button', { class: 'minimal-btn', type: 'button', text: 'Stage Sep', title: 'Separate stage 1' });
  const legsBtn = appendEl(controls, 'button', { class: 'minimal-btn', type: 'button', text: 'Legs', title: 'Deploy landing legs' });

  const cameraSelect = appendEl(controls, 'select', { class: 'minimal-select', title: 'Camera' });
  for (const mode of CAMERA_MODES) appendEl(cameraSelect, 'option', { value: mode, text: mode });
  const viewBtn = appendEl(controls, 'button', { class: 'minimal-btn', type: 'button', text: 'Planet', title: 'Planet / local view toggle' });

  const ffBtn = appendEl(controls, 'button', { class: 'minimal-btn', type: 'button', text: '⏩ FF', title: 'Fast-forward' });
  const ffPop = appendEl(controls, 'div', { class: 'minimal-pop minimal-ff-pop hidden', role: 'dialog', 'aria-label': 'Fast forward' });
  const ffField = appendEl(ffPop, 'label', { class: 'minimal-pop-field' });
  ffField.append(el(ffField, 'span', { text: 'Forward' }));
  const ffSeconds = appendEl(ffField, 'input', {
    class: 'minimal-ff-seconds', type: 'number', min: '1', max: '86400', step: '10', value: '60',
    'aria-label': 'Fast-forward seconds',
  });
  ffField.append(el(ffField, 'span', { text: 's' }));
  const ffAutoLabel = appendEl(ffPop, 'label', { class: 'minimal-pop-check' });
  const ffAuto = appendEl(ffAutoLabel, 'input', { type: 'checkbox', checked: true });
  ffAutoLabel.append(el(ffAutoLabel, 'span', { text: 'Auto Planet View' }));
  const ffRunBtn = appendEl(ffPop, 'button', { class: 'minimal-btn minimal-btn-launch', type: 'button', text: 'Forward →' });

  const unitBtn = appendEl(controls, 'button', { class: 'minimal-btn', type: 'button', text: 'Unit · km/h', title: 'Toggle speed units km/h ↔ m/s' });

  const viewPopBtn = appendEl(controls, 'button', { class: 'minimal-btn', type: 'button', text: 'View ▾', title: 'View and quality options', 'aria-expanded': 'false' });
  const viewPop = appendEl(controls, 'div', { class: 'minimal-pop minimal-view-pop hidden', role: 'dialog', 'aria-label': 'View options' });
  const qualityField = appendEl(viewPop, 'label', { class: 'minimal-pop-field' });
  qualityField.append(el(qualityField, 'span', { text: 'Quality' }));
  const qualitySelect = appendEl(qualityField, 'select', { class: 'minimal-select', title: 'Quality' });
  for (const preset of QUALITY_PRESETS) appendEl(qualitySelect, 'option', { value: preset, text: preset });
  const showoffBtn = appendEl(viewPop, 'button', { class: 'minimal-btn', type: 'button', text: 'Showoff', title: 'Toggle showoff vehicles' });
  const timeRow = appendEl(viewPop, 'div', { class: 'minimal-pop-row' });
  timeRow.append(el(timeRow, 'span', { class: 'minimal-pop-label', text: 'Pad time' }));
  const timeButtons = [];
  for (const preset of PAD_TIME_PRESETS) {
    const btn = appendEl(timeRow, 'button', {
      class: 'minimal-btn minimal-time-btn', type: 'button', text: preset.label,
      title: `Set local pad time ${preset.label}`,
    });
    timeButtons.push({ btn, hour: preset.hour });
  }

  const hudBtn = appendEl(controls, 'button', { class: 'minimal-btn', type: 'button', text: 'HUD', title: 'Hide or show overlays' });
  const fullscreenBtn = appendEl(controls, 'button', { class: 'minimal-btn minimal-btn-icon', type: 'button', text: '⛶', title: 'Toggle fullscreen' });
  const helpBtn = appendEl(controls, 'button', { class: 'minimal-btn minimal-btn-icon', type: 'button', text: '?', title: 'Keyboard shortcuts' });
  const helpPop = appendEl(controls, 'div', { class: 'minimal-pop minimal-help-pop hidden', role: 'dialog', 'aria-label': 'Keyboard shortcuts' });
  appendEl(helpPop, 'b', { class: 'minimal-pop-title', text: 'SHORTCUTS' });
  for (const [key, label] of [
    ['Space', 'Play / Pause'], ['U', 'Speed unit'], ['P', 'Planet / Local view'],
    ['H', 'Hide / Show HUD'], ['F', 'Fullscreen'], ['?', 'This help'],
  ]) {
    const line = appendEl(helpPop, 'div', { class: 'minimal-shortcut' });
    line.append(el(line, 'kbd', { text: key }), el(line, 'span', { text: label }));
  }

  appendEl(helpPop, 'div', { class: 'minimal-shortcut' });

  // Page navigation tucked neatly into the bottom of the View popover so the broadcast
  // overlay stays as clean as Guided Mission Pro.
  const navRow = appendEl(viewPop, 'div', { class: 'minimal-pop-row minimal-view-nav' });
  appendEl(navRow, 'a', { class: 'minimal-btn minimal-link', href: 'simulation.html', text: 'Control Room' });
  appendEl(navRow, 'a', { class: 'minimal-btn minimal-link', href: 'fleet.html', text: 'Vehicle Control' });
  appendEl(navRow, 'a', { class: 'minimal-btn minimal-link', href: 'bases.html', text: 'Ground' });

  // Focus target lives beside the pill dock (outside .minimal-controls so the main dock keeps
  // its compact camera + quality select pair).
  const focusField = appendEl(top, 'label', { class: 'minimal-focus-field', title: 'Focus target' });
  appendEl(focusField, 'span', { class: 'minimal-focus-label', text: 'Focus target' });
  const focusSelect = appendEl(focusField, 'select', { class: 'minimal-select minimal-focus-select', 'aria-label': 'Focus target' });
  focusSelect.addEventListener('change', () => {
    const target = parseFocusTargetValue(focusSelect.value);
    if (!target.id) return;
    try {
      if (target.kind === 'site') {
        controller.setFocusSite(target.id);
        status(`focus: ${target.id}`);
      } else {
        controller.setFocusBody(target.id);
      }
    } catch (error) {
      status(`focus failed: ${error.message}`);
    }
    refresh();
  });

  const statusEl = appendEl(top, 'div', { class: 'minimal-status', text: '' });
  const toastEl = appendEl(root, 'div', { class: 'minimal-toast', text: '' });

  const restoreBtn = appendEl(root, 'button', { class: 'minimal-restore', type: 'button', text: 'HUD' });
  restoreBtn.hidden = true;
  restoreBtn.addEventListener('click', () => setHudVisible(true));

  const compass = createCompassTape(doc);
  hud.append(compass.element);
  const targetHud = createTargetIndicator(doc, {
    onFocusControlled: () => {
      try {
        const ctrlId = controller.getUiState().controlledBodyId;
        if (ctrlId) controller.setFocusBody(ctrlId);
      } catch (error) {
        status(`focus failed: ${error.message}`);
      }
      refresh();
    },
  });
  hud.append(targetHud.element);

  function status(message) {
    const text = String(message);
    statusEl.textContent = text;
    toastEl.textContent = text;
    toastEl.classList.add('show');
    globalThis.clearTimeout?.(toastTimer);
    toastTimer = globalThis.setTimeout?.(() => { toastEl.classList.remove('show'); }, 1800);
    toastTimer?.unref?.();
  }

  function closePops(except = null) {
    for (const pop of [ffPop, viewPop, helpPop]) {
      if (pop !== except) pop.classList.add('hidden');
    }
    if (viewPop.classList.contains('hidden')) {
      viewPopBtn.textContent = 'View ▾';
      viewPopBtn.classList.remove('active');
    }
    ffBtn.classList.toggle('active', !ffPop.classList.contains('hidden'));
    helpBtn.classList.toggle('active', !helpPop.classList.contains('hidden'));
  }

  /* ── floating Guided Mission Pro webcast bottom overlay ────────── */

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const appendSvg = (parent, tag, attrs = {}) => {
    const node = typeof doc.createElementNS === 'function'
      ? doc.createElementNS(SVG_NS, tag)
      : doc.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (value === undefined || value === null) continue;
      if (key === 'text') { node.textContent = String(value); continue; }
      if (key === 'class') {
        node.setAttribute('class', String(value));
        if (typeof node.className === 'string') node.className = String(value);
        continue;
      }
      node.setAttribute(key, String(value));
    }
    parent.append(node);
    return node;
  };

  const bottom = appendEl(hud, 'footer', { class: 'minimal-bottom' });

  // Left: stacked SpaceX broadcast figures SPEED / ALTITUDE / FUEL.
  const gauge = appendEl(bottom, 'div', { class: 'minimal-gauge' });
  const speedBlock = appendEl(gauge, 'div', { class: 'minimal-readout minimal-speed' });
  appendEl(speedBlock, 'span', { class: 'minimal-label', text: 'SPEED' });
  const speedMain = appendEl(speedBlock, 'b', { class: 'minimal-value', text: '0' });
  const speedUnitNode = appendEl(speedBlock, 'span', { class: 'minimal-unit', text: 'km/h' });
  const speedSub = appendEl(speedBlock, 'span', { class: 'minimal-sub', text: '0 m/s' });

  const altBlock = appendEl(gauge, 'div', { class: 'minimal-readout minimal-altitude' });
  appendEl(altBlock, 'span', { class: 'minimal-label', text: 'ALTITUDE' });
  const altMain = appendEl(altBlock, 'b', { class: 'minimal-value', text: '0' });
  appendEl(altBlock, 'span', { class: 'minimal-unit', text: 'km' });
  const altSub = appendEl(altBlock, 'span', { class: 'minimal-sub', text: '0 m' });

  const fuelBlock = appendEl(gauge, 'div', { class: 'minimal-readout minimal-fuel' });
  appendEl(fuelBlock, 'span', { class: 'minimal-label', text: 'FUEL' });
  const fuelLine = appendEl(fuelBlock, 'span', { class: 'minimal-fuel-line' });
  const fuelPct = appendEl(fuelLine, 'b', { class: 'minimal-value minimal-fuel-pct', text: '100.0' });
  appendEl(fuelLine, 'span', { class: 'minimal-unit', text: '%' });
  const fuelTons = appendEl(fuelLine, 'span', { class: 'minimal-fuel-tons', text: '· 0.0 t' });
  const fuelBar = appendEl(fuelBlock, 'span', { class: 'minimal-fuel-bar' });
  const fuelFill = appendEl(fuelBar, 'span', { class: 'minimal-fuel-fill' });
  fuelFill.style.width = '100%';

  // Center: curved mission trajectory arc + 6 milestones + T+ clock & phase.
  const centerBlock = appendEl(bottom, 'div', { class: 'minimal-center' });
  const arcSvg = appendSvg(centerBlock, 'svg', {
    class: 'minimal-arc', viewBox: '0 0 320 42', preserveAspectRatio: 'none', 'aria-hidden': 'true',
  });
  appendSvg(arcSvg, 'path', { class: 'minimal-arc-track', d: ARC_PATH, fill: 'none' });
  const arcProgress = appendSvg(arcSvg, 'path', {
    class: 'minimal-arc-progress', d: ARC_PATH, fill: 'none', pathLength: '1', 'stroke-dasharray': '0 1',
  });
  const arcDot = appendSvg(arcSvg, 'circle', {
    class: 'minimal-arc-dot', cx: ARC_P0.x, cy: ARC_P0.y, r: '2.6', fill: '#ffffff',
  });

  const clockBlock = appendEl(centerBlock, 'div', { class: 'minimal-clock' });
  const clockMain = appendEl(clockBlock, 'b', { class: 'minimal-time', text: 'T- 00:00:00' });
  const phaseMain = appendEl(clockBlock, 'span', { class: 'minimal-phase', text: 'ON PAD' });

  const milestones = appendEl(centerBlock, 'div', { class: 'minimal-milestones' });
  const milestoneNodes = new Map();
  for (const milestone of MILESTONES) {
    const node = appendEl(milestones, 'span', { class: 'minimal-milestone', text: milestone.label });
    node.dataset.milestone = milestone.id;
    milestoneNodes.set(milestone.id, node);
  }

  // Right: live pure-white 270°-arc (90° cut) engine basal view.
  const basalWrap = appendEl(bottom, 'div', { class: 'minimal-basal-wrap' });
  const basalCanvas = appendEl(basalWrap, 'canvas', {
    class: 'minimal-basal-canvas', width: '84', height: '84', 'aria-label': 'Engine basal view',
  });

  /* ── actions ─────────────────────────────────────────────────────── */

  playBtn.addEventListener('click', () => {
    try {
      controller.togglePause();
      refresh();
    } catch (error) {
      status(`play/pause failed: ${error.message}`);
    }
  });

  launchBtn.addEventListener('click', () => {
    const st = controller.getUiState();
    if (st.crashed) { status('⚠ vehicle crashed — reload to launch'); return; }
    try {
      controller.ignite({ throttle: 1 });
      controller.releaseClamps();
      controller.play();
      status('ignition sequence started');
      refresh();
    } catch (error) {
      status(`launch failed: ${error.message}`);
    }
  });

  stageBtn.addEventListener('click', () => {
    const st = controller.getUiState();
    if (st.crashed) { status('⚠ vehicle crashed — reload to launch'); return; }
    try {
      controller.separateStage('s1');
      status(st.paused ? 'stage separation queued — press ▶ Play' : 'stage separation queued');
      refresh();
    } catch (error) {
      status(`stage separation failed: ${error.message}`);
    }
  });

  legsBtn.addEventListener('click', () => {
    const st = controller.getUiState();
    if (st.crashed) { status('⚠ vehicle crashed — reload to launch'); return; }
    try {
      controller.setLegsDeploy(true);
      status(st.paused ? 'landing legs deploy queued — press ▶ Play' : 'deploying landing legs');
      refresh();
    } catch (error) {
      status(`leg deploy failed: ${error.message}`);
    }
  });

  cameraSelect.addEventListener('change', () => {
    try {
      controller.setCameraMode(cameraSelect.value);
    } catch (error) {
      status(`camera failed: ${error.message}`);
    }
    renderEngine?.setCameraMode?.(cameraSelect.value);
    refresh();
  });

  viewBtn.addEventListener('click', () => {
    const current = controller.getUiState().viewMode ?? renderEngine?.getViewMode?.() ?? 'local';
    const next = current === 'planet' ? 'local' : 'planet';
    try {
      controller.setViewMode(next);
    } catch (error) {
      status(`view failed: ${error.message}`);
    }
    renderEngine?.setViewMode?.(next);
    status(next === 'planet' ? 'planet view' : 'local view');
    refresh();
  });

  qualitySelect.addEventListener('change', () => {
    try {
      controller.setQuality(qualitySelect.value);
    } catch (error) {
      status(`quality failed: ${error.message}`);
    }
    renderEngine?.setQuality?.(qualitySelect.value);
    refresh();
  });

  showoffBtn.addEventListener('click', () => {
    const options = renderEngine?.getSceneryOptions?.() ?? { showoffVehicles: false };
    const next = !options.showoffVehicles;
    controller.renderEngine?.setSceneryOptions?.({ showoffVehicles: next });
    renderEngine?.setSceneryOptions?.({ showoffVehicles: next });
    status(next ? 'showoff vehicles on' : 'showoff vehicles off');
    refresh();
  });

  for (const item of timeButtons) {
    item.btn.addEventListener('click', () => {
      try {
        controller.setLocalSolarHour?.(item.hour);
      } catch (error) {
        status(`pad time failed: ${error.message}`);
      }
      status(`pad local time ${item.btn.textContent}`);
      refresh();
    });
  }

  hudBtn.addEventListener('click', () => {
    setHudVisible(!hudVisible);
  });

  function setHudVisible(visible) {
    hudVisible = Boolean(visible);
    hud.classList.toggle('minimal-hud-hidden', !hudVisible);
    hudBtn.classList.toggle('active', hudVisible);
    restoreBtn.hidden = hudVisible;
    return hudVisible;
  }

  function isHudVisible() {
    return hudVisible;
  }

  unitBtn.addEventListener('click', () => {
    speedUnit = speedUnit === 'kmh' ? 'ms' : 'kmh';
    status(speedUnit === 'kmh' ? 'units: km/h' : 'units: m/s');
    refresh();
  });

  ffBtn.addEventListener('click', () => {
    const willOpen = ffPop.classList.contains('hidden');
    closePops(willOpen ? ffPop : null);
    if (willOpen) ffPop.classList.remove('hidden');
    ffBtn.classList.toggle('active', willOpen);
  });
  ffRunBtn.addEventListener('click', () => {
    const parsed = Number(ffSeconds.value);
    const seconds = Number.isFinite(parsed) && parsed > 0 ? Math.min(86400, Math.max(1, parsed)) : 60;
    ffSeconds.value = String(seconds);
    ffPop.classList.add('hidden');
    ffBtn.classList.remove('active');
    status(`fast-forward +${seconds}s…`);
    void controller.runFastForward({ seconds, autoPlanetView: Boolean(ffAuto.checked) })
      .then((result) => {
        status(`fast-forward ${result?.stoppedBy === 'ticks' ? 'complete' : (result?.stoppedBy ?? 'done')}`);
        refresh();
      })
      .catch((error) => {
        status(`fast-forward failed: ${error.message}`);
      });
  });

  viewPopBtn.addEventListener('click', () => {
    const willOpen = viewPop.classList.contains('hidden');
    closePops(willOpen ? viewPop : null);
    if (willOpen) {
      viewPop.classList.remove('hidden');
      viewPopBtn.textContent = 'View ▴';
      viewPopBtn.classList.add('active');
      viewPopBtn.setAttribute('aria-expanded', 'true');
    } else {
      viewPopBtn.textContent = 'View ▾';
      viewPopBtn.classList.remove('active');
      viewPopBtn.setAttribute('aria-expanded', 'false');
    }
  });

  helpBtn.addEventListener('click', () => {
    const willOpen = helpPop.classList.contains('hidden');
    closePops(willOpen ? helpPop : null);
    if (willOpen) helpPop.classList.remove('hidden');
    helpBtn.classList.toggle('active', willOpen);
  });

  fullscreenBtn.addEventListener('click', () => {
    try {
      const target = doc.documentElement ?? globalThis.document?.documentElement;
      if (doc.fullscreenElement || globalThis.document?.fullscreenElement) {
        void (doc.exitFullscreen ?? globalThis.document?.exitFullscreen)?.call(doc);
      } else if (typeof target?.requestFullscreen === 'function') {
        void target.requestFullscreen();
      } else {
        status('fullscreen unavailable');
        return;
      }
      status('fullscreen toggled');
    } catch (error) {
      status(`fullscreen failed: ${error.message}`);
    }
  });

  function onKeydown(event) {
    if (!event) return;
    const key = event.key;
    if (!key) return;
    const tag = event.target?.tagName?.toUpperCase?.() ?? '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      if (key !== '?') return;
    }
    if (key === ' ') {
      event.preventDefault?.();
      playBtn.click();
    } else if (key === 'u' || key === 'U') {
      unitBtn.click();
    } else if (key === 'p' || key === 'P') {
      viewBtn.click();
    } else if (key === 'h' || key === 'H') {
      hudBtn.click();
    } else if (key === 'f' || key === 'F') {
      fullscreenBtn.click();
    } else if (key === '?') {
      helpBtn.click();
    }
  }
  const keyTarget = typeof doc.addEventListener === 'function'
    ? doc
    : (typeof globalThis.addEventListener === 'function' ? globalThis : null);
  keyTarget?.addEventListener('keydown', onKeydown);

  /* ── refresh ─────────────────────────────────────────────────────── */

  function phaseOf(state, latest, events) {
    if (state.crashed) return 'CRASHED';
    const types = new Set(events.map((event) => event.type));
    const perigeeM = state.perigeeM;
    if (state.orbitKind === 'elliptic' && Number.isFinite(perigeeM) && perigeeM > 150000) return 'ORBIT';
    if (types.has('landed') || types.has('splashdown')) return 'LANDED';
    if (types.has('liftoff')) {
      if (Number.isFinite(latest.verticalSpeedMps) && latest.verticalSpeedMps < 0 && state.altitudeM < 150000) return 'DESCENT';
      if (types.has('separation') || types.has('fairing-split')) return 'STAGE 2';
      return 'ASCENT';
    }
    return 'ON PAD';
  }

  let focusSignature = '';
  let lastSeenRejectedCount = 0;
  function syncHudOverlays(state) {
    const engine = renderEngine ?? controller.renderEngine;
    const showCompass = state.viewMode !== 'planet' && Boolean(engine?.getCameraHeadingDeg);
    if (showCompass) compass.update(engine.getCameraHeadingDeg());
    compass.setVisible(showCompass);
    const ctrlId = state.controlledBodyId ?? state.activeBodyId ?? null;
    const showTarget = Boolean(ctrlId)
      && Boolean(engine?.projectBodyToScreen)
      && (state.focusSiteId !== null || (state.focusBodyId !== null && state.focusBodyId !== ctrlId));
    const projection = showTarget ? engine.projectBodyToScreen(controller.sim, ctrlId) : null;
    targetHud.update(projection, { label: ctrlId ?? '', visible: showTarget && Boolean(projection) });
  }

  function refresh() {
    const state = controller.getUiState();
    syncHudOverlays(state);
    if ((state.rejectedAckCount ?? 0) < lastSeenRejectedCount) lastSeenRejectedCount = 0;
    if ((state.rejectedAckCount ?? 0) > lastSeenRejectedCount && state.lastRejectedAck) {
      lastSeenRejectedCount = state.rejectedAckCount;
      const ack = state.lastRejectedAck;
      status(`⚠ ${ack.type} rejected: ${ack.reason}`);
    }
    const latest = controller.getTelemetryLatest?.() ?? {};
    const events = controller.getEvents?.() ?? [];

    const siteTargets = state.siteTargets ?? [];
    const focusSig = `${(state.bodyIds ?? []).join('|')}::${siteTargets.map((site) => `${site.type}:${site.id}`).join('|')}`;
    if (focusSig !== focusSignature) {
      focusSignature = focusSig;
      const previous = focusSelect.value;
      focusSelect.replaceChildren();
      for (const option of focusTargetOptions(state.bodyIds ?? [], siteTargets)) {
        appendEl(focusSelect, 'option', { value: option.value, text: option.label });
      }
      const wanted = focusTargetValue(state);
      if (wanted) focusSelect.value = wanted;
      else if (previous) focusSelect.value = previous;
    }
    const focusWanted = focusTargetValue(state);
    if (focusWanted) focusSelect.value = focusWanted;

    const speedMps = Number.isFinite(latest.speedMps) ? latest.speedMps : state.speedMps;
    const altitudeM = Number.isFinite(latest.altitudeM) ? latest.altitudeM : state.altitudeM;
    if (speedUnit === 'kmh') {
      speedMain.textContent = group(speedMps * 3.6);
      speedUnitNode.textContent = 'km/h';
      speedSub.textContent = `${group(speedMps)} m/s`;
    } else {
      speedMain.textContent = group(speedMps);
      speedUnitNode.textContent = 'm/s';
      speedSub.textContent = `${group(speedMps * 3.6)} km/h`;
    }
    unitBtn.textContent = `Unit · ${speedUnit === 'kmh' ? 'km/h' : 'm/s'}`;
    altMain.textContent = fixed(altitudeM / 1000, altitudeM >= 10000 ? 0 : 1);
    altSub.textContent = `${group(altitudeM)} m`;

    const liftoff = events.find((event) => event.type === 'liftoff') ?? null;
    const timeS = Number.isFinite(latest.timeS) ? latest.timeS : state.timeS;
    clockMain.textContent = liftoff
      ? clockText(timeS - liftoff.timeS, 'T+')
      : clockText(Math.max(0, -timeS), 'T-');
    phaseMain.textContent = phaseOf(state, latest, events);

    const types = new Set(events.map((event) => event.type));
    let completedCount = 0;
    for (const milestone of MILESTONES) {
      const lit = milestone.types.some((type) => types.has(type));
      if (lit) completedCount += 1;
      milestoneNodes.get(milestone.id)?.classList.toggle('lit', lit);
    }

    // Fuel readout + crisp pure-white fuel progress bar.
    let ext = null;
    try { ext = controller.getExtendedTelemetry?.() ?? null; } catch { ext = null; }
    const fuelFraction = Math.max(0, Math.min(1, Number.isFinite(ext?.propellantFraction) ? ext.propellantFraction : 0));
    const fuelPctValue = fuelFraction * 100;
    fuelPct.textContent = fuelPctValue.toFixed(1);
    fuelTons.textContent = `· ${((ext?.propellantKg ?? 0) / 1000).toFixed(1)} t`;
    fuelFill.style.width = `${fuelPctValue.toFixed(1)}%`;

    // Curved trajectory arc progress + live position dot.
    const arcRatio = Math.max(0, Math.min(1, completedCount / MILESTONES.length));
    if (typeof arcProgress.setAttribute === 'function') {
      arcProgress.setAttribute('stroke-dasharray', `${arcRatio.toFixed(4)} 1`);
    }
    const dot = arcPoint(arcRatio);
    if (typeof arcDot.setAttribute === 'function') {
      arcDot.setAttribute('cx', dot.x.toFixed(2));
      arcDot.setAttribute('cy', dot.y.toFixed(2));
    }

    // Live pure-white 270° engine basal view.
    try {
      const basal = controller.getEngineBasalSnapshot?.() ?? null;
      renderEngineBasalView(basalCanvas, basal);
    } catch { /* basal canvas must never break the broadcast shell */ }

    vehicleBadge.textContent = String(state.vehicleId ?? 'F9').toUpperCase();
    cheatedBadge.hidden = !state.cheated;
    playBtn.textContent = state.paused ? '▶ Play' : '⏸ Pause';
    playBtn.classList.toggle('active', !state.paused);
    launchBtn.classList.toggle('active', state.enginesRunning > 0);

    const cameraMode = state.cameraMode ?? renderEngine?.getCameraMode?.() ?? 'cinematic';
    cameraSelect.value = CAMERA_MODES.includes(cameraMode) ? cameraMode : 'cinematic';
    const quality = renderEngine?.quality?.preset ?? 'medium';
    qualitySelect.value = QUALITY_PRESETS.includes(quality) ? quality : 'medium';
    const viewMode = state.viewMode ?? renderEngine?.getViewMode?.() ?? 'local';
    viewBtn.textContent = viewMode === 'planet' ? 'Local View' : 'Planet View';
    viewBtn.classList.toggle('active', viewMode === 'planet');

    const sceneryOptions = renderEngine?.getSceneryOptions?.() ?? {};
    showoffBtn.classList.toggle('active', Boolean(sceneryOptions.showoffVehicles));

    let padHour = null;
    try { padHour = controller.getLocalSolarHour?.() ?? null; } catch { padHour = null; }
    for (const item of timeButtons) {
      item.btn.classList.toggle('active', Number.isFinite(padHour) && Math.abs(item.hour - padHour) < 0.01);
    }

    return {
      speedMps,
      altitudeM,
      phase: phaseMain.textContent,
      clock: clockMain.textContent,
      milestoned: MILESTONES.filter((item) => item.types.some((type) => types.has(type))).length,
    };
  }

  /* ── mount ───────────────────────────────────────────────────────── */

  const timer = globalThis.setInterval(refresh, REFRESH_MS);
  timer?.unref?.();
  refresh();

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

  function destroy() {
    hudDisposed = true;
    if (hudRaf && typeof globalThis.cancelAnimationFrame === 'function') {
      globalThis.cancelAnimationFrame(hudRaf);
    }
    hudRaf = 0;
    globalThis.clearInterval?.(timer);
    globalThis.clearTimeout?.(toastTimer);
    keyTarget?.removeEventListener?.('keydown', onKeydown);
    compass.dispose();
    targetHud.dispose();
    root.replaceChildren();
    root.classList.remove('minimal-root');
  }

  return Object.freeze({
    root,
    refresh,
    setHudVisible,
    isHudVisible,
    destroy,
  });
}
