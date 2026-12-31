// Presentation layer over the control-room shell: the compact top bar, clean labels, paused
// banner, layout measurements and first-view ergonomics. It never talks to the
// simulation.

const LEADING_GLYPH = /^(?:\p{Extended_Pictographic}|[▶⏩⏱⏸↺⏹✓⚠ⓘ☀])\uFE0F?\s*/u;
const LABEL_SELECTOR = [
  '.cr-top-play', '.cr-top-reset', '.cr-ff-open', '.cr-top-scale', '.cr-padtime-btn',
  '.cr-timebar-head b', '.cr-time-presets button', '.cr-ignite-btn', '.cr-cut-btn', '.cr-clamp-btn',
  '.cr-ff-head b', '.cr-ff-continue', '.cr-ff-complete-title', '.cr-rail-pro',
].join(',');
function make(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}

/**
 * One bar instead of four rows. The site header becomes a menu behind the wordmark; on phones the
 * primary actions stay up top, the rest scroll in one row and the panels sit behind one button.
 */
function compactBar({ root, layout }) {
  const q = (selector) => root.querySelector(selector);
  const bar = q('.cr-topbar');
  const siteHeader = document.querySelector('.z-top');

  const brand = make('button', 'sim-brand');
  brand.setAttribute('aria-label', 'ZADS site menu');
  brand.setAttribute('aria-expanded', 'false');
  const mark = siteHeader?.querySelector('.z-mark');
  if (mark) {
    const copy = mark.cloneNode(true);
    copy.removeAttribute('href');
    const holder = make('span', 'sim-brand-mark');
    holder.append(...copy.childNodes);
    brand.append(holder);
  } else brand.textContent = 'ZADS';
  bar.prepend(brand);

  const panelsButton = make('button', 'cr-top-btn sim-panels-btn');
  panelsButton.setAttribute('aria-label', 'Panels');
  panelsButton.title = 'Panels';
  panelsButton.innerHTML = '<svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><rect x="1" y="1" width="6" height="6" rx="1.5"/><rect x="9" y="1" width="6" height="6" rx="1.5"/><rect x="1" y="9" width="6" height="6" rx="1.5"/><rect x="9" y="9" width="6" height="6" rx="1.5"/></svg>';
  panelsButton.setAttribute('aria-expanded', 'false');
  bar.append(panelsButton);

  const setOpen = (button, className, open) => {
    document.body.classList.toggle(className, open);
    button.setAttribute('aria-expanded', String(open));
  };
  const closeMenus = () => {
    setOpen(brand, 'sim-nav-open', false);
    setOpen(panelsButton, 'sim-panels-open', false);
  };
  const toggle = (button, className) => {
    const open = !document.body.classList.contains(className);
    closeMenus();
    setOpen(button, className, open);
  };
  brand.addEventListener('click', () => toggle(brand, 'sim-nav-open'));
  panelsButton.addEventListener('click', () => toggle(panelsButton, 'sim-panels-open'));
  document.addEventListener('pointerdown', (event) => {
    if (event.target.closest?.('.z-top, .sim-brand, .sim-panels-btn, .cr-panel-toggles')) return;
    closeMenus();
  });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeMenus(); });
  q('.cr-panel-toggles').addEventListener('click', () => setOpen(panelsButton, 'sim-panels-open', false));
  document.body.classList.add('sim-merged');

  // Phones: Start and time scale join the first band; view chips and pad time join the scroll row.
  const transport = q('.cr-transport');
  const play = q('.cr-top-play');
  const scale = q('.cr-top-scale');
  const chips = q('.cr-quick-chips');
  const padTime = q('.cr-padtime-btn');
  const chipsNext = chips.nextSibling;
  const padNext = padTime.nextSibling;
  let phone = null;
  const place = () => {
    const next = layout.mode === 'phone';
    if (next === phone) return;
    phone = next;
    closeMenus();
    if (phone) {
      bar.insertBefore(play, panelsButton);
      bar.insertBefore(scale, panelsButton);
      transport.append(padTime, chips);
    } else {
      transport.prepend(play);
      transport.insertBefore(scale, q('.cr-ff-open').nextSibling);
      bar.insertBefore(chips, chipsNext);
      bar.insertBefore(padTime, padNext);
    }
  };
  layout.subscribe(place);
  place();
}

export function enhanceChrome({ root, controller, layout, shell }) {
  const stage = root.parentElement;
  const q = (selector) => root.querySelector(selector);

  function cleanLabels() {
    for (const node of root.querySelectorAll(LABEL_SELECTOR)) {
      const text = node.textContent;
      const next = text.replace(LEADING_GLYPH, '');
      if (next !== text) node.textContent = next;
    }
  }

  // The shell's rail list omits one camera the rig supports.
  const railCamera = q('.cr-right-rail select');
  if (railCamera && ![...railCamera.options].some((option) => option.value === 'ground-tracking')) {
    railCamera.append(new Option('ground-tracking', 'ground-tracking'));
  }

  const banner = make('div', 'sim-paused');
  banner.setAttribute('role', 'status');
  root.append(banner);
  const syncPaused = () => {
    const state = controller.getUiState();
    const text = state.crashed
      ? 'Vehicle lost · press Reset to fly again'
      : layout.mode === 'phone' ? 'Paused · commands queue until Start' : 'Paused · commands queue until you press Space';
    if (banner.textContent !== text) banner.textContent = text;
    banner.hidden = !(state.paused || state.crashed) || state.fastForwarding;
  };
  controller.subscribe(syncPaused);
  syncPaused();

  compactBar({ root, layout });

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
