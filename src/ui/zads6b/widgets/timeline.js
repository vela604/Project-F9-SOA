/**
 * ZADS-6B auto-checkpoint mission timeline rail with REPLAY SELECT.
 * Pure DOM + FlightPort checkpoints; zero src/sim/ imports.
 */

import { el } from '../../panels/dom.js';
import { formatMet } from '../select.js';

export const AUTO_CHECKPOINT_EVENTS = Object.freeze(['liftoff', 'meco', 'stage-separation']);
export const HOLD_RESUME_MS = 550;

const DOT_EVENTS = Object.freeze(['liftoff', 'max-q', 'meco', 'stage-separation', 'landed', 'crashed']);
const MAX_CHECKPOINTS = 8;
const MIN_HORIZON_S = 60;

const EVENT_ALIASES = Object.freeze({
  separation: 'stage-separation',
  'stage-separation': 'stage-separation',
  liftoff: 'liftoff',
  'max-q': 'max-q',
  meco: 'meco',
  landed: 'landed',
  touchdown: 'landed',
  crash: 'crashed',
  crashed: 'crashed',
});

function normalizeEventType(type) {
  const raw = String(type ?? '');
  return EVENT_ALIASES[raw] ?? raw;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function setText(node, text) {
  const value = String(text ?? '');
  if (node.textContent !== value) node.textContent = value;
}

function setStyle(node, name, value) {
  if (!node?.style) return;
  if (typeof node.style.setProperty === 'function') node.style.setProperty(name, value);
  else node.style[name] = value;
}

function eventTimeS(event) {
  if (isFiniteNumber(event?.timeS)) return event.timeS;
  if (isFiniteNumber(event?.met)) return event.met;
  return null;
}

function clampPct(value) {
  return Math.max(0, Math.min(100, value));
}

export function createTimelineWidget(doc, {
  port,
  now = () => Date.now(),
  onReplayModeChange = null,
} = {}) {
  if (!port || typeof port.listCheckpoints !== 'function') {
    throw new TypeError('createTimelineWidget: a FlightPort with listCheckpoints() is required');
  }
  const host = { ownerDocument: doc };
  const win = doc?.defaultView ?? globalThis.window ?? null;
  const element = el(host, 'section', { class: 'z6b-timeline', 'aria-label': 'Mission timeline' });

  const rail = el(host, 'div', { class: 'z6b-tl-rail' });
  const saveBtn = el(host, 'button', { class: 'z6b-tl-save', type: 'button', text: '+ Save' });

  const replayBar = el(host, 'div', { class: 'z6b-replay-bar hidden', 'aria-label': 'Replay select' });
  const replayTitle = el(host, 'span', { class: 'z6b-replay-title', text: 'REPLAY SELECT' });
  const replayText = el(host, 'span', { class: 'z6b-replay-text', text: '' });
  const replayHoldBtn = el(host, 'button', {
    class: 'z6b-replay-hold',
    type: 'button',
    text: 'Hold to Resume from here',
  });
  const replayCancelBtn = el(host, 'button', {
    class: 'z6b-replay-cancel',
    type: 'button',
    text: 'Cancel',
  });
  replayBar.append(replayTitle, replayText, replayHoldBtn, replayCancelBtn);
  element.append(replayBar, rail);

  let eventEntries = [];
  let checkpoints = [];
  let seenKeys = new Set();
  let selectedCheckpoint = null;
  let replayActive = false;
  let holdTimer = null;
  let holdActive = false;

  function findShellRoot() {
    let node = element.parentNode;
    while (node) {
      if (node.classList?.contains?.('z6b-shell')) return node;
      node = node.parentNode;
    }
    if (typeof doc?.querySelector === 'function') {
      try { return doc.querySelector('.z6b-shell'); } catch { return null; }
    }
    return null;
  }

  function notifyReplay(active) {
    const shellRoot = findShellRoot();
    if (shellRoot?.classList) shellRoot.classList.toggle('is-replay-select', Boolean(active));
    if (typeof onReplayModeChange === 'function') {
      try { onReplayModeChange(Boolean(active)); } catch { /* ignore callback errors */ }
    }
  }

  function computeHorizon() {
    let maxTime = MIN_HORIZON_S;
    for (const entry of eventEntries) {
      const value = isFiniteNumber(entry.timeS) ? entry.timeS : 0;
      if (value > maxTime) maxTime = value;
    }
    for (const cp of checkpoints) {
      const value = isFiniteNumber(cp?.met) ? cp.met : 0;
      if (value > maxTime) maxTime = value;
    }
    return maxTime;
  }

  function positionFor(entry, horizon) {
    const value = isFiniteNumber(entry.timeS) ? entry.timeS : 0;
    return clampPct((value / horizon) * 100);
  }

  function markerLeft(cp, horizon) {
    if (isFiniteNumber(cp?.met)) return clampPct((cp.met / horizon) * 100);
    if (isFiniteNumber(cp?.tick)) return clampPct((cp.tick / Math.max(1, horizon)) * 100);
    return 0;
  }

  function openReplay(cp) {
    if (!cp) return;
    clearHold();
    selectedCheckpoint = cp;
    replayActive = true;
    const label = cp.label ?? cp.id;
    const met = isFiniteNumber(cp.met) ? cp.met : null;
    setText(replayText, `Checkpoint: ${label} · ${formatMet(met)}`);
    replayBar.classList.remove('hidden');
    replayBar.dataset.checkpointId = cp.id ?? '';
    notifyReplay(true);
  }

  function exitReplay() {
    const wasActive = replayActive;
    clearHold();
    replayActive = false;
    selectedCheckpoint = null;
    replayBar.classList.add('hidden');
    replayBar.dataset.checkpointId = '';
    if (wasActive) notifyReplay(false);
  }

  function rebuildRail() {
    const horizon = computeHorizon();
    const nodes = [];
    for (const entry of eventEntries) {
      const dot = el(host, 'span', {
        class: `z6b-tl-dot z6b-tl-dot-${entry.type}`,
      });
      dot.dataset.event = entry.type;
      dot.dataset.tick = String(entry.tick);
      dot.title = `${entry.type} · T+${Number(entry.timeS ?? 0).toFixed(1)}s`;
      setStyle(dot, 'left', `${positionFor(entry, horizon).toFixed(1)}%`);
      nodes.push(dot);
    }
    const capped = checkpoints.slice(0, MAX_CHECKPOINTS);
    for (const cp of capped) {
      const btn = el(host, 'button', { class: 'z6b-tl-cp', type: 'button' });
      btn.dataset.checkpointId = cp.id;
      btn.dataset.id = cp.id;
      btn.dataset.label = cp.label ?? '';
      setText(btn, cp.label ? String(cp.label).slice(0, 12) : cp.id);
      setStyle(btn, 'left', `${markerLeft(cp, horizon).toFixed(1)}%`);
      btn.addEventListener('click', () => openReplay(cp));
      nodes.push(btn);
    }
    rail.replaceChildren(...nodes);
    saveBtn.classList.toggle('is-full', checkpoints.length >= MAX_CHECKPOINTS);
    element.dataset.checkpointCount = String(checkpoints.length);
  }

  function refreshCheckpoints() {
    let list = [];
    try { list = port.listCheckpoints(); } catch { list = []; }
    checkpoints = Array.isArray(list) ? list.slice(-MAX_CHECKPOINTS) : [];
    rebuildRail();
    return checkpoints;
  }

  function ingestEvents(events) {
    if (!Array.isArray(events) || events.length === 0) return [];
    const saved = [];
    let changed = false;
    for (const event of events) {
      if (!event || typeof event.type !== 'string') continue;
      const tick = isFiniteNumber(event.tick) ? event.tick : 0;
      const type = normalizeEventType(event.type);
      const key = `${tick}:${type}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      if (DOT_EVENTS.includes(type)) {
        eventEntries.push({
          type,
          tick,
          timeS: eventTimeS(event),
        });
        changed = true;
      }
      if (AUTO_CHECKPOINT_EVENTS.includes(type)) {
        try {
          const cp = port.save(type);
          if (cp) saved.push(cp);
          changed = true;
        } catch { /* checkpoint capacity or port errors never break telemetry */ }
      }
    }
    if (changed) refreshCheckpoints();
    return saved;
  }

  saveBtn.addEventListener('click', () => {
    try { port.save('manual'); } catch { /* ignore */ }
    refreshCheckpoints();
  });

  function clearHold() {
    if (holdTimer !== null) {
      globalThis.clearTimeout(holdTimer);
      holdTimer = null;
    }
    holdActive = false;
    replayHoldBtn.classList.remove('is-holding');
    setStyle(replayHoldBtn, '--hold-progress', '0');
  }

  function resumeSelected() {
    const cp = selectedCheckpoint;
    if (!cp) return false;
    let loaded = null;
    try {
      loaded = typeof port.load === 'function' ? port.load(cp.id) : null;
    } catch {
      exitReplay();
      return false;
    }
    const restoredTick = isFiniteNumber(loaded?.tick) ? loaded.tick : (isFiniteNumber(cp.tick) ? cp.tick : 0);
    exitReplay();
    eventEntries = eventEntries.filter((entry) => entry.tick <= restoredTick);
    for (const key of [...seenKeys]) {
      const tickPart = Number(key.split(':')[0]);
      if (Number.isFinite(tickPart) && tickPart > restoredTick) seenKeys.delete(key);
    }
    refreshCheckpoints();
    return true;
  }

  replayHoldBtn.addEventListener('pointerdown', (event) => {
    event?.preventDefault?.();
    if (!selectedCheckpoint) return;
    clearHold();
    holdActive = true;
    replayHoldBtn.classList.add('is-holding');
    setStyle(replayHoldBtn, '--hold-progress', '0.1');
    try { replayHoldBtn.setPointerCapture?.(event?.pointerId ?? 0); } catch { /* ignore */ }
    holdTimer = globalThis.setTimeout(() => {
      holdTimer = null;
      holdActive = false;
      replayHoldBtn.classList.remove('is-holding');
      setStyle(replayHoldBtn, '--hold-progress', '1');
      resumeSelected();
    }, HOLD_RESUME_MS);
    holdTimer?.unref?.();
  });
  replayHoldBtn.addEventListener('pointerup', clearHold);
  replayHoldBtn.addEventListener('pointercancel', clearHold);
  replayHoldBtn.addEventListener('pointerleave', clearHold);
  replayCancelBtn.addEventListener('click', () => exitReplay());

  function onWindowBlur() {
    if (holdActive) clearHold();
  }
  if (typeof win?.addEventListener === 'function') win.addEventListener('blur', onWindowBlur);
  const unsubscribePort = typeof port.subscribe === 'function'
    ? port.subscribe((event) => {
      if (event?.reason === 'checkpoint') refreshCheckpoints();
    })
    : null;

  function onEpochRestore(restoredTick) {
    const tick = isFiniteNumber(restoredTick) ? restoredTick : 0;
    exitReplay();
    eventEntries = eventEntries.filter((entry) => entry.tick <= tick);
    for (const key of [...seenKeys]) {
      const tickPart = Number(key.split(':')[0]);
      if (Number.isFinite(tickPart) && tickPart > tick) seenKeys.delete(key);
    }
    refreshCheckpoints();
  }

  function reset() {
    exitReplay();
    eventEntries = [];
    seenKeys = new Set();
    refreshCheckpoints();
  }

  function dispose() {
    clearHold();
    if (typeof unsubscribePort === 'function') {
      try { unsubscribePort(); } catch { /* ignore */ }
    }
    if (typeof win?.removeEventListener === 'function') win.removeEventListener('blur', onWindowBlur);
    element.remove?.();
  }

  refreshCheckpoints();

  return {
    element,
    rail,
    saveBtn,
    replayBar,
    ingestEvents,
    onEpochRestore,
    refreshCheckpoints,
    reset,
    exitReplay,
    dispose,
    getEventCount: () => eventEntries.length,
    getCheckpointCount: () => checkpoints.length,
  };
}
