/**
 * ZADS Ground Control — Launch Pads, Mechazilla Mounts, Landing Zones, ASDS Droneships & Ocean Zones.
 *
 * Mounts the shared `sites-store.js` SSOT editor into `root` with a single-context live 3D
 * ground asset stage (`pad-stage.js`). Every create / edit / delete persists through
 * `localStorage` so Vehicle Control missions and the 3D Flight Simulator pick up the same
 * infrastructure on their next boot.
 */

import { el, checkbox, select, badge } from '../panels/dom.js';
import { createPadStage, PAD_LIGHT_MODES, PAD_VIEW_MODES } from '../../render/stages/pad-stage.js';
import { GROUND_ASSET_PRESETS } from '../../world/sites-store.js';

const TABS = Object.freeze([
  { id: 'launchPads', label: 'Launch Pads', type: 'launchPad' },
  { id: 'landingZones', label: 'Landing Zones', type: 'landingZone' },
  { id: 'droneships', label: 'ASDS Droneships', type: 'droneship' },
  { id: 'oceanZones', label: 'Ocean Zones', type: 'oceanArea' },
]);

const VEHICLE_OPTIONS = Object.freeze([
  { id: 'f9b5', label: 'Falcon 9 B5' },
  { id: 'fh', label: 'Falcon Heavy' },
  { id: 'starship', label: 'Starship' },
]);

const PAD_PART_OPTIONS = Object.freeze([
  { id: 'tower', label: 'Lightning Tower' },
  { id: 'strongback', label: 'Strongback' },
  { id: 'clamps', label: 'Hold-down Clamps' },
  { id: 'flameTrench', label: 'Flame Trench' },
  { id: 'launchMount', label: 'Orbital Launch Mount' },
  { id: 'catchTower', label: 'Catch Tower' },
  { id: 'catchArms', label: 'Chopstick Catch Arms' },
]);

const LIGHT_LABELS = Object.freeze({
  studio: '☀ Studio',
  bright: '☀ Bright',
  night: '🌙 Night',
  dim: '☾ Dim',
});

const UI_LIGHT_MODES = Object.freeze(PAD_LIGHT_MODES.filter((mode) => mode !== 'dim'));
const VIEW_LABELS = Object.freeze({
  asset: '🏗 Asset 3D',
  earth: '🌍 Earth View',
});

const CONTACT_CAPTION = 'Zero-velocity contact plane above site/sea altitude (e.g. ASDS deck ~6 m, Mechazilla catch ~20–128 m, LZ pad ~0.5 m).';

