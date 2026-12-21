/**
 * S21 SpaceX-Minimal Broadcast shell — a full-bleed, broadcast-style launch page.
 *
 * The 3D canvas owns the screen. Everything else is two glass overlays: a compact brand strip and
 * a collapsible control pill on top, and a SpaceX-webcast telemetry bar along the bottom. All flight
 * actions go through `controller` (which enqueues `session.bus` commands with `source: 'manual'`);
 * this module only reads UI/telemetry state and never touches `sim.state`.
 */

import { el } from './panels/dom.js';

const REFRESH_MS = 120;

const CAMERA_MODES = Object.freeze([
  'cinematic', 'chase', 'pad', 'onboard', 'booster-follow', 'droneship', 'orbit',
]);
const QUALITY_PRESETS = Object.freeze(['low', 'medium', 'high', 'ultra']);
const MILESTONES = Object.freeze([
  Object.freeze({ id: 'liftoff', label: 'LIFTOFF', types: ['liftoff'] }),
  Object.freeze({ id: 'max-q', label: 'MAX-Q', types: ['max-q'] }),
  Object.freeze({ id: 'meco', label: 'MECO', types: ['meco'] }),
  Object.freeze({ id: 'stage-sep', label: 'STAGE SEP', types: ['separation', 'stage-separate'] }),
  Object.freeze({ id: 'fairing', label: 'FAIRING', types: ['fairing-split'] }),
  Object.freeze({ id: 'landing', label: 'LANDING', types: ['landed', 'touchdown', 'splashdown'] }),
]);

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

  const byTest = new Map();
  const readout = (parent, name, className, text = '–') => {
    const node = appendEl(parent, 'b', { class: className, text });
    byTest.set(name, node);
    return node;
  };

  let hudVisible = true;

  /* ── top overlays ────────────────────────────────────────────────── */

  const hud = appendEl(root, 'div', { class: 'minimal-hud' });
  const top = appendEl(hud, 'header', { class: 'minimal-top' });

  const brand = appendEl(top, 'div', { class: 'minimal-brand' });
  appendEl(brand, 'b', { class: 'minimal-title', text: initialMissionTitle });
  const vehicleBadge = appendEl(brand, 'span', { class: 'minimal-badge', text: 'VEHICLE' });
  const cheatedBadge = appendEl(brand, 'span', { class: 'minimal-badge minimal-badge-warn', text: 'CHEATED' });
  cheatedBadge.hidden = true;

  const controls = appendEl(top, 'div', { class: 'minimal-controls' });

  const playBtn = appendEl(controls, 'button', { class: 'minimal-btn', type: 'button', text: '▶ Play' });
  const launchBtn = appendEl(controls, 'button', { class: 'minimal-btn minimal-btn-launch', type: 'button', text: '🚀 Launch' });
  const stageBtn = appendEl(controls, 'button', { class: 'minimal-btn', type: 'button', text: 'Stage Sep' });
  const legsBtn = appendEl(controls, 'button', { class: 'minimal-btn', type: 'button', text: 'Legs' });

  const cameraSelect = appendEl(controls, 'select', { class: 'minimal-select', title: 'Camera' });
  for (const mode of CAMERA_MODES) appendEl(cameraSelect, 'option', { value: mode, text: mode });
  const viewBtn = appendEl(controls, 'button', { class: 'minimal-btn', type: 'button', text: 'Planet' });
  const qualitySelect = appendEl(controls, 'select', { class: 'minimal-select', title: 'Quality' });
  for (const preset of QUALITY_PRESETS) appendEl(qualitySelect, 'option', { value: preset, text: preset });

  const sceneryBtn = appendEl(controls, 'button', { class: 'minimal-btn', type: 'button', text: 'Scenery' });
  const showoffBtn = appendEl(controls, 'button', { class: 'minimal-btn', type: 'button', text: 'Showoff' });
  const hudBtn = appendEl(controls, 'button', { class: 'minimal-btn', type: 'button', text: 'HUD' });
  appendEl(controls, 'a', { class: 'minimal-btn minimal-link', href: 'sim-full.html', text: 'Control Room' });
  appendEl(controls, 'a', { class: 'minimal-btn minimal-link', href: 'fleet.html', text: 'Vehicle Control' });

  const statusEl = appendEl(top, 'div', { class: 'minimal-status' });

  const restoreBtn = appendEl(root, 'button', { class: 'minimal-restore', type: 'button', text: 'HUD' });
  restoreBtn.hidden = true;
  restoreBtn.addEventListener('click', () => setHudVisible(true));

  function status(message) {
    statusEl.textContent = message;
  }

  /* ── bottom broadcast bar ────────────────────────────────────────── */

  const bottom = appendEl(hud, 'footer', { class: 'minimal-bottom' });

  const gauge = appendEl(bottom, 'div', { class: 'minimal-gauge' });
  const speedBlock = appendEl(gauge, 'div', { class: 'minimal-readout' });
  appendEl(speedBlock, 'span', { class: 'minimal-label', text: 'SPEED' });
  const speedMain = readout(speedBlock, 'speed', 'minimal-value', '0');
  appendEl(speedBlock, 'span', { class: 'minimal-unit', text: 'km/h' });
  const speedSub = readout(speedBlock, 'speed-ms', 'minimal-sub', '0 m/s');

  const altBlock = appendEl(gauge, 'div', { class: 'minimal-readout' });
  appendEl(altBlock, 'span', { class: 'minimal-label', text: 'ALTITUDE' });
  const altMain = readout(altBlock, 'altitude', 'minimal-value', '0');
  appendEl(altBlock, 'span', { class: 'minimal-unit', text: 'km' });
  const altSub = readout(altBlock, 'altitude-m', 'minimal-sub', '0 m');

  const clockBlock = appendEl(bottom, 'div', { class: 'minimal-clock' });
  const clockMain = readout(clockBlock, 'clock', 'minimal-time', 'T- 00:00:00');
  const phaseMain = readout(clockBlock, 'phase', 'minimal-phase', 'ON PAD');

  const milestones = appendEl(bottom, 'div', { class: 'minimal-milestones' });
  const milestoneNodes = new Map();
  for (const milestone of MILESTONES) {
    const node = appendEl(milestones, 'span', { class: 'minimal-milestone', text: milestone.label });
    node.dataset.milestone = milestone.id;
    milestoneNodes.set(milestone.id, node);
  }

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
    try {
      controller.separateStage('s1');
      refresh();
    } catch (error) {
      status(`stage separation failed: ${error.message}`);
    }
  });

  legsBtn.addEventListener('click', () => {
    try {
      controller.setLegsDeploy(true);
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

  sceneryBtn.addEventListener('click', () => {
    const options = renderEngine?.getSceneryOptions?.() ?? { enabled: true };
    const next = !options.enabled;
    controller.renderEngine?.setSceneryOptions?.({ enabled: next });
    renderEngine?.setSceneryOptions?.({ enabled: next });
    refresh();
  });

  showoffBtn.addEventListener('click', () => {
    const options = renderEngine?.getSceneryOptions?.() ?? { showoffVehicles: false };
    const next = !options.showoffVehicles;
    controller.renderEngine?.setSceneryOptions?.({ showoffVehicles: next });
    renderEngine?.setSceneryOptions?.({ showoffVehicles: next });
    refresh();
  });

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

  /* ── refresh ─────────────────────────────────────────────────────── */

  function phaseOf(state, latest, events) {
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

  function refresh() {
    const state = controller.getUiState();
    const latest = controller.getTelemetryLatest?.() ?? {};
    const events = controller.getEvents?.() ?? [];

    const speedMps = Number.isFinite(latest.speedMps) ? latest.speedMps : state.speedMps;
    const altitudeM = Number.isFinite(latest.altitudeM) ? latest.altitudeM : state.altitudeM;
    speedMain.textContent = group(speedMps * 3.6);
    speedSub.textContent = `${group(speedMps)} m/s`;
    altMain.textContent = fixed(altitudeM / 1000, altitudeM >= 10000 ? 0 : 1);
    altSub.textContent = `${group(altitudeM)} m`;

    const liftoff = events.find((event) => event.type === 'liftoff') ?? null;
    const timeS = Number.isFinite(latest.timeS) ? latest.timeS : state.timeS;
    clockMain.textContent = liftoff
      ? clockText(timeS - liftoff.timeS, 'T+')
      : clockText(Math.max(0, -timeS), 'T-');
    phaseMain.textContent = phaseOf(state, latest, events);

    const types = new Set(events.map((event) => event.type));
    for (const milestone of MILESTONES) {
      milestoneNodes.get(milestone.id)?.classList.toggle('lit', milestone.types.some((type) => types.has(type)));
    }

    vehicleBadge.textContent = String(state.vehicleId ?? 'F9').toUpperCase();
    cheatedBadge.hidden = !state.cheated;
    playBtn.textContent = state.paused ? '▶ Play' : '⏸ Pause';

    const cameraMode = state.cameraMode ?? renderEngine?.getCameraMode?.() ?? 'cinematic';
    cameraSelect.value = CAMERA_MODES.includes(cameraMode) ? cameraMode : 'cinematic';
    const quality = renderEngine?.quality?.preset ?? 'medium';
    qualitySelect.value = QUALITY_PRESETS.includes(quality) ? quality : 'medium';
    const viewMode = state.viewMode ?? renderEngine?.getViewMode?.() ?? 'local';
    viewBtn.textContent = viewMode === 'planet' ? 'Local View' : 'Planet View';

    const sceneryOptions = renderEngine?.getSceneryOptions?.() ?? {};
    sceneryBtn.classList.toggle('active', sceneryOptions.enabled !== false);
    showoffBtn.classList.toggle('active', Boolean(sceneryOptions.showoffVehicles));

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

  function destroy() {
    globalThis.clearInterval?.(timer);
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
