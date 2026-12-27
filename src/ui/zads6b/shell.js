/**
 * ZADS-6B "Window, not Dashboard" flight shell.
 *
 * Mounts the translucent edge overlay over the 3D canvas. It talks only to the FlightPort,
 * the pure store/selectors/command tracker and the shared compass/reticle/dom helpers.
 */

import { el } from '../panels/dom.js';
import { createCompassTape } from '../compass-tape.js';
import { createTargetIndicator } from '../target-indicator.js';
import { DENSITIES, createFlightStore, normalizeDensity } from './store.js';
import { createCommandTracker } from './commands.js';
import { selectDisplayModel } from './select.js';
import { createRosterWidget } from './widgets/roster.js';
import { createReadoutsWidget, setText } from './widgets/readouts.js';
import { createControlsWidget } from './widgets/controls.js';
import { createTimelineWidget } from './widgets/timeline.js';
import { createDeckWidget } from './widgets/deck.js';
import { attachFlightKeyboard } from './input/keyboard.js';

const WARP_STEPS = Object.freeze([1, 2, 5]);
const DENSITY_LABELS = Object.freeze({ cinema: 'Cinema', fly: 'Fly', engineer: 'Engineer' });
const MAX_ENGINEER_EVENTS = 6;

function formatDeg(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `${Math.round(value)}°` : '—';
}

function formatSignedDeg(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const rounded = Math.round(value);
  return `${rounded >= 0 ? '+' : ''}${rounded}°`;
}

