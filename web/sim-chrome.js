// Presentation layer over the control-room shell: clean labels, extra panel toggles, paused
// banner, layout measurements and first-view ergonomics. It never talks to the simulation.

const LEADING_GLYPH = /^(?:\p{Extended_Pictographic}|[▶⏩⏱⏸↺⏹✓⚠ⓘ☀])\uFE0F?\s*/u;
const LABEL_SELECTOR = [
  '.cr-top-play', '.cr-top-reset', '.cr-ff-open', '.cr-top-scale', '.cr-padtime-btn', '.cr-ptoggle',
  '.cr-timebar-head b', '.cr-time-presets button', '.cr-ignite-btn', '.cr-cut-btn', '.cr-clamp-btn',
  '.cr-ff-head b', '.cr-ff-continue', '.cr-ff-complete-title', '.cr-rail-pro',
].join(',');
const TOGGLE_NAMES = Object.freeze({
  'command-deck': 'Command', fueling: 'Propellant', environment: 'Weather', graphs: 'Graphs',
  bodies: 'Bodies', timeline: 'Log', time: 'Time', 'camera-view': 'Camera', glossary: 'Glossary',
});
const EXTRA_TOGGLES = Object.freeze([
  ['engine-cluster', 'Engines'],
  ['spectator', 'Viewpoints'],
  ['telemetry', 'Readouts'],
  ['flight-data', 'Data'],
  ['cheat', 'Sandbox'],
]);

export function enhanceChrome({ root, controller, layout, shell }) {
  const stage = root.parentElement;
  const q = (selector) => root.querySelector(selector);

  function cleanLabels() {
    for (const node of root.querySelectorAll(LABEL_SELECTOR)) {
      const text = node.textContent;
      const next = node.classList.contains('cr-ptoggle') && TOGGLE_NAMES[node.dataset.panel]
        ? TOGGLE_NAMES[node.dataset.panel]
        : text.replace(LEADING_GLYPH, '');
      if (next !== text) node.textContent = next;
    }
  }

  const strip = q('.cr-panel-toggles');
  const extraButtons = [];
  for (const [id, name] of EXTRA_TOGGLES) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'cr-top-btn cr-ptoggle';
    button.dataset.panel = id;
    button.textContent = name;
    button.addEventListener('click', () => {
      if (layout.mode === 'phone') layout.setActiveSheet(layout.activeSheet === id ? null : id);
      else layout.toggleVisible(id);
    });
    strip.append(button);
    extraButtons.push({ button, id });
  }
  const syncExtras = () => {
    for (const { button, id } of extraButtons) {
      const on = layout.mode === 'phone' ? layout.activeSheet === id : Boolean(layout.get(id)?.visible);
      button.classList.toggle('active', on);
      button.setAttribute('aria-pressed', String(on));
    }
  };
  layout.subscribe(syncExtras);
  syncExtras();

  // The shell's rail list omits one camera the rig supports.
  const railCamera = q('.cr-right-rail select');
  if (railCamera && ![...railCamera.options].some((option) => option.value === 'ground-tracking')) {
    railCamera.append(new Option('ground-tracking', 'ground-tracking'));
  }

  const banner = document.createElement('div');
  banner.className = 'sim-paused';
  banner.setAttribute('role', 'status');
  root.append(banner);
  const syncPaused = () => {
    const state = controller.getUiState();
    const text = state.crashed
      ? 'Vehicle lost · press Reset to fly again'
      : 'Paused · commands queue until you press Space';
    if (banner.textContent !== text) banner.textContent = text;
    banner.hidden = !(state.paused || state.crashed) || state.fastForwarding;
  };
  controller.subscribe(syncPaused);
  syncPaused();

  // A panel that just opened is brought into view inside its dock.
  let openPanels = new Set();
  layout.subscribe(() => {
    const now = new Set(layout.list().filter((panel) => panel.visible).map((panel) => panel.id));
    const opened = [...now].filter((id) => !openPanels.has(id));
    openPanels = now;
    if (opened.length !== 1 || layout.mode === 'phone') return;
    requestAnimationFrame(() => {
      q(`.cr-panel[data-panel="${opened[0]}"]`)?.scrollIntoView({ block: 'nearest' });
    });
  });

  // On phones the view chips join the transport row, which saves a line of the bar.
  const chips = q('.cr-quick-chips');
  const chipsHome = chips.nextSibling;
  const placeChips = () => {
    const transport = q('.cr-transport');
    if (layout.mode === 'phone') {
      if (chips.parentNode !== transport) transport.append(chips);
    } else if (chips.parentNode === transport) {
      q('.cr-topbar').insertBefore(chips, chipsHome);
    }
  };
  layout.subscribe(placeChips);
  placeChips();

  // Compass and notices sit in the middle of whatever the docks leave free.
  const centre = () => {
    const bounds = root.getBoundingClientRect();
    const edge = (selector, side, fallback) => {
      const node = q(selector);
      const open = node && node.childElementCount > 0 && node.offsetWidth > 0;
      return open ? node.getBoundingClientRect()[side] - bounds.left : fallback;
    };
    const from = edge('.cr-dock.left', 'right', edge('.cr-tele-hud', 'right', 0));
    const to = edge('.cr-dock.right', 'left', bounds.width);
    const free = to - from > 280 && layout.mode !== 'phone';
    if (free) stage.style.setProperty('--mid', `${(from + to) / 2}px`);
    else stage.style.removeProperty('--mid');
  };
  const centreSoon = () => requestAnimationFrame(centre);
  layout.subscribe(centreSoon);
  root.addEventListener('click', centreSoon);
  window.addEventListener('resize', centreSoon);
  root.addEventListener('transitionend', centreSoon);
  centreSoon();

  // Docks are positioned from the measured bar and flight deck so nothing overlaps.
  const measure = () => {
    stage.style.setProperty('--bar-h', `${q('.cr-topbar').offsetHeight}px`);
    stage.style.setProperty('--deck-h', `${q('.cr-pilot-cluster').offsetHeight}px`);
  };
  const sizes = new ResizeObserver(measure);
  sizes.observe(q('.cr-topbar'));
  sizes.observe(q('.cr-pilot-cluster'));
  measure();

  // A mouse or touch click must not keep focus, so Space stays Start / Stop.
  // Keyboard activation (detail 0) keeps focus where the user put it.
  root.addEventListener('click', (event) => {
    if (event.detail > 0) event.target.closest?.('button')?.blur();
  });

  // Accessibility for the two custom pointer controls.
  const lever = q('.cr-vthr-track');
  lever.tabIndex = 0;
  const joystick = q('.cr-joy-pad');
  joystick.tabIndex = 0;
  // Keyboard input replays pointer events, which carry no active pointer to capture.
  for (const node of [lever, joystick]) {
    node.setPointerCapture = (pointerId) => {
      try { Element.prototype.setPointerCapture.call(node, pointerId); } catch { /* synthetic */ }
    };
  }

  // Give the 3D view room on first load; every drawer stays one tap away.
  const width = window.innerWidth;
  if (layout.mode !== 'phone') {
    if (width < 1500) q('.cr-rail-handle.right').click();
    if (width < 1280) q('.cr-rail-handle.left').click();
    if (width < 1100) q('.cr-tele-handle').click();
  } else if (width < 620) {
    q('.cr-pilot-toggle').click();
  }

  new MutationObserver(cleanLabels).observe(root, { childList: true, subtree: true, characterData: true });
  cleanLabels();
  return { flash: shell.flash, measure };
}
