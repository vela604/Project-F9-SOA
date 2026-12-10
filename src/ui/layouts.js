/**
 * S18 layout state manager, workspace presets, phone mode and JSON persistence.
 *
 * Pure JavaScript (no `window` / `document`). The DOM shell subscribes to this manager; tests drive
 * it directly in Node. Every mutation validates, notifies listeners and optionally persists.
 */

import { DOCK_ZONES, UiError } from './panel-registry.js';

export const LAYOUT_VERSION = 1;
export const WORKSPACE_PRESETS = Object.freeze(['ascent', 'staging', 'landing', 'orbit', 'debug']);
export const LAYOUT_MODES = Object.freeze(['auto', 'desktop', 'phone']);

const PRESET_CONFIG = Object.freeze({
  ascent: {
    visible: ['command-deck', 'time', 'camera-view', 'fueling', 'telemetry', 'graphs'],
    docks: { 'command-deck': 'left', fueling: 'left', time: 'right', 'camera-view': 'right' },
  },
  staging: {
    visible: ['command-deck', 'time', 'camera-view', 'fueling', 'environment', 'telemetry', 'bodies', 'timeline'],
  },
  landing: {
    visible: ['command-deck', 'time', 'camera-view', 'environment', 'cheat', 'telemetry', 'bodies', 'timeline'],
  },
  orbit: {
    visible: ['time', 'camera-view', 'command-deck', 'cheat', 'telemetry', 'graphs'],
    docks: { time: 'right', 'camera-view': 'right', 'command-deck': 'left', cheat: 'left' },
  },
  debug: {
    visible: [
      'command-deck', 'fueling', 'environment', 'time', 'camera-view', 'cheat',
      'telemetry', 'graphs', 'bodies', 'timeline', 'glossary',
    ],
    overlays: {
      comMarker: true, bodyAxes: true, velocityVector: true, thrustVector: true, aeroVector: true, wireframe: false,
    },
  },
});

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const fail = (code, message) => {
  throw new UiError(code, message);
};
const clampBool = (value, fallback) => (typeof value === 'boolean' ? value : fallback);
const clampOrder = (value, fallback) => (Number.isSafeInteger(value) && value >= 0 ? value : fallback);

/**
 * @param {object} registry  createPanelRegistry() result
 * @param {{storage?:object|null, storageKey?:string, mobileBreakpointPx?:number}} [options]
 */
