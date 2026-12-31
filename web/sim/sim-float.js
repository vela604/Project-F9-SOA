// A grip bar on each floating panel: drag it to move the panel, double-tap it to send it home.
// Movement uses the CSS `translate` property, so each panel's own position and animation stay put.
const FIXED = ['.cr-left-rail', '.cr-right-rail', '.cr-tele-card', '.cr-inst-body'];

export function mountFloating(root) {
  let top = null;
  // The last panel moved sits above the others and still under the mission bar. A popup stacks
  // through its layer, because its own z-index only counts inside that layer.
  function raise(node) {
    const next = node.closest('.sim-pops') ?? node;
    if (top && top !== next) top.style.zIndex = '38';
    top = next;
    next.style.zIndex = '39';
  }

  function addGrip(panel) {
    if (!panel || panel.querySelector(':scope > .sim-grip')) return;
    // A popup or a corner card moves with its wrapper, so the wrapper is what gets translated.
    const moved = panel.closest('.sim-pop, .cr-tele-hud, .cr-instruments') ?? panel;
    const grip = document.createElement('div');
    grip.className = 'sim-grip';
    grip.title = 'Drag to move. Double-tap to reset.';
    panel.prepend(grip);
    let x = 0;
    let y = 0;
    let lastTap = -Infinity;
    const place = () => { moved.style.translate = x || y ? `${x}px ${y}px` : ''; };
    const reset = () => { x = 0; y = 0; delete moved.dataset.floated; place(); };

    grip.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.timeStamp - lastTap < 320) { lastTap = -Infinity; reset(); return; }
      lastTap = event.timeStamp;
      const box = moved.getBoundingClientRect();
      const bounds = root.getBoundingClientRect();
      const bar = root.querySelector('.cr-topbar')?.getBoundingClientRect().bottom ?? bounds.top;
      const start = { px: event.clientX, py: event.clientY, x, y };
      const clamp = (value, low, high) => Math.min(Math.max(value, low), Math.max(low, high));
      grip.setPointerCapture(event.pointerId);
      const move = (next) => {
        const dx = clamp(next.clientX - start.px, bounds.left - box.left, bounds.right - box.right);
        const dy = clamp(next.clientY - start.py, bar - box.top, bounds.bottom - 40 - box.top);
        if (Math.hypot(dx, dy) < 4) return;
        x = start.x + dx;
        y = start.y + dy;
        moved.dataset.floated = 'true';
        raise(moved);
        place();
      };
      const stop = () => {
        for (const type of ['pointerup', 'pointercancel']) grip.removeEventListener(type, stop);
        grip.removeEventListener('pointermove', move);
      };
      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', stop);
      grip.addEventListener('pointercancel', stop);
    });
    // A rotation or window resize could strand a moved panel off screen.
    window.addEventListener('resize', reset);
  }

  const scan = () => {
    for (const selector of FIXED) addGrip(root.querySelector(selector));
    for (const panel of root.querySelectorAll('.sim-pop > .cr-panel')) addGrip(panel);
  };
  scan();
  const layer = root.querySelector('.sim-pops');
  if (layer) new MutationObserver(scan).observe(layer, { childList: true });
}