function formatKg(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(1)} kg` : '—';
}

function isTypingTarget(target) {
  if (!target) return false;
  const tag = String(target.tagName ?? '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable === true;
}

const FRAME_STALE_MS = 150;

export function mountFlightShell({
  root,
  port,
  canvas = null,
  initialDensity = 'fly',
  renderEngine = null,
  onAudioToggle = null,
  getAudioStatus = null,
  doc = root?.ownerDocument ?? globalThis.document,
  win = globalThis.window ?? null,
} = {}) {
  if (!root || typeof root.append !== 'function') {
    throw new TypeError('mountFlightShell: root element is required');
  }
  if (!port || typeof port.telemetry !== 'function') {
    throw new TypeError('mountFlightShell: a FlightPort is required');
  }
  const ownerDoc = doc;
  const host = { ownerDocument: ownerDoc };
  const windowObj = win ?? ownerDoc?.defaultView ?? null;

  const initialTelemetry = port.telemetry();
  const store = createFlightStore({
    density: initialDensity,
    stickId: initialTelemetry?.time?.controlledBodyId ?? null,
    lens: port.lens(),
  });
  const commands = createCommandTracker();

  const rawSites = typeof port.sites === 'function' ? port.sites() : [];
  store.setSites((Array.isArray(rawSites) ? rawSites : []).map((site) => ({
    id: site.id,
    label: site.label ?? site.name ?? site.id,
    kind: site.kind ?? site.type ?? 'site',
  })));

  const shellEl = el(host, 'div', {
    class: 'z6b-shell',
    dataset: { density: store.getState().density },
  });

  // ── Top bar ───────────────────────────────────────────────────────────
  const topbar = el(host, 'header', { class: 'z6b-topbar' });
  const statusPill = el(host, 'div', { class: 'z6b-status-pill' });
  const metEl = el(host, 'span', { class: 'z6b-met', text: 'T+—' });
  const phaseEl = el(host, 'span', { class: 'z6b-phase', text: 'PAD' });
  statusPill.append(metEl, phaseEl);

  const controls = el(host, 'div', { class: 'z6b-controls' });
  const pitchPill = el(host, 'span', { class: 'z6b-pitch-pill', text: 'P —' });
  const pauseBtn = el(host, 'button', { class: 'z6b-pause-btn', type: 'button', text: '▶', 'aria-label': 'Play or pause' });
  const warpBtn = el(host, 'button', { class: 'z6b-warp-btn', type: 'button', text: '1×', 'aria-label': 'Time warp' });
  const audioBtn = el(host, 'button', {
    class: 'z6b-audio-btn',
    type: 'button',
    text: '🔇 Tap for sound',
    'aria-label': 'Unlock sound',
  });
  const densityBtn = el(host, 'button', {
    class: 'z6b-density-btn',
    type: 'button',
    text: DENSITY_LABELS[store.getState().density],
    'aria-label': 'Cycle density mode',
  });
  controls.append(pitchPill, pauseBtn, warpBtn, audioBtn, densityBtn);
  topbar.append(statusPill, controls);

  // ── Shared compass + roster + hero readouts ──────────────────────────
  const compass = createCompassTape(ownerDoc);
  compass.setVisible(true);

  const rosterWidget = createRosterWidget(ownerDoc, { port, store });
  const readoutsWidget = createReadoutsWidget(ownerDoc);

  // ── Flight controls, unified deck, timeline & keyboard (ZADS-6B-3) ───
  const controlsWidget = createControlsWidget(ownerDoc, { port, commands, store });
  const deckWidget = createDeckWidget(ownerDoc, { port, commands, store });
  const timelineWidget = createTimelineWidget(ownerDoc, {
    port,
    onReplayModeChange: (active) => {
      shellEl.classList.toggle('is-replay-select', Boolean(active));
    },
  });
  statusPill.setAttribute('role', 'button');
  statusPill.setAttribute('tabindex', '0');
  statusPill.setAttribute('aria-label', 'Open Honest Spec Plate');
  statusPill.addEventListener('click', () => { deckWidget.openSpecPlate(); });

  // ── Engineer inspector ────────────────────────────────────────────────
  const engineerZone = el(host, 'aside', { class: 'z6b-engineer-zone', 'aria-label': 'Engineer inspector' });
  const engineerTitle = el(host, 'div', { class: 'z6b-eng-title', text: 'Engineer' });
  engineerZone.append(engineerTitle);
  const engValues = new Map();
  function addEngRow(field, label) {
    const row = el(host, 'div', { class: 'z6b-eng-row' });
    const key = el(host, 'span', { class: 'z6b-eng-key', text: label });
    const value = el(host, 'span', { class: 'z6b-eng-value', text: '—' });
    value.dataset.field = field;
    row.append(key, value);
    engineerZone.append(row);
    engValues.set(field, value);
    return value;
  }
  addEngRow('tick', 'TICK');
  addEngRow('epoch', 'EPOCH');
  addEngRow('hdg', 'HDG');
  addEngRow('pitch', 'PITCH');
  addEngRow('roll', 'ROLL');
  addEngRow('lox', 'LOX');
  addEngRow('rp1', 'RP-1');
  addEngRow('gn2', 'GN2');
  const eventsTitle = el(host, 'div', { class: 'z6b-eng-title', text: 'Recent events' });
  const eventsBox = el(host, 'div', { class: 'z6b-events' });
  const eventRows = [];
  for (let i = 0; i < MAX_ENGINEER_EVENTS; i += 1) {
    const row = el(host, 'div', { class: 'z6b-event-row hidden', text: '' });
    eventsBox.append(row);
    eventRows.push(row);
  }
  engineerZone.append(eventsTitle, eventsBox);

  // ── Reused controlled-body reticle / off-screen arrow ────────────────
  const targetIndicator = createTargetIndicator(ownerDoc, {
    onFocusControlled: () => {
      port.setViewpoint?.(null);
      const id = store.getState().stickId;
      if (id) port.setLens({ kind: 'body', id });
    },
  });

  const zoomBox = el(host, 'div', { class: 'z6b-zoom' });
  const zoomDist = el(host, 'span', { class: 'z6b-zoom-dist' });
  const zoomInput = el(host, 'input', { class: 'z6b-zoom-range', type: 'range', 'aria-label': 'Spectator zoom' });
  zoomInput.setAttribute?.('min', '0');
  zoomInput.setAttribute?.('max', '1000');
  const zoomAuto = el(host, 'button', { class: 'z6b-zoom-auto', type: 'button', text: 'AUTO' });
  zoomInput.addEventListener?.('input', () => {
    renderEngine?.cameraRig?.setSpectatorZoom?.(Number(zoomInput.value) / 1000);
  });
  zoomAuto.addEventListener?.('click', () => renderEngine?.cameraRig?.setSpectatorZoom?.(null));
  zoomBox.append(zoomDist, zoomInput, zoomAuto);
  zoomBox.hidden = true;

  function refreshZoom() {
    const zoom = renderEngine?.cameraRig?.getSpectatorZoom?.() ?? null;
    zoomBox.hidden = !zoom;
    if (!zoom) return;
    const m = zoom.distanceM;
    const label = m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`;
    if (zoomDist.textContent !== label) zoomDist.textContent = label;
    zoomInput.value = String(Math.round(zoom.level * 1000));
    zoomAuto.setAttribute?.('aria-pressed', String(zoom.auto));
  }

  shellEl.append(
    zoomBox,
    topbar,
    compass.element,
    rosterWidget.element,
    readoutsWidget.element,
    engineerZone,
    controlsWidget.element,
    timelineWidget.element,
    deckWidget.element,
    targetIndicator.element,
  );
  root.append(shellEl);
  root.addEventListener?.('keydown', (event) => {
    if (event?.key === 'Enter' && event.target === statusPill) {
      event.preventDefault?.();
      deckWidget.openSpecPlate();
    }
  });

  // ── State / rendering ────────────────────────────────────────────────
  let lastSnapshot = null;
  let lastModel = null;
  let lastEpoch = null;
  let lastEpochReason = null;
  const recentEvents = [];

  function applyDensityMode(density) {
    const normalized = normalizeDensity(density);
    shellEl.dataset.density = normalized;
    setText(densityBtn, DENSITY_LABELS[normalized]);
  }

  let audioChipState = '';
  let audioChipLabel = '';
  function refreshAudioChip() {
    let status = null;
    if (typeof getAudioStatus === 'function') {
      try { status = getAudioStatus() ?? null; } catch { status = null; }
    }
    let state = 'tap';
    let label = '🔇 Tap for sound';
    let aria = 'Unlock sound';
    if (status) {
      const needsTap = status.needsTapToUnlock === true || status.unlocked === false || status.state === 'locked';
      const muted = Boolean(status.muted || status.userMuted);
      if (needsTap) {
        state = 'tap';
        label = '🔇 Tap for sound';
        aria = 'Unlock sound';
      } else if (muted) {
        state = 'muted';
        label = '🔇';
        aria = 'Unmute sound';
      } else {
        state = 'live';
        label = '🔊';
        aria = 'Mute sound';
      }
    }
    audioBtn.dataset.audioState = state;
    if (audioChipState !== state || audioChipLabel !== label) {
      audioChipState = state;
      audioChipLabel = label;
      setText(audioBtn, label);
      audioBtn.setAttribute?.('aria-label', aria);
    }
  }

  function readBelowHorizon() {
    const rig = renderEngine?.cameraRig;
    if (rig && typeof rig.belowHorizon === 'boolean') return rig.belowHorizon;
    if (typeof renderEngine?.getAudioListenerState === 'function') {
      try {
        return renderEngine.getAudioListenerState()?.belowHorizon === true;
      } catch {
        return false;
      }
    }
    return false;
  }

  function updateEngineer(model, snapshot) {
    const time = snapshot?.time ?? {};
    const resources = snapshot?.resources ?? {};
    const gn2 = resources.gn2Kg ?? snapshot?.hardware?.rcs?.gn2Kg ?? null;
    setText(engValues.get('tick'), time.tick === undefined || time.tick === null ? '—' : String(time.tick));
    setText(engValues.get('epoch'), `${time.epoch ?? '—'} · ${time.epochReason ?? '—'}`);
    setText(engValues.get('hdg'), formatDeg(model.headingDeg));
    setText(engValues.get('pitch'), formatDeg(model.pitchLocalDeg));
    setText(engValues.get('roll'), formatDeg(model.rollLocalDeg));
    setText(engValues.get('lox'), formatKg(resources.loxKg));
    setText(engValues.get('rp1'), formatKg(resources.rp1Kg));
    setText(engValues.get('gn2'), formatKg(gn2));
    for (let i = 0; i < eventRows.length; i += 1) {
      const event = recentEvents[recentEvents.length - 1 - i] ?? null;
      const row = eventRows[i];
      row.classList.toggle('hidden', !event);
      if (event) setText(row, `${event.type} · tick ${event.tick}`);
    }
  }

  function applyModel(model, snapshot) {
    setText(metEl, model.met);
    setText(phaseEl, model.phaseLabel);
    phaseEl.dataset.phase = model.phaseLabel;
    setText(pauseBtn, model.paused ? '▶' : '❚❚');
    pauseBtn.dataset.paused = model.paused ? '1' : '0';
    setText(warpBtn, `${model.warp}×`);
    setText(pitchPill, `P ${formatSignedDeg(model.pitchLocalDeg)}`);
    rosterWidget.update(model);
    readoutsWidget.update(model);
    updateEngineer(model, snapshot);
    refreshAudioChip();
  }

  function processSnapshot(snapshot, nowMs) {
    if (typeof port.lens === 'function') {
      const portLens = port.lens();
      const storeLens = store.getState().lens;
      if (portLens && (portLens.kind !== storeLens.kind || portLens.id !== storeLens.id)) {
        store.setLens(portLens);
      }
    }
    const epoch = snapshot?.time?.epoch ?? null;
    const reason = snapshot?.time?.epochReason ?? 'init';
    if (epoch !== lastEpoch || reason !== lastEpochReason) {
      commands.onEpochChange(reason);
      lastEpoch = epoch;
      lastEpochReason = reason;
      if (reason === 'init' || reason === 'restore') {
        recentEvents.length = 0;
        controlsWidget.zeroHeldInputs();
        if (reason === 'init') timelineWidget.reset();
        timelineWidget.onEpochRestore(snapshot?.time?.tick ?? 0);
      }
    }

    const acks = snapshot?.logs?.commandAcks;
    if (Array.isArray(acks) && acks.length > 0) commands.ingestAcks(acks, nowMs);

    store.ingestTelemetry(snapshot, nowMs);
    store.checkStale(nowMs);

    const events = snapshot?.logs?.events;
    if (Array.isArray(events)) {
      for (const event of events) {
        if (!event) continue;
        recentEvents.push(event);
        while (recentEvents.length > MAX_ENGINEER_EVENTS) recentEvents.shift();
      }
      timelineWidget.ingestEvents(events);
    }

    const state = store.getState();
    const baseModel = selectDisplayModel(snapshot, {
      lens: state.lens,
      sites: state.sites,
      stale: state.stale,
    });
    const model = Object.freeze({ ...baseModel, belowHorizon: readBelowHorizon() });
    lastSnapshot = snapshot;
    lastModel = model;
    applyModel(model, snapshot);
    controlsWidget.update(model, snapshot, nowMs);
    deckWidget.update(model, snapshot, nowMs);
    return model;
  }

  let lastRefreshMs = 0;
  let lastRefreshEpoch = null;

  function refreshTelemetry(nowMs = Date.now()) {
    lastRefreshMs = Date.now();
    const snapshot = port.telemetry();
    return processSnapshot(snapshot, nowMs);
  }

  function setDensity(next) {
    const density = normalizeDensity(next);
    store.setDensity(density);
    applyDensityMode(density);
    return density;
  }

  function nextDensity() {
    const current = store.getState().density;
    const index = DENSITIES.indexOf(current);
    return DENSITIES[(index + 1) % DENSITIES.length];
  }

  // ── Two clocks: render-rate updateFrame + 10 Hz refreshTelemetry ─────
  function updateFrame() {
    let model = lastModel;
    refreshAudioChip();
    if (model) {
      const below = readBelowHorizon();
      if (model.belowHorizon !== below) {
        model = Object.freeze({ ...model, belowHorizon: below });
        lastModel = model;
        rosterWidget.update(model);
      }
    }
    const cameraHeading = typeof renderEngine?.getCameraHeadingDeg === 'function'
      ? renderEngine.getCameraHeadingDeg()
      : null;
    const heading = typeof cameraHeading === 'number' && Number.isFinite(cameraHeading)
      ? cameraHeading
      : (model?.headingDeg ?? 0);
    compass.update(heading);
    refreshZoom();

    const stickId = store.getState().stickId;
    if (!renderEngine || typeof renderEngine.projectBodyToScreen !== 'function' || !stickId) {
      targetIndicator.update(null, { label: '', visible: false });
      return;
    }
    let projection = null;
    try {
      const controller = typeof port.getController === 'function' ? port.getController() : null;
      const sim = controller?.sim ?? null;
      projection = renderEngine.projectBodyToScreen.length >= 2
        ? renderEngine.projectBodyToScreen(sim, stickId)
        : renderEngine.projectBodyToScreen(stickId);
    } catch {
      projection = null;
    }
    const visible = Boolean(projection)
      && ((model?.lensDiffersFromStick === true) || projection.onScreen === false);
    targetIndicator.update(projection, { label: model?.flyingLabel ?? stickId, visible });
  }

  // ── Controls & hotkeys ───────────────────────────────────────────────
  pauseBtn.addEventListener('click', () => {
    port.togglePause();
    refreshTelemetry();
  });

  warpBtn.addEventListener('click', () => {
    const current = Number(lastModel?.warp ?? 1);
    const index = WARP_STEPS.indexOf(current);
    const next = WARP_STEPS[(index + 1) % WARP_STEPS.length];
    port.setTimeScale(next);
    refreshTelemetry();
  });

  densityBtn.addEventListener('click', () => {
    setDensity(nextDensity());
  });

  audioBtn.addEventListener('click', () => {
    try {
      const result = typeof onAudioToggle === 'function' ? onAudioToggle() : null;
      if (result && typeof result.then === 'function') {
        result.then(() => refreshAudioChip(), () => refreshAudioChip());
      }
    } catch {
      // Audio unlock/toggle failures never break the flight shell.
    }
    refreshAudioChip();
  });

  function onKeyDown(event) {
    if (!event || isTypingTarget(event.target)) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === 'c' || event.key === 'C') {
      event.preventDefault?.();
      setDensity(nextDensity());
      return;
    }
    if (event.key === 'Tab') {
      const bodyIds = (lastSnapshot?.bodies ?? lastModel?.rosterBodies ?? []).map((body) => body.id);
      if (bodyIds.length === 0) return;
      event.preventDefault?.();
      const lens = store.getState().lens;
      const currentIndex = lens?.kind === 'body' ? bodyIds.indexOf(lens.id) : -1;
      const step = event.shiftKey ? -1 : 1;
      const nextIndex = currentIndex < 0 ? 0 : (currentIndex + step + bodyIds.length) % bodyIds.length;
      port.setViewpoint?.(null);
      port.setLens({ kind: 'body', id: bodyIds[nextIndex] });
      refreshTelemetry();
    }
  }
  if (typeof ownerDoc?.addEventListener === 'function') ownerDoc.addEventListener('keydown', onKeyDown);

  const keyboard = attachFlightKeyboard({
    doc: ownerDoc,
    win: windowObj,
    controlsWidget,
    shell: shellEl,
    port,
  });

  // ── Boot ─────────────────────────────────────────────────────────────
  processSnapshot(initialTelemetry, Date.now());
  applyDensityMode(store.getState().density);
  // 'frame' fires every rendered frame; the page's 10 Hz clock owns those. This is only a
  // fallback for hosts without one. Every other event (and a topology change) refreshes at once.
  const unsubscribePort = port.subscribe((event) => {
    const sameTopology = event?.epoch === lastRefreshEpoch;
    lastRefreshEpoch = event?.epoch ?? null;
    if (event?.reason === 'frame' && sameTopology && Date.now() - lastRefreshMs < FRAME_STALE_MS) return;
    refreshTelemetry();
  });
  updateFrame();

  function dispose() {
    unsubscribePort?.();
    if (typeof ownerDoc?.removeEventListener === 'function') ownerDoc.removeEventListener('keydown', onKeyDown);
    keyboard?.dispose?.();
    controlsWidget.dispose?.();
    timelineWidget.dispose?.();
    deckWidget.dispose?.();
    compass.dispose?.();
    targetIndicator.dispose?.();
    rosterWidget.dispose?.();
    readoutsWidget.dispose?.();
    shellEl.remove?.();
  }

  return {
    element: shellEl,
    store,
    commands,
    setDensity,
    updateFrame,
    refreshTelemetry,
    controlsWidget,
    timelineWidget,
    deckWidget,
    dispose,
    canvas,
    renderEngine,
    audioBtn,
  };
}
