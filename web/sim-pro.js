// ZADS Simulation Pro — Z2 light studio broadcast shell with audio, viewpoints and responsive HUD.
import * as THREE from 'three';
import { createScenario, SCENARIO_IDS } from '../src/sim/scenarios.js';
import { createSitesRegistry } from '../src/world/sites.js';
import { loadSitesData } from '../src/world/sites-store.js';
import { loadViewpointsData } from '../src/world/viewpoints-store.js';
import { createEphemeris, julianDate } from '../src/world/ephemeris.js';
import { createRenderEngine } from '../src/render/scene.js';
import { createMissionController } from '../src/ui/controller.js';
import { loadLaunchHandoff, createControllerFromHandoff } from '../src/ui/fleet/mission-store.js';
import { loadZadsFont } from '../src/ui/zads-font.js';
import { loadHardwareOverrides } from '../src/config/hardware-specs.js';
import { SIM_HZ } from '../src/config/constants.js';
import { el } from '../src/ui/panels/dom.js';
import { renderEngineBasalView } from '../src/ui/mini-instruments.js';
import { focusTargetOptions, focusTargetValue, parseFocusTargetValue } from '../src/ui/focus-targets.js';
import { createCompassTape } from '../src/ui/compass-tape.js';
import { createTargetIndicator } from '../src/ui/target-indicator.js';
import { createSimAudioSourceAdapter, extractListenerEcef } from '../src/ui/audio/source-adapter.js';
import { createRocketAudioEngine } from '../src/ui/audio/engine.js';

const REFRESH_MS = 120;
const VIEWPOINTS_STORAGE_KEY = 'f9soa.viewpoints.v1';
const SVG_NS = 'http://www.w3.org/2000/svg';

const CAMERA_MODES = Object.freeze([
  'cinematic', 'chase', 'pad', 'onboard', 'booster-follow', 'droneship', 'orbit',
]);
const CAMERA_LABELS = Object.freeze({
  cinematic: 'Cinematic',
  chase: 'Chase',
  pad: 'Pad',
  onboard: 'Onboard',
  'booster-follow': 'Booster follow',
  droneship: 'Droneship',
  orbit: 'Orbit',
});
const QUALITY_PRESETS = Object.freeze(['low', 'medium', 'high', 'ultra']);
const WARP_PRESETS = Object.freeze([1, 2, 5, 10]);
const PAD_TIME_PRESETS = Object.freeze([
  Object.freeze({ label: '06:00', hour: 6 }),
  Object.freeze({ label: '12:00', hour: 12 }),
  Object.freeze({ label: '18:00', hour: 18 }),
  Object.freeze({ label: '21:00', hour: 21 }),
]);
const MILESTONES = Object.freeze([
  Object.freeze({ id: 'liftoff', label: 'Liftoff', types: ['liftoff'] }),
  Object.freeze({ id: 'max-q', label: 'Max-Q', types: ['max-q'] }),
  Object.freeze({ id: 'meco', label: 'MECO', types: ['meco'] }),
  Object.freeze({ id: 'stage-sep', label: 'Stage sep', types: ['separation', 'stage-separate'] }),
  Object.freeze({ id: 'fairing', label: 'Fairing', types: ['fairing-split'] }),
  Object.freeze({ id: 'landing', label: 'Landing', types: ['landed', 'touchdown', 'splashdown'] }),
]);
const SCENARIO_LABELS = Object.freeze({
  'pad-ready': 'Pad Ready',
  'mid-ascent': 'Mid Ascent',
  'staging-gate': 'Staging Gate',
  apogee: 'Apogee',
  'entry-interface': 'Entry Interface',
  orbit: 'Orbit',
  'landing-approach': 'Landing Approach',
});

const ARC_P0 = Object.freeze({ x: 4, y: 36 });
const ARC_P1 = Object.freeze({ x: 160, y: -10 });
const ARC_P2 = Object.freeze({ x: 316, y: 8 });
const ARC_PATH = `M ${ARC_P0.x} ${ARC_P0.y} Q ${ARC_P1.x} ${ARC_P1.y} ${ARC_P2.x} ${ARC_P2.y}`;

const int = (value) => (Number.isFinite(value) ? Math.round(value) : 0);
const group = (value) => int(value).toLocaleString(undefined, { maximumFractionDigits: 0 });
const fixed = (value, digits = 1) => (Number.isFinite(value) ? value.toFixed(digits) : '-');
const pad2 = (value) => String(Math.floor(Math.abs(value))).padStart(2, '0');
const stripLeadingSymbols = (label) => String(label ?? '').replace(/^[^\p{L}\p{N}]+/u, '');

function arcPoint(t) {
  const u = 1 - t;
  return {
    x: u * u * ARC_P0.x + 2 * u * t * ARC_P1.x + t * t * ARC_P2.x,
    y: u * u * ARC_P0.y + 2 * u * t * ARC_P1.y + t * t * ARC_P2.y,
  };
}

/** `T+ 01:23:45` / `T- 00:00:00` from a signed second count. */
function clockText(seconds, sign) {
  const total = Math.max(0, Math.floor(Math.abs(seconds)));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return `${sign} ${pad2(hours)}:${pad2(minutes)}:${pad2(total % 60)}`;
}

const vehicleDisplayName = (id) => (id === 'fh' ? 'Falcon Heavy' : 'Falcon 9');
const vehiclePillText = (id) => (id === 'fh' ? 'FH' : 'F9 B5');

async function readJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

const safeStorage = {
  getItem(key) { try { return globalThis.localStorage?.getItem(key) ?? null; } catch { return null; } },
  setItem(key, value) { try { globalThis.localStorage?.setItem(key, value); } catch { /* private mode */ } },
};

/** Validate localStorage f9soa.viewpoints.v1 and fall back to the shipped file on any failure. */
function readViewpoints(baseFile, storage = safeStorage) {
  try {
    return loadViewpointsData(baseFile, storage, VIEWPOINTS_STORAGE_KEY);
  } catch {
    const viewpoints = Array.isArray(baseFile?.viewpoints)
      ? baseFile.viewpoints.map((entry) => ({ ...entry }))
      : [];
    return { schema: 1, viewpoints };
  }
}

function isMobileViewport() {
  try {
    return (globalThis.innerWidth ?? 0) <= 760
      || globalThis.matchMedia?.('(pointer:coarse)')?.matches === true;
  } catch {
    return false;
  }
}

const ICON_ATTRS = 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
const ICONS = Object.freeze({
  launch: `<svg ${ICON_ATTRS}><path d="M12 19V5"/><path d="M6 11l6-6 6 6"/><path d="M5 21h14"/></svg>`,
  stage: `<svg ${ICON_ATTRS}><path d="M12 3v18"/><path d="M5 8l7-5 7 5"/><path d="M5 16l7 5 7-5"/></svg>`,
  legs: `<svg ${ICON_ATTRS}><path d="M12 4v10"/><path d="M7 20l5-6 5 6"/><path d="M9 20h6"/></svg>`,
  play: `<svg ${ICON_ATTRS}><path d="M8 5l11 7-11 7z" fill="currentColor" stroke="none"/></svg>`,
  pause: `<svg ${ICON_ATTRS}><rect x="6" y="5" width="4" height="14" rx="1" fill="currentColor" stroke="none"/><rect x="14" y="5" width="4" height="14" rx="1" fill="currentColor" stroke="none"/></svg>`,
  camera: `<svg ${ICON_ATTRS}><path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.2"/></svg>`,
  soundOn: `<svg ${ICON_ATTRS}><path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16 8.5a5 5 0 0 1 0 7"/><path d="M18.5 6a8.5 8.5 0 0 1 0 12"/></svg>`,
  soundOff: `<svg ${ICON_ATTRS}><path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16 9l5 6"/><path d="M21 9l-5 6"/></svg>`,
  options: `<svg ${ICON_ATTRS}><path d="M4 7h10"/><path d="M18 7h2"/><circle cx="16" cy="7" r="2"/><path d="M4 12h2"/><path d="M10 12h10"/><circle cx="8" cy="12" r="2"/><path d="M4 17h10"/><path d="M18 17h2"/><circle cx="16" cy="17" r="2"/></svg>`,
  fullscreen: `<svg ${ICON_ATTRS}><path d="M4 9V4h5"/><path d="M20 9V4h-5"/><path d="M4 15v5h5"/><path d="M20 15v5h-5"/></svg>`,
});

