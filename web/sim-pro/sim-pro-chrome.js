// Simulation Pro chrome: inline icons and small floating popovers. No DOM work at import time.
const svg = (body) => `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const ICONS = Object.freeze({
  caret: svg('<path d="m7 10 5 5 5-5"/>'),
  play: svg('<path d="M8 5.5 18.5 12 8 18.5Z"/>'),
  pause: svg('<path d="M9 6v12M15 6v12"/>'),
  reset: svg('<path d="M4.5 12a7.5 7.5 0 1 0 2.3-5.4M4.5 4.5v4h4"/>'),
  skip: svg('<path d="m13 7 5 5-5 5M6 7l5 5-5 5"/>'),
  replay: svg('<path d="M11 7 6 12l5 5M18 7l-5 5 5 5"/>'),
  full: svg('<path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/>'),
  eyeOff: svg('<path d="M4 4l16 16M9.5 5.6A10 10 0 0 1 21 12a12 12 0 0 1-2.4 3M6.2 7.4A12 12 0 0 0 3 12s3 6.5 9 6.5a9 9 0 0 0 3.6-.7"/>'),
  eye: svg('<path d="M3 12s3-6.5 9-6.5S21 12 21 12s-3 6.5-9 6.5S3 12 3 12Z"/><circle cx="12" cy="12" r="2.8"/>'),
  soundOn: svg('<path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4ZM15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/>'),
  soundOff: svg('<path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4ZM16 10l4.5 4.5M20.5 10 16 14.5"/>'),
});

/** Set a button's icon and visible label (label is plain text, never markup). */
export function decorate(button, icon, label = '') {
  const key = `${icon}|${label}`;
  if (button.dataset.face === key) return;
  button.dataset.face = key;
  button.innerHTML = ICONS[icon] ?? '';
  if (label) {
    const span = button.ownerDocument.createElement('span');
    span.textContent = label;
    button.append(span);
  }
}

const HOVER_OPEN_MS = 60;
/** How long a hover-opened panel waits for the pointer to come back. */
const HOVER_CLOSE_MS = 180;
/** A click this soon after hover opened a panel means "keep it", not "use it". */
const CLICK_AFTER_HOVER_MS = 300;

/** Wheel travel in pixels, whatever unit the browser reports. */
export const wheelPixels = (event) => event.deltaY * (event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 800 : 1);

/**
 * Call `step(+1 | -1)` once per mouse notch, or per equivalent trackpad travel. The wheel never
 * reaches anything behind the control.
 */
function onWheelStep(element, step) {
  let travel = 0;
  let last = 0;
  element.addEventListener('wheel', (event) => {
    event.preventDefault();
    event.stopPropagation();
    const delta = wheelPixels(event);
    if (!delta) return;
    if (event.timeStamp - last > 250 || Math.sign(delta) !== Math.sign(travel)) travel = 0;
    last = event.timeStamp;
    // One notch of a mouse wheel is about 100 px; trackpads send many small deltas.
    travel += delta;
    if (Math.abs(travel) < 40) return;
    travel = 0;
    step(Math.sign(delta));
  }, { passive: false });
}

/**
 * A button that steps through a few options: click or wheel down for the next, right-click,
 * Shift-click or wheel up for the previous.
 */
export function createCycle(button, { name, options, get, set }) {
  const step = (by) => {
    if (button.disabled) return;
    const at = Math.max(0, options.findIndex(([value]) => value === get()));
    set(options[(at + by + options.length) % options.length][0]);
  };
  button.classList.add('pp-cycle');
  button.addEventListener('click', (event) => step(event.shiftKey ? -1 : 1));
  button.addEventListener('contextmenu', (event) => { event.preventDefault(); step(-1); });
  onWheelStep(button, step);
  return {
    paint() {
      const text = options.find(([value]) => value === get())?.[1] ?? String(get());
      if (button.textContent !== text) {
        button.textContent = text;
        button.setAttribute('aria-label', `${name}: ${text}`);
      }
    },
  };
}

/**
 * Popovers live on the shell root (not inside the scrolling dock, which would clip them) and are
 * placed beside their anchor button. With a mouse they open on hover and a click pins them;
 * touch and keyboard open and close them with the button.
 */
export function createPopovers(root) {
  const doc = root.ownerDocument;
  const fine = globalThis.matchMedia?.('(hover: hover) and (pointer: fine)');
  let open = null;
  let openTimer = 0;
  let closeTimer = 0;
  const cancel = () => { globalThis.clearTimeout(openTimer); globalThis.clearTimeout(closeTimer); };
  const close = () => {
    cancel();
    if (!open) return false;
    const was = open;
    open = null;
    was.panel.hidden = true;
    was.anchor.setAttribute('aria-expanded', 'false');
    was.anchor.removeAttribute('aria-activedescendant');
    return true;
  };
  /** Below the button, else above it, else beside it: whichever keeps the panel on screen. */
  const place = () => {
    if (!open) return;
    const a = open.anchor.getBoundingClientRect();
    const { panel } = open;
    panel.style.maxHeight = '';
    const vw = globalThis.innerWidth || 1, vh = globalThis.innerHeight || 1;
    const width = panel.offsetWidth, height = panel.offsetHeight;
    const rail = open.anchor.closest('.pp-dock, .pp-foot-bar');
    const box = rail?.getBoundingClientRect();
    let left = Math.max(8, Math.min(a.left, vw - width - 8));
    let topPx = a.bottom + 6;
    if (box && box.height > box.width) {
      // A side rail: open towards the middle of the screen.
      left = box.left < vw / 2 ? box.right + 6 : box.left - width - 6;
      topPx = Math.max(8, Math.min(a.top, vh - height - 8));
    } else if (topPx + height > vh - 8) {
      const above = a.top - 6;
      if (above > vh - topPx) {
        if (height > above - 8) panel.style.maxHeight = `${above - 8}px`;
        topPx = Math.max(8, above - Math.min(height, above - 8));
      } else panel.style.maxHeight = `${vh - topPx - 8}px`;
    }
    panel.style.left = `${left}px`;
    panel.style.top = `${topPx}px`;
  };
  const show = (panel, anchor, { pinned, onOpen }) => {
    close();
    onOpen?.();
    panel.hidden = false;
    open = { panel, anchor, pinned, at: globalThis.performance.now() };
    anchor.setAttribute('aria-expanded', 'true');
    place();
  };
  /** Open on hover, and close again shortly after the pointer leaves an unpinned panel. */
  const hover = (anchor, panel, onOpen) => {
    const mouse = (event) => event.pointerType === 'mouse' && fine?.matches;
    anchor.addEventListener('pointerenter', (event) => {
      if (!mouse(event) || anchor.disabled) return;
      cancel();
      if (open?.panel === panel || open?.pinned) return;
      openTimer = globalThis.setTimeout(() => show(panel, anchor, { pinned: false, onOpen }), HOVER_OPEN_MS);
    });
    const leave = (event) => {
      if (!mouse(event)) return;
      cancel();
      closeTimer = globalThis.setTimeout(() => {
        // Someone typing in the panel keeps it, wherever the pointer is.
        if (open?.panel === panel && !open.pinned && !panel.contains(doc.activeElement)) close();
      }, HOVER_CLOSE_MS);
    };
    anchor.addEventListener('pointerleave', leave);
    panel.addEventListener('pointerleave', leave);
    panel.addEventListener('pointerenter', cancel);
    // Using anything inside keeps the panel open.
    panel.addEventListener('pointerdown', () => { if (open?.panel === panel) open.pinned = true; });
  };
  const panelFor = (label, className = '') => {
    const panel = doc.createElement('div');
    panel.className = `pp-pop ${className}`.trim();
    panel.setAttribute('role', 'group');
    panel.setAttribute('aria-label', label);
    panel.hidden = true;
    root.append(panel);
    return panel;
  };
  const onOutside = (event) => {
    if (open && !open.panel.contains(event.target) && !open.anchor.contains(event.target)) close();
  };
  // A phone keyboard resizes the window: keep the panel whose field is being typed in.
  const onResize = () => { if (open?.panel.contains(doc.activeElement)) place(); else close(); };
  doc.addEventListener('pointerdown', onOutside, true);
  globalThis.addEventListener?.('resize', onResize);
  return {
    close,
    show,
    hover,
    panelFor,
    get current() { return open; },
    get isOpen() { return Boolean(open); },
    attach(anchor, label, onOpen = null) {
      const panel = panelFor(label);
      anchor.setAttribute('aria-expanded', 'false');
      anchor.addEventListener('click', () => {
        cancel();
        if (open?.panel !== panel) show(panel, anchor, { pinned: true, onOpen });
        else if (open.pinned) close();
        else open.pinned = true;
      });
      hover(anchor, panel, onOpen);
      return panel;
    },
    dispose() {
      cancel();
      doc.removeEventListener('pointerdown', onOutside, true);
      globalThis.removeEventListener?.('resize', onResize);
    },
  };
}

let menus = 0;
/**
 * A picker with its own menu, in place of a native select. The wheel moves a highlight and a left
 * or right click takes it; on a phone it is one tap to open and one to choose.
 */
export function createSmartMenu(popovers, anchor, { name, options = [], value = options[0]?.[0], onPick }) {
  const doc = anchor.ownerDocument;
  const panel = popovers.panelFor(name, 'pp-menu-list');
  panel.setAttribute('role', 'listbox');
  panel.id = `pp-menu-${menus += 1}`;
  anchor.classList.add('pp-pick');
  anchor.setAttribute('aria-haspopup', 'listbox');
  anchor.setAttribute('aria-expanded', 'false');
  anchor.setAttribute('aria-controls', panel.id);
  const face = doc.createElement('span');
  anchor.innerHTML = ICONS.caret;
  anchor.prepend(face);
  let list = [];
  let current = value;
  let active = 0;
  let signature = '';
  const isOpen = () => popovers.current?.panel === panel;
  const selected = () => Math.max(0, list.findIndex(([v]) => v === current));

  const paintFace = () => {
    const text = list.find(([v]) => v === current)?.[1] ?? '';
    if (face.textContent !== text) face.textContent = text;
    anchor.setAttribute('aria-label', `${name}: ${text}`);
  };
  const highlight = (index, reveal = false) => {
    active = Math.max(0, Math.min(list.length - 1, index));
    [...panel.children].forEach((item, i) => {
      item.classList.toggle('pp-active', i === active);
      item.setAttribute('aria-selected', String(list[i][0] === current));
    });
    const item = panel.children[active];
    if (!item) return;
    if (isOpen()) anchor.setAttribute('aria-activedescendant', item.id);
    if (reveal) item.scrollIntoView({ block: 'nearest' });
  };
  const take = (index) => {
    const chosen = list[index]?.[0];
    popovers.close();
    if (chosen === undefined || chosen === current) return;
    current = chosen;
    paintFace();
    onPick(chosen);
  };
  const build = () => {
    panel.replaceChildren();
    list.forEach(([, text], i) => {
      const item = doc.createElement('div');
      item.className = 'pp-option';
      item.id = `${panel.id}-${i}`;
      item.setAttribute('role', 'option');
      item.textContent = text;
      item.addEventListener('pointerenter', (event) => { if (event.pointerType === 'mouse') highlight(i); });
      item.addEventListener('click', () => take(i));
      item.addEventListener('contextmenu', (event) => { event.preventDefault(); event.stopPropagation(); take(i); });
      panel.append(item);
    });
  };
  const onOpen = () => { highlight(selected()); globalThis.requestAnimationFrame?.(() => highlight(active, true)); };
  const open = (pinned) => popovers.show(panel, anchor, { pinned, onOpen });
  const move = (by) => {
    if (anchor.disabled) return;
    if (!isOpen()) open(false);
    highlight(active + by, true);
  };

  let holdTimer = 0;
  let held = false;
  let touching = false;
  let from = null;
  const under = (touch) => [...panel.children].indexOf(doc.elementFromPoint(touch.clientX, touch.clientY)?.closest('.pp-option'));
  const endTouch = () => { globalThis.clearTimeout(holdTimer); touching = false; held = false; };
  anchor.addEventListener('touchstart', (event) => {
    endTouch();
    if (anchor.disabled || event.touches.length !== 1) return;
    touching = true;
    from = { x: event.touches[0].clientX, y: event.touches[0].clientY };
    holdTimer = globalThis.setTimeout(() => { held = true; if (!isOpen()) open(true); }, 250);
  }, { passive: true });
  anchor.addEventListener('touchmove', (event) => {
    const touch = event.touches[0];
    // Moving early is a scroll, not a hold.
    if (!held) { if (Math.hypot(touch.clientX - from.x, touch.clientY - from.y) > 8) globalThis.clearTimeout(holdTimer); return; }
    event.preventDefault();
    const at = under(touch);
    if (at >= 0) highlight(at);
  }, { passive: false });
  anchor.addEventListener('touchend', (event) => {
    if (held) {
      event.preventDefault(); // no synthetic click
      const at = under(event.changedTouches[0]);
      if (at >= 0) take(at);
    }
    endTouch();
  });
  anchor.addEventListener('touchcancel', endTouch);

  anchor.addEventListener('click', () => {
    if (!isOpen()) { open(true); return; }
    const { pinned, at } = popovers.current;
    if (!pinned && active === selected() && globalThis.performance.now() - at < CLICK_AFTER_HOVER_MS) popovers.current.pinned = true;
    else take(active);
  });
  anchor.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    if (anchor.disabled || touching) return;
    if (isOpen()) take(active); else open(true);
  });
  panel.addEventListener('contextmenu', (event) => { event.preventDefault(); take(active); });
  anchor.addEventListener('keydown', (event) => {
    const by = { ArrowDown: 1, ArrowUp: -1, PageDown: 5, PageUp: -5 }[event.key];
    if (by) { event.preventDefault(); if (isOpen()) move(by); else open(true); }
    else if (event.key === 'Tab' && isOpen()) popovers.close();
  });
  onWheelStep(anchor, move);
  onWheelStep(panel, move);
  popovers.hover(anchor, panel, onOpen);

  const api = {
    anchor,
    get value() { return current; },
    set value(next) {
      if (next === current) return;
      current = next;
      paintFace();
      if (isOpen()) highlight(active);
    },
    setOptions(next) {
      const stamp = JSON.stringify(next);
      if (stamp === signature) return;
      signature = stamp;
      const held = list[active]?.[0];
      list = next;
      build();
      paintFace();
      const at = list.findIndex(([v]) => v === held);
      highlight(at >= 0 ? at : selected());
    },
  };
  api.setOptions(options);
  return api;
}
