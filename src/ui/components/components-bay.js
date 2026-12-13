/**
 * Technology Bay / Components Library — read-only DOM renderer (browser only).
 *
 * Renders the headless registry in `registry.js` into the frosted-glass card grid
 * defined by `components.css`. This page is a pure type catalog: it declares each
 * reusable hardware type's structure (frame / slots) and parameter schema, and never
 * exposes an input. Per-vehicle numeric values are edited on the Vehicle Fleet page.
 *
 * DESIGN RULE: nothing here branches on a component `id`. Rendering decisions only
 * read generic record structure (`frame`, `parameterSchema`, `derived`, `capabilities`).
 */

import { loadHardwareOverrides } from '../../config/hardware-specs.js';
import {
  COMPONENT_CATEGORIES,
  getComponentsByCategory,
} from './registry.js';

const nf = (v, d = 2) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(d) : '—');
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

function renderFrame(doc, type) {
  if (!Array.isArray(type.frame) || type.frame.length === 0) return null;
  const frag = doc.createDocumentFragment();
  frag.append(sectionLabel(doc, 'Frame'));
  const box = make(doc, 'div', 'tc-frame');
  for (const row of type.frame) {
    const line = make(doc, 'div');
    line.append(make(doc, 'span', 'fl', `${row.label}: `), doc.createTextNode(String(row.value ?? '—')));
    box.append(line);
  }
  frag.append(box);
  return frag;
}

function renderParams(doc, type) {
  if (!Array.isArray(type.parameterSchema) || type.parameterSchema.length === 0) return null;
  const frag = doc.createDocumentFragment();
  frag.append(sectionLabel(doc, 'Parameter schema'));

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
  frag.append(table);
  return frag;
}

function renderDerived(doc, type) {
  if (!Array.isArray(type.derived) || type.derived.length === 0) return null;
  const frag = doc.createDocumentFragment();
  frag.append(sectionLabel(doc, 'Derived performance'));
  const box = make(doc, 'div', 'tc-frame');
  for (const row of type.derived) {
    const line = make(doc, 'div');
    line.append(make(doc, 'span', 'fl', `${row.label}: `), doc.createTextNode(String(row.value ?? '—')));
    box.append(line);
  }
  frag.append(box);
  return frag;
}

function renderCaps(doc, type) {
  if (!type.capabilities || typeof type.capabilities !== 'object') return null;
  const frag = doc.createDocumentFragment();
  frag.append(sectionLabel(doc, 'Capabilities'));
  const box = make(doc, 'div', 'tc-caps');
  for (const [key, on] of Object.entries(type.capabilities)) {
    box.append(make(doc, 'span', `cap-chip ${on ? 'on' : 'off'}`, `${key}: ${on ? 'yes' : 'no'}`));
  }
  frag.append(box);
  return frag;
}

export function mountComponentsBay(root, { storage = null } = {}) {
  const doc = root?.ownerDocument ?? globalThis.document;
  if (!doc) throw new Error('mountComponentsBay: a DOM document is required');

  loadHardwareOverrides(storage);
  root.replaceChildren();
  root.classList.add('tb-root');

  let activeCategory = 'engineLayout';

  const tabs = make(doc, 'div', 'cat-tabs');
  const grid = make(doc, 'div', 'card-grid');
  root.append(tabs, grid);

  function renderTabs() {
    tabs.replaceChildren();
    for (const category of COMPONENT_CATEGORIES) {
      const btn = make(doc, 'button', `cat-tab${category.id === activeCategory ? ' active' : ''}`, category.label);
      btn.type = 'button';
      btn.dataset.cat = category.id;
      btn.addEventListener('click', () => {
        activeCategory = category.id;
        renderTabs();
        renderGrid();
      });
      tabs.append(btn);
    }
  }

  function renderCard(type) {
    const card = make(doc, 'article', 'type-card');

    const head = make(doc, 'div', 'tc-head');
    const titleBox = make(doc, 'div');
    titleBox.append(make(doc, 'div', 'tc-name', type.displayName ?? type.id));
    titleBox.append(make(doc, 'div', 'tc-id', type.id));
    head.append(titleBox, make(doc, 'span', 'tc-kind', type.kind ?? 'type'));
    card.append(head);

    if (type.description) card.append(make(doc, 'p', 'tc-desc', type.description));

    for (const fragment of [
      renderFrame(doc, type),
      renderParams(doc, type),
      renderDerived(doc, type),
      renderCaps(doc, type),
    ]) {
      if (fragment) card.append(fragment);
    }

    return card;
  }

  function renderGrid() {
    grid.replaceChildren();
    const types = getComponentsByCategory(activeCategory);
    if (!types.length) {
      grid.append(make(doc, 'div', 'tc-empty', 'No component types defined in this category yet.'));
      return;
    }
    for (const type of types) grid.append(renderCard(type));
  }

  renderTabs();
  renderGrid();

  return {
    setCategory(categoryId) {
      if (!COMPONENT_CATEGORIES.some((c) => c.id === categoryId)) return;
      activeCategory = categoryId;
      renderTabs();
      renderGrid();
    },
    destroy() {
      root.replaceChildren();
      root.classList.remove('tb-root');
    },
  };
}