const PRIMARY_ACTIONS = Object.freeze({
  launch: Object.freeze({ label: 'Launch', icon: ICONS.launch, title: 'Launch: ignite, release clamps and play' }),
  stage: Object.freeze({ label: 'Stage sep', icon: ICONS.stage, title: 'Separate stage 1' }),
  legs: Object.freeze({ label: 'Legs', icon: ICONS.legs, title: 'Deploy or stow landing legs' }),
});

function primaryKindFor(state, events) {
  const types = new Set((events ?? []).map((event) => event.type));
  if (state.scenarioId === 'landing-approach') return 'legs';
  const hasLiftoff = types.has('liftoff') || !state.clampsEngaged;
  if (!hasLiftoff) return 'launch';
  if (types.has('separation') || types.has('stage-separate')) return 'legs';
  return 'stage';
}

function phaseOf(state, latest, eventTypes) {
  if (state.crashed) return 'CRASHED';
  if (state.orbitKind === 'elliptic' && Number.isFinite(state.perigeeM) && state.perigeeM > 150000) return 'ORBIT';
  if (eventTypes.has('landed') || eventTypes.has('splashdown')) return 'LANDED';
  if (eventTypes.has('liftoff')) {
    if (Number.isFinite(latest.verticalSpeedMps) && latest.verticalSpeedMps < 0 && state.altitudeM < 150000) return 'DESCENT';
    if (eventTypes.has('separation') || eventTypes.has('fairing-split')) return 'STAGE 2';
    return 'ASCENT';
  }
  return 'ON PAD';
}

