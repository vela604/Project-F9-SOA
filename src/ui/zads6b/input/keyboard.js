/**
 * ZADS-6B flight keyboard bindings.
 * W/S pitch, A/D yaw, Q/E roll, Shift/Ctrl throttle, Space next action, X shutdown.
 * Every held key zeroes immediately on keyup and window blur.
 */

const THROTTLE_STEP = 0.05;

function isTypingTarget(target) {
  if (!target) return false;
  const tag = String(target.tagName ?? '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable === true;
}

function keyName(event) {
  return String(event?.key ?? '');
}

export function attachFlightKeyboard({ doc, win, controlsWidget, shell = null, port = null } = {}) {
  if (!doc || typeof doc.addEventListener !== 'function') {
    throw new TypeError('attachFlightKeyboard: pass a document');
  }
  if (!controlsWidget) {
    throw new TypeError('attachFlightKeyboard: controlsWidget is required');
  }
  const windowObj = win ?? doc.defaultView ?? globalThis.window ?? null;
  const pressed = new Set();

  function axesFromKeys() {
    const has = (key) => pressed.has(key);
    const pitch = (has('w') ? 1 : 0) + (has('s') ? -1 : 0);
    const yaw = (has('d') ? 1 : 0) + (has('a') ? -1 : 0);
    const roll = (has('e') ? 1 : 0) + (has('q') ? -1 : 0);
    return { pitch, yaw, roll };
  }

  function syncAxes() {
    controlsWidget.setKeyboardAttitude?.(axesFromKeys());
  }

  function onKeyDown(event) {
    if (!event || isTypingTarget(event.target)) return;
    const key = keyName(event);
    const lower = key.toLowerCase();

    // Bare Control is throttle-down; all other modifier combos belong to the browser/shell.
    if (key === 'Control') {
      event.preventDefault?.();
      if (!event.repeat) controlsWidget.stepThrottle?.(-THROTTLE_STEP);
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;

    if (key === 'Shift') {
      event.preventDefault?.();
      if (!event.repeat) controlsWidget.stepThrottle?.(THROTTLE_STEP);
      return;
    }
    if (lower === 'w' || lower === 's' || lower === 'a' || lower === 'd' || lower === 'q' || lower === 'e') {
      event.preventDefault?.();
      if (!pressed.has(lower)) {
        pressed.add(lower);
        syncAxes();
      }
      return;
    }
    if (key === ' ' || key === 'Spacebar' || lower === 'space') {
      event.preventDefault?.();
      if (!event.repeat) controlsWidget.triggerNextAction?.();
      return;
    }
    if (lower === 'x') {
      event.preventDefault?.();
      if (!event.repeat) controlsWidget.triggerCut?.();
    }
  }

  function onKeyUp(event) {
    if (!event) return;
    const key = keyName(event);
    const lower = key.toLowerCase();
    if (key === ' ') controlsWidget.cancelNextActionHold?.();
    if (key === 'Shift' || key === 'Control') return;
    if (pressed.delete(lower)) syncAxes();
  }

  function onWindowBlur() {
    if (pressed.size === 0) {
      controlsWidget.setKeyboardAttitude?.({ pitch: 0, yaw: 0, roll: 0 });
      return;
    }
    pressed.clear();
    controlsWidget.setKeyboardAttitude?.({ pitch: 0, yaw: 0, roll: 0 });
  }

  doc.addEventListener('keydown', onKeyDown);
  doc.addEventListener('keyup', onKeyUp);
  if (typeof windowObj?.addEventListener === 'function') windowObj.addEventListener('blur', onWindowBlur);

  function dispose() {
    doc.removeEventListener?.('keydown', onKeyDown);
    doc.removeEventListener?.('keyup', onKeyUp);
    if (typeof windowObj?.removeEventListener === 'function') windowObj.removeEventListener('blur', onWindowBlur);
    pressed.clear();
  }

  return { dispose, shell, port };
}
