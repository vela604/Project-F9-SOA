// Simulation Pro chrome: inline icons and small floating popovers. No DOM work at import time.
const svg = (body) => `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const ICONS = Object.freeze({
  caret: svg('<path d="m7 10 5 5 5-5"/>'),
  play: svg('<path d="M8 5.5 18.5 12 8 18.5Z"/>'),
  pause: svg('<path d="M9 6v12M15 6v12"/>'),
  reset: svg('<path d="M4.5 12a7.5 7.5 0 1 0 2.3-5.4M4.5 4.5v4h4"/>'),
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

/**
 * Popovers live on the shell root (not inside the scrolling dock, which would clip them)
 * and are placed under their anchor button.
 */
export function createPopovers(root) {
  const doc = root.ownerDocument;
  const all = [];
  let open = null;
  const close = () => {
    if (!open) return false;
    open.panel.hidden = true;
    open.anchor.setAttribute('aria-expanded', 'false');
    open = null;
    return true;
  };
  const place = () => {
    if (!open) return;
    const a = open.anchor.getBoundingClientRect();
    const width = open.panel.offsetWidth;
    const max = (globalThis.innerWidth || width) - width - 8;
    open.panel.style.left = `${Math.max(8, Math.min(a.left, max))}px`;
    open.panel.style.top = `${a.bottom + 6}px`;
  };
  const onOutside = (event) => {
    if (open && !open.panel.contains(event.target) && !open.anchor.contains(event.target)) close();
  };
  doc.addEventListener('pointerdown', onOutside, true);
  globalThis.addEventListener?.('resize', close);
  return {
    close,
    get isOpen() { return Boolean(open); },
    attach(anchor, label, onOpen = null) {
      const panel = doc.createElement('div');
      panel.className = 'pp-pop';
      panel.setAttribute('role', 'group');
      panel.setAttribute('aria-label', label);
      panel.hidden = true;
      root.append(panel);
      anchor.setAttribute('aria-expanded', 'false');
      anchor.addEventListener('click', () => {
        const same = open?.panel === panel;
        close();
        if (same) return;
        onOpen?.();
        panel.hidden = false;
        open = { panel, anchor };
        anchor.setAttribute('aria-expanded', 'true');
        place();
      });
      all.push(panel);
      return panel;
    },
    dispose() {
      doc.removeEventListener('pointerdown', onOutside, true);
      globalThis.removeEventListener?.('resize', close);
    },
  };
}