function mountShell({
  root,
  controller,
  engine,
  initialMissionTitle = 'Falcon 9 · Pad Ready',
  audio = null,
  audioState = { userMuted: false },
}) {
  const doc = root?.ownerDocument ?? globalThis.document;
  if (!doc) throw new Error('sim-pro: a DOM document is required');
  if (!controller) throw new TypeError('sim-pro: a controller is required');

  root.replaceChildren();
  root.classList.remove('sp-hud-hidden');
  root.classList.add('sp-root');

  const add = (parent, tag, attrs = {}, children = []) => {
    const node = el(parent, tag, attrs, children);
    parent.append(node);
    return node;
  };
  const addSvg = (parent, tag, attrs = {}) => {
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

  let missionTitle = initialMissionTitle;
  let hudVisible = true;
  let speedUnit = 'kmh';
  let primaryKind = 'launch';
  let focusSignature = '';
  let lastSeenRejectedCount = 0;
  let toastTimer = 0;

  /* ── toast / status ─────────────────────────────────────────────── */

  const toastEl = add(root, 'div', { class: 'sp-toast', role: 'status', 'aria-live': 'polite' });

  function status(message) {
    const text = String(message ?? '');
    toastEl.textContent = text;
    toastEl.classList.add('show');
    globalThis.clearTimeout?.(toastTimer);
    toastTimer = globalThis.setTimeout?.(() => { toastEl.classList.remove('show'); }, 2200);
    toastTimer?.unref?.();
  }

  /* ── top bar: brand capsule + five-control action capsule ───────── */

  const top = add(root, 'header', { class: 'sp-top' });

  const brand = add(top, 'div', { class: 'sp-brand' });
  add(brand, 'a', { class: 'sp-zads', href: 'index.html', text: 'ZADS', 'aria-label': 'ZADS home' });
  const titleEl = add(brand, 'span', { class: 'sp-title', text: missionTitle });
  const vehiclePill = add(brand, 'span', { class: 'sp-pill sp-vehicle-pill', text: 'F9 B5' });
  const phasePill = add(brand, 'span', { class: 'sp-pill sp-phase-pill', text: 'ON PAD' });
  const sandboxPill = add(brand, 'span', { class: 'sp-pill sp-sandbox', text: 'Sandbox' });
  sandboxPill.hidden = true;

  const actions = add(top, 'div', { class: 'sp-actions' });

  const primaryBtn = add(actions, 'button', {
    class: 'sp-btn sp-primary is-cobalt',
    type: 'button',
    title: PRIMARY_ACTIONS.launch.title,
    'aria-label': PRIMARY_ACTIONS.launch.label,
  });
  const primaryIcon = add(primaryBtn, 'span', { class: 'sp-ico', html: PRIMARY_ACTIONS.launch.icon });
  const primaryLabel = add(primaryBtn, 'span', { class: 'sp-btn-label', text: 'Launch' });

  const playBtn = add(actions, 'button', {
    class: 'sp-btn sp-toggle sp-play',
    type: 'button',
    title: 'Play (Space)',
    'aria-label': 'Play or pause',
    'aria-pressed': 'false',
  });
  const playIco = add(playBtn, 'span', { class: 'sp-ico' });
  add(playIco, 'span', { class: 'sp-ic-play', html: ICONS.play });
  add(playIco, 'span', { class: 'sp-ic-pause', html: ICONS.pause });
  const playLabel = add(playBtn, 'span', { class: 'sp-btn-label', text: 'Play' });

  const viewBtn = add(actions, 'button', {
    class: 'sp-btn sp-pop-trigger',
    type: 'button',
    title: 'View, camera and focus options',
    'aria-expanded': 'false',
    'aria-haspopup': 'dialog',
  });
  add(viewBtn, 'span', { class: 'sp-ico', html: ICONS.camera });
  add(viewBtn, 'span', { class: 'sp-btn-label', text: 'View' });

  const soundBtn = add(actions, 'button', {
    class: 'sp-btn sp-sound sp-toggle',
    type: 'button',
    title: 'Enable sound',
    'aria-label': 'Toggle sound',
    'aria-pressed': 'false',
  });
  const soundIco = add(soundBtn, 'span', { class: 'sp-ico' });
  add(soundIco, 'span', { class: 'sp-sound-wave', html: ICONS.soundOn });
  add(soundIco, 'span', { class: 'sp-sound-slash', html: ICONS.soundOff });
  add(soundBtn, 'span', { class: 'sp-btn-label', text: 'Sound' });

  const optionsBtn = add(actions, 'button', {
    class: 'sp-btn sp-pop-trigger',
    type: 'button',
    title: 'Options and flight controls',
    'aria-expanded': 'false',
    'aria-haspopup': 'dialog',
  });
  add(optionsBtn, 'span', { class: 'sp-ico', html: ICONS.options });
  add(optionsBtn, 'span', { class: 'sp-btn-label', text: 'Options' });

  /* ── audio state + mobile first-tap unlock ──────────────────────── */

  function syncSound() {
    if (!audio) return;
    const info = audio.getStatus();
    const on = Boolean(info.unlocked && !audioState.userMuted && !info.muted);
    soundBtn.classList.toggle('is-on', on);
    soundBtn.setAttribute('aria-pressed', String(on));
    soundBtn.title = on ? 'Mute sound' : 'Enable sound';
  }

  soundBtn.addEventListener('click', async () => {
    if (!audio) return;
    try {
      const info = audio.getStatus();
      if (audioState.userMuted) {
        audioState.userMuted = false;
        audio.setMuted(false);
        await audio.unlock();
      } else if (!info.unlocked) {
        audioState.userMuted = false;
        audio.setMuted(false);
        await audio.unlock();
      } else {
        audioState.userMuted = true;
        audio.setMuted(true);
      }
      status(audioState.userMuted ? 'sound off' : (audio.getStatus().unlocked ? 'sound on' : 'tap to enable sound'));
    } catch (error) {
      status(`sound failed: ${error.message}`);
    }
    syncSound();
  });

  const unlockOnGesture = (event) => {
    if (!audio || audioState.userMuted || audio.getStatus().unlocked) return;
    const target = event?.target;
    if (target && typeof soundBtn.contains === 'function' && soundBtn.contains(target)) return;
    audio.unlock().then(() => { syncSound(); }, () => {});
  };
  for (const type of ['pointerdown', 'pointerup', 'touchend', 'click', 'keydown']) {
    globalThis.addEventListener?.(type, unlockOnGesture, { capture: true, passive: true });
  }

  /* ── View popover ───────────────────────────────────────────────── */

  const viewPop = add(root, 'section', {
    class: 'sp-pop sp-view-pop hidden', role: 'dialog', 'aria-label': 'View options',
  });
  add(viewPop, 'div', { class: 'sp-pop-head', text: 'View' });

  const camGroup = add(viewPop, 'div', { class: 'sp-group' });
  add(camGroup, 'span', { class: 'sp-group-title', text: 'Camera' });
  const camGrid = add(camGroup, 'div', { class: 'sp-cam-grid' });
  const camButtons = new Map();
  for (const mode of CAMERA_MODES) {
    const btn = add(camGrid, 'button', {
      class: 'sp-cam-btn', type: 'button', 'aria-pressed': 'false',
      dataset: { mode }, text: CAMERA_LABELS[mode], title: `Camera: ${CAMERA_LABELS[mode]}`,
    });
    camButtons.set(mode, btn);
    btn.addEventListener('click', () => selectCameraMode(mode));
  }

  const spectatorField = add(viewPop, 'label', { class: 'sp-field', title: 'Spectator viewpoint' });
  add(spectatorField, 'span', { text: 'Viewpoint' });
  const spectatorSelect = add(spectatorField, 'select', {
    class: 'sp-select', 'aria-label': 'Spectator viewpoint',
  });
  add(spectatorSelect, 'option', { value: '', text: 'Free camera' });
  for (const viewpoint of engine.listViewpoints?.() ?? []) {
    add(spectatorSelect, 'option', { value: viewpoint.id, text: viewpoint.name ?? viewpoint.id });
  }
  spectatorSelect.addEventListener('change', () => {
    const id = spectatorSelect.value || null;
    try {
      engine.setViewpoint(id);
      status(id ? `viewpoint: ${id}` : 'free camera');
    } catch (error) {
      status(`viewpoint failed: ${error.message}`);
    }
    refresh();
  });

  const focusGroup = add(viewPop, 'div', { class: 'sp-group' });
  add(focusGroup, 'span', { class: 'sp-group-title', text: 'Scale & focus' });
  const viewSeg = add(focusGroup, 'div', { class: 'sp-seg-row' });
  const localBtn = add(viewSeg, 'button', {
    class: 'sp-seg', type: 'button', 'aria-pressed': 'false', title: 'Local camera view', text: 'Local',
  });
  const planetBtn = add(viewSeg, 'button', {
    class: 'sp-seg', type: 'button', 'aria-pressed': 'false', title: 'Planet orbit view', text: 'Planet',
  });
  localBtn.addEventListener('click', () => setPlanetOrLocal('local'));
  planetBtn.addEventListener('click', () => setPlanetOrLocal('planet'));

  const zoomRow = add(focusGroup, 'div', { class: 'sp-pop-row' });
  add(zoomRow, 'span', { class: 'sp-pop-label', text: 'Zoom' });
  const zoomInline = add(zoomRow, 'div', { class: 'sp-inline' });
  const zoomOutBtn = add(zoomInline, 'button', {
    class: 'sp-btn sp-zoom-btn', type: 'button', title: 'Zoom out', 'aria-label': 'Zoom out', text: '−',
  });
  const zoomInBtn = add(zoomInline, 'button', {
    class: 'sp-btn sp-zoom-btn', type: 'button', title: 'Zoom in', 'aria-label': 'Zoom in', text: '+',
  });
  zoomOutBtn.addEventListener('click', () => {
    try { controller.zoomBy(1.25); status('zoomed out'); } catch (error) { status(`zoom failed: ${error.message}`); }
  });
  zoomInBtn.addEventListener('click', () => {
    try { controller.zoomBy(0.8); status('zoomed in'); } catch (error) { status(`zoom failed: ${error.message}`); }
  });

  const focusField = add(focusGroup, 'label', { class: 'sp-field', title: 'Focus target' });
  add(focusField, 'span', { text: 'Focus target' });
  const focusSelect = add(focusField, 'select', { class: 'sp-select', 'aria-label': 'Focus target' });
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

  /* ── Options popover ────────────────────────────────────────────── */

  const optionsPop = add(root, 'section', {
    class: 'sp-pop sp-options-pop hidden', role: 'dialog', 'aria-label': 'Options',
  });
  add(optionsPop, 'div', { class: 'sp-pop-head', text: 'Options' });

  const vehicleGroup = add(optionsPop, 'div', { class: 'sp-group' });
  add(vehicleGroup, 'span', { class: 'sp-group-title', text: 'Vehicle' });
  const vehicleSeg = add(vehicleGroup, 'div', { class: 'sp-seg-row' });
  const f9Btn = add(vehicleSeg, 'button', {
    class: 'sp-seg', type: 'button', 'aria-pressed': 'false', title: 'Falcon 9', text: 'F9',
  });
  const fhBtn = add(vehicleSeg, 'button', {
    class: 'sp-seg', type: 'button', 'aria-pressed': 'false', title: 'Falcon Heavy', text: 'FH',
  });
  f9Btn.addEventListener('click', () => resetOnPad('f9b5'));
  fhBtn.addEventListener('click', () => resetOnPad('fh'));
  const resetBtn = add(vehicleGroup, 'button', {
    class: 'sp-btn sp-btn-block', type: 'button', text: 'Reset on pad', title: 'Reload pad-ready for the current vehicle',
  });
  resetBtn.addEventListener('click', () => resetOnPad(controller.getUiState().vehicleId));

  const timeGroup = add(optionsPop, 'div', { class: 'sp-group' });
  add(timeGroup, 'span', { class: 'sp-group-title', text: 'Time' });
  const warpRow = add(timeGroup, 'div', { class: 'sp-seg-row' });
  const warpButtons = [];
  for (const scale of WARP_PRESETS) {
    const btn = add(warpRow, 'button', {
      class: 'sp-seg', type: 'button', 'aria-pressed': 'false',
      title: `Time warp ${scale}×`, text: `${scale}×`,
    });
    warpButtons.push({ scale, btn });
    btn.addEventListener('click', () => {
      try {
        controller.setTimeScale(scale);
        status(`time warp ${scale}×`);
      } catch (error) {
        status(`time warp failed: ${error.message}`);
      }
      refresh();
    });
  }
  const ffRow = add(timeGroup, 'div', { class: 'sp-ff-row' });
  const ffSeconds = add(ffRow, 'input', {
    class: 'sp-num-input', type: 'number', min: '1', max: '86400', step: '10', value: '60',
    'aria-label': 'Fast-forward seconds', title: 'Fast-forward seconds',
  });
  const ffAutoLabel = add(ffRow, 'label', { class: 'sp-check' });
  const ffAuto = add(ffAutoLabel, 'input', { type: 'checkbox', checked: true });
  add(ffAutoLabel, 'span', { text: 'Auto Planet View' });
  const ffRunBtn = add(ffRow, 'button', { class: 'sp-btn sp-primary', type: 'button', text: 'Forward', title: 'Fast-forward simulation' });
  const ffCancelBtn = add(ffRow, 'button', { class: 'sp-btn', type: 'button', text: 'Cancel', title: 'Cancel fast-forward' });
  ffCancelBtn.disabled = true;
  ffRunBtn.addEventListener('click', () => {
    const parsed = Number(ffSeconds.value);
    const seconds = Number.isFinite(parsed) && parsed > 0 ? Math.min(86400, Math.max(1, parsed)) : 60;
    ffSeconds.value = String(seconds);
    status(`fast-forward +${seconds}s...`);
    void controller.runFastForward({ seconds, autoPlanetView: Boolean(ffAuto.checked) })
      .then((result) => {
        status(`fast-forward ${result?.stoppedBy === 'ticks' ? 'complete' : (result?.stoppedBy ?? 'done')}`);
        refresh();
      })
      .catch((error) => {
        status(`fast-forward failed: ${error.message}`);
      });
    refresh();
  });
  ffCancelBtn.addEventListener('click', () => {
    try {
      controller.cancelFastForward();
      status('fast-forward cancelled');
    } catch (error) {
      status(`cancel failed: ${error.message}`);
    }
    refresh();
  });

  const flightGroup = add(optionsPop, 'div', { class: 'sp-group' });
  add(flightGroup, 'span', { class: 'sp-group-title', text: 'Flight actions' });
  const actionRow = add(flightGroup, 'div', { class: 'sp-action-row' });
  const stageActionBtn = add(actionRow, 'button', {
    class: 'sp-btn', type: 'button', text: 'Stage sep', title: 'Separate stage 1',
  });
  const fairingBtn = add(actionRow, 'button', {
    class: 'sp-btn', type: 'button', text: 'Split fairing', title: 'Split payload fairing',
  });
  const legsActionBtn = add(actionRow, 'button', {
    class: 'sp-btn', type: 'button', text: 'Deploy / Stow legs', title: 'Deploy or stow landing legs',
  });
  stageActionBtn.addEventListener('click', () => separateStageAction());
  fairingBtn.addEventListener('click', () => fairingAction());
  legsActionBtn.addEventListener('click', () => legsAction());

  const displayGroup = add(optionsPop, 'div', { class: 'sp-group' });
  add(displayGroup, 'span', { class: 'sp-group-title', text: 'Display' });
  const qualityRow = add(displayGroup, 'div', { class: 'sp-seg-row' });
  const qualityButtons = new Map();
  for (const preset of QUALITY_PRESETS) {
    const btn = add(qualityRow, 'button', {
      class: 'sp-seg', type: 'button', 'aria-pressed': 'false',
      title: `Quality: ${preset}`, text: preset,
    });
    qualityButtons.set(preset, btn);
    btn.addEventListener('click', () => {
      try {
        controller.setQuality(preset);
        status(`quality: ${preset}`);
      } catch (error) {
        status(`quality failed: ${error.message}`);
      }
      refresh();
    });
  }

  const padTimeRow = add(displayGroup, 'div', { class: 'sp-pop-row' });
  add(padTimeRow, 'span', { class: 'sp-pop-label', text: 'Pad time' });
  const padTimeSeg = add(padTimeRow, 'div', { class: 'sp-seg-row' });
  const padTimeButtons = [];
  for (const preset of PAD_TIME_PRESETS) {
    const btn = add(padTimeSeg, 'button', {
      class: 'sp-seg', type: 'button', 'aria-pressed': 'false',
      title: `Set local pad time ${preset.label}`, text: preset.label,
    });
    padTimeButtons.push({ hour: preset.hour, btn });
    btn.addEventListener('click', () => {
      try {
        controller.setLocalSolarHour(preset.hour);
        status(`pad local time ${preset.label}`);
      } catch (error) {
        status(`pad time failed: ${error.message}`);
      }
      refresh();
    });
  }

  const showoffRow = add(displayGroup, 'div', { class: 'sp-pop-row' });
  const showoffLabel = add(showoffRow, 'label', { class: 'sp-check', title: 'Toggle showoff vehicles' });
  const showoffCheck = add(showoffLabel, 'input', { type: 'checkbox' });
  add(showoffLabel, 'span', { text: 'Showoff vehicles' });
  showoffCheck.addEventListener('change', () => {
    try {
      controller.setSceneryOptions({ showoffVehicles: Boolean(showoffCheck.checked) });
      status(showoffCheck.checked ? 'showoff vehicles on' : 'showoff vehicles off');
    } catch (error) {
      status(`showoff failed: ${error.message}`);
    }
    refresh();
  });

  const unitRow = add(displayGroup, 'div', { class: 'sp-pop-row' });
  add(unitRow, 'span', { class: 'sp-pop-label', text: 'Speed unit' });
  const unitSeg = add(unitRow, 'div', { class: 'sp-seg-row' });
  const unitKmhBtn = add(unitSeg, 'button', {
    class: 'sp-seg', type: 'button', 'aria-pressed': 'false', title: 'Speed in km/h', text: 'km/h',
  });
  const unitMsBtn = add(unitSeg, 'button', {
    class: 'sp-seg', type: 'button', 'aria-pressed': 'false', title: 'Speed in m/s', text: 'm/s',
  });
  unitKmhBtn.addEventListener('click', () => setSpeedUnit('kmh'));
  unitMsBtn.addEventListener('click', () => setSpeedUnit('ms'));

  const sessionGroup = add(optionsPop, 'div', { class: 'sp-group' });
  add(sessionGroup, 'span', { class: 'sp-group-title', text: 'Session' });
  const toolsRow = add(sessionGroup, 'div', { class: 'sp-action-row' });
  const hudBtn = add(toolsRow, 'button', {
    class: 'sp-btn', type: 'button', text: 'Hide HUD', title: 'Hide overlays (H)',
  });
  hudBtn.addEventListener('click', () => setHudVisible(false));
  const fullscreenBtn = add(toolsRow, 'button', {
    class: 'sp-btn', type: 'button', title: 'Toggle fullscreen (F)',
  });
  add(fullscreenBtn, 'span', { class: 'sp-ico', html: ICONS.fullscreen });
  add(fullscreenBtn, 'span', { text: 'Fullscreen' });
  fullscreenBtn.addEventListener('click', () => toggleFullscreen());
  const shortcutsBtn = add(toolsRow, 'button', {
    class: 'sp-btn sp-pop-trigger', type: 'button', text: 'Shortcuts', title: 'Keyboard shortcuts',
    'aria-expanded': 'false', 'aria-haspopup': 'dialog',
  });
  shortcutsBtn.addEventListener('click', () => togglePop(shortcutsPop));

  const linksGroup = add(optionsPop, 'div', { class: 'sp-group' });
  add(linksGroup, 'span', { class: 'sp-group-title', text: 'ZADS' });
  const linksWrap = add(linksGroup, 'div', { class: 'sp-links' });
  for (const [label, href] of [
    ['Home', 'index.html'],
    ['Control Room', 'simulation.html'],
    ['Vehicle Control', 'zads-fleet.html'],
    ['Ground Control', 'zads-bases.html'],
    ['Components', 'components.html'],
  ]) {
    add(linksWrap, 'a', { class: 'sp-link', href, text: label });
  }

  /* ── Shortcuts popover ──────────────────────────────────────────── */

  const shortcutsPop = add(root, 'section', {
    class: 'sp-pop sp-shortcuts-pop hidden', role: 'dialog', 'aria-label': 'Keyboard shortcuts',
  });
  add(shortcutsPop, 'div', { class: 'sp-pop-head', text: 'Keyboard shortcuts' });
  const shortcutList = add(shortcutsPop, 'div', { class: 'sp-shortcuts' });
  for (const [key, label] of [
    ['Space', 'Play / Pause'],
    ['L', 'Launch on pad'],
    ['U', 'Speed unit'],
    ['P', 'Planet / Local view'],
    ['H', 'Hide / show HUD'],
    ['F', 'Fullscreen'],
    ['Esc', 'Close popovers'],
  ]) {
    const line = add(shortcutList, 'div', { class: 'sp-shortcut' });
    add(line, 'kbd', { text: key });
    add(line, 'span', { text: label });
  }

  /* ── popover management ─────────────────────────────────────────── */

  const popovers = [viewPop, optionsPop, shortcutsPop];

  function syncPopAria() {
    const pairs = [[viewBtn, viewPop], [optionsBtn, optionsPop], [shortcutsBtn, shortcutsPop]];
    for (const [trigger, pop] of pairs) {
      const open = !pop.classList.contains('hidden');
      trigger.setAttribute('aria-expanded', String(open));
      trigger.classList.toggle('is-open', open);
    }
  }

  function closePopovers() {
    for (const pop of popovers) pop.classList.add('hidden');
    syncPopAria();
  }

  function togglePop(pop) {
    const willOpen = pop.classList.contains('hidden');
    for (const other of popovers) {
      if (other === pop) other.classList.toggle('hidden', !willOpen);
      else other.classList.add('hidden');
    }
    syncPopAria();
  }

  viewBtn.addEventListener('click', () => togglePop(viewPop));
  optionsBtn.addEventListener('click', () => togglePop(optionsPop));

  /* ── Bottom broadcast deck ──────────────────────────────────────── */

  const deck = add(root, 'footer', { class: 'sp-deck' });
  const metrics = add(deck, 'div', { class: 'sp-metrics' });

  const speedBtn = add(metrics, 'button', {
    class: 'sp-metric sp-speed-toggle', type: 'button',
    title: 'Toggle speed units (U)', 'aria-label': 'Toggle speed units',
  });
  add(speedBtn, 'span', { class: 'sp-metric-label', text: 'SPEED' });
  const speedValueRow = add(speedBtn, 'span', { class: 'sp-metric-value-row' });
  const speedMain = add(speedValueRow, 'span', { class: 'sp-metric-value', text: '0' });
  const speedUnitNode = add(speedValueRow, 'span', { class: 'sp-metric-unit', text: 'km/h' });
  const speedSub = add(speedBtn, 'span', { class: 'sp-metric-sub', text: '0 m/s' });
  speedBtn.addEventListener('click', () => toggleSpeedUnit());

  const altMetric = add(metrics, 'div', { class: 'sp-metric' });
  add(altMetric, 'span', { class: 'sp-metric-label', text: 'ALTITUDE' });
  const altValueRow = add(altMetric, 'span', { class: 'sp-metric-value-row' });
  const altMain = add(altValueRow, 'span', { class: 'sp-metric-value', text: '0' });
  add(altValueRow, 'span', { class: 'sp-metric-unit', text: 'km' });
  const altSub = add(altMetric, 'span', { class: 'sp-metric-sub', text: '0 m' });

  const propMetric = add(metrics, 'div', { class: 'sp-metric sp-prop' });
  add(propMetric, 'span', { class: 'sp-metric-label', text: 'PROPELLANT' });
  const propLine = add(propMetric, 'span', { class: 'sp-prop-line' });
  const propPct = add(propLine, 'span', { class: 'sp-metric-value', text: '100.0' });
  add(propLine, 'span', { class: 'sp-metric-unit', text: '%' });
  const propTons = add(propLine, 'span', { class: 'sp-prop-tons', text: '· 0.0 t' });
  const propBar = add(propMetric, 'span', { class: 'sp-prop-bar' });
  const propFill = add(propBar, 'span', { class: 'sp-prop-fill' });

  const center = add(deck, 'div', { class: 'sp-center' });
  const clockRow = add(center, 'div', { class: 'sp-clock-row' });
  const clockMain = add(clockRow, 'span', { class: 'sp-clock', text: 'T- 00:00:00' });
  const phaseMain = add(clockRow, 'span', { class: 'sp-deck-phase', text: 'ON PAD' });
  const arcWrap = add(center, 'div', { class: 'sp-arc-wrap' });
  const arcSvg = addSvg(arcWrap, 'svg', {
    class: 'sp-arc', viewBox: '0 0 320 42', preserveAspectRatio: 'none', 'aria-hidden': 'true',
  });
  addSvg(arcSvg, 'path', { class: 'sp-arc-track', d: ARC_PATH, fill: 'none' });
  const arcProgress = addSvg(arcSvg, 'path', {
    class: 'sp-arc-progress', d: ARC_PATH, fill: 'none', pathLength: '1', 'stroke-dasharray': '0 1',
  });
  const arcDot = addSvg(arcSvg, 'circle', {
    class: 'sp-arc-dot', cx: String(ARC_P0.x), cy: String(ARC_P0.y), r: '2.6',
  });
  const milestones = add(center, 'div', { class: 'sp-milestones' });
  const milestoneNodes = new Map();
  for (const milestone of MILESTONES) {
    const node = add(milestones, 'span', {
      class: 'sp-milestone', text: milestone.label, dataset: { milestone: milestone.id },
    });
    milestoneNodes.set(milestone.id, node);
  }

  const dial = add(deck, 'div', { class: 'sp-basal-dial' });
  const basalCanvas = add(dial, 'canvas', {
    class: 'sp-basal-canvas', width: '116', height: '116', 'aria-label': 'Engine basal view',
  });
  const basalLabel = add(dial, 'span', { class: 'sp-basal-label', text: '0 / 9' });

  const restoreBtn = add(root, 'button', {
    class: 'sp-restore', type: 'button', text: 'Show HUD', title: 'Show HUD (H)',
  });
  restoreBtn.addEventListener('click', () => setHudVisible(true));

  const compass = createCompassTape(doc);
  root.append(compass.element);
  const targetHud = createTargetIndicator(doc, {
    onFocusControlled: () => {
      try {
        const controlled = controller.getUiState().controlledBodyId;
        if (controlled) controller.setFocusBody(controlled);
      } catch (error) {
        status(`focus failed: ${error.message}`);
      }
      refresh();
    },
  });
  root.append(targetHud.element);

  /* ── actions ────────────────────────────────────────────────────── */

  function selectCameraMode(mode) {
    try {
      engine.setViewpoint(null);
      controller.setCameraMode(mode);
      status(`camera: ${CAMERA_LABELS[mode] ?? mode}`);
    } catch (error) {
      status(`camera failed: ${error.message}`);
    }
    refresh();
  }

  function setPlanetOrLocal(mode) {
    const next = mode === 'planet' ? 'planet' : 'local';
    try {
      controller.setViewMode(next);
      status(next === 'planet' ? 'planet view' : 'local view');
    } catch (error) {
      status(`view failed: ${error.message}`);
    }
    refresh();
  }

  function togglePlanetView() {
    const current = controller.getUiState().viewMode ?? engine.getViewMode?.() ?? 'local';
    setPlanetOrLocal(current === 'planet' ? 'local' : 'planet');
  }

  function setSpeedUnit(unit) {
    speedUnit = unit === 'ms' ? 'ms' : 'kmh';
    status(speedUnit === 'kmh' ? 'units: km/h' : 'units: m/s');
    refresh();
  }

  function toggleSpeedUnit() {
    setSpeedUnit(speedUnit === 'kmh' ? 'ms' : 'kmh');
  }

  function setHudVisible(visible) {
    hudVisible = Boolean(visible);
    root.classList.toggle('sp-hud-hidden', !hudVisible);
    if (!hudVisible) closePopovers();
    refresh();
    return hudVisible;
  }

  function toggleFullscreen() {
    try {
      if (doc.fullscreenElement) {
        void doc.exitFullscreen?.();
      } else if (typeof doc.documentElement?.requestFullscreen === 'function') {
        void doc.documentElement.requestFullscreen();
      } else {
        status('fullscreen unavailable');
        return;
      }
      status('fullscreen toggled');
    } catch (error) {
      status(`fullscreen failed: ${error.message}`);
    }
  }

  function resetOnPad(vehicleId) {
    const vid = vehicleId === 'fh' ? 'fh' : 'f9b5';
    try {
      controller.loadScenario('pad-ready', { vehicleId: vid });
      const bodyId = controller.getUiState().activeBodyId ?? controller.session?.activeBodyId ?? null;
      if (bodyId) controller.setFocusBody(bodyId);
      try { engine.setViewpoint(null); } catch { /* viewpoint already cleared */ }
      controller.setCameraMode('cinematic');
      missionTitle = `${vehicleDisplayName(vid)} · ${SCENARIO_LABELS['pad-ready']}`;
      titleEl.textContent = missionTitle;
      status(`${vehicleDisplayName(vid)} reset on pad`);
    } catch (error) {
      status(`reset failed: ${error.message}`);
    }
    refresh();
  }

  function launchVehicle() {
    const st = controller.getUiState();
    if (st.crashed) { status('vehicle crashed - reset on pad to continue'); return; }
    try {
      controller.ignite({ throttle: 1 });
      controller.releaseClamps();
      controller.play();
      status('ignition sequence started');
    } catch (error) {
      status(`launch failed: ${error.message}`);
    }
    refresh();
  }

  function separateStageAction() {
    const st = controller.getUiState();
    if (st.crashed) { status('vehicle crashed - reset on pad to continue'); return; }
    try {
      controller.separateStage('s1');
      status(st.paused ? 'stage separation queued - press Play' : 'stage separation queued');
    } catch (error) {
      status(`stage separation failed: ${error.message}`);
    }
    refresh();
  }

  function fairingAction() {
    const st = controller.getUiState();
    if (st.crashed) { status('vehicle crashed - reset on pad to continue'); return; }
    try {
      controller.splitFairing();
      status(st.paused ? 'fairing split queued - press Play' : 'splitting fairing');
    } catch (error) {
      status(`fairing split failed: ${error.message}`);
    }
    refresh();
  }

  function legsAction() {
    const st = controller.getUiState();
    if (st.crashed) { status('vehicle crashed - reset on pad to continue'); return; }
    const deploy = !(Number(st.legsDeploy) > 0.5);
    try {
      controller.setLegsDeploy(deploy);
      status(deploy
        ? (st.paused ? 'landing legs deploy queued - press Play' : 'deploying landing legs')
        : (st.paused ? 'landing legs stow queued - press Play' : 'stowing landing legs'));
    } catch (error) {
      status(`leg deploy failed: ${error.message}`);
    }
    refresh();
  }

  function runPrimary() {
    const kind = primaryKindFor(controller.getUiState(), controller.getEvents?.() ?? []);
    if (kind === 'launch') launchVehicle();
    else if (kind === 'stage') separateStageAction();
    else legsAction();
  }

  primaryBtn.addEventListener('click', () => runPrimary());
  playBtn.addEventListener('click', () => {
    try {
      controller.togglePause();
      status(controller.paused ? 'paused' : 'playing');
    } catch (error) {
      status(`play/pause failed: ${error.message}`);
    }
    refresh();
  });

  /* ── keyboard + outside click ───────────────────────────────────── */

  function onKeydown(event) {
    if (!event) return;
    const key = event.key;
    if (!key) return;
    const target = event.target;
    const tag = target?.tagName?.toUpperCase?.() ?? '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
    if (key === ' ') {
      event.preventDefault?.();
      playBtn.click();
    } else if (key === 'l' || key === 'L') {
      if (primaryKind === 'launch') runPrimary();
      else status('launch is available on pad only');
    } else if (key === 'u' || key === 'U') {
      toggleSpeedUnit();
    } else if (key === 'p' || key === 'P') {
      togglePlanetView();
    } else if (key === 'h' || key === 'H') {
      setHudVisible(!hudVisible);
    } else if (key === 'f' || key === 'F') {
      toggleFullscreen();
    } else if (key === 'Escape' || key === 'Esc') {
      closePopovers();
    }
  }
  doc.addEventListener('keydown', onKeydown);

  doc.addEventListener('click', (event) => {
    const target = event?.target;
    if (!target || typeof target.closest !== 'function') return;
    if (target.closest('.sp-pop')) return;
    if (target.closest('.sp-pop-trigger')) return;
    closePopovers();
  });

  /* ── refresh + live HUD overlays ────────────────────────────────── */

  function syncHudOverlays(state) {
    const showCompass = hudVisible && state.viewMode !== 'planet'
      && typeof engine?.getCameraHeadingDeg === 'function';
    if (showCompass) compass.update(engine.getCameraHeadingDeg());
    compass.setVisible(showCompass);
    const controlledId = state.controlledBodyId ?? state.activeBodyId ?? null;
    const showTarget = hudVisible
      && Boolean(controlledId)
      && typeof engine?.projectBodyToScreen === 'function'
      && (state.focusSiteId != null || (state.focusBodyId != null && state.focusBodyId !== controlledId));
    const projection = showTarget ? engine.projectBodyToScreen(controller.sim, controlledId) : null;
    targetHud.update(projection, { label: controlledId ?? '', visible: showTarget && Boolean(projection) });
  }

  function syncFocusOptions(state) {
    const siteTargets = state.siteTargets ?? [];
    const signature = `${(state.bodyIds ?? []).join('|')}::${siteTargets.map((site) => `${site.type}:${site.id}`).join('|')}`;
    if (signature !== focusSignature) {
      focusSignature = signature;
      const previous = focusSelect.value;
      focusSelect.replaceChildren();
      for (const option of focusTargetOptions(state.bodyIds ?? [], siteTargets)) {
        add(focusSelect, 'option', { value: option.value, text: stripLeadingSymbols(option.label) });
      }
      const wanted = focusTargetValue(state);
      if (wanted) focusSelect.value = wanted;
      else if (previous) focusSelect.value = previous;
    }
    const wantedNow = focusTargetValue(state);
    if (wantedNow) focusSelect.value = wantedNow;
  }

  function refresh() {
    let state;
    try {
      state = controller.getUiState();
    } catch (error) {
      status(`state failed: ${error.message}`);
      return null;
    }
    const latest = controller.getTelemetryLatest?.() ?? {};
    const rawEvents = controller.getEvents?.() ?? [];
    const events = Array.isArray(rawEvents) ? rawEvents : [];
    const types = new Set(events.map((event) => event.type));
    const phase = phaseOf(state, latest, types);

    syncHudOverlays(state);

    if ((state.rejectedAckCount ?? 0) < lastSeenRejectedCount) lastSeenRejectedCount = 0;
    if ((state.rejectedAckCount ?? 0) > lastSeenRejectedCount && state.lastRejectedAck) {
      lastSeenRejectedCount = state.rejectedAckCount;
      const ack = state.lastRejectedAck;
      status(`${ack.type} rejected: ${ack.reason}`);
    }

    /* top brand */
    titleEl.textContent = missionTitle;
    vehiclePill.textContent = vehiclePillText(state.vehicleId);
    phasePill.textContent = phase;
    sandboxPill.hidden = !state.cheated;

    /* contextual primary action */
    primaryKind = primaryKindFor(state, events);
    const primaryDef = PRIMARY_ACTIONS[primaryKind] ?? PRIMARY_ACTIONS.launch;
    if (primaryLabel.textContent !== primaryDef.label) primaryLabel.textContent = primaryDef.label;
    if (primaryIcon.dataset.kind !== primaryKind) {
      primaryIcon.dataset.kind = primaryKind;
      primaryIcon.innerHTML = primaryDef.icon;
    }
    primaryBtn.title = primaryDef.title;
    primaryBtn.setAttribute('aria-label', primaryDef.label);
    primaryBtn.classList.toggle('is-cobalt', primaryKind === 'launch' && !state.crashed);

    /* play + sound */
    const playing = !state.paused;
    playBtn.classList.toggle('is-playing', playing);
    playLabel.textContent = playing ? 'Pause' : 'Play';
    playBtn.setAttribute('aria-pressed', String(playing));
    playBtn.title = playing ? 'Pause (Space)' : 'Play (Space)';
    syncSound();

    /* view popover state */
    const cameraMode = state.cameraMode ?? engine.getCameraMode?.() ?? 'cinematic';
    let activeViewpointId = null;
    try { activeViewpointId = engine.getViewpoint?.()?.id ?? null; } catch { activeViewpointId = null; }
    for (const [mode, btn] of camButtons) {
      const on = activeViewpointId === null && cameraMode === mode;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', String(on));
    }
    const wantedViewpoint = activeViewpointId ?? '';
    if (spectatorSelect.value !== wantedViewpoint) spectatorSelect.value = wantedViewpoint;

    const viewMode = state.viewMode ?? engine.getViewMode?.() ?? 'local';
    const planetOn = viewMode === 'planet';
    localBtn.classList.toggle('is-active', !planetOn);
    localBtn.setAttribute('aria-pressed', String(!planetOn));
    planetBtn.classList.toggle('is-active', planetOn);
    planetBtn.setAttribute('aria-pressed', String(planetOn));

    syncFocusOptions(state);

    /* options popover state */
    const vehicleId = state.vehicleId === 'fh' ? 'fh' : 'f9b5';
    f9Btn.classList.toggle('is-active', vehicleId === 'f9b5');
    f9Btn.setAttribute('aria-pressed', String(vehicleId === 'f9b5'));
    fhBtn.classList.toggle('is-active', vehicleId === 'fh');
    fhBtn.setAttribute('aria-pressed', String(vehicleId === 'fh'));

    const scaleNow = Number.isFinite(state.timeScale) ? state.timeScale : 1;
    for (const item of warpButtons) {
      const on = Math.abs(scaleNow - item.scale) < 1e-6;
      item.btn.classList.toggle('is-active', on);
      item.btn.setAttribute('aria-pressed', String(on));
    }
    const fastForwarding = Boolean(state.fastForwarding);
    ffRunBtn.disabled = fastForwarding;
    ffCancelBtn.disabled = !fastForwarding;

    const quality = engine.quality?.preset ?? 'medium';
    for (const [preset, btn] of qualityButtons) {
      const on = preset === quality;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', String(on));
    }

    let padHour = null;
    try { padHour = controller.getLocalSolarHour?.() ?? null; } catch { padHour = null; }
    for (const item of padTimeButtons) {
      const on = Number.isFinite(padHour) && Math.abs(padHour - item.hour) < 0.01;
      item.btn.classList.toggle('is-active', on);
      item.btn.setAttribute('aria-pressed', String(on));
    }

    const scenery = controller.getSceneryOptions?.() ?? engine.getSceneryOptions?.() ?? {};
    showoffCheck.checked = Boolean(scenery.showoffVehicles);
    if (hudVisible !== !root.classList.contains('sp-hud-hidden')) hudVisible = !root.classList.contains('sp-hud-hidden');

    unitKmhBtn.classList.toggle('is-active', speedUnit === 'kmh');
    unitKmhBtn.setAttribute('aria-pressed', String(speedUnit === 'kmh'));
    unitMsBtn.classList.toggle('is-active', speedUnit === 'ms');
    unitMsBtn.setAttribute('aria-pressed', String(speedUnit === 'ms'));

    /* telemetry */
    const speedMps = Number.isFinite(latest.speedMps) ? latest.speedMps : (Number.isFinite(state.speedMps) ? state.speedMps : 0);
    const altitudeM = Number.isFinite(latest.altitudeM) ? latest.altitudeM : (Number.isFinite(state.altitudeM) ? state.altitudeM : 0);
    if (speedUnit === 'kmh') {
      speedMain.textContent = group(speedMps * 3.6);
      speedUnitNode.textContent = 'km/h';
      speedSub.textContent = `${group(speedMps)} m/s`;
    } else {
      speedMain.textContent = group(speedMps);
      speedUnitNode.textContent = 'm/s';
      speedSub.textContent = `${group(speedMps * 3.6)} km/h`;
    }
    speedBtn.title = `Speed ${speedMain.textContent} ${speedUnitNode.textContent} - toggle units (U)`;
    altMain.textContent = fixed(altitudeM / 1000, altitudeM >= 10000 ? 0 : 1);
    altSub.textContent = `${group(altitudeM)} m`;

    let ext = null;
    try { ext = controller.getExtendedTelemetry?.() ?? null; } catch { ext = null; }
    const fuelFraction = Math.max(0, Math.min(1, Number.isFinite(ext?.propellantFraction) ? ext.propellantFraction : 0));
    const fuelKg = Number.isFinite(ext?.propellantKg)
      ? ext.propellantKg
      : (Number.isFinite(state.propellantMassKg) ? state.propellantMassKg : 0);
    const fuelPct = fuelFraction * 100;
    propPct.textContent = fuelPct.toFixed(1);
    propTons.textContent = `· ${(fuelKg / 1000).toFixed(1)} t`;
    propFill.style.width = `${fuelPct.toFixed(1)}%`;

    const timeS = Number.isFinite(latest.timeS) ? latest.timeS : (Number.isFinite(state.timeS) ? state.timeS : 0);
    const liftoff = events.find((event) => event.type === 'liftoff') ?? null;
    clockMain.textContent = liftoff
      ? clockText(timeS - liftoff.timeS, 'T+')
      : clockText(Math.max(0, -timeS), 'T-');
    phaseMain.textContent = phase;

    let completed = 0;
    for (const milestone of MILESTONES) {
      const lit = milestone.types.some((type) => types.has(type));
      if (lit) completed += 1;
      milestoneNodes.get(milestone.id)?.classList.toggle('is-lit', lit);
    }
    const arcRatio = Math.max(0, Math.min(1, completed / MILESTONES.length));
    if (typeof arcProgress.setAttribute === 'function') {
      arcProgress.setAttribute('stroke-dasharray', `${arcRatio.toFixed(4)} 1`);
    }
    const dot = arcPoint(arcRatio);
    if (typeof arcDot.setAttribute === 'function') {
      arcDot.setAttribute('cx', dot.x.toFixed(2));
      arcDot.setAttribute('cy', dot.y.toFixed(2));
    }

    let basal = null;
    try {
      basal = controller.getEngineBasalSnapshot?.() ?? null;
      renderEngineBasalView(basalCanvas, basal);
    } catch { basal = null; }
    const ignited = Number.isFinite(basal?.ignitedCount) ? basal.ignitedCount : 0;
    const total = Number.isFinite(basal?.totalCount) && basal.totalCount > 0
      ? basal.totalCount
      : (vehicleId === 'fh' ? 27 : 9);
    basalLabel.textContent = `${ignited} / ${total}`;

    return {
      speedMps,
      altitudeM,
      phase,
      clock: clockMain.textContent,
      primaryKind,
      vehicleId,
    };
  }

  /* ── mount timers ───────────────────────────────────────────────── */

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
      /* overlays must never break the render loop */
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
    top,
    deck,
    popovers,
    audio,
    audioState,
    compass,
    targetHud,
    refresh,
    status,
    closePopovers,
    setHudVisible,
    syncSound,
    get primaryKind() { return primaryKind; },
    get speedUnit() { return speedUnit; },
    dispose() {
      hudDisposed = true;
      globalThis.clearInterval?.(timer);
      if (hudRaf) globalThis.cancelAnimationFrame?.(hudRaf);
      doc.removeEventListener?.('keydown', onKeydown);
    },
  };
}