const clone = (value) => JSON.parse(JSON.stringify(value));
const isNum = (value) => typeof value === 'number' && Number.isFinite(value);
const toNumber = (value, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

function defaultContactAltM(entry) {
  if (!entry) return 0;
  if (entry.type === 'droneship') return 6.0;
  if (entry.type === 'landingZone') return 0.5;
  if (entry.type === 'launchPad') {
    const mech = entry.padStyle === 'mechazilla'
      || entry.parts?.includes('catchArms')
      || entry.parts?.includes('catchTower');
    if (mech) return 82.0;
    return 4.5;
  }
  return 0;
}

function appendEl(container, tag, attrs = {}, children = []) {
  const node = el(container, tag, attrs, children);
  container.append(node);
  return node;
}

function uniqueId(store, prefix) {
  const used = new Set([
    ...store.listSites().map((site) => site?.id),
    ...store.listOceanAreas().map((area) => area?.id),
  ]);
  let n = 1;
  while (used.has(`${prefix}${n}`)) n += 1;
  return `${prefix}${n}`;
}

function formatCoord(lat, lon) {
  if (!isNum(lat) || !isNum(lon)) return '—';
  return `${lat.toFixed(3)}°, ${lon.toFixed(3)}°`;
}

function typeLabel(site) {
  if (!site) return 'Ground Asset';
  if (site.type === 'launchPad') {
    const mech = site.padStyle === 'mechazilla'
      || site.parts?.includes('catchArms')
      || site.parts?.includes('catchTower');
    if (mech) return 'Mechazilla Catch Tower';
    const heavy = site.padStyle === 'heavy-strongback'
      || site.parts?.includes('fssTower')
      || (site.compatibleVehicles?.includes('fh') && !site.parts?.includes('catchTower'));
    return heavy ? 'LC-39A Heavy Pad' : 'Falcon Strongback Pad';
  }
  if (site.type === 'landingZone') return 'RTLS Landing Zone';
  if (site.type === 'droneship') return 'ASDS Droneship';
  return site.type;
}

/**
 * Mount the Ground Control page into `root`.
 *
 * @param {object} options
 * @param {Element} options.root
 * @param {object} options.store  createGroundStore() result
 * @param {object|null} [options.THREE]  injected Three.js namespace (optional — WebGL skipped headless)
 */
export function mountBasesPage({ root, store, THREE = null, earthTextureUrl = null, earthNightUrl = null }) {
  const doc = root.ownerDocument ?? globalThis.document;
  if (!store) throw new TypeError('mountBasesPage: store is required');

  root.replaceChildren();
  root.classList.add('bases-root');

  const reducedMotion = Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);

  /* ── topbar ─────────────────────────────────────────────────────────── */

  const nav = appendEl(root, 'nav', { class: 'bases-nav', 'aria-label': 'ZADS Ground Control' });
  const brand = appendEl(nav, 'a', {
    class: 'bases-brand', href: 'index.html', 'aria-label': 'ZADS Aerospace Command Hub',
  });
  appendEl(brand, 'span', { class: 'zads-brand-dot', 'aria-hidden': 'true' });
  appendEl(brand, 'span', { text: 'ZADS' });

  const pageLinks = appendEl(nav, 'div', { class: 'bases-page-links' });
  appendEl(pageLinks, 'a', { href: 'simulation.html', text: 'Flight Simulation' });
  appendEl(pageLinks, 'a', { href: 'fleet.html', text: 'Vehicle Control' });
  appendEl(pageLinks, 'a', {
    class: 'active', href: 'bases.html', 'aria-current': 'page', text: 'Ground Control',
  });
  appendEl(pageLinks, 'a', { href: 'components.html', text: 'Components Library' });

  const navActions = appendEl(nav, 'div', { class: 'bases-nav-actions' });
  const exportBtn = appendEl(navActions, 'button', {
    class: 'ui-button ui-small', type: 'button', text: 'Export JSON',
  });
  const importBtn = appendEl(navActions, 'button', {
    class: 'ui-button ui-small', type: 'button', text: 'Import JSON',
  });
  const resetBtn = appendEl(navActions, 'button', {
    class: 'ui-button ui-small ui-danger', type: 'button', text: 'Reset Defaults',
  });

  const flashEl = appendEl(root, 'div', { class: 'bases-flash', 'aria-live': 'polite' });
  let flashTimer = null;
  function flash(message, tone = 'accent') {
    flashEl.textContent = message;
    flashEl.className = `bases-flash bases-flash-${tone}`;
    flashEl.style.opacity = '1';
    if (flashTimer !== null) clearTimeout?.(flashTimer);
    flashTimer = setTimeout(() => { flashEl.style.opacity = '0'; }, 2400);
  }

  function ask(message, fallback = '') {
    const promptFn = doc?.defaultView?.prompt ?? globalThis.prompt;
    if (typeof promptFn !== 'function') return null;
    const answer = promptFn.call(doc?.defaultView ?? globalThis, message, fallback);
    if (answer === null || answer === undefined) return null;
    return String(answer);
  }

  function download(filename, text, mime) {
    const view = doc?.defaultView;
    const BlobCtor = view?.Blob ?? globalThis.Blob;
    const URLCtor = view?.URL ?? globalThis.URL;
    if (!BlobCtor || !URLCtor?.createObjectURL) return false;
    const url = URLCtor.createObjectURL(new BlobCtor([text], { type: mime }));
    const anchor = appendEl(doc.body, 'a', { href: url, download: filename, style: 'display:none' });
    anchor.click();
    anchor.remove?.();
    URLCtor.revokeObjectURL?.(url);
    return true;
  }

  /* ── workspace shell ─────────────────────────────────────────────────── */

  const workspace = appendEl(root, 'div', { class: 'bases-workspace' });
  const stageCol = appendEl(workspace, 'section', {
    class: 'bases-stage-col', 'aria-label': '3D ground asset stage',
  });
  const viewport = appendEl(stageCol, 'div', { class: 'bases-viewport' });
  const canvas = appendEl(viewport, 'canvas', {
    class: 'bases-canvas', 'aria-label': 'Interactive 3D ground asset viewport',
  });
  canvas.style.touchAction = 'none';

  const fallbackEl = appendEl(viewport, 'div', { class: 'bases-fallback' });
  fallbackEl.style.display = 'none';

  const hud = appendEl(viewport, 'div', { class: 'bases-hud' });
  appendEl(hud, 'span', { class: 'bases-hud-kicker', text: 'ZADS // GROUND ASSET STAGE' });
  const hudName = appendEl(hud, 'b', { class: 'bases-hud-title', text: 'Ground Control' });
  const hudMeta = appendEl(hud, 'span', { class: 'bases-hud-meta', text: 'select an asset to inspect' });

  const globeLegend = appendEl(viewport, 'div', {
    class: 'bases-globe-legend', 'aria-label': 'Earth View legend',
  });
  for (const legendLabel of ['● Launch Pad', '● Mechazilla', '● LZ', '● ASDS', '◯ Ocean Zone']) {
    appendEl(globeLegend, 'span', { class: 'bases-legend-item', text: legendLabel });
  }
  globeLegend.style.display = 'none';

  const zoomPad = appendEl(viewport, 'div', {
    class: 'bases-zoom-pad', role: 'group', 'aria-label': 'Camera zoom',
  });
  zoomPad.addEventListener('pointerdown', (event) => event?.stopPropagation?.());
  zoomPad.addEventListener('click', (event) => event?.stopPropagation?.());
  const zoomInBtn = appendEl(zoomPad, 'button', {
    class: 'bases-cam-btn', type: 'button', text: '+', 'aria-label': 'Zoom in',
  });
  const zoomOutBtn = appendEl(zoomPad, 'button', {
    class: 'bases-cam-btn', type: 'button', text: '−', 'aria-label': 'Zoom out',
  });

  let padStage = null;
  let stageError = '';
  if (THREE) {
    try {
      padStage = createPadStage({
        THREE,
        canvas,
        orbitElement: viewport,
        earthTextureUrl,
        earthNightUrl,
        autoStart: true,
        reducedMotion,
      });
      if (!padStage.getState().hasRenderer) {
        canvas.style.display = 'none';
        fallbackEl.style.display = '';
        fallbackEl.textContent = 'WebGL renderer unavailable — Ground Control editing and live SSOT metrics remain active.';
      }
    } catch (error) {
      padStage = null;
      stageError = error?.message ?? String(error);
      canvas.style.display = 'none';
      fallbackEl.style.display = '';
      fallbackEl.textContent = `3D ground stage unavailable: ${stageError}`;
    }
  } else {
    canvas.style.display = 'none';
    fallbackEl.style.display = '';
    fallbackEl.textContent = '3D ground stage requires WebGL — Ground Control editing and live SSOT metrics remain active.';
  }

  zoomInBtn.addEventListener('click', (event) => {
    event?.stopPropagation?.();
    padStage?.zoomBy(-0.2);
  });
  zoomOutBtn.addEventListener('click', (event) => {
    event?.stopPropagation?.();
    padStage?.zoomBy(0.2);
  });

  /* ── stage controls ─────────────────────────────────────────────────── */

  let lightMode = 'studio';
  let viewMode = 'asset';
  let wireOn = false;
  let spinOn = !reducedMotion;
  const controls = appendEl(stageCol, 'div', { class: 'bases-stage-controls' });

  function stageBtn(label, extraClass = '') {
    return appendEl(controls, 'button', {
      class: `bases-ctrl-btn${extraClass ? ` ${extraClass}` : ''}`,
      type: 'button',
      text: label,
    });
  }

  const viewButtons = {};
  for (const mode of PAD_VIEW_MODES) {
    const btn = stageBtn(VIEW_LABELS[mode]);
    viewButtons[mode] = btn;
    btn.addEventListener('click', () => setViewMode(mode));
  }

  function setViewMode(next) {
    if (!PAD_VIEW_MODES.includes(next)) return;
    viewMode = next;
    padStage?.setViewMode(next);
    syncStageControls();
    if (next === 'earth') {
      const entry = selectedEntry();
      if (entry && isNum(entry.lat) && isNum(entry.lon)) {
        padStage?.focusLatLon(entry.lat, entry.lon);
      }
    }
  }

  const lightButtons = {};
  for (const mode of UI_LIGHT_MODES) {
    const btn = stageBtn(LIGHT_LABELS[mode]);
    lightButtons[mode] = btn;
    btn.addEventListener('click', () => {
      lightMode = mode;
      padStage?.setLightMode(mode);
      syncStageControls();
    });
  }
  const wireBtn = stageBtn('Wire');
  const spinBtn = stageBtn('Spin');
  const resetCamBtn = stageBtn('Reset Cam');

  wireBtn.addEventListener('click', () => {
    wireOn = !wireOn;
    padStage?.setWireframe(wireOn);
    syncStageControls();
  });
  spinBtn.addEventListener('click', () => {
    spinOn = !spinOn;
    padStage?.setAutoSpin(spinOn);
    syncStageControls();
  });
  resetCamBtn.addEventListener('click', () => {
    padStage?.resetCamera();
  });

  function syncStageControls() {
    for (const [mode, btn] of Object.entries(viewButtons)) {
      const active = mode === viewMode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    globeLegend.style.display = viewMode === 'earth' ? '' : 'none';
    for (const [mode, btn] of Object.entries(lightButtons)) {
      const active = mode === lightMode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    for (const [btn, active] of [[wireBtn, wireOn], [spinBtn, spinOn]]) {
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }
  syncStageControls();

  /* ── live KPI strip ─────────────────────────────────────────────────── */

  const kpiStrip = appendEl(stageCol, 'div', { class: 'bases-kpis', 'aria-live': 'polite' });
  function makeKpi(label) {
    const card = appendEl(kpiStrip, 'div', { class: 'bases-kpi' });
    appendEl(card, 'span', { class: 'bases-kpi-label', text: label });
    return appendEl(card, 'b', { class: 'bases-kpi-value', text: '—' });
  }
  const kpiType = makeKpi('Type / Architecture');
  const kpiCoords = makeKpi('Coordinates / Ocean Zone');
  const kpiHeading = makeKpi('Azimuth / Heading');
  const kpiParts = makeKpi('Parts');
  const kpiVehicles = makeKpi('Compatible Vehicles');
  const kpiContact = makeKpi('Contact / Catch Plane');

  /* ── editor panel ───────────────────────────────────────────────────── */

  const panel = appendEl(workspace, 'section', {
    class: 'bases-panel', 'aria-label': 'Ground infrastructure control',
  });
  const tabsBar = appendEl(panel, 'div', { class: 'bases-tabs', role: 'tablist', 'aria-label': 'Ground asset categories' });
  const tabButtons = {};
  for (const tab of TABS) {
    const btn = appendEl(tabsBar, 'button', {
      class: 'bases-tab', type: 'button', role: 'tab', text: tab.label,
    });
    tabButtons[tab.id] = btn;
  }
  const panelBody = appendEl(panel, 'div', { class: 'bases-panel-body' });
  const listCol = appendEl(panelBody, 'div', { class: 'bases-list-col' });
  const editorCol = appendEl(panelBody, 'div', { class: 'bases-editor-col' });

  let activeTab = 'launchPads';
  const selection = {
    launchPads: null,
    landingZones: null,
    droneships: null,
    oceanZones: null,
  };

  const tabDef = (id) => TABS.find((tab) => tab.id === id) ?? TABS[0];

  function ensureSelections() {
    const launchPads = store.listSites('launchPad');
    const landingZones = store.listSites('landingZone');
    const droneships = store.listSites('droneship');
    const oceanZones = store.listOceanAreas();
    const sync = (bucket, items) => {
      if (!items.some((item) => item?.id === selection[bucket])) {
        selection[bucket] = items[0]?.id ?? null;
      }
    };
    sync('launchPads', launchPads);
    sync('landingZones', landingZones);
    sync('droneships', droneships);
    sync('oceanZones', oceanZones);
  }

  function selectedEntry() {
    const def = tabDef(activeTab);
    const id = selection[activeTab];
    if (!id) return null;
    if (def.type === 'oceanArea') {
      return store.listOceanAreas().find((area) => area?.id === id) ?? null;
    }
    return store.getSite(id);
  }

  function selectEntry(entry) {
    if (!entry) return;
    if (activeTab === 'launchPads') selection.launchPads = entry.id;
    else if (activeTab === 'landingZones') selection.landingZones = entry.id;
    else if (activeTab === 'droneships') selection.droneships = entry.id;
    else if (activeTab === 'oceanZones') selection.oceanZones = entry.id;
  }

  /* ── list rendering ─────────────────────────────────────────────────── */

  function itemsForActiveTab() {
    if (activeTab === 'launchPads') return store.listSites('launchPad');
    if (activeTab === 'landingZones') return store.listSites('landingZone');
    if (activeTab === 'droneships') return store.listSites('droneship');
    return store.listOceanAreas();
  }

  function renderTabs() {
    for (const tab of TABS) {
      const btn = tabButtons[tab.id];
      const active = tab.id === activeTab;
      btn.classList.toggle('active', active);
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
  }

  function renderList() {
    listCol.replaceChildren();
    const addRow = appendEl(listCol, 'div', { class: 'bases-list-actions' });
    const quick = (label, onClick, primary = false) => {
      const btn = appendEl(addRow, 'button', {
        class: `ui-button ui-small${primary ? ' ui-primary' : ''}`,
        type: 'button',
        text: label,
      });
      btn.addEventListener('click', onClick);
      return btn;
    };

    if (activeTab === 'launchPads') {
      quick('+ Falcon Strongback Pad', () => addPreset('strongbackPad'), true);
      quick('+ LC-39A Heavy Pad', () => addPreset('heavyStrongbackPad'), true);
      quick('+ Mechazilla Catch Tower', () => addPreset('mechazillaPad'), true);
    } else if (activeTab === 'landingZones') {
      quick('+ New Landing Zone', () => addPreset('landingZone'), true);
    } else if (activeTab === 'droneships') {
      quick('+ New ASDS Droneship', () => addPreset('droneship'), true);
    } else {
      quick('+ New Ocean Zone', addOceanZone, true);
    }

    const items = itemsForActiveTab();
    const list = appendEl(listCol, 'div', { class: 'bases-list' });
    if (items.length === 0) {
      appendEl(list, 'div', { class: 'bases-muted', text: 'No entries in this category yet.' });
      return;
    }
    for (const item of items) {
      if (!item) continue;
      const selected = item.id === selection[activeTab];
      const row = appendEl(list, 'button', {
        class: `bases-item${selected ? ' is-selected' : ''}`,
        type: 'button',
        'aria-pressed': selected ? 'true' : 'false',
      });
      row.addEventListener('click', () => {
        selectEntry(item);
        renderAll();
      });
      const title = appendEl(row, 'span', { class: 'bases-item-title', text: item.name ?? item.id });
      if (activeTab === 'oceanZones') {
        appendEl(row, 'span', {
          class: 'bases-item-meta',
          text: `${item.id} · r ${(item.radius / 1000).toFixed(0)} km · ${formatCoord(item.lat, item.lon)}`,
        });
      } else {
        const dynamic = item.type === 'droneship' && item.positionMode === 'dynamic';
        appendEl(row, 'span', {
          class: 'bases-item-meta',
          text: `${typeLabel(item)} · ${item.id}${dynamic ? ' · DYNAMIC' : ''}`,
        });
        appendEl(row, 'span', {
          class: 'bases-item-sub',
          text: formatCoord(item.lat, item.lon),
        });
      }
      void title;
    }
  }

  /* ── editor forms ───────────────────────────────────────────────────── */

  const inputs = {};

  function addField(form, labelText) {
    const wrap = appendEl(form, 'label', { class: 'bases-field' });
    appendEl(wrap, 'span', { class: 'bases-field-label', text: labelText });
    return wrap;
  }

  function addTextInput(form, labelText, value, attrs = {}) {
    const wrap = addField(form, labelText);
    const input = el(form, 'input', { type: 'text', value: value ?? '', ...attrs });
    wrap.append(input);
    return input;
  }

  function addNumberInput(form, labelText, value, attrs = {}) {
    const wrap = addField(form, labelText);
    const input = el(form, 'input', {
      type: 'number',
      step: 'any',
      value: isNum(value) ? String(value) : String(value ?? 0),
      ...attrs,
    });
    wrap.append(input);
    return input;
  }

  function addSelectField(form, labelText, options, value) {
    const wrap = addField(form, labelText);
    const node = el(form, 'select', { value: value ?? '' });
    for (const option of options) {
      const item = typeof option === 'string' ? { value: option, label: option } : option;
      node.append(el(form, 'option', { value: item.value, text: item.label ?? item.value }));
    }
    node.value = value ?? '';
    wrap.append(node);
    return node;
  }

  function addVehicleChecks(form, selected) {
    const wrap = appendEl(form, 'div', { class: 'bases-check-grid' });
    appendEl(wrap, 'span', { class: 'bases-field-label', text: 'Compatible Vehicles' });
    const boxes = [];
    for (const vehicle of VEHICLE_OPTIONS) {
      const { wrap: checkWrap, input } = checkbox(form, {
        label: vehicle.label,
        checked: selected.includes(vehicle.id),
      });
      checkWrap.classList.add('bases-check');
      checkWrap.dataset.vehicle = vehicle.id;
      wrap.append(checkWrap);
      boxes.push({ id: vehicle.id, input });
    }
    return boxes;
  }

  function addPartChecks(form, selected) {
    const wrap = appendEl(form, 'div', { class: 'bases-check-grid' });
    appendEl(wrap, 'span', { class: 'bases-field-label', text: 'Infrastructure Parts' });
    const boxes = {};
    for (const part of PAD_PART_OPTIONS) {
      const { wrap: checkWrap, input } = checkbox(form, {
        label: part.label,
        checked: selected.includes(part.id),
      });
      checkWrap.classList.add('bases-check');
      checkWrap.dataset.part = part.id;
      wrap.append(checkWrap);
      boxes[part.id] = input;
    }
    return boxes;
  }

  function collectVehicleChecks(boxes) {
    return boxes.filter((box) => box.input.checked).map((box) => box.id);
  }

  function collectPartChecks(boxes) {
    return PAD_PART_OPTIONS.map((part) => part.id).filter((id) => boxes[id]?.checked);
  }

  function setFormParts(boxes, parts) {
    for (const part of PAD_PART_OPTIONS) {
      if (boxes[part.id]) boxes[part.id].checked = parts.includes(part.id);
    }
  }

  function renderEditor() {
    editorCol.replaceChildren();
    for (const key of Object.keys(inputs)) delete inputs[key];
    const entry = selectedEntry();
    const def = tabDef(activeTab);

    const form = appendEl(editorCol, 'form', {
      class: 'bases-form', 'data-category': activeTab,
    });
    form.addEventListener('submit', (event) => event?.preventDefault?.());

    if (!entry) {
      appendEl(editorCol, 'div', {
        class: 'bases-empty',
        text: activeTab === 'oceanZones'
          ? 'No ocean recovery zones — click + New Ocean Zone to add one.'
          : 'No asset selected — add a preset or select an entry from the list.',
      });
      return;
    }

    const head = appendEl(form, 'div', { class: 'bases-form-head' });
    appendEl(head, 'div', { class: 'bases-form-kicker', text: `// ${def.label.toUpperCase()} EDITOR` });
    appendEl(head, 'h2', { class: 'bases-form-title', text: entry.name ?? entry.id });
    const idBadge = el(form, 'span', { class: 'bases-form-badge', text: entry.id });
    head.append(idBadge);

    if (activeTab === 'launchPads' || activeTab === 'landingZones' || activeTab === 'droneships') {
      const isPad = activeTab === 'launchPads';
      const isShip = activeTab === 'droneships';

      inputs.name = addTextInput(form, 'Name', entry.name ?? '');
      inputs.id = addTextInput(form, 'Site ID', entry.id ?? '', { readonly: 'readonly' });

      if (isPad) {
        const inferredMech = entry.padStyle === 'mechazilla'
          || entry.parts?.includes('catchArms')
          || entry.parts?.includes('catchTower');
        const inferredHeavy = !inferredMech && (entry.padStyle === 'heavy-strongback'
          || entry.parts?.includes('fssTower')
          || (entry.compatibleVehicles?.includes('fh') && !entry.parts?.includes('catchTower')));
        const padStyle = entry.padStyle
          ?? (inferredMech ? 'mechazilla' : (inferredHeavy ? 'heavy-strongback' : 'strongback'));
        inputs.padStyle = addSelectField(form, 'Pad Architecture', [
          { value: 'strongback', label: 'Falcon Strongback' },
          { value: 'heavy-strongback', label: 'LC-39A Heavy Strongback' },
          { value: 'mechazilla', label: 'Mechazilla Catch Tower' },
        ], padStyle);
      }

      if (isShip) {
        const areaOptions = store.listOceanAreas().map((area) => ({
          value: area.id,
          label: `${area.name ?? area.id} (${(area.radius / 1000).toFixed(0)} km)`,
        }));
        inputs.positionMode = addSelectField(form, 'Position Mode', [
          { value: 'dynamic', label: 'Dynamic Ocean (Mission Guidance)' },
          { value: 'fixed', label: 'Fixed Coordinates' },
        ], entry.positionMode ?? 'dynamic');
        inputs.oceanAreaId = addSelectField(form, 'Ocean Recovery Zone', areaOptions, entry.oceanAreaId ?? areaOptions[0]?.value ?? '');
        const info = appendEl(form, 'div', { class: 'bases-info', dataset: { role: 'dynamic-info' } });
        info.append(badge(form, 'Dynamic Ocean · Mission Guidance', 'accent'));
        appendEl(info, 'span', {
          text: 'Mission Guidance dynamically positions the barge anywhere inside the selected ocean recovery zone; standby coordinates snap to the zone center.',
        });
        inputs.dynamicInfo = info;
        const syncInfo = () => {
          const dynamic = inputs.positionMode.value === 'dynamic';
          info.style.display = dynamic ? '' : 'none';
        };
        inputs.positionMode.addEventListener('change', syncInfo);
        syncInfo();
      }

      inputs.lat = addNumberInput(form, isShip ? 'Standby / Fixed Lat (°)' : 'Latitude (°)', entry.lat ?? 0, { step: '0.0001' });
      inputs.lon = addNumberInput(form, isShip ? 'Standby / Fixed Lon (°)' : 'Longitude (°)', entry.lon ?? 0, { step: '0.0001' });
      if (!isShip) {
        inputs.alt = addNumberInput(form, 'Altitude (m)', entry.alt ?? 0, { step: '1' });
      }
      const contactDefault = isNum(entry.contactAltM) ? entry.contactAltM : defaultContactAltM(entry);
      inputs.contactAltM = addNumberInput(form, 'Contact / Catch Height (m above site)', contactDefault, {
        min: '0', step: '0.1',
      });
      appendEl(form, 'div', { class: 'bases-field-caption', text: CONTACT_CAPTION });
      inputs.heading = addNumberInput(
        form,
        isShip ? 'Heading (°)' : (isPad ? 'Launch Azimuth Heading (°)' : 'Heading (°)'),
        entry.heading ?? 0,
        { step: '1' },
      );

      inputs.vehicles = addVehicleChecks(form, entry.compatibleVehicles ?? []);

      if (isPad) {
        inputs.parts = addPartChecks(form, entry.parts ?? []);
        inputs.padStyle?.addEventListener?.('change', () => {
          if (inputs.padStyle.value === 'mechazilla') {
            setFormParts(inputs.parts, ['launchMount', 'catchTower', 'catchArms']);
          } else if (inputs.padStyle.value === 'heavy-strongback') {
            setFormParts(inputs.parts, ['tower', 'fssTower', 'strongback', 'clamps', 'flameTrench']);
          } else {
            setFormParts(inputs.parts, ['tower', 'strongback', 'clamps', 'flameTrench']);
          }
          if (inputs.contactAltM) {
            const raw = String(inputs.contactAltM.value ?? '').trim();
            const current = Number(raw);
            const nextDefault = inputs.padStyle.value === 'mechazilla' ? 82.0 : 4.5;
            if (raw === '' || !Number.isFinite(current) || current === 4.5 || current === 82) {
              inputs.contactAltM.value = String(nextDefault);
            }
          }
        });
      }

      const actions = appendEl(form, 'div', { class: 'bases-form-actions' });
      const saveBtn = appendEl(actions, 'button', {
        class: 'ui-button ui-primary', type: 'button',
        text: isTabPad(activeTab) ? 'Save Pad' : (isShip ? 'Save ASDS' : 'Save LZ'),
      });
      const deleteBtn = appendEl(actions, 'button', {
        class: 'ui-button ui-danger', type: 'button',
        text: isTabPad(activeTab) ? 'Delete Pad' : (isShip ? 'Delete ASDS' : 'Delete LZ'),
      });
      saveBtn.addEventListener('click', () => saveActiveSite(entry));
      deleteBtn.addEventListener('click', () => deleteActiveSite(entry));
    } else {
      inputs.name = addTextInput(form, 'Name', entry.name ?? '');
      inputs.id = addTextInput(form, 'Zone ID', entry.id ?? '', { readonly: 'readonly' });
      inputs.lat = addNumberInput(form, 'Center Latitude (°)', entry.lat ?? 0, { step: '0.0001' });
      inputs.lon = addNumberInput(form, 'Center Longitude (°)', entry.lon ?? 0, { step: '0.0001' });
      inputs.radiusKm = addNumberInput(form, 'Radius (km)', (entry.radius ?? 0) / 1000, { step: '1', min: '1' });

      const actions = appendEl(form, 'div', { class: 'bases-form-actions' });
      const saveBtn = appendEl(actions, 'button', {
        class: 'ui-button ui-primary', type: 'button', text: 'Save Zone',
      });
      const deleteBtn = appendEl(actions, 'button', {
        class: 'ui-button ui-danger', type: 'button', text: 'Delete Zone',
      });
      saveBtn.addEventListener('click', () => saveActiveOcean(entry));
      deleteBtn.addEventListener('click', () => deleteActiveOcean(entry));
    }
  }

  function isTabPad(tab) {
    return tab === 'launchPads';
  }

  /* ── mutations ──────────────────────────────────────────────────────── */

  function addPreset(key) {
    try {
      const created = store.createSiteFromPreset(key);
      if (key === 'strongbackPad' || key === 'heavyStrongbackPad' || key === 'mechazillaPad') {
        activeTab = 'launchPads';
        selection.launchPads = created.id;
      } else if (key === 'landingZone') {
        activeTab = 'landingZones';
        selection.landingZones = created.id;
      } else if (key === 'droneship') {
        activeTab = 'droneships';
        selection.droneships = created.id;
      }
      refreshAll();
      flash(`${created.name} created (${created.id})`, 'accent');
    } catch (error) {
      flash(`create failed: ${error.message}`, 'danger');
    }
  }

  function addOceanZone() {
    try {
      const id = uniqueId(store, 'ocean-');
      const saved = store.saveOceanArea({
        id,
        name: 'New Ocean Recovery Zone',
        lat: 31.0,
        lon: -75.0,
        radius: 600000,
      });
      activeTab = 'oceanZones';
      selection.oceanZones = saved.id;
      refreshAll();
      flash(`Ocean zone ${saved.name} created`, 'accent');
    } catch (error) {
      flash(`create failed: ${error.message}`, 'danger');
    }
  }

  function saveActiveSite(entry) {
    try {
      const next = clone(entry);
      next.name = inputs.name?.value?.trim() || entry.name || entry.id;
      next.lat = toNumber(inputs.lat?.value, entry.lat ?? 0);
      next.lon = toNumber(inputs.lon?.value, entry.lon ?? 0);
      if (inputs.alt) next.alt = toNumber(inputs.alt.value, entry.alt ?? 0);
      next.heading = toNumber(inputs.heading?.value, entry.heading ?? 0);
      next.contactAltM = Math.max(0, toNumber(inputs.contactAltM?.value, defaultContactAltM(entry)));
      next.compatibleVehicles = collectVehicleChecks(inputs.vehicles ?? []);

      if (activeTab === 'launchPads') {
        next.padStyle = inputs.padStyle?.value ?? 'strongback';
        next.parts = collectPartChecks(inputs.parts ?? {});
        if (next.parts.length === 0) {
          next.parts = next.padStyle === 'mechazilla'
            ? ['launchMount', 'catchTower', 'catchArms']
            : (next.padStyle === 'heavy-strongback'
              ? ['tower', 'fssTower', 'strongback', 'clamps', 'flameTrench']
              : ['tower', 'strongback', 'clamps', 'flameTrench']);
        }
      } else if (activeTab === 'droneships') {
        next.positionMode = inputs.positionMode?.value ?? 'dynamic';
        next.oceanAreaId = inputs.oceanAreaId?.value || null;
      }

      const saved = store.saveSite(next);
      selection[activeTab] = saved.id;
      refreshAll();
      flash(`${saved.name} saved`, 'accent');
    } catch (error) {
      flash(`save failed: ${error.message}`, 'danger');
    }
  }

  function deleteActiveSite(entry) {
    try {
      store.deleteSite(entry.id);
      if (selection[activeTab] === entry.id) selection[activeTab] = null;
      ensureSelections();
      refreshAll();
      flash(`${entry.name ?? entry.id} deleted`, 'accent');
    } catch (error) {
      flash(`delete failed: ${error.message}`, 'danger');
    }
  }

  function saveActiveOcean(entry) {
    try {
      const radiusKm = toNumber(inputs.radiusKm?.value, (entry.radius ?? 0) / 1000);
      if (!(radiusKm > 0)) throw new RangeError('radius must be greater than zero');
      const saved = store.saveOceanArea({
        ...clone(entry),
        name: inputs.name?.value?.trim() || entry.name || entry.id,
        lat: toNumber(inputs.lat?.value, entry.lat ?? 0),
        lon: toNumber(inputs.lon?.value, entry.lon ?? 0),
        radius: Math.round(radiusKm * 1000),
      });
      selection.oceanZones = saved.id;
      refreshAll();
      flash(`${saved.name} saved`, 'accent');
    } catch (error) {
      flash(`save failed: ${error.message}`, 'danger');
    }
  }

  function deleteActiveOcean(entry) {
    try {
      store.deleteOceanArea(entry.id);
      if (selection.oceanZones === entry.id) selection.oceanZones = null;
      ensureSelections();
      refreshAll();
      flash(`${entry.name ?? entry.id} deleted`, 'accent');
    } catch (error) {
      flash(`delete failed: ${error.message}`, 'danger');
    }
  }

  /* ── HUD + KPI sync ─────────────────────────────────────────────────── */

  function syncStageAndKpis() {
    const entry = selectedEntry();
    padStage?.setGlobeData({
      sites: store.listSites(),
      oceanAreas: store.listOceanAreas(),
      selectedId: entry?.id ?? null,
      selectedKind: activeTab === 'oceanZones' ? 'oceanArea' : 'site',
    });
    if (viewMode === 'earth' && entry && isNum(entry.lat) && isNum(entry.lon)) {
      padStage?.focusLatLon(entry.lat, entry.lon);
    }
    if (!entry) {
      hudName.textContent = 'Ground Control';
      hudMeta.textContent = 'select an asset to inspect';
      for (const kpi of [kpiType, kpiCoords, kpiHeading, kpiParts, kpiVehicles, kpiContact]) kpi.textContent = '—';
      padStage?.setSite(null);
      return;
    }
    if (activeTab === 'oceanZones') {
      hudName.textContent = entry.name ?? entry.id;
      const km = ((entry.radius ?? 0) / 1000).toFixed(0);
      hudMeta.textContent = `Ocean Recovery Zone · r ${km} km · ${formatCoord(entry.lat, entry.lon)}`;
      kpiType.textContent = 'Ocean Recovery Zone';
      kpiCoords.textContent = `${formatCoord(entry.lat, entry.lon)} · r ${km} km`;
      kpiHeading.textContent = '—';
      kpiParts.textContent = `${store.listOceanAreas().length} ocean zones`;
      kpiVehicles.textContent = 'Dynamic ASDS placement';
      kpiContact.textContent = 'Ocean Surface (0 m)';
      padStage?.setSite(null);
      return;
    }
    hudName.textContent = entry.name ?? entry.id;
    const isDynamic = entry.type === 'droneship' && entry.positionMode === 'dynamic';
    const area = isDynamic && entry.oceanAreaId
      ? store.listOceanAreas().find((item) => item.id === entry.oceanAreaId)
      : null;
    const loc = isDynamic && area
      ? `DYNAMIC · ${area.name ?? area.id}`
      : formatCoord(entry.lat, entry.lon);
    hudMeta.textContent = `${typeLabel(entry)} · ${loc}`;
    kpiType.textContent = typeLabel(entry);
    kpiCoords.textContent = loc;
    kpiHeading.textContent = `${toNumber(entry.heading, 0).toFixed(1)}°`;
    kpiParts.textContent = (entry.parts ?? []).length > 0 ? entry.parts.join(' · ') : '—';
    kpiVehicles.textContent = (entry.compatibleVehicles ?? []).length > 0
      ? entry.compatibleVehicles.join(' · ')
      : '—';
    const contactAltM = isNum(entry.contactAltM) ? entry.contactAltM : defaultContactAltM(entry);
    const alt = toNumber(entry.alt, 0);
    kpiContact.textContent = `+${contactAltM.toFixed(1)} m AGL (${(alt + contactAltM).toFixed(1)} m MSL)`;
    padStage?.setSite(entry);
  }

  function renderPanel() {
    renderTabs();
    renderList();
    renderEditor();
  }

  function renderAll() {
    ensureSelections();
    renderPanel();
    syncStageAndKpis();
  }
  function refreshAll() {
    renderAll();
  }

  /* ── topbar actions ─────────────────────────────────────────────────── */

  exportBtn.addEventListener('click', () => {
    try {
      const json = store.exportJson();
      const wrote = download('f9-ground-assets.json', json, 'application/json');
      flash(wrote ? 'Ground JSON exported' : `Export ready (${json.length} chars)`, 'accent');
    } catch (error) {
      flash(`export failed: ${error.message}`, 'danger');
    }
  });

  importBtn.addEventListener('click', () => {
    const json = ask('Paste Ground Control JSON');
    if (!json) return;
    try {
      store.importJson(json);
      ensureSelections();
      refreshAll();
      flash('Ground JSON imported', 'accent');
    } catch (error) {
      flash(`import failed: ${error.message}`, 'danger');
    }
  });

  resetBtn.addEventListener('click', () => {
    try {
      store.resetDefaults();
      ensureSelections();
      refreshAll();
      flash('Defaults restored', 'accent');
    } catch (error) {
      flash(`reset failed: ${error.message}`, 'danger');
    }
  });

  function activateTab(tabId) {
    activeTab = tabId;
    if (tabId === 'oceanZones' && viewMode !== 'earth') {
      viewMode = 'earth';
      padStage?.setViewMode('earth');
      syncStageControls();
    }
    refreshAll();
  }

  for (const tab of TABS) {
    tabButtons[tab.id].addEventListener('click', () => {
      activateTab(tab.id);
    });
  }

  const unsubscribe = store.subscribe(() => {
    // External changes (import/reset) flow through the subscription; local mutations also
    // refresh explicitly so selection can be set to the newly created id first.
    refreshAll();
  });

  renderAll();

  return Object.freeze({
    root,
    setTab: (tabId) => {
      if (!TABS.some((tab) => tab.id === tabId)) return false;
      activateTab(tabId);
      return true;
    },
    getState: () => ({
      activeTab,
      selection: { ...selection },
      lightMode,
      viewMode,
      wireframe: wireOn,
      autoSpin: spinOn,
      hasStage: Boolean(padStage),
      stageError,
    }),
    get padStage() { return padStage; },
    destroy: () => {
      try { unsubscribe?.(); } catch { /* ignore */ }
      try { padStage?.dispose?.(); } catch { /* ignore */ }
      padStage = null;
      if (flashTimer !== null) clearTimeout?.(flashTimer);
      root.replaceChildren();
      root.classList.remove('bases-root');
    },
  });
}

export { GROUND_ASSET_PRESETS };