export function createLayoutManager(registry, { storage = null, storageKey = 'f9soa.layout.v1', mobileBreakpointPx = 900 } = {}) {
  if (!registry || typeof registry.createInitialLayout !== 'function') fail('bad_registry', 'createLayoutManager: pass a panel registry');
  if (!Number.isFinite(mobileBreakpointPx) || mobileBreakpointPx <= 0) fail('bad_breakpoint', 'mobileBreakpointPx must be a finite positive number');
  if (storage !== null && (typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function')) {
    fail('bad_storage', 'storage must be null or an object with getItem()/setItem()');
  }

  const panels = new Map();
  const listeners = new Set();
  let activePreset = null;
  let layoutMode = 'auto';
  let mode = 'desktop';
  let viewportWidth = mobileBreakpointPx;
  let activeSheet = null;

  function buildDefaults() {
    panels.clear();
    for (const state of registry.createInitialLayout()) panels.set(state.id, { ...state, float: { ...state.float } });
  }

  function effectiveMode(width) {
    if (layoutMode === 'phone') return 'phone';
    if (layoutMode === 'desktop') return 'desktop';
    return width < mobileBreakpointPx ? 'phone' : 'desktop';
  }

  function panelState(id) {
    const state = panels.get(id);
    if (!state) fail('unknown_panel', `layout: no panel "${String(id)}"`);
    return state;
  }

  function orderInZone(zone) {
    let max = -1;
    for (const state of panels.values()) if (state.dock === zone) max = Math.max(max, state.order);
    return max + 1;
  }

  function serialisePanels() {
    return [...panels.values()]
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((state) => ({
        id: state.id,
        dock: state.dock,
        visible: state.visible,
        collapsed: state.collapsed,
        order: state.order,
        float: { ...state.float },
      }));
  }

  function snapshot(reason = 'update') {
    return {
      version: LAYOUT_VERSION,
      activePreset,
      mode,
      layoutMode,
      activeSheet,
      viewportWidth,
      reason,
      panels: serialisePanels(),
    };
  }

  function notify(reason) {
    const state = snapshot(reason);
    for (const fn of listeners) fn(state);
    saveToStorage();
    return state;
  }

  function listZones(zone) {
    return [...panels.values()]
      .filter((state) => state.dock === zone)
      .sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
  }

  function dock(id, zone) {
    if (!['left', 'right', 'bottom'].includes(zone)) fail('bad_dock', `dock: zone must be left, right or bottom, got "${String(zone)}"`);
    const state = panelState(id);
    state.dock = zone;
    state.order = orderInZone(zone);
    return notify('dock');
  }

  function float(id, rect = {}) {
    if (!isObject(rect)) fail('bad_float', 'float: rect must be an object { x, y, w, h }');
    const state = panelState(id);
    state.dock = 'float';
    for (const key of ['x', 'y', 'w', 'h']) {
      if (rect[key] === undefined) continue;
      if (!Number.isFinite(rect[key])) fail('bad_float', `float.${key} must be a finite number`);
      state.float[key] = rect[key];
    }
    state.float.w = Math.max(120, state.float.w);
    state.float.h = Math.max(96, state.float.h);
    return notify('float');
  }

  function setCollapsed(id, collapsed) {
    const state = panelState(id);
    if (typeof collapsed !== 'boolean') fail('bad_flag', 'setCollapsed: collapsed must be a boolean');
    state.collapsed = collapsed;
    return notify('collapsed');
  }
  const toggleCollapsed = (id) => setCollapsed(id, !panelState(id).collapsed);

  function setVisible(id, visible) {
    const state = panelState(id);
    if (typeof visible !== 'boolean') fail('bad_flag', 'setVisible: visible must be a boolean');
    state.visible = visible;
    if (!visible && activeSheet === id) activeSheet = null;
    return notify('visible');
  }
  const toggleVisible = (id) => setVisible(id, !panelState(id).visible);

  function reorder(zone, orderedIds) {
    if (!['left', 'right', 'bottom'].includes(zone)) fail('bad_dock', `reorder: zone must be left, right or bottom, got "${String(zone)}"`);
    if (!Array.isArray(orderedIds)) fail('bad_order', 'reorder: orderedIds must be an array');
    const inZone = listZones(zone);
    const known = new Set(inZone.map((state) => state.id));
    const seen = new Set();
    let order = 0;
    for (const id of orderedIds) {
      if (!known.has(id) || seen.has(id)) continue;
      panels.get(id).order = order;
      seen.add(id);
      order += 1;
    }
    for (const state of inZone) {
      if (seen.has(state.id)) continue;
      state.order = order;
      order += 1;
    }
    return notify('reorder');
  }

  function applyPreset(presetName) {
    if (!WORKSPACE_PRESETS.includes(presetName)) fail('unknown_preset', `applyPreset: unknown preset "${String(presetName)}"`);
    const config = PRESET_CONFIG[presetName];
    const visible = new Set(config.visible);
    let nextOrder = 0;
    for (const [id, state] of panels) {
      const spec = registry.get(id);
      state.visible = visible.has(id);
      state.collapsed = false;
      const dockZone = config.docks?.[id] ?? spec?.defaultDock ?? 'left';
      state.dock = dockZone === 'float' ? 'left' : dockZone;
      state.order = nextOrder;
      nextOrder += 1;
    }
    // Compress per-zone order so reorder() and the DOM stay deterministic.
    for (const zone of ['left', 'right', 'bottom', 'float']) {
      let order = 0;
      for (const state of listZones(zone)) state.order = order++;
    }
    activePreset = presetName;
    if (mode === 'phone' && !visible.has(activeSheet)) activeSheet = null;
    return notify('preset');
  }

  function reset() {
    buildDefaults();
    activePreset = null;
    activeSheet = null;
    mode = effectiveMode(viewportWidth);
    return notify('reset');
  }

  function setViewportWidth(width) {
    if (!Number.isFinite(width) || width <= 0) fail('bad_width', 'setViewportWidth: width must be a finite positive number');
    viewportWidth = width;
    const next = effectiveMode(width);
    if (next !== mode) {
      mode = next;
      if (mode === 'desktop') activeSheet = null;
    }
    return notify('viewport');
  }

  function setLayoutMode(nextMode) {
    if (!LAYOUT_MODES.includes(nextMode)) fail('bad_mode', `setLayoutMode: mode must be one of ${LAYOUT_MODES.join(', ')}`);
    layoutMode = nextMode;
    const next = effectiveMode(viewportWidth);
    if (next !== mode) {
      mode = next;
      if (mode === 'desktop') activeSheet = null;
    }
    return notify('layout-mode');
  }

  function setActiveSheet(panelId) {
    if (panelId !== null) panelState(panelId);
    activeSheet = panelId;
    return notify('sheet');
  }

  function exportJson() {
    return JSON.stringify({
      version: LAYOUT_VERSION,
      activePreset,
      mode,
      layoutMode,
      activeSheet,
      panels: serialisePanels(),
    });
  }

  function importJson(jsonStr) {
    let data;
    if (typeof jsonStr === 'string') {
      try {
        data = JSON.parse(jsonStr);
      } catch (error) {
        fail('bad_json', `importJson: ${error.message}`);
      }
    } else {
      data = jsonStr;
    }
    if (!isObject(data)) fail('bad_json', 'importJson: layout must be a JSON object');
    if (data.version !== LAYOUT_VERSION) fail('bad_version', `importJson: unsupported layout version ${String(data.version)} (expected ${LAYOUT_VERSION})`);

    const defaults = new Map(registry.createInitialLayout().map((state) => [state.id, { ...state, float: { ...state.float } }]));
    const savedRows = Array.isArray(data.panels) ? data.panels : [];
    const merged = new Map(defaults);
    for (const row of savedRows) {
      if (!isObject(row) || typeof row.id !== 'string' || !merged.has(row.id)) continue;
      const target = merged.get(row.id);
      const spec = registry.get(row.id);
      if (DOCK_ZONES.includes(row.dock)) target.dock = row.dock;
      target.visible = clampBool(row.visible, target.visible);
      target.collapsed = clampBool(row.collapsed, target.collapsed);
      target.order = clampOrder(row.order, target.order);
      if (isObject(row.float)) {
        for (const key of ['x', 'y', 'w', 'h']) {
          if (Number.isFinite(row.float[key])) target.float[key] = row.float[key];
        }
        target.float.w = Math.max(120, target.float.w);
        target.float.h = Math.max(96, target.float.h);
      }
      if (row.dock === 'float' && !isObject(row.float)) target.dock = spec?.defaultDock ?? 'left';
    }
    panels.clear();
    for (const [id, state] of merged) panels.set(id, state);

    activePreset = WORKSPACE_PRESETS.includes(data.activePreset) ? data.activePreset : null;
    layoutMode = LAYOUT_MODES.includes(data.layoutMode) ? data.layoutMode : 'auto';
    mode = effectiveMode(viewportWidth);
    activeSheet = typeof data.activeSheet === 'string' && panels.has(data.activeSheet) ? data.activeSheet : null;
    return notify('import');
  }

  function saveToStorage() {
    if (!storage) return false;
    try {
      storage.setItem(storageKey, exportJson());
      return true;
    } catch {
      return false;
    }
  }

  function loadFromStorage() {
    if (!storage) return false;
    let raw;
    try {
      raw = storage.getItem(storageKey);
    } catch {
      return false;
    }
    if (typeof raw !== 'string' || raw.length === 0) return false;
    try {
      importJson(raw);
      return true;
    } catch {
      return false;
    }
  }

  function get(id) {
    return panels.get(id) ?? null;
  }
  function list() {
    return serialisePanels();
  }
  function subscribe(fn) {
    if (typeof fn !== 'function') fail('bad_listener', 'subscribe: listener must be a function');
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  buildDefaults();
  mode = effectiveMode(viewportWidth);

  return {
    get version() { return LAYOUT_VERSION; },
    get activePreset() { return activePreset; },
    get mode() { return mode; },
    get layoutMode() { return layoutMode; },
    get activeSheet() { return activeSheet; },
    get viewportWidth() { return viewportWidth; },
    get breakpointPx() { return mobileBreakpointPx; },
    get storageKey() { return storageKey; },
    get,
    list,
    listZones,
    dock,
    float,
    setCollapsed,
    toggleCollapsed,
    setVisible,
    toggleVisible,
    reorder,
    applyPreset,
    reset,
    setViewportWidth,
    setLayoutMode,
    setActiveSheet,
    exportJson,
    importJson,
    saveToStorage,
    loadFromStorage,
    subscribe,
    snapshot,
  };
}

export { PRESET_CONFIG };