async function boot() {
  const canvas = document.getElementById('view');
  const root = document.getElementById('ui');
  if (!canvas || !root) throw new Error('simulation-pro: missing #view canvas or #ui root');

  loadHardwareOverrides(safeStorage);

  const params = new URLSearchParams(globalThis.location?.search ?? '');
  const launchParam = params.get('launch');
  const vehicleParam = params.get('vehicle') === 'fh' ? 'fh' : 'f9b5';
  const scenarioParam = params.get('scenario');
  const requestedScenario = SCENARIO_IDS.includes(scenarioParam ?? '') ? scenarioParam : 'pad-ready';

  const [, vehiclesFile, structuresFile, sitesFile, viewpointsFile] = await Promise.all([
    loadZadsFont().catch(() => false),
    readJson('../data/vehicles/f9-vehicles.json'),
    readJson('../data/parts/f9b5-structures.json'),
    readJson('../data/sites.json'),
    readJson('../data/viewpoints.json'),
  ]);
  const data = { vehicles: vehiclesFile, structures: structuresFile.parts };
  const sites = createSitesRegistry(loadSitesData(sitesFile, safeStorage));
  const viewpoints = readViewpoints(viewpointsFile, safeStorage);
  const ephemeris = createEphemeris({ jd0: julianDate(2026, 6, 21, 15, 0, 0) });
  const isMobile = isMobileViewport();
  const defaultQuality = isMobile ? 'medium' : 'high';

  const engine = createRenderEngine({
    THREE,
    canvas,
    quality: defaultQuality,
    ephemeris,
    sites,
    viewpoints,
    earthTextureUrl: '../data/textures/earth-day.jpg',
    earthNightUrl: '../data/textures/earth-night.jpg',
    sceneryOptions: { enabled: true, showoffVehicles: false, cullAltitudeM: 150000 },
    isMobile,
  });

  let controller = null;
  let handoff = null;
  let launchNotice = '';
  if (launchParam === '1') {
    try {
      const loaded = loadLaunchHandoff(safeStorage);
      controller = createControllerFromHandoff(loaded, { sites, renderEngine: engine, ephemeris });
      handoff = loaded;
    } catch (error) {
      launchNotice = 'Launch handoff unavailable - loaded pad-ready';
      console.warn('[sim-pro] launch handoff fallback:', error?.message ?? error);
    }
  }

  let scenario;
  let missionTitle;
  if (controller) {
    scenario = controller.scenario ?? null;
    const vehicleName = handoff.vehicleId === 'fh' ? 'Falcon Heavy' : 'Falcon 9';
    const missionName = String(handoff.missionName ?? 'Launch').trim() || 'Launch';
    missionTitle = `${vehicleName} · ${missionName}`;
  } else {
    const fallbackScenario = launchParam === '1' ? 'pad-ready' : requestedScenario;
    scenario = createScenario(fallbackScenario, { data, sites, vehicleId: vehicleParam, ephemeris });
    controller = createMissionController({ scenario, data, sites, renderEngine: engine });
    missionTitle = `${vehicleDisplayName(vehicleParam)} · ${SCENARIO_LABELS[fallbackScenario] ?? fallbackScenario}`;
  }

  engine.setCameraMode('cinematic');
  const initialBodyId = controller.session?.activeBodyId
    ?? controller.getUiState().activeBodyId
    ?? scenario?.body?.id
    ?? null;
  if (initialBodyId) {
    try { controller.setFocusBody(initialBodyId); } catch { /* keep scenario default focus */ }
  }
  engine.sync(controller.sim, controller.session);

  const audio = createRocketAudioEngine();
  const audioAdapter = createSimAudioSourceAdapter();
  const audioState = { userMuted: false };
  const reducedMotion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)') ?? { matches: false };

  const shell = mountShell({
    root,
    controller,
    engine,
    initialMissionTitle: missionTitle,
    audio,
    audioState,
  });

  if (launchNotice) shell.status(launchNotice);

  const doc = root.ownerDocument ?? document;

  const resize = () => {
    try {
      engine.resize(
        canvas.clientWidth || globalThis.innerWidth || 1,
        canvas.clientHeight || globalThis.innerHeight || 1,
      );
    } catch (error) {
      window.f9ShowError?.(error);
    }
  };
  globalThis.addEventListener?.('resize', resize);
  let resizeObserver = null;
  if (typeof globalThis.ResizeObserver === 'function') {
    resizeObserver = new globalThis.ResizeObserver(resize);
    resizeObserver.observe(canvas);
  }
  resize();

  let lastFrameMs = globalThis.performance?.now?.() ?? Date.now();
  doc.addEventListener('visibilitychange', () => {
    lastFrameMs = globalThis.performance?.now?.() ?? Date.now();
    if (doc.hidden && !controller.paused) {
      try {
        controller.pause();
        shell.refresh();
      } catch (error) {
        window.f9ShowError?.(error);
      }
    }
  });

  function frame(now) {
    if (doc.hidden) {
      lastFrameMs = now;
      globalThis.requestAnimationFrame(frame);
      return;
    }
    const dt = Math.min(0.25, Math.max(0, (now - lastFrameMs) / 1000));
    lastFrameMs = now;
    try {
      controller.advanceFrame(dt, { sync: false });
      audio.record(audioAdapter.extract(controller.sim, controller.session));
      const timeS = controller.sim.state.tick / SIM_HZ;
      const bodyId = controller.getUiState().controlledBodyId;
      const listener = extractListenerEcef(
        { ...engine.getAudioListenerState(), bodyId },
        controller.sim,
      ) ?? {};
      const sound = audio.update({
        simTimeS: timeS,
        ...listener,
        onboardBodyId: listener.onboardBodyId ?? bodyId,
        cinematicFx: engine.quality?.preset ?? 'medium',
        warp: controller.timeScale,
        paused: controller.paused,
        userMuted: audioState.userMuted,
      });
      engine.sync(controller.sim, controller.session, {
        dtS: dt,
        timeS,
        timeScale: controller.timeScale,
        interpAccS: controller.getRenderAlphaS?.() ?? 0,
        acousticShakeLevel: sound.shakeLevel,
        reducedMotion: reducedMotion.matches,
      });
    } catch (error) {
      try { controller.pause(); } catch { /* already stopped */ }
      window.f9ShowError?.(error);
      return;
    }
    globalThis.requestAnimationFrame(frame);
  }
  globalThis.requestAnimationFrame(frame);

  window.simPro = { THREE, engine, controller, shell, scenario };
  globalThis.addEventListener?.('pagehide', () => {
    resizeObserver?.disconnect?.();
    shell.dispose?.();
    audio.dispose?.();
  }, { once: true });
}

boot().catch((error) => {
  window.f9ShowError?.(error);
});
