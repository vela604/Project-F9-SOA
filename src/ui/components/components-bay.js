/**
 * Technology Bay / Components Library — read-only DOM renderer + 3D viewport (browser only).
 *
 * Renders the headless registry in `registry.js` into the frosted-glass card grid
 * defined by `components.css`, beside the interactive 3D component inspection stage
 * in `src/render/component-stage.js`. This page is a pure type catalog: it declares
 * each reusable hardware type's structure (frame / slots), parameter schema and
 * capabilities, and never exposes an input. Per-vehicle numeric values are edited on
 * the Vehicle Fleet page.
 *
 * DESIGN RULE: nothing here branches on a component `id`. Rendering and selection
 * decisions only read generic record structure (`frame`, `parameterSchema`,
 * `capabilities`, category membership). The selected record is passed straight
 * through to `componentStage.setComponent(type)`.
 */

import { loadHardwareOverrides } from '../../config/hardware-specs.js';
import { createComponentStage, summarizeComponentRecord } from '../../render/stages/component-stage.js';
import {
  COMPONENT_CATEGORIES,
  getComponentsByCategory,
} from './registry.js';

const formatFixedValue = (value) => (typeof value === 'boolean' ? (value ? 'yes' : 'no') : value);

function make(doc, tag, className = '', text = null) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== null) node.textContent = String(text);
  return node;
}

function sectionLabel(doc, text) {
  return make(doc, 'div', 'tc-section-label', text);
}

function appendFrame(doc, card, type) {
  if (!Array.isArray(type.frame) || type.frame.length === 0) return;
  card.append(sectionLabel(doc, 'Frame'));
  const box = make(doc, 'div', 'tc-frame');
  for (const row of type.frame) {
    const line = make(doc, 'div');
    line.append(make(doc, 'span', 'fl', `${row.label}: `), doc.createTextNode(String(row.value ?? '—')));
    box.append(line);
  }
  card.append(box);
}

function appendParams(doc, card, type) {
  if (!Array.isArray(type.parameterSchema) || type.parameterSchema.length === 0) return;
  card.append(sectionLabel(doc, 'Parameter schema'));

  // Fixed physical catalogs (thrusters, propellants, materials) carry a numeric `value`;
  // parameterized hardware types only declare a schema. This mirrors the reference
  // Technology Bay renderer exactly and never inspects the category id.
  const hasFixedValues = type.parameterSchema.some((p) => p.value !== undefined);

  const table = make(doc, 'table', 'tc-params');
  const thead = make(doc, 'thead');
  const headRow = make(doc, 'tr');
  const headings = hasFixedValues
    ? ['Label', 'Key', 'Unit / range', 'Value']
    : ['Label', 'Key', 'Unit / range'];
  for (const heading of headings) headRow.append(make(doc, 'th', '', heading));
  thead.append(headRow);

  const tbody = make(doc, 'tbody');
  for (const param of type.parameterSchema) {
    const row = make(doc, 'tr');
    row.append(make(doc, 'td', '', param.label ?? '—'));
    row.append(make(doc, 'td', 'key', param.key ?? '—'));
    const range = param.min !== undefined || param.max !== undefined
      ? `${param.min ?? ''}${param.max !== undefined ? `–${param.max}` : '+'}`
      : '';
    row.append(make(doc, 'td', 'range', `${param.unit ?? ''}${range ? ` · ${range}` : ''}`));
    if (hasFixedValues) {
      row.append(make(doc, 'td', 'value', param.value !== undefined ? formatFixedValue(param.value) : '—'));
    }
    tbody.append(row);
  }

  table.append(thead, tbody);
  card.append(table);
}

function appendDerived(doc, card, type) {
  if (!Array.isArray(type.derived) || type.derived.length === 0) return;
  card.append(sectionLabel(doc, 'Derived performance'));
  const box = make(doc, 'div', 'tc-frame');
  for (const row of type.derived) {
    const line = make(doc, 'div');
    line.append(make(doc, 'span', 'fl', `${row.label}: `), doc.createTextNode(String(row.value ?? '—')));
    box.append(line);
  }
  card.append(box);
}

function appendCaps(doc, card, type) {
  if (!type.capabilities || typeof type.capabilities !== 'object') return;
  card.append(sectionLabel(doc, 'Capabilities'));
  const box = make(doc, 'div', 'tc-caps');
  for (const [key, on] of Object.entries(type.capabilities)) {
    box.append(make(doc, 'span', `cap-chip ${on ? 'on' : 'off'}`, `${key}: ${on ? 'yes' : 'no'}`));
  }
  card.append(box);
}

