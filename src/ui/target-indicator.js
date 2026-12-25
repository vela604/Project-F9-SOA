import { el } from './panels/dom.js';

/** Compact SI target range: `< 1000 m` in metres, `< 1000 km` in km, else comma-grouped km. */
export function formatTargetDistance(meters) {
  if (!Number.isFinite(meters) || meters < 0) return '—';
  if (meters < 1000) return `${Math.round(meters).toLocaleString('en-US')} m`;
  if (meters < 1e6) {
    return `${(meters / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 })} km`;
  }
  return `${Math.round(meters / 1000).toLocaleString('en-US')} km`;
}

/**
 * Shared controlled-body HUD overlay: an on-screen corner-bracket reticle when the controlled
 * body is visible, or a directional edge arrow when the camera looks elsewhere. Clicking either
 * mode jumps focus straight back to the controlled body.
 */
export function createTargetIndicator(doc, { onFocusControlled } = {}) {
  const host = { ownerDocument: doc };
  const element = el(host, 'div', { class: 'zads-target-indicator hidden' });

  const reticle = el(host, 'div', { class: 'zads-target-reticle hidden' });
  const box = el(host, 'div', { class: 'zads-target-box' });
  const reticlePill = el(host, 'div', { class: 'zads-target-pill', text: '' });
  reticle.append(box, reticlePill);

  const edge = el(host, 'div', { class: 'zads-target-edge hidden' });
  const arrow = el(host, 'div', { class: 'zads-target-arrow', 'aria-hidden': 'true' });
  const edgePill = el(host, 'div', { class: 'zads-target-pill', text: '' });
  edge.append(arrow, edgePill);

  element.append(reticle, edge);

  const focusControlled = (event) => {
    event?.stopPropagation?.();
    onFocusControlled?.();
  };
  reticle.addEventListener('click', focusControlled);
  edge.addEventListener('click', focusControlled);

  function update(projection, { label = '', visible = false } = {}) {
    if (!visible || !projection) {
      element.classList.add('hidden');
      element.dataset.mode = 'hidden';
      reticle.classList.add('hidden');
      edge.classList.add('hidden');
      return;
    }
    element.classList.remove('hidden');
    const distance = formatTargetDistance(projection.distanceM);
    const pillText = `CTRL · ${label || '—'} · ${distance}`;
    if (projection.onScreen) {
      reticle.classList.remove('hidden');
      edge.classList.add('hidden');
      element.dataset.mode = 'onscreen';
      reticle.style.left = `${(projection.nx * 100).toFixed(2)}%`;
      reticle.style.top = `${(projection.ny * 100).toFixed(2)}%`;
      reticlePill.textContent = pillText;
    } else {
      reticle.classList.add('hidden');
      edge.classList.remove('hidden');
      element.dataset.mode = 'offscreen';
      edge.style.left = `${(projection.edgeNx * 100).toFixed(2)}%`;
      edge.style.top = `${(projection.edgeNy * 100).toFixed(2)}%`;
      arrow.style.transform = `rotate(${projection.angleRad.toFixed(4)}rad)`;
      edgePill.textContent = pillText;
    }
  }

  function dispose() {
    element.remove?.();
  }

  return { element, reticle, edge, arrow, reticlePill, edgePill, update, dispose };
}
