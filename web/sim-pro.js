// ZADS Simulation Pro — Z2 light studio broadcast shell with 1-tap strip, honest telemetry,
// debrief modal, audio, viewpoints and responsive HUD.
import * as THREE from 'three';
import { createScenario, SCENARIO_IDS } from '../src/sim/scenarios.js';
import { createSitesRegistry } from '../src/world/sites.js';
import { loadSitesData } from '../src/world/sites-store.js';
import { loadViewpointsData } from '../src/world/viewpoints-store.js';
import { createEphemeris, julianDate } from '../src/world/ephemeris.js';
import { createRenderEngine } from '../src/render/scene.js';
import { LOCAL_ZOOM, PLANET_ZOOM } from '../src/render/cameras.js';
import { createMissionController } from '../src/ui/controller.js';
import { loadLaunchHandoff, createControllerFromHandoff } from '../src/ui/fleet/mission-store.js';
import { loadZadsFont } from '../src/ui/zads-font.js';
import { loadHardwareOverrides } from '../src/config/hardware-specs.js';
import { SIM_HZ } from '../src/config/constants.js';
import { el } from '../src/ui/panels/dom.js';
import { renderEngineBasalView } from '../src/ui/mini-instruments.js';
import { focusTargetOptions, focusTargetValue, parseFocusTargetValue } from '../src/ui/focus-targets.js';
import { createCompassTape } from '../src/ui/compass-hold.js';
import { createTargetIndicator } from '../src/ui/target-indicator.js';
import { createSimAudioSourceAdapter, extractListenerEcef } from '../src/ui/audio/source-adapter.js';
import { createRocketAudioEngine } from '../src/ui/audio/engine.js';

const REFRESH_MS = 120;
const VIEWPOINTS_STORAGE_KEY = 'f9soa.viewpoints.v1';
const SVG_NS = 'http://www.w3.org/2000/svg';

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
const clamp01 = (value) => (value < 0 ? 0 : (value > 1 ? 1 : value));
const pad2 = (value) => String(Math.floor(Math.abs(value))).padStart(2, '0');
const stripLeadingSymbols = (label) => String(label ?? '').replace(/^[^\p{L}\p{N}]+/u, '');

function speedNumber(value) {
  if (!Number.isFinite(value)) return '0.0';
  return Math.abs(value) < 10 ? value.toFixed(1) : group(value);
}

function formatSpeed(mps, unit) {
  const value = Number.isFinite(mps) ? mps : 0;
  return unit === 'ms'
    ? { value: speedNumber(value), unit: 'm/s' }
    : { value: speedNumber(value * 3.6), unit: 'km/h' };
}

function formatAltitude(altM) {
  const value = Number.isFinite(altM) ? altM : 0;
  if (value >= 10000) return { value: (value / 1000).toFixed(1), unit: 'km' };
  return { value: group(Math.max(0, value)), unit: 'm' };
}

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

function eventClock(event, liftoff) {
  const t = Number.isFinite(event?.timeS) ? event.timeS : 0;
  if (liftoff && Number.isFinite(liftoff.timeS)) {
    const rel = t - liftoff.timeS;
    return rel >= 0 ? clockText(rel, 'T+') : clockText(-rel, 'T-');
  }
  return clockText(t, 'T+');
}

const vehicleDisplayName = (id) => (id === 'fh' ? 'Falcon Heavy' : 'Falcon 9');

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
  soundOn: `<svg ${ICON_ATTRS}><path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16 8.5a5 5 0 0 1 0 7"/><path d="M18.5 6a8.5 8.5 0 0 1 0 12"/></svg>`,
  soundOff: `<svg ${ICON_ATTRS}><path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16 9l5 6"/><path d="M21 9l-5 6"/></svg>`,
  debrief: `<svg ${ICON_ATTRS}><path d="M8 4h8v3H8z"/><path d="M6 6h12v14H6z"/><path d="M9 11h6"/><path d="M9 15h4"/></svg>`,
  options: `<svg ${ICON_ATTRS}><path d="M4 7h10"/><path d="M18 7h2"/><circle cx="16" cy="7" r="2"/><path d="M4 12h2"/><path d="M10 12h10"/><circle cx="8" cy="12" r="2"/><path d="M4 17h10"/><path d="M18 17h2"/><circle cx="16" cy="17" r="2"/></svg>`,
  fullscreen: `<svg ${ICON_ATTRS}><path d="M4 9V4h5"/><path d="M20 9V4h-5"/><path d="M4 15v5h5"/><path d="M20 15v5h-5"/></svg>`,
  close: `<svg ${ICON_ATTRS}><path d="M6 6l12 12"/><path d="M18 6L6 18"/></svg>`,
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
  if (eventTypes.has('landed') || eventTypes.has('splashdown')) return 'LANDED';
  if (state.orbitKind === 'elliptic' && Number.isFinite(state.perigeeM) && state.perigeeM > 150000) return 'ORBIT';
  const verticalSpeedMps = Number.isFinite(latest.verticalSpeedMps) ? latest.verticalSpeedMps : 0;
  const airborne = !state.clampsEngaged || eventTypes.has('liftoff');
  const altitudeM = Number.isFinite(state.altitudeM) ? state.altitudeM : 0;
  if (airborne) {
    if (verticalSpeedMps < 0 && altitudeM < 150000) return 'DESCENT';
    if (eventTypes.has('separation') || eventTypes.has('stage-separate') || eventTypes.has('fairing-split')) return 'STAGE 2';
    if (!eventTypes.has('liftoff') && altitudeM < 10 && Math.abs(verticalSpeedMps) < 0.5) return 'ON PAD';
    return 'ASCENT';
  }
  return 'ON PAD';
}

