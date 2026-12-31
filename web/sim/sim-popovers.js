// Floating panels. With a mouse, hovering a panel button peeks it and clicking pins it; with touch
// a tap opens one compact card and another tap closes it. Panels render once and stay mounted while
// open, so a slider is never rebuilt under the pointer. The stock docks and sheet stay empty: any
// request the shell makes through the layout manager is picked up and opened here instead.

const PANELS = Object.freeze([
  ['command-deck', 'Flight Control'], ['fueling', 'Propellant'], ['environment', 'Weather'], ['graphs', 'Plots'],
  ['bodies', 'Vehicles'], ['timeline', 'Events'], ['time', 'Time'], ['camera-view', 'Camera'],
  ['glossary', 'Glossary'], ['engine-cluster', 'Engines'], ['spectator', 'Viewpoints'],
  ['telemetry', 'Telemetry'], ['flight-data', 'Flight Data'], ['cheat', 'Sim Tools'],
]);
const NAMES = new Map(PANELS);
const WIDTHS = Object.freeze({
  graphs: 360, glossary: 340, bodies: 330, telemetry: 340, fueling: 320, 'command-deck': 320,
  time: 280, 'camera-view': 280, environment: 280, 'flight-data': 300, 'engine-cluster': 260,
});
const DEFAULT_WIDTH = 304;
const OPEN_DELAY_MS = 60;
const CLOSE_DELAY_MS = 220;
const REFRESH_MS = 150;
const EDGE = 8;
const PIN_ICON = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="M5.5 2h5l-.6 4.2 2.1 2.3H4l2.1-2.3z"/><path d="M8 8.5V14"/></svg>';

const clamp = (value, low, high) => Math.min(Math.max(value, low), Math.max(low, high));

