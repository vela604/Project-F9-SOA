// Keyboard flight controls. Deck controls are driven through their own inputs so the lever,
// joystick and RCS pad always show what was commanded.

const THROTTLE_STEP = 5;
const KEYS_HELP = Object.freeze([
  ['Space', 'Start or stop'], ['.', 'Single tick'], ['[  ]', 'Time scale down or up'],
  ['I / X', 'Ignite or cut'], ['↑ ↓', 'Throttle 5%'], ['W A S D', 'Gimbal'],
  ['Q E', 'Hold for RCS roll'], ['L / F', 'Legs or grid fins'], ['V', 'Local or planet view'],
  ['H', 'Clean view'], ['M', 'Sound'], ['?', 'This list'], ['Esc', 'Close'],
]);
const GIMBAL_KEYS = Object.freeze({ w: [0, -1], s: [0, 1], a: [-1, 0], d: [1, 0] });
const RCS_KEYS = Object.freeze({ q: '⟲ R−', e: '⟳ R+' });
const SCALES = Object.freeze([0.1, 0.25, 0.5, 1, 2, 5, 10, 25, 50, 100]);

export function bindShortcuts({ root, controller, layout, shell, audio }) {
  const q = (selector) => root.querySelector(selector);
  const help = buildHelp(root);
  const held = new Map();

  const pointer = (node, type, clientX, clientY) => {
    node.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY }));
  };
  const box = (node, width, height) => {
    const rect = node.getBoundingClientRect();
    return rect.width > 0 ? rect : { left: 0, top: 0, width, height };
  };

  function nudgeThrottle(delta) {
    const lever = q('.cr-vthr-track');
    const now = Number(lever.getAttribute('aria-valuenow')) || 0;
    const next = Math.min(100, Math.max(0, now + delta));
    const rect = box(lever, 34, 104);
    pointer(lever, 'pointerdown', rect.left, rect.top + rect.height * (1 - next / 100));
    pointer(lever, 'pointerup', rect.left, rect.top + rect.height * (1 - next / 100));
  }

  function gimbal(key) {
    const pad = q('.cr-joy-pad');
    const [x, y] = GIMBAL_KEYS[key];
    const rect = box(pad, 96, 96);
    const cx = rect.left + rect.width / 2 + (x * rect.width) / 2;
    const cy = rect.top + rect.height / 2 + (y * rect.height) / 2;
    pointer(pad, 'pointerdown', cx, cy);
    held.set(key, () => pointer(pad, 'pointerup', cx, cy));
  }

  function rcs(key) {
    const button = [...root.querySelectorAll('.cr-rcs-btn')].find((node) => node.textContent === RCS_KEYS[key]);
    if (!button) return;
    pointer(button, 'pointerdown', 0, 0);
    held.set(key, () => pointer(button, 'pointerup', 0, 0));
  }

  function stepScale(direction) {
    const index = SCALES.indexOf(controller.timeScale);
    controller.setTimeScale(SCALES[Math.min(SCALES.length - 1, Math.max(0, index + direction))]);
  }

  const actions = {
    ' ': () => controller.togglePause(),
    '.': () => controller.stepOnce(),
    '[': () => stepScale(-1),
    ']': () => stepScale(1),
    i: () => q('.cr-ignite-btn').click(),
    x: () => q('.cr-cut-btn').click(),
    l: () => q('.cr-legs-toggle').click(),
    f: () => q('.cr-fins-toggle').click(),
    v: () => (controller.getUiState().viewMode === 'planet'
      ? q('.cr-view-btn:first-child') : q('.cr-view-btn:nth-child(2)')).click(),
    h: () => q('.cr-quick-chips button:last-child').click(),
    m: () => { void audio.toggle(); },
    '?': () => { help.open ? help.close() : help.showModal(); },
  };

  window.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    if (target.closest?.('input, select, textarea, [contenteditable]')) return;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    // A focused button keeps its native Space and Enter behaviour.
    if (key === ' ' && target.closest?.('button, a, summary')) return;
    if (help.open && key !== '?') return;
    try {
      if (key === 'ArrowUp' || key === 'ArrowDown') nudgeThrottle(key === 'ArrowUp' ? THROTTLE_STEP : -THROTTLE_STEP);
      else if (key === 'Escape') {
        if (layout.mode === 'phone') layout.setActiveSheet(null);
        else q('.cr-ff-x')?.click();
        return;
      } else if (key in GIMBAL_KEYS) { if (!event.repeat) gimbal(key); }
      else if (key in RCS_KEYS) { if (!event.repeat) rcs(key); }
      else if (actions[key]) { if (!event.repeat) actions[key](); }
      else return;
      event.preventDefault();
      shell.refresh();
    } catch (error) {
      shell.flash(`shortcut failed: ${error.message}`);
    }
  });

  const release = (key) => {
    held.get(key)?.();
    held.delete(key);
  };
  window.addEventListener('keyup', (event) => release(event.key.toLowerCase()));
  window.addEventListener('blur', () => { for (const key of [...held.keys()]) release(key); });

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'cr-top-btn sim-keys-btn';
  trigger.textContent = 'Keys';
  trigger.title = 'Keyboard shortcuts (?)';
  trigger.addEventListener('click', () => help.showModal());
  q('.cr-transport').append(trigger);
}

function buildHelp(root) {
  const dialog = document.createElement('dialog');
  dialog.className = 'sim-help';
  dialog.setAttribute('aria-label', 'Keyboard shortcuts');
  dialog.innerHTML = `<form method="dialog"><h2>Keyboard</h2><dl>${KEYS_HELP
    .map(([keys, what]) => `<div><dt><kbd>${keys}</kbd></dt><dd>${what}</dd></div>`).join('')}
    </dl><button class="z-btn">Close</button></form>`;
  root.append(dialog);
  return dialog;
}
