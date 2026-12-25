import { el } from './panels/dom.js';

const PX_PER_DEG = 2.6;
const CARDINALS = Object.freeze(['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW']);
const normalizeHeading = (deg) => ((deg % 360) + 360) % 360;

/**
 * Shared top-center sliding camera-heading compass tape. Built once; per-frame updates are a
 * single GPU-composited translate3d plus the numeric readout.
 */
export function createCompassTape(doc) {
  const host = { ownerDocument: doc };
  const element = el(host, 'div', {
    class: 'zads-compass-tape hidden',
    'aria-label': 'Camera heading compass',
  });
  const windowEl = el(host, 'div', { class: 'zads-compass-window' });
  const track = el(host, 'div', { class: 'zads-compass-track' });

  for (let deg = -180; deg <= 540; deg += 5) {
    const norm = normalizeHeading(deg);
    const isCardinal = norm % 45 === 0;
    const isDegree = !isCardinal && norm % 15 === 0;
    let cls = 'zads-compass-tick';
    let text = '';
    if (isCardinal) {
      cls += ' is-cardinal';
      if (norm === 0) cls += ' is-north';
      text = CARDINALS[Math.round(norm / 45) % 8];
    } else if (isDegree) {
      cls += ' is-degree';
      text = String(Math.round(norm)).padStart(3, '0');
    } else {
      cls += ' is-minor';
    }
    const tick = el(host, 'div', { class: cls, text });
    tick.style.left = `${(deg + 180) * PX_PER_DEG}px`;
    track.append(tick);
  }

  windowEl.append(track);
  const lubber = el(host, 'div', { class: 'zads-compass-lubber', 'aria-hidden': 'true' });
  const readout = el(host, 'div', { class: 'zads-compass-readout', text: '000° N' });
  element.append(windowEl, lubber, readout);

  let lastH = NaN;

  function update(headingDeg) {
    const raw = Number.isFinite(headingDeg) ? headingDeg : 0;
    const h = normalizeHeading(raw);
    if (Number.isFinite(lastH) && Math.abs(h - lastH) < 0.08) return;
    lastH = h;
    track.style.transform = `translate3d(${-(h + 180) * PX_PER_DEG}px, 0, 0)`;
    element.dataset.heading = h.toFixed(1);
    const rounded = Math.round(h) % 360;
    const cardinal = CARDINALS[Math.round(rounded / 45) % 8];
    readout.textContent = `${String(rounded).padStart(3, '0')}° ${cardinal}`;
  }

  function setVisible(visible) {
    element.classList.toggle('hidden', !visible);
  }

  function dispose() {
    element.remove?.();
  }

  return { element, window: windowEl, track, readout, update, setVisible, dispose };
}