/** Deploy demo is enabled by generic capability flags only (never an id check). */
function supportsDeployDemo(type) {
  const caps = type?.capabilities;
  if (!caps || typeof caps !== 'object') return false;
  return Boolean(caps.stowable || caps.aeroControl || caps.fairingJettison || caps.jettisonable || caps.clamshell);
}

export function mountComponentsBay(root, {
  storage = null,
  THREE = null,
  stageCanvas = null,
} = {}) {
  const doc = root?.ownerDocument ?? globalThis.document;
  if (!doc) throw new Error('mountComponentsBay: a DOM document is required');

  loadHardwareOverrides(storage);

  // Adopt an existing canvas (provided by the page markup or options) before rebuilding.
  const existingCanvas = stageCanvas
    ?? (typeof root.querySelector === 'function' ? root.querySelector('canvas') : null);

  root.replaceChildren();
  root.classList.add('tb-root', 'tb-mounted');

  let activeCategory = COMPONENT_CATEGORIES[0]?.id ?? 'engineLayout';
  let selectedId = null;
  let selectedType = null;
  let stage = null;
  let resizeObserver = null;
  let onWindowResize = null;

  const uiState = {
    wireframe: false,
    showGrid: true,
    autoSpin: true,
    deployDemo: false,
  };

  /* ── viewport shell ───────────────────────────────────────────────────── */

  const workspace = make(doc, 'div', 'tb-workspace');
  const viewportCol = make(doc, 'aside', 'tb-viewport-col');
  const viewport = make(doc, 'section', 'tb-viewport zads-glass zads-reticle');
  viewport.setAttribute('aria-label', 'Interactive 3D component inspection viewport');

  const viewportHead = make(doc, 'header', 'tb-viewport-head');
  const titleBox = make(doc, 'div', 'tb-viewport-title');
  const kicker = make(doc, 'div', 'tb-kicker', 'Interactive 3D Inspection');
  const nameEl = make(doc, 'h2', 'tb-selected-name', 'Select a component');
  const kindEl = make(doc, 'span', 'tc-kind tb-kind-badge', 'type');
  titleBox.append(kicker, nameEl);
  const summaryEl = make(doc, 'div', 'tb-selected-summary', '');
  viewportHead.append(titleBox, kindEl, summaryEl);

  const canvasShell = make(doc, 'div', 'tb-canvas-shell');
  const canvas = existingCanvas ?? make(doc, 'canvas', 'tb-canvas');
  canvas.className = 'tb-canvas';
  if (typeof canvas.setAttribute === 'function') {
    if (!canvas.getAttribute?.('aria-label')) {
      canvas.setAttribute('aria-label', 'Interactive 3D component inspection canvas');
    }
  }
  canvasShell.append(canvas);

  let fallbackEl = null;
  const showFallback = (message) => {
    if (!fallbackEl) {
      fallbackEl = make(doc, 'div', 'tb-stage-fallback', message);
      canvasShell.append(fallbackEl);
    } else {
      fallbackEl.textContent = message;
    }
  };

  const toolbar = make(doc, 'div', 'tb-viewport-toolbar');
  toolbar.setAttribute('role', 'toolbar');
  toolbar.setAttribute('aria-label', '3D inspection controls');

  const makePill = (label, onClick, extraClass = '') => {
    const btn = make(doc, 'button', `tb-pill${extraClass ? ` ${extraClass}` : ''}`, label);
    btn.type = 'button';
    btn.setAttribute('aria-pressed', 'false');
    btn.addEventListener('click', onClick);
    return btn;
  };

  const wireBtn = makePill('Wireframe', () => {
    uiState.wireframe = !uiState.wireframe;
    stage?.setWireframe(uiState.wireframe);
    syncToolbar();
  });
  const gridBtn = makePill('Grid', () => {
    uiState.showGrid = !uiState.showGrid;
    stage?.setShowGrid(uiState.showGrid);
    syncToolbar();
  });
  const spinBtn = makePill('Spin', () => {
    uiState.autoSpin = !uiState.autoSpin;
    stage?.setAutoSpin(uiState.autoSpin);
    syncToolbar();
  });
  const deployBtn = makePill('Deploy Demo', () => {
    if (!supportsDeployDemo(selectedType)) return;
    uiState.deployDemo = !uiState.deployDemo;
    stage?.setDeployDemo(uiState.deployDemo);
    syncToolbar();
  }, 'tb-pill-deploy');
  const resetBtn = makePill('Reset Cam', () => {
    stage?.resetView();
  });
  const configureLink = make(doc, 'a', 'tb-pill tb-pill-link', 'Configure in Vehicle Control →');
  configureLink.href = 'fleet.html';
  toolbar.append(wireBtn, gridBtn, spinBtn, deployBtn, resetBtn, configureLink);

  viewport.append(viewportHead, canvasShell, toolbar);
  viewportCol.append(viewport);

  const catalogCol = make(doc, 'div', 'tb-catalog');
  const tabs = make(doc, 'div', 'cat-tabs');
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', 'Component categories');
  const grid = make(doc, 'div', 'card-grid');
  catalogCol.append(tabs, grid);

  workspace.append(viewportCol, catalogCol);
  root.append(workspace);

  /* ── 3D inspection stage (optional — works headless without THREE) ────── */

  if (THREE) {
    try {
      stage = createComponentStage({ THREE, canvas, autoStart: true });
      const st = stage.getState();
      uiState.wireframe = Boolean(st.wireframe);
      uiState.showGrid = Boolean(st.showGrid);
      uiState.autoSpin = Boolean(st.autoSpin);
      uiState.deployDemo = Boolean(st.deployDemo);
      if (!st.hasRenderer) showFallback('WebGL renderer unavailable — inspect the catalog data below.');
    } catch {
      stage = null;
      showFallback('3D inspection requires WebGL — inspect the catalog data below.');
    }
  } else {
    showFallback('3D inspection stage requires THREE — inspect the catalog data below.');
  }

  const resizeStage = () => {
    if (!stage || typeof stage.resize !== 'function') return;
    const rect = typeof canvasShell.getBoundingClientRect === 'function'
      ? canvasShell.getBoundingClientRect()
      : null;
    const w = Math.round(rect?.width || canvas.clientWidth || 0);
    const h = Math.round(rect?.height || canvas.clientHeight || 0);
    if (w > 0 && h > 0) stage.resize(w, h);
  };

  if (stage && typeof globalThis.ResizeObserver === 'function') {
    try {
      resizeObserver = new globalThis.ResizeObserver(() => resizeStage());
      resizeObserver.observe(canvasShell);
    } catch {
      resizeObserver = null;
    }
  }
  if (stage && typeof globalThis.addEventListener === 'function') {
    onWindowResize = () => resizeStage();
    globalThis.addEventListener('resize', onWindowResize);
  }
  resizeStage();

  /* ── selection / header / toolbar ─────────────────────────────────────── */

  const syncToolbar = () => {
    const setPill = (btn, active, disabled = false) => {
      btn.classList.toggle('is-active', Boolean(active) && !disabled);
      btn.setAttribute('aria-pressed', active && !disabled ? 'true' : 'false');
      btn.disabled = Boolean(disabled);
      if (disabled) btn.classList.add('is-disabled');
      else btn.classList.remove('is-disabled');
    };
    setPill(wireBtn, uiState.wireframe);
    setPill(gridBtn, uiState.showGrid);
    setPill(spinBtn, uiState.autoSpin);
    const deployAllowed = supportsDeployDemo(selectedType);
    if (!deployAllowed) uiState.deployDemo = false;
    setPill(deployBtn, uiState.deployDemo, !deployAllowed);
    deployBtn.title = deployAllowed
      ? 'Run the live deploy / deflect animation'
      : 'No deployable or articulated demo for this component type';
  };

  const applySelection = (type) => {
    selectedType = type ?? null;
    selectedId = type?.id ?? null;
    if (type) {
      nameEl.textContent = String(type.displayName ?? type.id ?? 'Component');
      kindEl.textContent = String(type.kind ?? 'type');
      const summary = summarizeComponentRecord(type);
      summaryEl.textContent = summary || 'Canonical type record';
    } else {
      nameEl.textContent = 'No component selected';
      kindEl.textContent = 'type';
      summaryEl.textContent = 'Select a component card to inspect its 3D model.';
    }
    if (stage) {
      if (type) stage.setComponent(type);
      const st = stage.getState();
      if (st.hasRenderer) {
        uiState.wireframe = Boolean(st.wireframe);
        uiState.showGrid = Boolean(st.showGrid);
        uiState.autoSpin = Boolean(st.autoSpin);
      }
      uiState.deployDemo = Boolean(st.deployDemo);
    } else {
      uiState.deployDemo = false;
    }
    syncToolbar();
    resizeStage();
  };

  const selectComponent = (type) => {
    if (!type || type.id === selectedId) return;
    applySelection(type);
    for (const card of grid.children ?? []) {
      const match = card?.dataset?.componentId === type.id;
      card.classList.toggle('is-selected', Boolean(match));
      if (typeof card.setAttribute === 'function') {
        card.setAttribute('aria-pressed', match ? 'true' : 'false');
      }
    }
  };

  /* ── category tabs + read-only cards ──────────────────────────────────── */

  function renderTabs() {
    tabs.replaceChildren();
    for (const category of COMPONENT_CATEGORIES) {
      const active = category.id === activeCategory;
      const btn = make(doc, 'button', `cat-tab zads-glass${active ? ' active' : ''}`, category.label);
      btn.type = 'button';
      btn.dataset.cat = category.id;
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
      btn.addEventListener('click', () => {
        activeCategory = category.id;
        selectedId = null;
        selectedType = null;
        renderTabs();
        renderGrid();
      });
      tabs.append(btn);
    }
  }

  function renderCard(type, selected) {
    const card = make(doc, 'article', `type-card zads-glass zads-reticle${selected ? ' is-selected' : ''}`);
    card.dataset.componentId = type.id ?? '';
    card.dataset.componentCategory = type.category ?? activeCategory;
    card.setAttribute('role', 'button');
    card.setAttribute('tabindex', '0');
    card.setAttribute('aria-pressed', selected ? 'true' : 'false');

    const head = make(doc, 'div', 'tc-head');
    const titleBoxCard = make(doc, 'div');
    titleBoxCard.append(make(doc, 'div', 'tc-name', type.displayName ?? type.id));
    titleBoxCard.append(make(doc, 'div', 'tc-id', type.id));
    head.append(titleBoxCard, make(doc, 'span', 'tc-kind', type.kind ?? 'type'));
    card.append(head);

    if (type.description) card.append(make(doc, 'p', 'tc-desc', type.description));

    appendFrame(doc, card, type);
    appendParams(doc, card, type);
    appendDerived(doc, card, type);
    appendCaps(doc, card, type);

    const activate = () => selectComponent(type);
    card.addEventListener('click', activate);
    card.addEventListener('keydown', (event) => {
      if (event?.key === 'Enter' || event?.key === ' ') {
        event.preventDefault?.();
        activate();
      }
    });
    return card;
  }

  function renderGrid() {
    grid.replaceChildren();
    const types = getComponentsByCategory(activeCategory);
    if (!types.length) {
      grid.append(make(doc, 'div', 'tc-empty', 'No component types defined in this category yet.'));
      applySelection(null);
      return;
    }
    const chosen = types.find((type) => type.id === selectedId) ?? types[0];
    for (const type of types) grid.append(renderCard(type, type.id === chosen.id));
    applySelection(chosen);
  }

  renderTabs();
  renderGrid();

  return {
    setCategory(categoryId) {
      if (!COMPONENT_CATEGORIES.some((c) => c.id === categoryId)) return;
      activeCategory = categoryId;
      selectedId = null;
      selectedType = null;
      renderTabs();
      renderGrid();
    },
    selectComponentId(componentId) {
      const types = getComponentsByCategory(activeCategory);
      const match = types.find((type) => type.id === componentId);
      if (match) selectComponent(match);
      return Boolean(match);
    },
    getSelected() {
      return selectedType;
    },
    getStage() {
      return stage;
    },
    destroy() {
      if (resizeObserver) {
        try { resizeObserver.disconnect(); } catch { /* ignore */ }
        resizeObserver = null;
      }
      if (onWindowResize && typeof globalThis.removeEventListener === 'function') {
        globalThis.removeEventListener('resize', onWindowResize);
        onWindowResize = null;
      }
      if (stage) {
        try { stage.dispose(); } catch { /* ignore */ }
        stage = null;
      }
      root.replaceChildren();
      root.classList.remove('tb-root', 'tb-mounted');
    },
  };
}
