/**
 * S18 DOM shell: top mission bar, docked panels, floating windows and the phone tab-bar/sheet.
 *
 * Only this file (and the panel render functions) touch the DOM. Layout/controller state stays in
 * the pure modules. Panel text refreshes are throttled to ~10 Hz so WebGL keeps its frame budget.
 */

import { PRESET_CONFIG, WORKSPACE_PRESETS } from './layouts.js';
import { createBodyWatcher } from './telemetry-store.js';
import { el } from './panels/dom.js';

const REFRESH_MS = 120;

function fmt(value, digits = 0) {
  return Number.isFinite(value) ? value.toLocaleString(undefined, { maximumFractionDigits: digits }) : '–';
}
function km(value) {
  return Number.isFinite(value) ? `${(value / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 })} km` : '–';
}

/**
 * @param {object} options
 * @param {object} options.root
 * @param {object} options.controller
 * @param {object} options.registry
 * @param {object} options.layoutManager
 * @param {object|null} [options.canvas]
 */
export function mountControlRoom({ root, controller, registry, layoutManager, canvas = null }) {
  const doc = root.ownerDocument ?? globalThis.document;
  if (!doc) throw new Error('mountControlRoom: a DOM document is required');
  root.replaceChildren();
  root.classList.add('cr-root');
  if (canvas && canvas.parentNode !== root) root.append(canvas);

  const ctx = {
    controller,
    registry,
    layoutManager,
    flash: (message) => flash(message),
  };

  const bodyWatcher = createBodyWatcher(layoutManager);
  bodyWatcher.sync(controller.sim);

  /* ── top bar ───────────────────────────────────────────────────── */

  const topbar = el(root, 'header', { class: 'cr-topbar' });
  const brand = el(topbar, 'div', { class: 'cr-brand' });
  brand.append(el(topbar, 'b', { text: 'F9 · S19' }), el(topbar, 'span', { text: 'mission control' }));
  topbar.append(brand);

  const stat = (label) => {
    const node = el(topbar, 'div', { class: 'cr-stat' });
    node.append(el(topbar, 'span', { text: label }), el(topbar, 'b', { text: '–' }));
    topbar.append(node);
    return node.lastChild;
  };
  const statT = stat('T+');
  const statAlt = stat('ALT');
  const statVel = stat('VEL');
  const statBody = stat('BODY');
  const statCam = stat('CAM');
  const statView = stat('VIEW');
  const cheatBadge = el(topbar, 'span', { class: 'cr-badge cr-badge-danger', text: 'CHEATED' });
  cheatBadge.style.display = 'none';

  const actions = el(topbar, 'div', { class: 'cr-top-actions' });
  for (const preset of WORKSPACE_PRESETS) {
    actions.append(el(topbar, 'button', {
      class: 'ui-button ui-small',
      type: 'button',
      text: preset,
      onClick: () => {
        layoutManager.applyPreset(preset);
        const overlays = PRESET_CONFIG[preset]?.overlays;
        if (overlays) controller.setOverlays(overlays);
      },
    }));
  }
  actions.append(el(topbar, 'button', {
    class: 'ui-button ui-small', type: 'button', text: 'EXPORT',
    onClick: () => {
      const json = layoutManager.exportJson();
      if (globalThis.navigator?.clipboard) void navigator.clipboard.writeText(json);
      flash('layout copied to clipboard');
    },
  }));
  actions.append(el(topbar, 'button', {
    class: 'ui-button ui-small', type: 'button', text: 'IMPORT',
    onClick: () => {
      const json = globalThis.prompt?.('Paste layout JSON');
      if (!json) return;
      try {
        layoutManager.importJson(json);
        flash('layout imported');
      } catch (error) {
        flash(`import failed: ${error.message}`);
      }
    },
  }));
  actions.append(el(topbar, 'button', {
    class: 'ui-button ui-small', type: 'button', text: 'RESET',
    onClick: () => { layoutManager.reset(); flash('layout reset'); },
  }));
  actions.append(el(topbar, 'a', {
    class: 'ui-button ui-small', href: 'index.html', text: 'Home',
  }));
  actions.append(el(topbar, 'a', {
    class: 'ui-button ui-small', href: 'fleet.html', text: 'Vehicle Control',
  }));
  actions.append(el(topbar, 'a', {
    class: 'ui-button ui-small', href: 'components.html', text: 'Components',
  }));
  actions.append(el(topbar, 'a', {
    class: 'ui-button ui-small', href: 'sim-minimal.html', text: 'Minimal',
  }));
  topbar.append(cheatBadge, actions);

  /* ── docks + float + phone sheet ───────────────────────────────── */

  const dockLeft = el(root, 'div', { class: 'cr-dock left' });
  const dockRight = el(root, 'div', { class: 'cr-dock right' });
  const dockBottom = el(root, 'div', { class: 'cr-dock bottom' });
  const floatLayer = el(root, 'div', { class: 'cr-float-layer' });
  const tabbar = el(root, 'nav', { class: 'cr-tabbar' });
  const sheet = el(root, 'section', { class: 'cr-sheet hidden' });
  const sheetHead = el(sheet, 'div', { class: 'cr-sheet-head' });
  const sheetTitle = el(sheetHead, 'span', { text: '' });
  const sheetBody = el(sheet, 'div', { class: 'cr-sheet-body' });
  sheetHead.append(sheetTitle, el(sheetHead, 'button', {
    class: 'ui-button ui-small cr-sheet-close', type: 'button', text: 'CLOSE',
    onClick: () => layoutManager.setActiveSheet(null),
  }));
  sheet.append(sheetHead, sheetBody);
  root.append(dockLeft, dockRight, dockBottom, floatLayer, tabbar, sheet);

  const toast = el(root, 'div', { class: 'ui-muted', style: 'position:fixed;left:50%;bottom:84px;transform:translateX(-50%);z-index:60;background:#111823;border:1px solid #223044;border-radius:8px;padding:6px 10px;opacity:0;transition:opacity .2s' });
  root.append(toast);
  let toastTimer = 0;
  function flash(message) {
    toast.textContent = message;
    toast.style.opacity = '1';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.style.opacity = '0'; }, 1800);
  }

  const refreshers = new Map();

  function panelSpec(id) {
    return registry.get(id);
  }

  function renderPanel(id) {
    const spec = panelSpec(id);
    if (!spec) return null;
    const panel = el(root, 'article', { class: 'cr-panel', dataset: { panel: id } });
    const head = el(panel, 'header', { class: 'cr-panel-head' });
    head.append(el(panel, 'span', { class: 'cr-icon', text: spec.icon || '▦' }), el(panel, 'b', { text: spec.title }));
    const tools = el(head, 'div', { class: 'cr-panel-tools' });
    const state = layoutManager.get(id);
    tools.append(
      el(tools, 'button', {
        type: 'button', title: 'Collapse', text: state?.collapsed ? '▢' : '—',
        onClick: () => layoutManager.toggleCollapsed(id),
      }),
      el(tools, 'button', {
        type: 'button', title: state?.dock === 'float' ? 'Dock' : 'Float',
        text: state?.dock === 'float' ? '⇤' : '⇱',
        onClick: () => {
          if (state?.dock === 'float') layoutManager.dock(id, spec.defaultDock === 'float' ? 'left' : spec.defaultDock);
          else layoutManager.float(id, { x: 120, y: 120, w: 360, h: 460 });
        },
      }),
      el(tools, 'button', { type: 'button', title: 'Hide', text: '×', onClick: () => layoutManager.setVisible(id, false) }),
    );
    head.append(tools);
    const body = el(panel, 'div', { class: 'cr-panel-body' });
    const refresh = spec.render(body, ctx);
    if (typeof refresh === 'function') refreshers.set(id, refresh);
    else refreshers.delete(id);
    if (state?.collapsed) panel.classList.add('collapsed');
    panel.append(head, body);
    return panel;
  }

  function orderedRows(state) {
    return [...state.panels].sort((a, b) => (
      a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    ));
  }

  function renderLayout() {
    dockLeft.replaceChildren();
    dockRight.replaceChildren();
    dockBottom.replaceChildren();
    floatLayer.replaceChildren();
    sheetBody.replaceChildren();
    refreshers.clear();

    const state = layoutManager.snapshot();
    const rows = orderedRows(state);
    if (state.mode === 'phone') {
      for (const row of rows) {
        if (!row.visible) continue;
        const panel = renderPanel(row.id);
        if (panel) {
          panel.classList.add('sheet-panel');
          sheetBody.append(panel);
        }
      }
      renderTabbar(state);
      return;
    }

    for (const row of rows) {
      if (!row.visible) continue;
      const spec = panelSpec(row.id);
      if (!spec) continue;
      const panel = renderPanel(row.id);
      if (!panel) continue;
      if (row.dock === 'float') {
        panel.style.left = `${row.float.x}px`;
        panel.style.top = `${row.float.y}px`;
        panel.style.width = `${row.float.w}px`;
        panel.style.height = `${row.float.h}px`;
        floatLayer.append(panel);
      } else if (row.dock === 'right') dockRight.append(panel);
      else if (row.dock === 'bottom') dockBottom.append(panel);
      else dockLeft.append(panel);
    }
    renderTabbar(state);
  }

  function renderTabbar(state) {
    tabbar.replaceChildren();
    if (state.mode !== 'phone') return;
    for (const row of orderedRows(state)) {
      if (!row.visible) continue;
      const spec = panelSpec(row.id);
      if (!spec) continue;
      const tab = el(tabbar, 'button', {
        class: `cr-tab${state.activeSheet === row.id ? ' active' : ''}`,
        type: 'button',
        onClick: () => layoutManager.setActiveSheet(state.activeSheet === row.id ? null : row.id),
      });
      tab.append(el(tab, 'span', { text: spec.icon || '▦' }), el(tab, 'span', { text: spec.title }));
      tabbar.append(tab);
    }
    const active = state.activeSheet;
    if (active) {
      const spec = panelSpec(active);
      sheetTitle.textContent = spec?.title ?? active;
      sheet.classList.remove('hidden');
      sheetBody.querySelectorAll('.cr-panel').forEach((node) => {
        if (node.dataset.panel !== active) node.remove();
      });
    } else {
      sheet.classList.add('hidden');
    }
  }

  /* ── refresh loop ──────────────────────────────────────────────── */

  let dirty = true;
  let timer = 0;
  function flush() {
    if (!dirty) return;
    dirty = false;
    const state = controller.getUiState();
    statT.textContent = `${fmt(state.timeS, 2)} s`;
    statAlt.textContent = km(state.altitudeM);
    statVel.textContent = state.speedMps >= 1000 ? `${fmt(state.speedMps / 1000, 2)} km/s` : `${fmt(state.speedMps, 0)} m/s`;
    statBody.textContent = state.activeBodyId ?? '–';
    statCam.textContent = state.cameraMode ?? '–';
    statView.textContent = state.viewMode ?? '–';
    cheatBadge.style.display = state.cheated ? 'inline-flex' : 'none';
    for (const refresh of refreshers.values()) {
      try { refresh(); } catch { /* one panel must not break the shell */ }
    }
  }

  const unsubscribeLayout = layoutManager.subscribe(() => {
    renderLayout();
    dirty = true;
    flush();
  });
  const unsubscribeController = controller.subscribe(({ reason } = {}) => {
    if (reason === 'scenario') bodyWatcher.reset(controller.sim);
    else bodyWatcher.sync(controller.sim);
    dirty = true;
  });

  root.append(topbar);
  renderLayout();
  flush();
  timer = setInterval(flush, REFRESH_MS);

  return {
    root,
    flash,
    refresh: flush,
    destroy() {
      clearInterval(timer);
      clearTimeout(toastTimer);
      unsubscribeLayout();
      unsubscribeController();
      root.replaceChildren();
      root.classList.remove('cr-root');
    },
  };
}

export { mountControlRoom as default };
