/**
 * ZADS-6B flight controls: vertical throttle lever, floating thumb attitude pad,
 * roll hold buttons, contextual Next Action and fixed CUT button with inline acks.
 *
 * Pure DOM + FlightPort commands only; zero src/sim/ imports.
 */

import { el } from '../../panels/dom.js';

export const ACTION_TRANSITION_LOCK_MS = 600;
export const IRREVERSIBLE_HOLD_MS = 600;
export const CUT_HOLD_MS = 220;

const THROTTLE_SNAP = 0.03;
const STICK_RADIUS_PX = 44;
const DEFAULT_MIN_THROTTLE = 0.4;
const GIMBAL_MAX_RAD = 0.14;
const NEXT_SLOT = 'next';
const CUT_SLOT = 'cut';
const THROTTLE_SLOT = 'throttle';
const GIMBAL_SLOT = 'gimbal';
const RCS_SLOT = 'rcs';
const FALLBACK_RCS_THRUSTERS = Object.freeze([
  'c1-ccw', 'c1-cw', 'c2-ccw', 'c2-cw',
  'c3-ccw', 'c3-cw', 'c4-ccw', 'c4-cw',
]);
const ROLL_PULSE_TICKS = 10; // 125 ms of sim time, refreshed while roll is held
const ROLL_REPEAT_MS = 100;
const THROTTLE_DEADBAND = 0.02; // drag only: smaller lever moves are not re-sent
const GIMBAL_DEADBAND = 0.08; //   drag only: fraction of full stick
const STAGE_MIN_ALT_M = 1000; //   no HOLD TO STAGE on or just above the pad
const THROTTLE_SYNC_HOLDOFF_MS = 800;