export function mountPopovers({ root, controller, registry, layout, shell }) {
  const q = (selector) => root.querySelector(selector);
  const hover = window.matchMedia('(hover: hover) and (pointer: fine)');
  const ctx = { controller, registry, layoutManager: layout, flash: shell.flash };
  const open = new Map();
  const buttons = new Map();
  const layer = document.createElement('div');
  layer.className = 'sim-pops';
  root.append(layer);
  let zTop = 1;
  let openTimer = 0;
  let closeTimer = 0;

  const isPhone = () => layout.mode === 'phone';

  function paint() {
    for (const [id, button] of buttons) {
      const item = open.get(id);
      button.classList.toggle('active', Boolean(item));
      button.classList.toggle('pinned', Boolean(item?.pinned));
      button.setAttribute('aria-expanded', String(Boolean(item)));
    }
  }

  function close(id) {
    const item = open.get(id);
    if (!item) return;
    open.delete(id);
    item.node.remove();
    paint();
  }
  const closeAll = () => { for (const id of [...open.keys()]) close(id); };
  const closeUnmoved = () => {
    for (const [id, item] of [...open]) if (!item.node.dataset.floated) close(id);
  };
  const closePeeks = (except) => {
    for (const [id, item] of [...open]) if (id !== except && !item.pinned) close(id);
  };

  function setPinned(id, pinned) {
    const item = open.get(id);
    if (!item) return;
    item.pinned = pinned;
    item.node.classList.toggle('pinned', pinned);
    item.pin.setAttribute('aria-pressed', String(pinned));
    item.pin.title = pinned ? 'Unpin: close when the pointer leaves' : 'Pin open';
    paint();
  }

  /** Directly under its button, opening away from the middle so the rocket stays visible. */
  function place(id, { avoid = false } = {}) {
    const item = open.get(id);
    if (!item || item.moved) return;
    const { node } = item;
    node.style.left = node.style.top = node.style.width = node.style.maxHeight = '';
    if (isPhone()) {
      // A card hanging from the mission bar, only as wide and tall as its content needs.
      const width = Math.min(WIDTHS[id] ?? DEFAULT_WIDTH, root.clientWidth - 2 * EDGE);
      const top = q('.cr-topbar').offsetHeight + EDGE;
      Object.assign(node.style, {
        width: `${width}px`, left: `${(root.clientWidth - width) / 2}px`,
        top: `${top}px`, maxHeight: `${root.clientHeight - top - EDGE}px`,
      });
      return;
    }
    const bounds = root.getBoundingClientRect();
    const anchor = buttons.get(id).getBoundingClientRect();
    const width = Math.min(WIDTHS[id] ?? DEFAULT_WIDTH, bounds.width - 2 * EDGE);
    const top = q('.cr-topbar').offsetHeight + EDGE;
    const leftHalf = anchor.left + anchor.width / 2 < bounds.left + bounds.width / 2;
    let left = leftHalf ? anchor.right - bounds.left - width + 24 : anchor.left - bounds.left - 24;
    left = clamp(left, EDGE, bounds.width - width - EDGE);
    // Do not stack on open cards. A hovered card only moves while it still spans its button,
    // so the pointer can reach it; cards opened by the app may take any free spot.
    const others = [...open].filter(([other]) => other !== id).map(([, value]) => value.node);
    if (others.length) {
      const free = (x) => others.every((other) => x + width + 6 <= other.offsetLeft || x >= other.offsetLeft + other.offsetWidth + 6);
      const centre = anchor.left + anchor.width / 2 - bounds.left;
      const spots = [left, ...others.flatMap((other) => [other.offsetLeft - width - 8, other.offsetLeft + other.offsetWidth + 8])]
        .filter((x) => x >= EDGE && x + width <= bounds.width - EDGE && free(x))
        .filter((x) => avoid || (centre >= x && centre <= x + width))
        .sort((a, b) => Math.abs(a - left) - Math.abs(b - left));
      if (spots.length) left = spots[0];
      else if (avoid) left = clamp(left + others.length * 26, EDGE, bounds.width - width - EDGE);
    }
    // Stop above the flight deck when the card would sit over it, unless that leaves too little.
    const deck = q('.cr-pilot-body')?.getBoundingClientRect();
    let room = bounds.height - top - EDGE;
    if (deck?.height && left < deck.right - bounds.left && left + width > deck.left - bounds.left) {
      room = Math.max(Math.min(room, 360), deck.top - bounds.top - top - 36);
    }
    node.style.left = `${left}px`;
    node.style.top = `${top}px`;
    node.style.width = `${width}px`;
    node.style.maxHeight = `${room}px`;
  }

  /** A preset opens many cards at once: two edge columns that share the height. */
  function columns(ids) {
    const bounds = root.getBoundingClientRect();
    const top = q('.cr-topbar').offsetHeight + EDGE;
    const deck = q('.cr-pilot-body')?.getBoundingClientRect();
    const floor = deck?.height ? deck.top - bounds.top - 34 : bounds.height - EDGE;
    const rail = (side) => {
      const node = q(`.cr-${side}-rail`);
      return node && !node.classList.contains('rail-collapsed') ? node.offsetWidth + 18 : 26;
    };
    const sides = [[], []];
    for (const id of ids) sides[registry.get(id).defaultDock === 'left' ? 0 : 1].push(id);
    // Keep the two columns within one card of each other.
    sides.sort((a, b) => b.length - a.length);
    while (sides[0].length - sides[1].length > 1) sides[1].push(sides[0].pop());
    const leftHeavy = registry.get(sides[0][0])?.defaultDock === 'left';
    (leftHeavy ? sides : sides.reverse()).forEach((column, side) => {
      const share = (floor - top - EDGE * (column.length - 1)) / (column.length || 1);
      column.forEach((id, index) => {
        const item = open.get(id);
        const width = DEFAULT_WIDTH - 24;
        item.moved = true;
        item.node.style.width = `${width}px`;
        item.node.style.left = `${side === 0 ? rail('left') : bounds.width - rail('right') - width}px`;
        item.node.style.top = `${top + index * (share + EDGE)}px`;
        item.node.style.maxHeight = `${share}px`;
      });
    });
  }

  function drag(item, head) {
    head.addEventListener('pointerdown', (event) => {
      if (isPhone() || event.button !== 0 || event.target.closest('button')) return;
      const startX = event.clientX - item.node.offsetLeft;
      const startY = event.clientY - item.node.offsetTop;
      head.setPointerCapture(event.pointerId);
      const move = (next) => {
        item.moved = true;
        setPinned(item.id, true);
        item.node.style.left = `${clamp(next.clientX - startX, EDGE, root.clientWidth - item.node.offsetWidth - EDGE)}px`;
        item.node.style.top = `${clamp(next.clientY - startY, q('.cr-topbar').offsetHeight + 4, root.clientHeight - 60)}px`;
        item.node.style.maxHeight = `${root.clientHeight - item.node.offsetTop - EDGE}px`;
      };
      const stop = () => {
        head.removeEventListener('pointermove', move);
        head.removeEventListener('pointerup', stop);
        head.removeEventListener('pointercancel', stop);
      };
      head.addEventListener('pointermove', move);
      head.addEventListener('pointerup', stop);
      head.addEventListener('pointercancel', stop);
    });
  }

  function show(id, { pinned = false, avoid = false } = {}) {
    const spec = registry.get(id);
    if (!spec || !buttons.has(id)) return null;
    if (open.has(id)) {
      if (pinned) setPinned(id, true);
      return open.get(id);
    }
    if (isPhone()) closeUnmoved();
    else closePeeks(id);

    const node = document.createElement('div');
    node.className = 'sim-pop';
    const panel = document.createElement('article');
    panel.className = 'cr-panel';
    panel.dataset.panel = id;
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', NAMES.get(id));
    const head = document.createElement('header');
    head.className = 'cr-panel-head';
    const title = document.createElement('b');
    title.textContent = spec.title;
    const tool = (className, label, html) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = className;
      button.title = label;
      button.setAttribute('aria-label', label);
      button.innerHTML = html;
      return button;
    };
    const pin = tool('sim-pin', 'Pin open', PIN_ICON);
    const shut = tool('sim-close', 'Close panel', '×');
    const body = document.createElement('div');
    body.className = 'cr-panel-body';
    head.append(title, pin, shut);
    panel.append(head, body);
    node.append(panel);
    node.style.zIndex = String((zTop += 1));
    layer.append(node);

    const item = { id, node, pin, shut, pinned: false, moved: false, refresh: null };
    open.set(id, item);
    try {
      const refresh = spec.render(body, ctx);
      if (typeof refresh === 'function') item.refresh = refresh;
    } catch (error) {
      body.textContent = `This panel could not open: ${error.message}`;
    }
    pin.addEventListener('click', () => setPinned(id, !item.pinned));
    shut.addEventListener('click', () => close(id));
    node.addEventListener('pointerdown', () => { node.style.zIndex = String((zTop += 1)); });
    node.addEventListener('pointerenter', (event) => { if (event.pointerType === 'mouse') clearTimeout(closeTimer); });
    node.addEventListener('pointerleave', (event) => { if (event.pointerType === 'mouse') closeSoon(id); });
    drag(item, head);
    setPinned(id, pinned);
    place(id, { avoid });
    return item;
  }

  // A peek stays while a button is held inside it or a list or field in it has focus.
  let held = false;
  layer.addEventListener('pointerdown', () => { held = true; });
  window.addEventListener('pointerup', () => { held = false; });
  window.addEventListener('pointercancel', () => { held = false; });
  function closeSoon(id) {
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      const item = open.get(id);
      if (!item || item.pinned) return;
      const busy = held || (item.node.contains(document.activeElement)
        && document.activeElement.matches('select, textarea, input:not([type=range]):not([type=checkbox])'));
      if (busy || item.node.matches(':hover') || buttons.get(id).matches(':hover')) closeSoon(id);
      else close(id);
    }, CLOSE_DELAY_MS);
  }

  const strip = q('.cr-panel-toggles');
  strip.replaceChildren();
  for (const [id, name] of PANELS) {
    if (!registry.get(id)) continue;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'cr-top-btn cr-ptoggle';
    button.dataset.panel = id;
    button.textContent = name;
    button.setAttribute('aria-haspopup', 'dialog');
    button.addEventListener('pointerenter', (event) => {
      if (event.pointerType !== 'mouse' || !hover.matches) return;
      clearTimeout(openTimer);
      clearTimeout(closeTimer);
      openTimer = setTimeout(() => show(id), OPEN_DELAY_MS);
    });
    button.addEventListener('pointerleave', (event) => {
      if (event.pointerType !== 'mouse') return;
      clearTimeout(openTimer);
      closeSoon(id);
    });
    button.addEventListener('click', (event) => {
      clearTimeout(openTimer);
      const item = open.get(id);
      if (!item) {
        const next = show(id, { pinned: true });
        if (event.detail === 0) next?.shut.focus();
      } else if (!item.pinned) setPinned(id, true);
      else close(id);
    });
    buttons.set(id, button);
    strip.append(button);
  }

  // Requests made through the layout manager: rail presets, the hidden Sandbox gesture and
  // the automatic Bodies panel after staging.
  let pending = 0;
  let discard = false;
  function adopt() {
    pending = 0;
    const sheet = layout.activeSheet;
    const visible = layout.list().filter((panel) => panel.visible).map((panel) => panel.id);
    if (sheet) layout.setActiveSheet(null);
    for (const id of visible) layout.setVisible(id, false);
    const wanted = discard ? [] : [...new Set([...visible, ...(sheet ? [sheet] : [])])];
    discard = false;
    for (const id of wanted) show(id, { pinned: true, avoid: true });
    const shown = wanted.filter((id) => open.has(id));
    if (!isPhone() && shown.length > 2) columns(shown);
  }
  let mode = layout.mode;
  layout.subscribe(() => {
    if (layout.mode !== mode) {
      mode = layout.mode;
      closeAll();
    }
    if (!pending && (layout.activeSheet || layout.list().some((panel) => panel.visible))) pending = setTimeout(adopt, 0);
  });
  q('.cr-right-rail .cr-rail-danger')?.addEventListener('click', () => { closeAll(); discard = true; }, true);
  q('.cr-right-rail select[aria-label="Workspace preset"]')?.addEventListener('change', closeAll);

  // Narrow screens: tapping outside the card and the mission bar dismisses it.
  document.addEventListener('pointerdown', (event) => {
    if (isPhone() && !layer.contains(event.target) && !event.target.closest('.cr-topbar')) closeUnmoved();
  }, true);

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !open.size) return;
    const [top] = [...open.values()].sort((a, b) => Number(b.node.style.zIndex) - Number(a.node.style.zIndex));
    close(top.id);
  });
  window.addEventListener('resize', () => { for (const id of open.keys()) place(id); });
  setInterval(() => {
    if (document.hidden) return;
    for (const item of open.values()) {
      try { item.refresh?.(); } catch { /* one panel must not stop the others */ }
    }
  }, REFRESH_MS);
  adopt();
}