function subjectItems(cards, vehicleId) {
  if (!Array.isArray(cards) || cards.length === 0) return [];
  if (cards.length === 1) {
    return [{ id: cards[0].id, label: vehicleDisplayName(vehicleId) }];
  }
  const isFh = vehicleId === 'fh';
  return cards.map((card) => {
    const role = String(card.role ?? '').toUpperCase();
    const idText = String(card.id ?? '').toLowerCase();
    let label;
    if (role === 'STAGE 2') label = 'Stage 2';
    else if (isFh) {
      if (idText.includes(':sl-') || idText.includes('left')) label = 'Side L';
      else if (idText.includes(':sr-') || idText.includes('right')) label = 'Side R';
      else if (role === 'BOOSTER') label = 'Side L';
      else label = 'Core';
    } else if (role === 'STAGE 1' || role === 'BOOSTER' || role === 'VEHICLE') {
      label = 'Booster';
    } else {
      label = role ? role.replace(/_/g, ' ') : 'Body';
    }
    return { id: card.id, label };
  });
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
  let earthFixed = true;
  let trailsVisible = Boolean(engine.planetView?.trailsEnabled ?? true);
  let orbitVisible = Boolean(engine.planetView?.orbitsEnabled ?? true);
  let primaryKind = 'launch';
  let focusSignature = '';
  let subjectSignature = '';
  let viewpointSignature = '';
  let lastSeenRejectedCount = 0;
  let toastTimer = 0;

  // Session peak tracking for the Debrief modal.
  let peakSessionKey = null;
  let lastTickSeen = -1;
  let peakBaseAltitudeM = 0;
  let peakRelSpeedMps = 0;
  let peakInertialSpeedMps = 0;
  let maxQPa = 0;
  let initialPropellantKg = null;
  let debriefOpen = false;
  let debriefLogSignature = '';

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

  const debriefBtn = add(actions, 'button', {
    class: 'sp-btn sp-debrief-trigger',
    type: 'button',
    title: 'Flight debrief and event log (D)',
    'aria-label': 'Debrief',
    'aria-haspopup': 'dialog',
    'aria-expanded': 'false',
  });
  add(debriefBtn, 'span', { class: 'sp-ico', html: ICONS.debrief });
  add(debriefBtn, 'span', { class: 'sp-btn-label', text: 'Debrief' });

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

  /* ── direct 1-tap strip ─────────────────────────────────────────── */

  const strip = add(root, 'nav', { class: 'sp-strip', 'aria-label': 'Flight controls' });
  const addStripSep = () => add(strip, 'span', { class: 'sp-strip-sep', 'aria-hidden': 'true' });

  const subjectGroup = add(strip, 'div', { class: 'sp-strip-group sp-subjects', role: 'group', 'aria-label': 'Subject' });
  const subjectButtons = new Map();
  addStripSep();

  const scaleGroup = add(strip, 'div', { class: 'sp-strip-group', role: 'group', 'aria-label': 'Scale' });
  const localBtn = add(scaleGroup, 'button', {
    class: 'sp-strip-pill', type: 'button', 'aria-pressed': 'false', title: 'Local camera view', text: 'Local',
  });
  const planetBtn = add(scaleGroup, 'button', {
    class: 'sp-strip-pill', type: 'button', 'aria-pressed': 'false', title: 'Planet orbit view', text: 'Planet',
  });
  localBtn.addEventListener('click', () => setPlanetOrLocal('local'));
  planetBtn.addEventListener('click', () => setPlanetOrLocal('planet'));
  addStripSep();

  const cameraGroup = add(strip, 'div', { class: 'sp-strip-group', role: 'group', 'aria-label': 'Camera' });
  const chaseBtn = add(cameraGroup, 'button', {
    class: 'sp-strip-pill', type: 'button', 'aria-pressed': 'false', title: 'Chase camera', text: 'Chase',
  });
  const padBtn = add(cameraGroup, 'button', {
    class: 'sp-strip-pill', type: 'button', 'aria-pressed': 'false', title: 'Pad camera', text: 'Pad',
  });
  const onboardBtn = add(cameraGroup, 'button', {
    class: 'sp-strip-pill', type: 'button', 'aria-pressed': 'false', title: 'Onboard camera', text: 'Onboard',
  });
  const pressBtn = add(cameraGroup, 'button', {
    class: 'sp-strip-pill', type: 'button', 'aria-pressed': 'false', title: 'Spectator Press seat', text: 'Press',
  });
  chaseBtn.addEventListener('click', () => selectCameraMode('chase'));
  padBtn.addEventListener('click', () => selectCameraMode('pad'));
  onboardBtn.addEventListener('click', () => selectCameraMode('onboard'));
  pressBtn.addEventListener('click', () => selectPressViewpoint());

  const seatField = add(cameraGroup, 'label', { class: 'sp-seat-field', title: 'Spectator seat' });
  add(seatField, 'span', { class: 'sp-seat-label', text: 'Seats' });
  const seatSelect = add(seatField, 'select', { class: 'sp-select sp-seat-select', 'aria-label': 'Spectator seat' });
  seatField.hidden = true;
  seatSelect.addEventListener('change', () => {
    const id = seatSelect.value || null;
    if (!id) return;
    try {
      engine.setViewpoint(id);
      const vp = engine.getViewpoint?.();
      status(`seat: ${vp?.name ?? id}`);
    } catch (error) {
      status(`seat failed: ${error.message}`);
    }
    refresh();
  });
  addStripSep();

  const frameGroup = add(strip, 'div', { class: 'sp-strip-group', role: 'group', 'aria-label': 'Frame and visuals' });
  const frameBtn = add(frameGroup, 'button', {
    class: 'sp-strip-pill sp-frame-toggle', type: 'button', 'aria-pressed': 'true',
    title: 'Speed frame: Earth-fixed (tap for inertial ECI)', text: 'Earth-fixed',
  });
  const trailBtn = add(frameGroup, 'button', {
    class: 'sp-strip-pill', type: 'button', 'aria-pressed': 'true', title: 'Toggle planet trails', text: 'Trail',
  });
  const orbitBtn = add(frameGroup, 'button', {
    class: 'sp-strip-pill', type: 'button', 'aria-pressed': 'true', title: 'Toggle orbit lines', text: 'Orbit',
  });
  const unitKmhBtn = add(frameGroup, 'button', {
    class: 'sp-strip-pill', type: 'button', 'aria-pressed': 'true', title: 'Speed in km/h', text: 'km/h',
  });
  const unitMsBtn = add(frameGroup, 'button', {
    class: 'sp-strip-pill', type: 'button', 'aria-pressed': 'false', title: 'Speed in m/s', text: 'm/s',
  });
  frameBtn.addEventListener('click', () => {
    earthFixed = !earthFixed;
    status(earthFixed ? 'speed frame: Earth-fixed' : 'speed frame: inertial ECI');
    refresh();
  });
  trailBtn.addEventListener('click', () => {
    const next = !trailsVisible;
    try {
      const result = controller.setTrailsVisible(next);
      trailsVisible = typeof result === 'boolean' ? result : next;
      status(trailsVisible ? 'trails on' : 'trails off');
    } catch (error) {
      status(`trails failed: ${error.message}`);
    }
    refresh();
  });
  orbitBtn.addEventListener('click', () => {
    const next = !orbitVisible;
    try {
      const result = controller.setOrbitVisible(next);
      orbitVisible = typeof result === 'boolean' ? result : next;
      status(orbitVisible ? 'orbit lines on' : 'orbit lines off');
    } catch (error) {
      status(`orbit lines failed: ${error.message}`);
    }
    refresh();
  });
  unitKmhBtn.addEventListener('click', () => setSpeedUnit('kmh'));
  unitMsBtn.addEventListener('click', () => setSpeedUnit('ms'));
  addStripSep();

  const zoomGroup = add(strip, 'div', { class: 'sp-strip-group sp-zoom', role: 'group', 'aria-label': 'Zoom' });
  const zoomOutBtn = add(zoomGroup, 'button', {
    class: 'sp-strip-pill sp-zoom-pill', type: 'button', title: 'Zoom out', 'aria-label': 'Zoom out', text: '−',
  });
  const zoomResetBtn = add(zoomGroup, 'button', {
    class: 'sp-strip-pill sp-zoom-pill', type: 'button', title: 'Reset zoom', 'aria-label': 'Reset zoom', text: '•',
  });
  const zoomInBtn = add(zoomGroup, 'button', {
    class: 'sp-strip-pill sp-zoom-pill', type: 'button', title: 'Zoom in', 'aria-label': 'Zoom in', text: '+',
  });
  zoomOutBtn.addEventListener('click', () => zoomCamera(1.25));
  zoomResetBtn.addEventListener('click', () => resetZoom());
  zoomInBtn.addEventListener('click', () => zoomCamera(0.8));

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

  const focusGroup = add(optionsPop, 'div', { class: 'sp-group' });
  add(focusGroup, 'span', { class: 'sp-group-title', text: 'Focus target' });
  const focusField = add(focusGroup, 'label', { class: 'sp-field', title: 'Focus target' });
  add(focusField, 'span', { text: 'Camera focus' });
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

  const timeGroup = add(optionsPop, 'div', { class: 'sp-group' });
  add(timeGroup, 'span', { class: 'sp-group-title', text: 'Fast-forward' });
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

  const jumpRow = add(timeGroup, 'div', { class: 'sp-pop-row' });
  add(jumpRow, 'span', { class: 'sp-pop-label', text: 'Jump to' });
  const jumpSelect = add(jumpRow, 'select', {
    class: 'sp-select sp-jump-select', 'aria-label': 'Jump to scenario',
  });
  for (const [id, label] of Object.entries(SCENARIO_LABELS)) {
    add(jumpSelect, 'option', { value: id, text: label });
  }
  const jumpBtn = add(jumpRow, 'button', {
    class: 'sp-btn', type: 'button', text: 'Jump', title: 'Load the selected scenario',
  });
  jumpBtn.addEventListener('click', () => jumpToScenario(jumpSelect.value));

  const flightGroup = add(optionsPop, 'div', { class: 'sp-group' });
  add(flightGroup, 'span', { class: 'sp-group-title', text: 'Flight sequence backups' });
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
    ['E', 'Earth-fixed / Inertial'],
    ['P', 'Planet / Local view'],
    ['D', 'Debrief'],
    ['H', 'Hide / show HUD'],
    ['F', 'Fullscreen'],
    ['Esc', 'Close overlays'],
  ]) {
    const line = add(shortcutList, 'div', { class: 'sp-shortcut' });
    add(line, 'kbd', { text: key });
    add(line, 'span', { text: label });
  }

  /* ── Debrief modal ──────────────────────────────────────────────── */

  const debrief = add(root, 'div', {
    class: 'sp-debrief hidden', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Flight debrief',
  });
  const debriefScrim = add(debrief, 'div', { class: 'sp-debrief-scrim', 'aria-hidden': 'true' });
  debriefScrim.addEventListener('click', () => setDebriefOpen(false));
  const debriefPanel = add(debrief, 'section', { class: 'sp-debrief-panel' });
  const debriefHead = add(debriefPanel, 'header', { class: 'sp-debrief-head' });
  const debriefHeading = add(debriefHead, 'div', { class: 'sp-debrief-headings' });
  add(debriefHeading, 'h2', { class: 'sp-debrief-title', text: 'Debrief' });
  const debriefSubtitle = add(debriefHeading, 'span', { class: 'sp-debrief-subtitle', text: '' });
  const debriefCloseBtn = add(debriefHead, 'button', {
    class: 'sp-debrief-close', type: 'button', title: 'Close debrief', 'aria-label': 'Close debrief',
  });
  add(debriefCloseBtn, 'span', { class: 'sp-ico', html: ICONS.close });
  debriefCloseBtn.addEventListener('click', () => setDebriefOpen(false));

  const debriefBody = add(debriefPanel, 'div', { class: 'sp-debrief-body' });
  const debriefSummary = add(debriefBody, 'div', { class: 'sp-debrief-grid' });
  const DEBRIEF_CELLS = [
    Object.freeze({ key: 'status', label: 'Mission status' }),
    Object.freeze({ key: 'duration', label: 'Flight duration' }),
    Object.freeze({ key: 'peakAlt', label: 'Peak base altitude' }),
    Object.freeze({ key: 'peakSpeed', label: 'Peak speed' }),
    Object.freeze({ key: 'maxQ', label: 'Max-Q' }),
    Object.freeze({ key: 'consumed', label: 'Propellant consumed' }),
    Object.freeze({ key: 'vehicle', label: 'Vehicle / site' }),
  ];
  const debriefCells = {};
  const debriefLabels = {};
  for (const cellDef of DEBRIEF_CELLS) {
    const cell = add(debriefSummary, 'div', { class: 'sp-debrief-cell' });
    const labelEl = add(cell, 'span', { class: 'sp-debrief-cell-label', text: cellDef.label });
    const valueEl = add(cell, 'span', { class: 'sp-debrief-cell-value', text: '—' });
    debriefCells[cellDef.key] = valueEl;
    debriefLabels[cellDef.key] = labelEl;
  }
  const debriefLogWrap = add(debriefBody, 'div', { class: 'sp-debrief-log-wrap' });
  add(debriefLogWrap, 'h3', { class: 'sp-debrief-log-title', text: 'Event log' });
  const debriefLog = add(debriefLogWrap, 'div', { class: 'sp-debrief-log' });

  function setDebriefOpen(open) {
    debriefOpen = Boolean(open);
    debrief.classList.toggle('hidden', !debriefOpen);
    debriefBtn.classList.toggle('is-active', debriefOpen);
    debriefBtn.setAttribute('aria-expanded', String(debriefOpen));
    if (debriefOpen) {
      closePopovers();
      refresh();
      debriefCloseBtn.focus?.();
    }
  }
  debriefBtn.addEventListener('click', () => setDebriefOpen(!debriefOpen));

  /* ── popover management ─────────────────────────────────────────── */

  const popovers = [optionsPop, shortcutsPop];

  function syncPopAria() {
    const pairs = [[optionsBtn, optionsPop], [shortcutsBtn, shortcutsPop]];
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

  optionsBtn.addEventListener('click', () => togglePop(optionsPop));

  /* ── Bottom broadcast deck ──────────────────────────────────────── */

  const deck = add(root, 'footer', { class: 'sp-deck' });
  const metrics = add(deck, 'div', { class: 'sp-metrics' });

  const speedBtn = add(metrics, 'button', {
    class: 'sp-metric sp-speed-toggle', type: 'button',
    title: 'Toggle speed units (U)', 'aria-label': 'Speed - toggle units',
  });
  const speedLabel = add(speedBtn, 'span', { class: 'sp-metric-label' });
  add(speedLabel, 'span', { class: 'sp-metric-label-text', text: 'SPEED' });
  const frameTag = add(speedLabel, 'span', { class: 'sp-frame-tag', text: 'EF' });
  const speedBody = add(speedBtn, 'span', { class: 'sp-metric-body' });
  const speedValueRow = add(speedBody, 'span', { class: 'sp-metric-value-row' });
  const speedMain = add(speedValueRow, 'span', { class: 'sp-metric-value', text: '0.0' });
  const speedUnitNode = add(speedValueRow, 'span', { class: 'sp-metric-unit', text: 'km/h' });
  const speedSub = add(speedBody, 'span', { class: 'sp-metric-sub', text: '0.0 m/s' });
  speedBtn.addEventListener('click', () => toggleSpeedUnit());

  const altMetric = add(metrics, 'div', { class: 'sp-metric' });
  const altLabel = add(altMetric, 'span', { class: 'sp-metric-label' });
  add(altLabel, 'span', { class: 'sp-metric-label-text', text: 'ALTITUDE' });
  const altBody = add(altMetric, 'span', { class: 'sp-metric-body' });
  const altValueRow = add(altBody, 'span', { class: 'sp-metric-value-row' });
  const altMain = add(altValueRow, 'span', { class: 'sp-metric-value', text: '5' });
  const altUnitNode = add(altValueRow, 'span', { class: 'sp-metric-unit', text: 'm' });
  const altSub = add(altBody, 'span', { class: 'sp-metric-sub', text: '0 m AGL · 5 m MSL' });

  const propMetric = add(metrics, 'div', { class: 'sp-metric sp-prop' });
  const propLabel = add(propMetric, 'span', { class: 'sp-metric-label' });
  add(propLabel, 'span', { class: 'sp-metric-label-text', text: 'FUEL' });
  const propBody = add(propMetric, 'span', { class: 'sp-metric-body' });
  const propLine = add(propBody, 'span', { class: 'sp-prop-line' });
  const propPct = add(propLine, 'span', { class: 'sp-metric-value', text: '100.0' });
  add(propLine, 'span', { class: 'sp-metric-unit', text: '%' });
  const propTons = add(propLine, 'span', { class: 'sp-prop-tons', text: '0.0 t' });
  const propBar = add(propBody, 'span', { class: 'sp-prop-bar' });
  const propFill = add(propBar, 'span', { class: 'sp-prop-fill' });

  const center = add(deck, 'div', { class: 'sp-center' });
  const clockRow = add(center, 'div', { class: 'sp-clock-row' });
  const clockMain = add(clockRow, 'span', { class: 'sp-clock', text: 'T- 00:00:00' });
  const warpGroup = add(clockRow, 'div', { class: 'sp-warp', role: 'group', 'aria-label': 'Time warp' });
  const warpButtons = [];
  for (const scale of WARP_PRESETS) {
    const btn = add(warpGroup, 'button', {
      class: 'sp-warp-pill', type: 'button', 'aria-pressed': 'false',
      title: `Time warp ${scale}×`, text: `${scale}×`,
    });
    warpButtons.push({ scale, btn });
    btn.addEventListener('click', () => setWarp(scale));
  }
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
  const basalLabel = add(dial, 'span', { class: 'sp-basal-label', text: '0/9' });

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

  function switchSubject(bodyId, label) {
    try {
      try { engine.setViewpoint(null); } catch { /* viewpoint already cleared */ }
      controller.takeControl(bodyId);
      controller.setCameraMode('chase');
      status(`following ${label}`);
    } catch (error) {
      status(`subject failed: ${error.message}`);
    }
    refresh();
  }

  function currentSiteId(state) {
    return controller.scenario?.meta?.siteId
      ?? (state?.vehicleId === 'fh' ? 'launch-fh-fl' : 'launch-f9-fl');
  }

  function siteViewpoints(state) {
    let all = [];
    try { all = engine.listViewpoints?.() ?? []; } catch { all = []; }
    const siteId = currentSiteId(state);
    const forSite = all.filter((vp) => vp?.siteId === siteId);
    return forSite.length > 0 ? forSite : all;
  }

  function selectPressViewpoint() {
    const state = controller.getUiState();
    const viewpoints = siteViewpoints(state);
    if (viewpoints.length === 0) {
      status('no spectator seats for this site');
      return;
    }
    const chosenId = seatSelect.value;
    const chosen = viewpoints.find((vp) => vp.id === chosenId) ?? viewpoints[0];
    try {
      engine.setViewpoint(chosen.id);
      status(`seat: ${chosen.name ?? chosen.id}`);
    } catch (error) {
      status(`seat failed: ${error.message}`);
    }
    refresh();
  }

  function syncViewpoints(state) {
    const viewpoints = siteViewpoints(state);
    const signature = `${currentSiteId(state)}::${viewpoints.map((vp) => vp.id).join('|')}`;
    if (signature !== viewpointSignature) {
      viewpointSignature = signature;
      seatSelect.replaceChildren();
      for (const vp of viewpoints) {
        add(seatSelect, 'option', { value: vp.id, text: vp.name ?? vp.id });
      }
      seatField.hidden = viewpoints.length <= 1;
    }
    let activeId = null;
    try { activeId = engine.getViewpoint?.()?.id ?? null; } catch { activeId = null; }
    if (activeId && viewpoints.some((vp) => vp.id === activeId)) {
      if (seatSelect.value !== activeId) seatSelect.value = activeId;
    } else if (viewpoints.length > 0 && !seatSelect.value) {
      seatSelect.value = viewpoints[0].id;
    }
    return { viewpoints, activeId };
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

  function setWarp(scale) {
    try {
      controller.setTimeScale(scale);
      status(`time warp ${scale}×`);
    } catch (error) {
      status(`time warp failed: ${error.message}`);
    }
    refresh();
  }

  function setSpeedUnit(unit) {
    speedUnit = unit === 'ms' ? 'ms' : 'kmh';
    status(speedUnit === 'kmh' ? 'units: km/h' : 'units: m/s');
    refresh();
  }

  function toggleSpeedUnit() {
    setSpeedUnit(speedUnit === 'kmh' ? 'ms' : 'kmh');
  }

  function zoomCamera(factor) {
    try {
      controller.zoomBy(factor);
      status(factor > 1 ? 'zoomed out' : 'zoomed in');
    } catch (error) {
      status(`zoom failed: ${error.message}`);
    }
  }

  function resetZoom() {
    try {
      const viewMode = engine.getViewMode?.() ?? controller.getUiState().viewMode ?? 'local';
      const target = viewMode === 'planet' ? PLANET_ZOOM.defaultM : LOCAL_ZOOM.defaultM;
      if (engine.cameraRig && typeof engine.cameraRig.setDistance === 'function') {
        engine.cameraRig.setDistance(target);
      } else {
        controller.zoomBy(1);
      }
      status('zoom reset');
    } catch (error) {
      status(`zoom reset failed: ${error.message}`);
    }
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

  function resetPeaks(nextKey = null) {
    peakSessionKey = nextKey;
    lastTickSeen = -1;
    peakBaseAltitudeM = 0;
    peakRelSpeedMps = 0;
    peakInertialSpeedMps = 0;
    maxQPa = 0;
    initialPropellantKg = null;
    debriefLogSignature = '';
  }

  function loadScenarioUi(scenarioId, vehicleId) {
    const vid = vehicleId === 'fh' ? 'fh' : 'f9b5';
    const scenario = SCENARIO_LABELS[scenarioId] ? scenarioId : 'pad-ready';
    controller.loadScenario(scenario, { vehicleId: vid });
    const bodyId = controller.getUiState().activeBodyId ?? controller.session?.activeBodyId ?? null;
    if (bodyId) controller.setFocusBody(bodyId);
    try { engine.setViewpoint(null); } catch { /* viewpoint already cleared */ }
    controller.setCameraMode('cinematic');
    missionTitle = `${vehicleDisplayName(vid)} · ${SCENARIO_LABELS[scenario] ?? scenario}`;
    titleEl.textContent = missionTitle;
    subjectSignature = '';
    focusSignature = '';
    viewpointSignature = '';
    resetPeaks();
    return scenario;
  }

  function resetOnPad(vehicleId) {
    const vid = vehicleId === 'fh' ? 'fh' : 'f9b5';
    try {
      loadScenarioUi('pad-ready', vid);
      status(`${vehicleDisplayName(vid)} reset on pad`);
    } catch (error) {
      status(`reset failed: ${error.message}`);
    }
    refresh();
  }

  function jumpToScenario(scenarioId) {
    const vid = controller.getUiState().vehicleId === 'fh' ? 'fh' : 'f9b5';
    try {
      const loaded = loadScenarioUi(scenarioId, vid);
      status(`scenario: ${SCENARIO_LABELS[loaded] ?? loaded}`);
    } catch (error) {
      status(`jump failed: ${error.message}`);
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
    if (key === 'Escape' || key === 'Esc') {
      if (debriefOpen) setDebriefOpen(false);
      else closePopovers();
      return;
    }
    if (key === 'd' || key === 'D') {
      setDebriefOpen(!debriefOpen);
      return;
    }
    if (debriefOpen) return;
    if (key === ' ') {
      event.preventDefault?.();
      playBtn.click();
    } else if (key === 'l' || key === 'L') {
      if (primaryKind === 'launch') runPrimary();
      else status('launch is available on pad only');
    } else if (key === 'u' || key === 'U') {
      toggleSpeedUnit();
    } else if (key === 'e' || key === 'E') {
      frameBtn.click();
    } else if (key === 'p' || key === 'P') {
      togglePlanetView();
    } else if (key === 'h' || key === 'H') {
      setHudVisible(!hudVisible);
    } else if (key === 'f' || key === 'F') {
      toggleFullscreen();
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

  function syncSubjects(cards, state) {
    const signature = `${state.vehicleId}::${cards.map((card) => `${card.id}:${card.role}`).join('|')}`;
    if (signature !== subjectSignature) {
      subjectSignature = signature;
      subjectButtons.clear();
      subjectGroup.replaceChildren();
      for (const item of subjectItems(cards, state.vehicleId)) {
        const btn = add(subjectGroup, 'button', {
          class: 'sp-strip-pill sp-subject-pill',
          type: 'button',
          'aria-pressed': 'false',
          title: `Follow ${item.label}`,
          text: item.label,
          dataset: { bodyId: item.id },
        });
        btn.addEventListener('click', () => switchSubject(item.id, item.label));
        subjectButtons.set(item.id, btn);
      }
    }
    const controlledId = state.controlledBodyId ?? state.activeBodyId ?? null;
    for (const [id, btn] of subjectButtons) {
      const on = id === controlledId;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', String(on));
    }
  }

  function updateDebrief({ state, events, ext, cards, timeS, liftoff, phase }) {
    const siteId = currentSiteId(state);
    let siteName = siteId;
    try { siteName = controller.sites?.get?.(siteId)?.name ?? siteId; } catch { siteName = siteId; }
    const vehicleName = vehicleDisplayName(state.vehicleId);
    debriefSubtitle.textContent = `${vehicleName} · ${siteName}`;

    const statusText = phase === 'CRASHED' && state.crashReason
      ? `CRASHED · ${state.crashReason}`
      : phase;
    debriefCells.status.textContent = statusText;
    debriefCells.status.classList.toggle('is-danger', phase === 'CRASHED');
    debriefCells.status.classList.toggle('is-good', phase === 'LANDED' || phase === 'ORBIT');

    debriefCells.duration.textContent = liftoff
      ? clockText(timeS - liftoff.timeS, 'T+')
      : 'Pre-launch';

    const alt = formatAltitude(peakBaseAltitudeM);
    debriefCells.peakAlt.textContent = `${alt.value} ${alt.unit}`;

    const peakSpeedMps = earthFixed ? peakRelSpeedMps : peakInertialSpeedMps;
    const speed = formatSpeed(peakSpeedMps, speedUnit);
    debriefCells.peakSpeed.textContent = `${speed.value} ${speed.unit}`;
    debriefLabels.peakSpeed.textContent = `Peak speed · ${earthFixed ? 'Earth-fixed' : 'Inertial ECI'}`;

    const qText = maxQPa >= 1000 ? `${(maxQPa / 1000).toFixed(2)} kPa` : `${group(maxQPa)} Pa`;
    debriefCells.maxQ.textContent = qText;

    const totalPropellantKg = cards.reduce((sum, card) => sum + (Number.isFinite(card.propellantKg) ? card.propellantKg : 0), 0);
    const consumedKg = initialPropellantKg === null
      ? 0
      : Math.max(0, initialPropellantKg - totalPropellantKg);
    debriefCells.consumed.textContent = `${(consumedKg / 1000).toFixed(1)} t · ${group(consumedKg)} kg`;

    debriefCells.vehicle.textContent = `${vehicleName} · ${siteName}`;

    const sorted = [...events].sort((a, b) => (a.timeS ?? 0) - (b.timeS ?? 0));
    const last = sorted[sorted.length - 1];
    const logSig = `${sorted.length}:${last?.tick ?? -1}:${last?.type ?? ''}`;
    if (logSig !== debriefLogSignature) {
      debriefLogSignature = logSig;
      debriefLog.replaceChildren();
      if (sorted.length === 0) {
        add(debriefLog, 'div', { class: 'sp-debrief-empty', text: 'No flight events recorded yet.' });
      } else {
        for (const ev of sorted) {
          const row = add(debriefLog, 'div', {
            class: 'sp-debrief-event',
            dataset: { severity: ev.severity ?? 'info' },
          });
          add(row, 'span', { class: 'sp-debrief-event-time', text: eventClock(ev, liftoff) });
          add(row, 'span', {
            class: 'sp-debrief-event-type',
            text: String(ev.type ?? 'event').replace(/[-_]/g, ' ').toUpperCase(),
          });
          add(row, 'span', { class: 'sp-debrief-event-msg', text: ev.message ?? ev.type ?? 'event' });
        }
      }
    }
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

    /* telemetry + per-body cards */
    let ext = null;
    try { ext = controller.getExtendedTelemetry?.() ?? null; } catch { ext = null; }
    let cards = [];
    try { cards = controller.getBodiesSummary?.() ?? []; } catch { cards = []; }

    /* strip: subject / scale / camera / frame / visuals / units */
    syncSubjects(cards, state);

    const viewMode = state.viewMode ?? engine.getViewMode?.() ?? 'local';
    const planetOn = viewMode === 'planet';
    localBtn.classList.toggle('is-active', !planetOn);
    localBtn.setAttribute('aria-pressed', String(!planetOn));
    planetBtn.classList.toggle('is-active', planetOn);
    planetBtn.setAttribute('aria-pressed', String(planetOn));

    const cameraMode = state.cameraMode ?? engine.getCameraMode?.() ?? 'cinematic';
    const { viewpoints, activeId: activeViewpointId } = syncViewpoints(state);
    const pressActive = activeViewpointId !== null && activeViewpointId !== undefined
      && (viewpoints.length === 0 || viewpoints.some((vp) => vp.id === activeViewpointId));
    const cameraStates = [
      [chaseBtn, activeViewpointId === null && cameraMode === 'chase'],
      [padBtn, activeViewpointId === null && cameraMode === 'pad'],
      [onboardBtn, activeViewpointId === null && cameraMode === 'onboard'],
      [pressBtn, pressActive],
    ];
    for (const [btn, on] of cameraStates) {
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', String(on));
    }

    frameBtn.textContent = earthFixed ? 'Earth-fixed' : 'Inertial';
    frameBtn.classList.toggle('is-active', earthFixed);
    frameBtn.setAttribute('aria-pressed', String(earthFixed));
    frameBtn.title = earthFixed
      ? 'Speed frame: Earth-fixed (tap for inertial ECI)'
      : 'Speed frame: inertial ECI (tap for Earth-fixed)';

    const trailsNow = Boolean(engine.planetView?.trailsEnabled ?? trailsVisible);
    trailsVisible = trailsNow;
    trailBtn.classList.toggle('is-active', trailsNow);
    trailBtn.setAttribute('aria-pressed', String(trailsNow));
    const orbitsNow = Boolean(engine.planetView?.orbitsEnabled ?? orbitVisible);
    orbitVisible = orbitsNow;
    orbitBtn.classList.toggle('is-active', orbitsNow);
    orbitBtn.setAttribute('aria-pressed', String(orbitsNow));

    unitKmhBtn.classList.toggle('is-active', speedUnit === 'kmh');
    unitKmhBtn.setAttribute('aria-pressed', String(speedUnit === 'kmh'));
    unitMsBtn.classList.toggle('is-active', speedUnit === 'ms');
    unitMsBtn.setAttribute('aria-pressed', String(speedUnit === 'ms'));

    syncFocusOptions(state);

    /* options popover state */
    const vehicleId = state.vehicleId === 'fh' ? 'fh' : 'f9b5';
    f9Btn.classList.toggle('is-active', vehicleId === 'f9b5');
    f9Btn.setAttribute('aria-pressed', String(vehicleId === 'f9b5'));
    fhBtn.classList.toggle('is-active', vehicleId === 'fh');
    fhBtn.setAttribute('aria-pressed', String(vehicleId === 'fh'));
    if (SCENARIO_LABELS[state.scenarioId] && doc.activeElement !== jumpSelect) {
      jumpSelect.value = state.scenarioId;
    }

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

    /* honest metrics */
    const relSpeedMps = Number.isFinite(ext?.speedRelativeMps) ? ext.speedRelativeMps : 0;
    const inertialSpeedMps = Number.isFinite(ext?.speedInertialMps)
      ? ext.speedInertialMps
      : (Number.isFinite(latest.speedMps) ? latest.speedMps : (Number.isFinite(state.speedMps) ? state.speedMps : 0));
    const activeSpeedMps = earthFixed ? relSpeedMps : inertialSpeedMps;
    const speedPrimary = formatSpeed(activeSpeedMps, speedUnit);
    const speedSecondary = formatSpeed(activeSpeedMps, speedUnit === 'kmh' ? 'ms' : 'kmh');
    speedMain.textContent = speedPrimary.value;
    speedUnitNode.textContent = speedPrimary.unit;
    speedSub.textContent = `${speedSecondary.value} ${speedSecondary.unit}`;
    frameTag.textContent = earthFixed ? 'EF' : 'ECI';
    frameTag.classList.toggle('is-inertial', !earthFixed);
    speedBtn.title = `${earthFixed ? 'Earth-fixed' : 'Inertial ECI'} speed ${speedPrimary.value} ${speedPrimary.unit} - toggle units (U)`;
    speedBtn.setAttribute('aria-label', `Speed ${speedPrimary.value} ${speedPrimary.unit}, ${earthFixed ? 'Earth-fixed' : 'Inertial ECI'} frame, toggle units`);

    const baseAltitudeM = Number.isFinite(ext?.baseAltitudeM)
      ? ext.baseAltitudeM
      : (Number.isFinite(latest.altitudeM) ? latest.altitudeM : (Number.isFinite(state.altitudeM) ? state.altitudeM : 0));
    const aglM = Number.isFinite(ext?.aglM) ? Math.max(0, ext.aglM) : Math.max(0, baseAltitudeM);
    const groundAltM = Number.isFinite(ext?.groundAltitudeM) ? ext.groundAltitudeM : 0;
    const alt = formatAltitude(baseAltitudeM);
    altMain.textContent = alt.value;
    altUnitNode.textContent = alt.unit;
    if (baseAltitudeM < 10000) {
      const aglText = `${group(aglM)} m AGL`;
      altSub.textContent = (baseAltitudeM < 1000 || aglM < 100)
        ? `${aglText} · ${group(groundAltM)} m MSL`
        : aglText;
    } else {
      altSub.textContent = `${(aglM / 1000).toFixed(1)} km AGL`;
    }

    const fuelFraction = clamp01(Number.isFinite(ext?.tankFillFraction)
      ? ext.tankFillFraction
      : (Number.isFinite(ext?.propellantFraction) ? ext.propellantFraction : 0));
    const totalPropellantKg = cards.reduce((sum, card) => sum + (Number.isFinite(card.propellantKg) ? card.propellantKg : 0), 0);
    const fuelKg = Number.isFinite(ext?.propellantKg)
      ? ext.propellantKg
      : (Number.isFinite(state.propellantMassKg) ? state.propellantMassKg : totalPropellantKg);
    const fuelPct = fuelFraction * 100;
    propPct.textContent = fuelPct.toFixed(1);
    propTons.textContent = `${(fuelKg / 1000).toFixed(1)} t`;
    propFill.style.width = `${fuelPct.toFixed(1)}%`;

    /* clock, milestones, arc */
    const timeS = Number.isFinite(latest.timeS) ? latest.timeS : (Number.isFinite(state.timeS) ? state.timeS : 0);
    const liftoff = events.find((event) => event.type === 'liftoff') ?? null;
    clockMain.textContent = liftoff
      ? clockText(timeS - liftoff.timeS, 'T+')
      : clockText(Math.max(0, -timeS), 'T-');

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

    /* engine basal bezel */
    let basal = null;
    try {
      basal = controller.getEngineBasalSnapshot?.() ?? null;
      renderEngineBasalView(basalCanvas, basal);
    } catch { basal = null; }
    const ignited = Number.isFinite(basal?.ignitedCount) ? basal.ignitedCount : 0;
    const total = Number.isFinite(basal?.totalCount) && basal.totalCount > 0
      ? basal.totalCount
      : (vehicleId === 'fh' ? 27 : 9);
    basalLabel.textContent = `${ignited}/${total}`;

    /* session peaks + debrief */
    const sessionKey = `${state.scenarioId}|${state.vehicleId}`;
    if (sessionKey !== peakSessionKey || (lastTickSeen >= 0 && state.tick < lastTickSeen)) {
      resetPeaks(sessionKey);
    }
    peakSessionKey = sessionKey;
    lastTickSeen = state.tick;
    if (initialPropellantKg === null && totalPropellantKg > 0) initialPropellantKg = totalPropellantKg;
    if (Number.isFinite(ext?.baseAltitudeM)) peakBaseAltitudeM = Math.max(peakBaseAltitudeM, ext.baseAltitudeM);
    if (Number.isFinite(ext?.speedRelativeMps)) peakRelSpeedMps = Math.max(peakRelSpeedMps, ext.speedRelativeMps);
    if (Number.isFinite(ext?.speedInertialMps)) peakInertialSpeedMps = Math.max(peakInertialSpeedMps, ext.speedInertialMps);
    const qPa = Number.isFinite(ext?.dynamicPressurePa)
      ? ext.dynamicPressurePa
      : (Number.isFinite(latest.dynamicPressurePa) ? latest.dynamicPressurePa : 0);
    maxQPa = Math.max(maxQPa, qPa);

    if (debriefOpen) {
      updateDebrief({ state, events, ext, cards, timeS, liftoff, phase });
    }

    return {
      speedMps: activeSpeedMps,
      speedRelativeMps: relSpeedMps,
      speedInertialMps: inertialSpeedMps,
      altitudeM: baseAltitudeM,
      baseAltitudeM,
      aglM,
      tankFillFraction: fuelFraction,
      earthFixed,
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
    strip,
    deck,
    debrief,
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
    openDebrief: () => setDebriefOpen(true),
    closeDebrief: () => setDebriefOpen(false),
    get primaryKind() { return primaryKind; },
    get speedUnit() { return speedUnit; },
    get earthFixed() { return earthFixed; },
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
