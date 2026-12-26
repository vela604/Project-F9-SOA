/**
 * ZADS-6B Lens-vs-Stick roster strip + site picker + split-lens bar.
 * Single-tap changes the lens only; taking control requires a sustained hold.
 */

import { el } from '../../panels/dom.js';
import { shortBodyLabel } from '../select.js';

export const HOLD_TAKE_CONTROL_MS = 550;

function setText(node, text) {
  const value = String(text);
  if (node.textContent !== value) node.textContent = value;
}

function setHoldProgress(button, progress) {
  const value = String(Math.max(0, Math.min(1, progress)));
  if (button.style && typeof button.style.setProperty === 'function') {
    button.style.setProperty('--hold-progress', value);
  } else if (button.style) {
    button.style['--hold-progress'] = value;
  }
}

export function createRosterWidget(doc, { port, store }) {
  const host = { ownerDocument: doc };
  const element = el(host, 'section', { class: 'z6b-roster-zone', 'aria-label': 'Vehicle roster' });

  const splitBar = el(host, 'div', { class: 'z6b-split-bar hidden' });
  const splitText = el(host, 'span', { class: 'z6b-split-text', text: '' });
  const belowPill = el(host, 'span', { class: 'z6b-below-horizon hidden', text: 'BELOW HORIZON' });
  const returnBtn = el(host, 'button', { class: 'z6b-return-btn', type: 'button', text: 'Return' });
  const holdBtn = el(host, 'button', { class: 'z6b-hold-btn hidden', type: 'button', text: 'Hold to fly' });
  splitBar.append(splitText, belowPill, returnBtn, holdBtn);

  const sitesMenu = el(host, 'div', { class: 'z6b-sites-menu hidden', 'aria-label': 'Ground sites' });
  const roster = el(host, 'div', { class: 'z6b-roster' });
  const sitesBtn = el(host, 'button', { class: 'z6b-sites-btn', type: 'button', text: '+ Sites' });
  roster.append(sitesBtn);
  element.append(splitBar, sitesMenu, roster);

  const chips = new Map();
  const siteButtons = new Map();
  const viewpointButtons = new Map();
  let bodySignature = '';
  let siteSignature = '';
  let viewpointSignature = '';
  let lastModel = null;
  let holdBodyId = null;
  let holding = false;
  let holdTimer = null;
  let progressTimer = null;
  let holdStartedMs = 0;

  const win = doc?.defaultView ?? globalThis.window ?? null;

  function clearHold() {
    holding = false;
    if (holdTimer !== null) {
      globalThis.clearTimeout(holdTimer);
      holdTimer = null;
    }
    if (progressTimer !== null) {
      globalThis.clearInterval(progressTimer);
      progressTimer = null;
    }
    holdBtn.classList.remove('is-holding');
    holdBtn.dataset.holding = 'false';
    setHoldProgress(holdBtn, 0);
  }

  function startHold(bodyId) {
    if (!bodyId) return;
    clearHold();
    holding = true;
    holdBodyId = bodyId;
    holdStartedMs = Date.now();
    holdBtn.classList.add('is-holding');
    holdBtn.dataset.holding = 'true';
    setHoldProgress(holdBtn, 0);
    progressTimer = globalThis.setInterval(() => {
      const elapsed = Date.now() - holdStartedMs;
      setHoldProgress(holdBtn, Math.min(1, elapsed / HOLD_TAKE_CONTROL_MS));
    }, 30);
    progressTimer?.unref?.();
    holdTimer = globalThis.setTimeout(() => {
      const target = holdBodyId;
      holdTimer = null;
      clearHold();
      if (target) {
        try { port.takeControl(target, { moveCamera: false }); } catch { /* ignore control errors */ }
      }
    }, HOLD_TAKE_CONTROL_MS);
    holdTimer?.unref?.();
  }

  function cancelHold() {
    clearHold();
  }

  holdBtn.addEventListener('pointerdown', (event) => {
    event?.preventDefault?.();
    if (!holdBodyId) return;
    startHold(holdBodyId);
  });
  holdBtn.addEventListener('pointerup', cancelHold);
  holdBtn.addEventListener('pointercancel', cancelHold);
  holdBtn.addEventListener('pointerleave', cancelHold);
  if (typeof win?.addEventListener === 'function') win.addEventListener('blur', cancelHold);

  function rebuildBodies(bodies) {
    chips.clear();
    const nodes = [sitesBtn];
    for (const body of bodies) {
      const btn = el(host, 'button', { class: 'z6b-chip', type: 'button' });
      btn.dataset.bodyId = body.id;
      btn.dataset.role = body.role ?? '';
      const icon = el(host, 'span', { class: 'z6b-chip-icon', 'aria-hidden': 'true', text: '◇' });
      const label = el(host, 'span', { class: 'z6b-chip-label', text: body.label });
      const alt = el(host, 'span', { class: 'z6b-chip-alt', text: '' });
      btn.append(icon, label, alt);
      btn.addEventListener('click', () => {
        port.setViewpoint?.(null);
        port.setLens({ kind: 'body', id: body.id });
      });
      chips.set(body.id, { button: btn, icon, label, alt });
      nodes.push(btn);
    }
    roster.replaceChildren(...nodes);
  }

  function rebuildSites(sites, viewpoints = []) {
    siteButtons.clear();
    viewpointButtons.clear();
    const nodes = [];
    for (const site of sites) {
      const btn = el(host, 'button', { class: 'z6b-site-btn', type: 'button' });
      btn.dataset.siteId = site.id;
      btn.dataset.siteKind = site.kind ?? 'site';
      const label = el(host, 'span', { class: 'z6b-site-label', text: site.label ?? site.id });
      const kind = el(host, 'span', { class: 'z6b-site-kind', text: site.kind ?? '' });
      btn.append(label, kind);
      btn.addEventListener('click', () => {
        port.setViewpoint?.(null);
        port.setLens({ kind: 'site', id: site.id });
        store.setSitesMenuOpen(false);
        if (lastModel) update(lastModel);
      });
      siteButtons.set(site.id, { button: btn, label, kind });
      nodes.push(btn);
    }
    if (viewpoints.length > 0) {
      const heading = el(host, 'div', { class: 'z6b-menu-label', text: 'SPECTATOR LENSES' });
      nodes.push(heading);
      for (const vp of viewpoints) {
        const btn = el(host, 'button', { class: 'z6b-viewpoint-btn', type: 'button' });
        btn.dataset.viewpointId = vp.id;
        btn.dataset.siteId = vp.siteId ?? '';
        btn.dataset.style = vp.style ?? 'spectator';
        const label = el(host, 'span', { class: 'z6b-site-label', text: vp.name ?? vp.id });
        const kind = el(host, 'span', { class: 'z6b-site-kind', text: vp.style ?? vp.mic ?? 'lens' });
        btn.append(label, kind);
        btn.addEventListener('click', () => {
          port.setViewpoint?.(vp.id);
          store.setSitesMenuOpen(false);
          if (lastModel) update(lastModel);
        });
        viewpointButtons.set(vp.id, { button: btn, label, kind });
        nodes.push(btn);
      }
    }
    sitesMenu.replaceChildren(...nodes);
  }

  sitesBtn.addEventListener('click', () => {
    const next = !store.getState().sitesMenuOpen;
    store.setSitesMenuOpen(next);
    if (lastModel) update(lastModel);
  });

  returnBtn.addEventListener('click', () => {
    port.setViewpoint?.(null);
    const stickId = store.getState().stickId;
    if (stickId) port.setLens({ kind: 'body', id: stickId });
  });

  function update(model) {
    if (!model) return;
    lastModel = model;

    const bodies = Array.isArray(model.rosterBodies) ? model.rosterBodies : [];
    const nextBodySig = bodies.map((body) => body.id).join('|');
    if (nextBodySig !== bodySignature) {
      bodySignature = nextBodySig;
      rebuildBodies(bodies);
    }
    for (const body of bodies) {
      const entry = chips.get(body.id);
      if (!entry) continue;
      entry.button.classList.toggle('is-stick', body.isStick);
      entry.button.classList.toggle('is-lens', body.isLens);
      entry.button.classList.toggle('is-controllable', body.controllable);
      entry.button.classList.toggle('is-crashed', body.crashed);
      entry.button.dataset.stick = body.isStick ? '1' : '0';
      entry.button.dataset.lens = body.isLens ? '1' : '0';
      setText(entry.icon, body.isStick ? '◆' : (body.isLens ? '⌜ ⌟' : '◇'));
      setText(entry.label, body.label);
      setText(entry.alt, body.altText ?? '');
      const aria = `${body.label}${body.isStick ? ' stick' : ''}${body.isLens ? ' lens' : ''}`;
      if (entry.button.getAttribute?.('aria-label') !== aria) entry.button.setAttribute('aria-label', aria);
    }

    const sites = Array.isArray(model.sites) ? model.sites : [];
    let viewpoints = [];
    if (typeof port.listViewpoints === 'function') {
      try {
        const list = port.listViewpoints();
        viewpoints = Array.isArray(list) ? list : [];
      } catch {
        viewpoints = [];
      }
    }
    const nextSiteSig = sites.map((site) => site.id).join('|');
    const nextVpSig = viewpoints.map((vp) => vp.id).join('|');
    if (nextSiteSig !== siteSignature || nextVpSig !== viewpointSignature) {
      siteSignature = nextSiteSig;
      viewpointSignature = nextVpSig;
      rebuildSites(sites, viewpoints);
    }
    for (const site of sites) {
      const entry = siteButtons.get(site.id);
      if (!entry) continue;
      setText(entry.label, site.label ?? site.id);
      setText(entry.kind, site.kind ?? '');
    }
    let activeViewpointId = null;
    if (typeof port.getViewpoint === 'function') {
      try {
        activeViewpointId = port.getViewpoint()?.id ?? null;
      } catch {
        activeViewpointId = null;
      }
    }
    for (const vp of viewpoints) {
      const entry = viewpointButtons.get(vp.id);
      if (!entry) continue;
      setText(entry.label, vp.name ?? vp.id);
      setText(entry.kind, vp.style ?? vp.mic ?? 'lens');
      entry.button.classList.toggle('is-active', activeViewpointId === vp.id);
      entry.button.dataset.active = activeViewpointId === vp.id ? '1' : '0';
    }

    const menuOpen = Boolean(store.getState().sitesMenuOpen);
    sitesMenu.classList.toggle('hidden', !menuOpen);

    const differs = model.lensDiffersFromStick === true;
    const belowHorizon = model.belowHorizon === true;
    splitBar.classList.toggle('hidden', !differs && !belowHorizon);
    belowPill.classList.toggle('hidden', !belowHorizon);
    if (differs) {
      setText(splitText, `Viewing ${model.viewingLabel} · Flying ${model.flyingLabel}`);
    } else if (belowHorizon) {
      setText(splitText, '');
    }

    const controllable = differs ? model.lensControllableBody : null;
    if (controllable) {
      holdBodyId = controllable.id;
      const label = shortBodyLabel(controllable.id, controllable.role);
      setText(holdBtn, `Hold to fly ${label}`);
      holdBtn.classList.remove('hidden');
    } else {
      holdBodyId = null;
      if (holding) clearHold();
      holdBtn.classList.add('hidden');
    }
  }

  function dispose() {
    clearHold();
    if (typeof win?.removeEventListener === 'function') win.removeEventListener('blur', cancelHold);
  }

  return { element, update, dispose };
}