function clamp(value, lo, hi) {
  return value < lo ? lo : (value > hi ? hi : value);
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

function igniteAction() {
  return {
    id: 'ignite',
    label: 'IGNITE',
    cmd: { type: 'engine.ignite', throttle: 1 },
    holdMs: 0,
    disabled: false,
  };
}

function stageAction() {
  return {
    id: 'stage',
    label: 'HOLD TO STAGE',
    cmd: { type: 'stage.separate' },
    holdMs: IRREVERSIBLE_HOLD_MS,
    disabled: false,
  };
}

/** Primary-stage engines owned by the controlled body. */
export function resolvePrimaryEngines(telemetry) {
  const engines = Array.isArray(telemetry?.hardware?.engines) ? telemetry.hardware.engines : [];
  if (engines.length === 0) return [];
  const controlledId = telemetry?.time?.controlledBodyId ?? null;
  const owned = engines.filter((engine) => {
    if (!engine) return false;
    if (!controlledId || !engine.bodyId) return true;
    return engine.bodyId === controlledId;
  });
  const pool = owned.length > 0 ? owned : engines;
  const stage = telemetry?.time?.stage ?? null;
  if (stage) {
    const byStage = pool.filter((engine) => engine.stage === stage);
    if (byStage.length > 0) return byStage;
  }
  const lower = pool.filter((engine) => {
    const value = String(engine.stage ?? '');
    return value !== '' && value !== 's2' && !value.startsWith('s2');
  });
  return lower.length > 0 ? lower : pool;
}

/** Pure contextual Next Action selector (exported for unit tests). */
export function resolveNextAction(telemetry) {
  const phase = telemetry?.flight?.phase ?? null;
  const status = telemetry?.status ?? {};
  const crashed = Boolean(status.crashed ?? (phase === 'crashed'));
  if (crashed || phase === 'landed' || phase === 'crashed') {
    return { id: 'none', label: 'MISSION END', cmd: null, holdMs: 0, disabled: true };
  }

  const engines = Array.isArray(telemetry?.hardware?.engines) ? telemetry.hardware.engines : [];
  const primary = resolvePrimaryEngines(telemetry);
  const running = primary.some((engine) => engine?.run === true
    || engine?.state === 'starting'
    || engine?.state === 'running');
  const clampsEngaged = Boolean(status.clampsEngaged);

  if (phase === 'pad' && clampsEngaged) {
    if (!running) return igniteAction();
    return {
      id: 'clamps',
      label: 'RELEASE CLAMPS',
      cmd: { type: 'clamp.release' },
      holdMs: 0,
      disabled: false,
    };
  }

  const altM = telemetry?.flight?.alt;
  const nearGround = isFiniteNumber(altM) && altM < STAGE_MIN_ALT_M;

  // Clamps free (or about to be) but engines off near the ground: offer ignition, never staging.
  if (!running && nearGround && (phase === 'pad' || phase === 'coast' || phase === 'ascent')) {
    return igniteAction();
  }

  if ((phase === 'ascent' || phase === 'coast') && !nearGround) {
    const bodies = Array.isArray(telemetry?.bodies) ? telemetry.bodies : [];
    const hasUpper = engines.some((engine) => engine?.stage === 's2')
      || primary.some((engine) => engine?.stage === 's2');
    const separated = bodies.length > 1 && !bodies.some((body) => body?.role === 'stack');
    if ((hasUpper || engines.length === 0) && !separated) return stageAction();
  }

  if (phase === 'landing') {
    const legs = telemetry?.hardware?.legs ?? {};
    const deployFrac = legs.deployFrac;
    const deployed = legs.deployed === true || (isFiniteNumber(deployFrac) && deployFrac >= 0.95);
    if (!deployed) {
      return {
        id: 'legs',
        label: 'DEPLOY LEGS',
        cmd: { type: 'legs.deploy' },
        holdMs: 0,
        disabled: false,
      };
    }
  }

  if (!running) return igniteAction();

  return { id: 'none', label: 'HOLD', cmd: null, holdMs: 0, disabled: true };
}

export function createControlsWidget(doc, {
  port,
  commands,
  store = null,
  now = () => Date.now(),
  cutHoldMs = CUT_HOLD_MS,
  cutHoldImmediate = false,
  immediateCut = false,
} = {}) {
  if (!port || typeof port.send !== 'function') {
    throw new TypeError('createControlsWidget: a FlightPort with send() is required');
  }
  const host = { ownerDocument: doc };
  const win = doc?.defaultView ?? globalThis.window ?? null;
  const cutHoldDuration = (cutHoldImmediate || immediateCut)
    ? 0
    : (isFiniteNumber(cutHoldMs) ? Math.max(0, cutHoldMs) : CUT_HOLD_MS);

  const element = el(host, 'section', { class: 'z6b-controls-zone', 'aria-label': 'Flight controls' });

  // ── Vertical throttle lever ──────────────────────────────────────────
  const throttle = el(host, 'div', {
    class: 'z6b-throttle',
    role: 'slider',
    'aria-label': 'Throttle',
  });
  const throttleRail = el(host, 'div', { class: 'z6b-thr-rail' });
  const throttleFill = el(host, 'div', { class: 'z6b-thr-fill' });
  const throttleDetent = el(host, 'div', { class: 'z6b-thr-detent' });
  const throttleMarkerCmd = el(host, 'div', { class: 'z6b-thr-cmd' });
  const throttleMarkerAct = el(host, 'div', { class: 'z6b-thr-act' });
  const throttleReadout = el(host, 'span', { class: 'z6b-thr-readout', text: 'THR —' });
  throttle.append(
    throttleRail,
    throttleFill,
    throttleDetent,
    throttleMarkerCmd,
    throttleMarkerAct,
    throttleReadout,
  );

  // ── Floating thumb attitude pad + roll buttons ───────────────────────
  const stickWrap = el(host, 'div', { class: 'z6b-stick-wrap' });
  const stickpad = el(host, 'div', { class: 'z6b-stickpad', 'aria-label': 'Attitude stick pad' });
  const stickKnob = el(host, 'div', { class: 'z6b-stick-knob' });
  stickpad.append(stickKnob);
  const rollRow = el(host, 'div', { class: 'z6b-roll-row' });
  const rollLeftBtn = el(host, 'button', {
    class: 'z6b-roll-btn z6b-roll-l',
    type: 'button',
    text: 'ROLL L',
  });
  const rollRightBtn = el(host, 'button', {
    class: 'z6b-roll-btn z6b-roll-r',
    type: 'button',
    text: 'ROLL R',
  });
  rollRow.append(rollLeftBtn, rollRightBtn);
  stickWrap.append(stickpad, rollRow);

  // ── Contextual Next Action + fixed CUT ───────────────────────────────
  const actionBar = el(host, 'div', { class: 'z6b-action-bar' });
  const nextReason = el(host, 'div', { class: 'z6b-ack-reason hidden', text: '' });
  nextReason.dataset.slot = NEXT_SLOT;
  const nextBtn = el(host, 'button', { class: 'z6b-next-btn', type: 'button' });
  const nextLabel = el(host, 'span', { class: 'z6b-next-label', text: '—' });
  const nextBadge = el(host, 'span', { class: 'z6b-ack-badge hidden', text: '' });
  nextBtn.append(nextLabel, nextBadge);

  const cutReason = el(host, 'div', { class: 'z6b-ack-reason hidden', text: '' });
  cutReason.dataset.slot = CUT_SLOT;
  const cutBtn = el(host, 'button', { class: 'z6b-cut-btn', type: 'button' });
  const cutLabel = el(host, 'span', { class: 'z6b-cut-label', text: 'CUT' });
  const cutBadge = el(host, 'span', { class: 'z6b-ack-badge hidden', text: '' });
  cutBtn.append(cutLabel, cutBadge);

  actionBar.append(nextReason, nextBtn, cutReason, cutBtn);
  element.append(throttle, stickWrap, actionBar);

  // ── Internal state ───────────────────────────────────────────────────
  let lastTelemetry = null;
  let lastModel = null;
  let minThrottle = DEFAULT_MIN_THROTTLE;
  let commandedThrottle = 1;
  let actualThrottle = 0;
  let enginesLit = false;
  let lastSentThrottle = null;
  let lastUserThrottleMs = -Infinity;
  let rollTimer = null;

  let throttlePointerId = null;
  let padPointerId = null;
  let padOriginX = 0;
  let padOriginY = 0;
  let padAxes = { pitch: 0, yaw: 0 };
  let keyboardAxes = { pitch: 0, yaw: 0, roll: 0 };
  let rollHeld = 0;
  let rollPointerId = null;
  let lastAttitudeSent = { pitch: 0, yaw: 0, roll: 0 };
  let lastRcsThrusterIds = [];

  let currentAction = { id: null, label: '—', cmd: null, holdMs: 0, disabled: true };
  let lastActionId = null;
  let lockedUntilMs = 0;
  let nextHoldTimer = null;
  let nextHoldActive = false;
  let cutHoldTimer = null;
  let cutHoldActive = false;
  let pointerSentNext = false;

  function safeNow(nowMs) {
    return isFiniteNumber(nowMs) ? nowMs : now();
  }

  function isPaused() {
    if (lastTelemetry?.time && typeof lastTelemetry.time.paused === 'boolean') return lastTelemetry.time.paused;
    try { return Boolean(port.getController?.()?.paused); } catch { return false; }
  }

  function controllerEngineIds() {
    const controller = typeof port.getController === 'function' ? port.getController() : null;
    if (!controller) return [];
    try {
      const ui = controller.getUiState?.() ?? {};
      const bodyId = lastTelemetry?.time?.controlledBodyId ?? ui.controlledBodyId;
      const body = controller.sim?.state?.bodies?.get?.(bodyId);
      const controls = controller.session?.controls;
      if (!body || !controls || typeof controls.entries !== 'function') return [];
      const rows = [];
      for (const [id, record] of controls) {
        if (!body.assembly?.nodes?.has?.(id)) continue;
        rows.push({ id, stage: record?.stage ?? null });
      }
      const lower = rows.filter((row) => {
        const value = String(row.stage ?? '');
        return value !== '' && value !== 's2' && !value.startsWith('s2');
      });
      const chosen = lower.length > 0 ? lower : rows;
      return chosen.map((row) => row.id).sort();
    } catch {
      return [];
    }
  }

  function currentEngineIds() {
    const primary = resolvePrimaryEngines(lastTelemetry);
    const ids = primary.map((engine) => engine?.id).filter((id) => typeof id === 'string' && id.length > 0);
    if (ids.length > 0) return ids;
    return controllerEngineIds();
  }

  function currentEngines() {
    return resolvePrimaryEngines(lastTelemetry);
  }

  function rcsThrusterIds() {
    const controller = typeof port.getController === 'function' ? port.getController() : null;
    if (controller) {
      try {
        const bodyId = lastTelemetry?.time?.controlledBodyId ?? controller.getUiState?.().controlledBodyId;
        const hardware = controller.session?.hardware?.get?.(bodyId);
        const raw = hardware ? (typeof hardware.rcsLayout === 'function' ? hardware.rcsLayout() : hardware.rcsLayout) : null;
        const list = Array.isArray(raw?.thrusters) ? raw.thrusters : [];
        const ids = list.map((thruster) => thruster?.id).filter((id) => typeof id === 'string' && id.length > 0);
        if (ids.length > 0) return ids;
        return [];
      } catch {
        return [];
      }
    }
    return [...FALLBACK_RCS_THRUSTERS];
  }

  function trackSend(slotKey, result) {
    if (!commands || typeof commands.trackSend !== 'function' || !result) return;
    const paused = isPaused();
    commands.trackSend(slotKey, { seq: result.seq, type: result.type, paused }, safeNow());
  }

  function renderAck(button, labelEl, badgeEl, reasonEl, slotKey, baseLabel, nowMs, disabled) {
    const status = commands && typeof commands.getStatus === 'function'
      ? commands.getStatus(slotKey, nowMs)
      : { state: 'ready', reason: null };
    const state = status?.state ?? 'ready';
    button.classList.toggle('is-queued', state === 'queued');
    button.classList.toggle('is-sent', state === 'sent');
    button.classList.toggle('is-accepted', state === 'accepted');
    button.classList.toggle('is-rejected', state === 'rejected');
    button.dataset.ackState = state;
    setText(labelEl, baseLabel);
    if (state === 'queued') {
      setText(badgeEl, 'QUEUED');
      badgeEl.classList.remove('hidden');
    } else if (state === 'sent') {
      setText(badgeEl, 'SENT');
      badgeEl.classList.remove('hidden');
    } else if (state === 'accepted') {
      setText(badgeEl, 'ACCEPTED');
      badgeEl.classList.remove('hidden');
    } else if (state === 'rejected') {
      setText(badgeEl, 'REJECTED');
      badgeEl.classList.remove('hidden');
    } else {
      setText(badgeEl, '');
      badgeEl.classList.add('hidden');
    }
    if (state === 'rejected' && status?.reason) {
      const reasonText = String(status.reason);
      setText(reasonEl, reasonText);
      reasonEl.classList.remove('hidden');
      reasonEl.dataset.reason = reasonText;
      button.dataset.ackReason = reasonText;
    } else {
      setText(reasonEl, '');
      reasonEl.classList.add('hidden');
      reasonEl.dataset.reason = '';
      button.dataset.ackReason = '';
    }
    const isDisabled = Boolean(disabled) && state === 'ready';
    button.disabled = isDisabled;
    button.classList.toggle('is-disabled', isDisabled);
  }

  function updateThrottleVisuals() {
    const cmdPct = clamp(commandedThrottle, 0, 1) * 100;
    const actPct = clamp(actualThrottle, 0, 1) * 100;
    const detPct = clamp(minThrottle, 0, 1) * 100;
    setStyle(throttleMarkerCmd, 'bottom', `${cmdPct.toFixed(1)}%`);
    setStyle(throttleMarkerAct, 'bottom', `${actPct.toFixed(1)}%`);
    setStyle(throttleFill, 'height', `${cmdPct.toFixed(1)}%`);
    setStyle(throttleDetent, 'bottom', `${detPct.toFixed(1)}%`);
    throttleMarkerCmd.dataset.value = String(commandedThrottle);
    throttleMarkerAct.dataset.value = String(actualThrottle);
    throttleDetent.dataset.value = String(minThrottle);
    throttleFill.dataset.value = String(commandedThrottle);
    setText(throttleReadout, `${enginesLit ? 'THR' : 'SET'} ${Math.round(cmdPct)}%`);
  }

  function sendThrottle(value) {
    const engines = currentEngineIds();
    let last = null;
    let sent = false;
    const paused = isPaused();
    const at = safeNow();
    if (engines.length > 0) {
      for (const engineId of engines) {
        try {
          last = port.send({ type: 'engine.throttle', engineId, throttle: value });
          sent = true;
        } catch { /* ignore rejected enqueue */ }
      }
    } else {
      try {
        last = port.send({ type: 'engine.throttle', throttle: value });
        sent = true;
      } catch { /* ignore */ }
    }
    if (sent && last && commands?.trackSend) {
      commands.trackSend(THROTTLE_SLOT, { seq: last.seq, type: last.type, paused }, at);
    }
    return sent;
  }

  function setCommandedThrottle(value, { send = true, drag = false } = {}) {
    if (!isFiniteNumber(value)) return commandedThrottle;
    // The lever spans minThrottle..1: the sim clamps anything lower anyway; CUT shuts down.
    let next = clamp(value, minThrottle, 1);
    if (Math.abs(next - minThrottle) <= THROTTLE_SNAP) next = minThrottle;
    commandedThrottle = next;
    updateThrottleVisuals();
    lastUserThrottleMs = now();
    if (send) {
      const moved = lastSentThrottle === null ? Infinity : Math.abs(next - lastSentThrottle);
      const atEnd = next === 1 || next === minThrottle;
      if (moved > 0 && (!drag || atEnd || moved >= THROTTLE_DEADBAND)) {
        if (sendThrottle(next)) lastSentThrottle = next;
      }
    }
    return commandedThrottle;
  }

  function stepThrottle(delta) {
    if (!isFiniteNumber(delta)) return commandedThrottle;
    return setCommandedThrottle(commandedThrottle + delta, { send: true });
  }

  function readThrottleFromEvent(event) {
    const rect = typeof throttle.getBoundingClientRect === 'function' ? throttle.getBoundingClientRect() : null;
    const top = rect && isFiniteNumber(rect.top) ? rect.top : (isFiniteNumber(throttle.offsetTop) ? throttle.offsetTop : 0);
    const height = rect && isFiniteNumber(rect.height) && rect.height > 0
      ? rect.height
      : (isFiniteNumber(throttle.clientHeight) && throttle.clientHeight > 0 ? throttle.clientHeight : 200);
    const y = isFiniteNumber(event?.clientY) ? event.clientY : top + height;
    return clamp(1 - (y - top) / height, 0, 1);
  }

  function capturePointer(node, pointerId) {
    if (!isFiniteNumber(pointerId)) return;
    try { node.setPointerCapture?.(pointerId); } catch { /* ignore */ }
  }

  function releasePointer(node, pointerId) {
    if (!isFiniteNumber(pointerId)) return;
    try { node.releasePointerCapture?.(pointerId); } catch { /* ignore */ }
  }

  throttle.addEventListener('pointerdown', (event) => {
    if (throttlePointerId !== null) return;
    const id = event?.pointerId ?? 0;
    throttlePointerId = id;
    event?.preventDefault?.();
    capturePointer(throttle, id);
    lastSentThrottle = null; // a fresh touch always sends
    setCommandedThrottle(readThrottleFromEvent(event));
  });
  throttle.addEventListener('pointermove', (event) => {
    if (throttlePointerId === null) return;
    const id = event?.pointerId ?? 0;
    if (id !== throttlePointerId) return;
    event?.preventDefault?.();
    setCommandedThrottle(readThrottleFromEvent(event), { drag: true });
  });
  function endThrottlePointer(event) {
    if (throttlePointerId === null) return;
    const id = event?.pointerId ?? 0;
    if (event?.pointerId !== undefined && id !== throttlePointerId) return;
    releasePointer(throttle, throttlePointerId);
    throttlePointerId = null;
    setCommandedThrottle(commandedThrottle); // flush the exact final lever value
  }
  throttle.addEventListener('pointerup', endThrottlePointer);
  throttle.addEventListener('pointercancel', endThrottlePointer);

  // ── Attitude sending ─────────────────────────────────────────────────
  function effectiveAttitude() {
    const padActive = padPointerId !== null;
    const pitch = clamp(padActive ? padAxes.pitch : keyboardAxes.pitch, -1, 1);
    const yaw = clamp(padActive ? padAxes.yaw : keyboardAxes.yaw, -1, 1);
    const rollBase = rollHeld !== 0 ? rollHeld : keyboardAxes.roll;
    const roll = clamp(rollBase, -1, 1);
    return { pitch, yaw, roll };
  }

  function sendGimbal(pitchCmd, yawCmd) {
    const engines = currentEngineIds();
    const pitch = clamp(pitchCmd, -1, 1) * GIMBAL_MAX_RAD;
    const yaw = clamp(yawCmd, -1, 1) * GIMBAL_MAX_RAD;
    const paused = isPaused();
    const at = safeNow();
    let last = null;
    let sent = false;
    if (engines.length > 0) {
      for (const engineId of engines) {
        try {
          last = port.send({ type: 'engine.gimbal', engineId, pitch, yaw });
          sent = true;
        } catch { /* ignore */ }
      }
    } else {
      try {
        last = port.send({ type: 'engine.gimbal', pitch, yaw });
        sent = true;
      } catch { /* ignore */ }
    }
    if (sent && last && commands?.trackSend) {
      commands.trackSend(GIMBAL_SLOT, { seq: last.seq, type: last.type, paused }, at);
    }
    return sent;
  }

  function sendRcsRoll(rollCmd) {
    const allIds = rcsThrusterIds();
    if (allIds.length === 0) return false;
    const magnitude = clamp(Math.abs(rollCmd), 0, 1);
    let ids;
    if (magnitude > 0) {
      const suffix = rollCmd > 0 ? '-ccw' : '-cw';
      ids = allIds.filter((id) => id.endsWith(suffix));
      if (ids.length === 0) ids = allIds.filter((id) => id.endsWith('-out')).slice(0, 1);
    } else {
      ids = lastRcsThrusterIds.length > 0 ? lastRcsThrusterIds : allIds.filter((id) => id.endsWith('-ccw') || id.endsWith('-cw'));
    }
    if (ids.length === 0) return false;
    const duties = {};
    for (const id of ids) duties[id] = magnitude;
    if (magnitude > 0) lastRcsThrusterIds = ids;
    const paused = isPaused();
    const at = safeNow();
    try {
      const result = port.send({
        type: 'rcs.pulse',
        duties,
        durationTicks: magnitude > 0 ? ROLL_PULSE_TICKS : 1,
      });
      if (result && commands?.trackSend) {
        commands.trackSend(RCS_SLOT, { seq: result.seq, type: result.type, paused }, at);
      }
      return true;
    } catch {
      return false;
    }
  }

  function updateStickKnob(pitchCmd, yawCmd) {
    const x = clamp(yawCmd, -1, 1) * STICK_RADIUS_PX;
    const y = -clamp(pitchCmd, -1, 1) * STICK_RADIUS_PX;
    setStyle(stickKnob, 'transform', `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`);
    stickKnob.dataset.pitch = clamp(pitchCmd, -1, 1).toFixed(2);
    stickKnob.dataset.yaw = clamp(yawCmd, -1, 1).toFixed(2);
  }

  function stopRollRepeat() {
    if (rollTimer !== null) globalThis.clearInterval(rollTimer);
    rollTimer = null;
  }

  function syncRollRepeat(roll) {
    stopRollRepeat();
    if (roll === 0) return;
    rollTimer = globalThis.setInterval(() => {
      if (!isPaused()) sendRcsRoll(lastAttitudeSent.roll);
    }, ROLL_REPEAT_MS);
    rollTimer?.unref?.();
  }

  function applyAttitude({ force = false, drag = false } = {}) {
    const next = effectiveAttitude();
    const changed = next.pitch !== lastAttitudeSent.pitch
      || next.yaw !== lastAttitudeSent.yaw
      || next.roll !== lastAttitudeSent.roll;
    if (!changed && !force) return false;
    if (drag && !force) {
      const small = (a, b) => a === b || (Math.abs(a - b) < GIMBAL_DEADBAND && Math.abs(a) !== 1 && a !== 0);
      if (small(next.pitch, lastAttitudeSent.pitch) && small(next.yaw, lastAttitudeSent.yaw)
        && next.roll === lastAttitudeSent.roll) return false;
    }
    const pitchYawChanged = next.pitch !== lastAttitudeSent.pitch
      || next.yaw !== lastAttitudeSent.yaw
      || (force && (next.pitch === 0 && next.yaw === 0));
    const rollChanged = next.roll !== lastAttitudeSent.roll || (force && next.roll === 0);
    lastAttitudeSent = { ...next };
    updateStickKnob(padPointerId !== null ? padAxes.pitch : keyboardAxes.pitch, padPointerId !== null ? padAxes.yaw : keyboardAxes.yaw);
    if (pitchYawChanged) sendGimbal(next.pitch, next.yaw);
    if (rollChanged) {
      sendRcsRoll(next.roll);
      syncRollRepeat(next.roll);
    }
    return true;
  }

  stickpad.addEventListener('pointerdown', (event) => {
    if (padPointerId !== null) return;
    const id = event?.pointerId ?? 0;
    padPointerId = id;
    padOriginX = isFiniteNumber(event?.clientX) ? event.clientX : 0;
    padOriginY = isFiniteNumber(event?.clientY) ? event.clientY : 0;
    padAxes = { pitch: 0, yaw: 0 };
    event?.preventDefault?.();
    capturePointer(stickpad, id);
    stickpad.classList.add('is-active');
    updateStickKnob(0, 0);
    applyAttitude({ force: true });
  });
  stickpad.addEventListener('pointermove', (event) => {
    if (padPointerId === null) return;
    const id = event?.pointerId ?? 0;
    if (id !== padPointerId) return;
    event?.preventDefault?.();
    const dx = (isFiniteNumber(event?.clientX) ? event.clientX : padOriginX) - padOriginX;
    const dy = (isFiniteNumber(event?.clientY) ? event.clientY : padOriginY) - padOriginY;
    padAxes = {
      pitch: clamp(-dy / STICK_RADIUS_PX, -1, 1),
      yaw: clamp(dx / STICK_RADIUS_PX, -1, 1),
    };
    updateStickKnob(padAxes.pitch, padAxes.yaw);
    applyAttitude({ drag: true });
  });
  function endPadPointer(event) {
    if (padPointerId === null) return;
    if (event?.pointerId !== undefined && (event.pointerId ?? 0) !== padPointerId) return;
    releasePointer(stickpad, padPointerId);
    padPointerId = null;
    padAxes = { pitch: 0, yaw: 0 };
    stickpad.classList.remove('is-active');
    updateStickKnob(0, 0);
    applyAttitude({ force: true });
  }
  stickpad.addEventListener('pointerup', endPadPointer);
  stickpad.addEventListener('pointercancel', endPadPointer);

  function beginRoll(direction, event) {
    if (rollPointerId !== null) return;
    const id = event?.pointerId ?? 0;
    rollPointerId = id;
    rollHeld = direction;
    event?.preventDefault?.();
    const node = direction < 0 ? rollLeftBtn : rollRightBtn;
    capturePointer(node, id);
    node.classList.add('is-holding');
    applyAttitude({ force: true });
  }

  function endRoll(event) {
    if (rollPointerId === null) return;
    if (event?.pointerId !== undefined && (event.pointerId ?? 0) !== rollPointerId) return;
    const node = rollHeld < 0 ? rollLeftBtn : rollRightBtn;
    releasePointer(node, rollPointerId);
    rollPointerId = null;
    rollHeld = 0;
    rollLeftBtn.classList.remove('is-holding');
    rollRightBtn.classList.remove('is-holding');
    applyAttitude({ force: true });
  }

  rollLeftBtn.addEventListener('pointerdown', (event) => beginRoll(-1, event));
  rollRightBtn.addEventListener('pointerdown', (event) => beginRoll(1, event));
  for (const node of [rollLeftBtn, rollRightBtn]) {
    node.addEventListener('pointerup', endRoll);
    node.addEventListener('pointercancel', endRoll);
    node.addEventListener('pointerleave', endRoll);
  }

  function setKeyboardAttitude(axes = {}) {
    const pitch = isFiniteNumber(axes?.pitch) ? clamp(axes.pitch, -1, 1) : 0;
    const yaw = isFiniteNumber(axes?.yaw) ? clamp(axes.yaw, -1, 1) : 0;
    const roll = isFiniteNumber(axes?.roll) ? clamp(axes.roll, -1, 1) : 0;
    keyboardAxes = { pitch, yaw, roll };
    applyAttitude({ force: pitch === 0 && yaw === 0 && roll === 0 && (lastAttitudeSent.pitch !== 0 || lastAttitudeSent.yaw !== 0 || lastAttitudeSent.roll !== 0) });
  }

  // ── Action dispatch ──────────────────────────────────────────────────
  function dispatchCommand(cmd, slotKey) {
    if (!cmd || typeof cmd.type !== 'string') return false;
    const engineTypes = new Set(['engine.ignite', 'engine.throttle', 'engine.shutdown', 'engine.gimbal']);
    const at = safeNow();
    const sends = [];
    const payload = { ...cmd };
    const paused = isPaused();
    if (payload.type === 'engine.ignite') {
      payload.throttle = clamp(commandedThrottle, minThrottle, 1); // light at the lever setting
      lastSentThrottle = payload.throttle;
    }
    if (payload.type === 'legs.deploy' && typeof payload.deploy !== 'boolean') payload.deploy = true;
    if (payload.type === 'fin.deploy' && typeof payload.deploy !== 'boolean') payload.deploy = true;
    try {
      if (engineTypes.has(payload.type)) {
        const engines = currentEngineIds();
        if (engines.length > 0) {
          for (const engineId of engines) {
            sends.push(port.send({ ...payload, engineId }));
          }
        } else {
          sends.push(port.send({ ...payload }));
        }
      } else {
        sends.push(port.send({ ...payload }));
      }
    } catch {
      return false;
    }
    if (sends.length === 0) return false;
    const last = sends[sends.length - 1];
    if (commands?.trackSend) {
      commands.trackSend(slotKey, { seq: last.seq, type: last.type, paused }, at);
    }
    const nowMs = at;
    renderAck(nextBtn, nextLabel, nextBadge, nextReason, NEXT_SLOT, currentAction.label, nowMs, currentAction.disabled);
    renderAck(cutBtn, cutLabel, cutBadge, cutReason, CUT_SLOT, 'CUT', nowMs, false);
    return true;
  }

  function canTriggerAction() {
    if (!currentAction || currentAction.disabled || !currentAction.cmd) return false;
    return now() >= lockedUntilMs;
  }

  function executeNextAction() {
    if (!canTriggerAction()) return false;
    return dispatchCommand(currentAction.cmd, NEXT_SLOT);
  }

  function clearNextHold() {
    if (nextHoldTimer !== null) {
      globalThis.clearTimeout(nextHoldTimer);
      nextHoldTimer = null;
    }
    nextHoldActive = false;
    nextBtn.classList.remove('is-holding');
  }

  function startNextHold() {
    if (nextHoldActive) return true;
    const holdMs = currentAction?.holdMs ?? 0;
    if (holdMs <= 0) return executeNextAction();
    if (!canTriggerAction()) return false;
    nextHoldActive = true;
    nextBtn.classList.add('is-holding');
    nextHoldTimer = globalThis.setTimeout(() => {
      nextHoldTimer = null;
      nextHoldActive = false;
      nextBtn.classList.remove('is-holding');
      executeNextAction();
    }, holdMs);
    nextHoldTimer?.unref?.();
    return true;
  }

  function triggerNextAction() {
    if (!canTriggerAction()) return false;
    if ((currentAction.holdMs ?? 0) > 0) return startNextHold();
    return executeNextAction();
  }

  function triggerCut() {
    return dispatchCommand({ type: 'engine.shutdown' }, CUT_SLOT);
  }

  function clearCutHold() {
    if (cutHoldTimer !== null) {
      globalThis.clearTimeout(cutHoldTimer);
      cutHoldTimer = null;
    }
    cutHoldActive = false;
    cutBtn.classList.remove('is-holding');
  }

  function startCutHold() {
    if (cutHoldActive) return true;
    cutHoldActive = true;
    if (cutHoldDuration <= 0) {
      clearCutHold();
      return triggerCut();
    }
    cutBtn.classList.add('is-holding');
    cutHoldTimer = globalThis.setTimeout(() => {
      cutHoldTimer = null;
      cutHoldActive = false;
      cutBtn.classList.remove('is-holding');
      triggerCut();
    }, cutHoldDuration);
    cutHoldTimer?.unref?.();
    return true;
  }

  // Boot state is paused: a tap on IGNITE / RELEASE CLAMPS must start the clock, not just queue.
  function resumeForLaunch() {
    const type = currentAction?.cmd?.type;
    if ((type !== 'engine.ignite' && type !== 'clamp.release') || !isPaused() || !canTriggerAction()) return;
    try { port.getController?.()?.play?.(); } catch { /* command stays queued */ }
    if (lastTelemetry?.time) lastTelemetry = { ...lastTelemetry, time: { ...lastTelemetry.time, paused: false } };
  }

  nextBtn.addEventListener('pointerdown', (event) => {
    event?.preventDefault?.();
    if (!canTriggerAction()) return;
    resumeForLaunch();
    if ((currentAction.holdMs ?? 0) > 0) {
      startNextHold();
      pointerSentNext = false;
    } else {
      pointerSentNext = executeNextAction();
    }
  });
  function cancelNextPointer() {
    clearNextHold();
  }
  nextBtn.addEventListener('pointerup', cancelNextPointer);
  nextBtn.addEventListener('pointercancel', cancelNextPointer);
  nextBtn.addEventListener('pointerleave', cancelNextPointer);
  nextBtn.addEventListener('click', () => {
    if (pointerSentNext) {
      pointerSentNext = false;
      return;
    }
    if ((currentAction.holdMs ?? 0) > 0) return;
    resumeForLaunch();
    triggerNextAction();
  });

  cutBtn.addEventListener('pointerdown', (event) => {
    event?.preventDefault?.();
    startCutHold();
  });
  cutBtn.addEventListener('pointerup', clearCutHold);
  cutBtn.addEventListener('pointercancel', clearCutHold);
  cutBtn.addEventListener('pointerleave', clearCutHold);
  cutBtn.addEventListener('click', () => {
    if (cutHoldDuration <= 0) triggerCut();
  });

  function clearInputs({ sendZero }) {
    if (throttlePointerId !== null) {
      releasePointer(throttle, throttlePointerId);
      throttlePointerId = null;
    }
    if (padPointerId !== null) {
      releasePointer(stickpad, padPointerId);
      padPointerId = null;
    }
    padAxes = { pitch: 0, yaw: 0 };
    keyboardAxes = { pitch: 0, yaw: 0, roll: 0 };
    rollPointerId = null;
    rollHeld = 0;
    stickpad.classList.remove('is-active');
    rollLeftBtn.classList.remove('is-holding');
    rollRightBtn.classList.remove('is-holding');
    updateStickKnob(0, 0);
    clearNextHold();
    clearCutHold();
    stopRollRepeat();
    pointerSentNext = false;
    const hadGimbal = lastAttitudeSent.pitch !== 0 || lastAttitudeSent.yaw !== 0;
    const hadRoll = lastAttitudeSent.roll !== 0;
    lastAttitudeSent = { pitch: 0, yaw: 0, roll: 0 };
    if (sendZero) {
      if (hadGimbal) sendGimbal(0, 0);
      if (hadRoll) sendRcsRoll(0);
    }
  }

  function zeroHeldInputs() {
    clearInputs({ sendZero: true });
  }

  function onWindowBlur() {
    zeroHeldInputs();
  }
  if (typeof win?.addEventListener === 'function') win.addEventListener('blur', onWindowBlur);

  function update(model, telemetry, nowMs) {
    lastModel = model;
    lastTelemetry = telemetry ?? lastTelemetry;
    const at = safeNow(nowMs);

    const engines = currentEngines();
    const minSource = engines.find((engine) => isFiniteNumber(engine?.throttleMin));
    const nextMin = minSource ? minSource.throttleMin : DEFAULT_MIN_THROTTLE;
    if (nextMin !== minThrottle) {
      minThrottle = nextMin;
    }
    const running = engines.filter((engine) => engine?.state === 'running'
      || engine?.state === 'starting'
      || engine?.run === true);
    const throttlePool = running.length > 0
      ? running
      : engines.filter((engine) => isFiniteNumber(engine?.throttle) && engine.throttle > 0);
    actualThrottle = throttlePool.length > 0
      ? throttlePool.reduce((sum, engine) => sum + (isFiniteNumber(engine.throttle) ? engine.throttle : 0), 0) / throttlePool.length
      : 0;
    enginesLit = running.length > 0;
    // Follow the sim's commanded level (guidance, scripts) unless the pilot is on the lever.
    if (enginesLit && throttlePointerId === null && !isPaused()
      && now() - lastUserThrottleMs >= THROTTLE_SYNC_HOLDOFF_MS) {
      const levels = running.map((engine) => engine?.commandedThrottle).filter(isFiniteNumber);
      if (levels.length > 0) {
        const level = clamp(levels.reduce((a, b) => a + b, 0) / levels.length, minThrottle, 1);
        if (Math.abs(level - commandedThrottle) > 1e-6) {
          commandedThrottle = level;
          lastSentThrottle = level;
        }
      }
    }
    updateThrottleVisuals();

    const action = resolveNextAction(lastTelemetry);
    if (action.id !== lastActionId) {
      if (lastActionId !== null) {
        lockedUntilMs = now() + ACTION_TRANSITION_LOCK_MS;
      }
      lastActionId = action.id;
      currentAction = action;
      nextBtn.dataset.actionId = action.id;
      nextBtn.dataset.holdMs = String(action.holdMs ?? 0);
      nextBtn.classList.toggle('is-locked', now() < lockedUntilMs);
    } else {
      currentAction = action;
    }
    const locked = now() < lockedUntilMs;
    if (!locked) lockedUntilMs = Math.min(lockedUntilMs, now());
    nextBtn.classList.toggle('is-locked', locked);
    element.classList.toggle('is-locked', locked);
    element.dataset.actionId = currentAction.id ?? '';
    element.dataset.locked = locked ? '1' : '0';

    renderAck(nextBtn, nextLabel, nextBadge, nextReason, NEXT_SLOT, currentAction.label, at, currentAction.disabled);
    renderAck(cutBtn, cutLabel, cutBadge, cutReason, CUT_SLOT, 'CUT', at, false);

    element.classList.toggle('is-crashed', Boolean(lastTelemetry?.status?.crashed));
  }

  function dispose() {
    clearInputs({ sendZero: false });
    if (typeof win?.removeEventListener === 'function') win.removeEventListener('blur', onWindowBlur);
    element.remove?.();
  }

  updateThrottleVisuals();

  return {
    element,
    throttle,
    stickpad,
    rollLeftBtn,
    rollRightBtn,
    nextBtn,
    cutBtn,
    update,
    zeroHeldInputs,
    triggerNextAction,
    cancelNextActionHold: clearNextHold,
    triggerCut,
    stepThrottle,
    setCommandedThrottle,
    setKeyboardAttitude,
    getAction: () => ({ ...currentAction }),
    dispose,
  };
}
