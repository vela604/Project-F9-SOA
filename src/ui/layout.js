// Panel layout (S18a, Plan §9.2): dock / float / collapse / hide / reorder, saveable and exportable
// layouts, workspace presets and the phone tab-bar grouping.
//
// The layout is plain data derived from a panel registry (panel-registry.js):
//   { dock: 'left'|'right'|'bottom'|'float', order, collapsed, hidden, rect }
// `order` is a dense 0..n-1 index within one dock, so two layouts can be compared and replayed.
// Nothing here touches the DOM or localStorage: the page decides where to persist `toJSON()`.
//
// Reading an exported layout is tolerant on purpose: a layout saved by an older build may name a
// panel this build no longer has, and dropping that entry is better than refusing the whole file.
// A malformed header or an invalid rectangle is refused instead of being silently repaired.

import { DEFAULTS } from '../config/constants.js';
import { DOCK_ZONES, PANEL_GROUPS, PANEL_GROUP_LABELS } from './panel-registry.js';

export const LAYOUT_SCHEMA = 1;

/** Size a panel gets when it is first floated (the page may resize it afterwards). */
export const FLOAT_RECT_DEFAULT = Object.freeze({ x: 24, y: 24, width: 320, height: 240 });

export class LayoutError extends Error {
  constructor(code, path, message) {
    super(`${path}: ${message}`);
    this.name = 'LayoutError';
    this.code = code;
    this.path = path;
  }
}

const fail = (code, path, message) => {
  throw new LayoutError(code, path, message);
};

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const finite = (value) => typeof value === 'number' && Number.isFinite(value);

function checkRect(rect) {
  if (!isObject(rect)) fail('bad_rect', 'rect', 'must be an object { x, y, width, height }');
  for (const key of ['x', 'y', 'width', 'height']) {
    if (!finite(rect[key])) fail('bad_rect', `rect.${key}`, `must be a finite number, got ${String(rect[key])}`);
  }
  if (!(rect.width > 0) || !(rect.height > 0)) fail('bad_rect', 'rect', 'width and height must be > 0');
  return Object.freeze({ x: rect.x, y: rect.y, width: rect.width, height: rect.height });
}

function defaultStates(registry) {
  const states = new Map();
  for (const panel of registry.list()) {
    states.set(panel.id, {
      dock: panel.defaultDock,
      order: panel.defaultOrder,
      collapsed: false,
      hidden: false,
      rect: null,
    });
  }
  return states;
}

/**
 * @param {object} options
 * @param {object} options.registry       panel registry from createPanelRegistry()
 * @param {object} [options.presets]      workspace presets: { id: { title, description, panels: { panelId: partial } } }
 * @param {number} [options.phoneBreakpointPx]
 */
export function createLayout({
  registry,
  presets = {},
  phoneBreakpointPx = DEFAULTS.ui.phoneBreakpointPx,
} = {}) {
  if (!registry || typeof registry.list !== 'function' || typeof registry.get !== 'function') {
    throw new TypeError('createLayout: needs a panel registry');
  }
  if (!isObject(presets)) throw new TypeError('createLayout: presets must be an object');
  if (!(finite(phoneBreakpointPx) && phoneBreakpointPx > 0)) {
    throw new RangeError('createLayout: phoneBreakpointPx must be a finite number > 0');
  }

  const definitions = registry.list();
  const state = defaultStates(registry);
  const registryIndex = new Map(definitions.map((panel, index) => [panel.id, index]));

  function normalize(dock) {
    const entries = [...state.entries()]
      .filter(([, value]) => value.dock === dock)
      .sort((a, b) => a[1].order - b[1].order || registryIndex.get(a[0]) - registryIndex.get(b[0]));
    entries.forEach(([, value], index) => {
      value.order = index;
    });
  }

  function requireState(id) {
    const value = state.get(id);
    if (!value) fail('unknown_panel', 'panel', `no panel "${String(id)}" in the registry`);
    return value;
  }

  function copyState(panelId, value) {
    return Object.freeze({
      id: panelId,
      title: registry.get(panelId).title,
      group: registry.get(panelId).group,
      dock: value.dock,
      order: value.order,
      collapsed: value.collapsed,
      hidden: value.hidden,
      rect: value.rect,
    });
  }

  function applyEntries(target, entries) {
    for (const entry of entries) {
      if (!isObject(entry) || typeof entry.id !== 'string') continue;
      const value = target.get(entry.id);
      if (!value) continue;
      if (DOCK_ZONES.includes(entry.dock)) value.dock = entry.dock;
      if (Number.isSafeInteger(entry.order) && entry.order >= 0) value.order = entry.order;
      if (typeof entry.collapsed === 'boolean') value.collapsed = entry.collapsed;
      if (typeof entry.hidden === 'boolean') value.hidden = entry.hidden;
      if (entry.rect === null) value.rect = null;
      else if (entry.rect !== undefined) value.rect = checkRect(entry.rect);
    }
  }

  function replaceState(next) {
    state.clear();
    for (const [id, value] of next) state.set(id, value);
    for (const dock of DOCK_ZONES) normalize(dock);
  }

  const layout = {
    /** Immutable layout state for one panel. */
    panel(id) {
      return copyState(id, requireState(id));
    },

    /** Every panel with its layout state, in registry order. */
    panels() {
      return Object.freeze(definitions.map((panel) => copyState(panel.id, state.get(panel.id))));
    },

    /** Panels docked in one rail, in their layout order (hidden panels included). */
    zone(dock) {
      if (!DOCK_ZONES.includes(dock)) fail('bad_dock', 'dock', `must be one of ${DOCK_ZONES.join(', ')}, got ${String(dock)}`);
      return Object.freeze(layout.panels().filter((panel) => panel.dock === dock));
    },

    /** Visible panels of a rail, in order. */
    visibleZone(dock) {
      return Object.freeze(layout.zone(dock).filter((panel) => !panel.hidden));
    },

    setDock(id, dock) {
      if (!DOCK_ZONES.includes(dock)) fail('bad_dock', 'dock', `must be one of ${DOCK_ZONES.join(', ')}, got ${String(dock)}`);
      const value = requireState(id);
      value.dock = dock;
      if (dock === 'float' && value.rect === null) value.rect = FLOAT_RECT_DEFAULT;
      if (dock !== 'float') value.rect = null;
      for (const zone of DOCK_ZONES) normalize(zone);
      return layout.panel(id);
    },

    setRect(id, rect) {
      const value = requireState(id);
      if (value.dock !== 'float') fail('not_floating', `panel "${id}"`, 'only a floating panel has a rectangle');
      value.rect = checkRect(rect);
      return layout.panel(id);
    },

    setCollapsed(id, collapsed = true) {
      if (typeof collapsed !== 'boolean') throw new TypeError('layout.setCollapsed: collapsed must be a boolean');
      requireState(id).collapsed = collapsed;
      return layout.panel(id);
    },

    toggleCollapsed(id) {
      const value = requireState(id);
      value.collapsed = !value.collapsed;
      return layout.panel(id);
    },

    setHidden(id, hidden = true) {
      if (typeof hidden !== 'boolean') throw new TypeError('layout.setHidden: hidden must be a boolean');
      requireState(id).hidden = hidden;
      return layout.panel(id);
    },

    toggleHidden(id) {
      const value = requireState(id);
      value.hidden = !value.hidden;
      return layout.panel(id);
    },

    /** Move a panel to `index` inside its own dock. */
    reorder(id, index) {
      const value = requireState(id);
      if (!Number.isSafeInteger(index) || index < 0) {
        throw new RangeError(`layout.reorder: index must be a non-negative integer, got ${String(index)}`);
      }
      value.order = index;
      normalize(value.dock);
      return layout.zone(value.dock);
    },

    /** Move a panel up (negative delta) or down (positive delta) inside its dock. */
    move(id, delta) {
      if (!Number.isSafeInteger(delta)) throw new RangeError('layout.move: delta must be an integer');
      const value = requireState(id);
      const size = layout.zone(value.dock).length;
      const index = Math.min(size - 1, Math.max(0, value.order + delta));
      return layout.reorder(id, index);
    },

    reset() {
      replaceState(defaultStates(registry));
      return layout;
    },

    /** Plain JSON-safe layout document. */
    toJSON() {
      return {
        schema: LAYOUT_SCHEMA,
        panels: layout.panels().map((panel) => ({
          id: panel.id,
          dock: panel.dock,
          order: panel.order,
          collapsed: panel.collapsed,
          hidden: panel.hidden,
          rect: panel.rect,
        })),
      };
    },

    /**
     * Replace the layout from a saved document. Unknown panels are reported, not applied; a bad
     * header or rectangle throws and leaves the current layout untouched.
     * @returns {{applied:string[], ignored:string[]}}
     */
    load(data) {
      if (!isObject(data) || data.schema !== LAYOUT_SCHEMA || !Array.isArray(data.panels)) {
        fail('bad_layout', 'layout', `must be { schema: ${LAYOUT_SCHEMA}, panels: [...] }`);
      }
      const next = defaultStates(registry);
      const applied = [];
      const ignored = [];
      for (const entry of data.panels) {
        if (!isObject(entry) || typeof entry.id !== 'string' || !next.has(entry.id)) {
          ignored.push(isObject(entry) && typeof entry.id === 'string' ? entry.id : '?');
          continue;
        }
        applyEntries(next, [entry]);
        applied.push(entry.id);
      }
      replaceState(next);
      return Object.freeze({ applied: Object.freeze(applied), ignored: Object.freeze(ignored) });
    },

    exportJSON(space = 2) {
      return JSON.stringify(layout.toJSON(), null, space);
    },

    importJSON(text) {
      let data;
      try {
        data = JSON.parse(text);
      } catch (error) {
        fail('bad_json', 'layout', `not valid JSON: ${error.message}`);
      }
      return layout.load(data);
    },

    /** Workspace presets (Ascent, Staging, Landing, Orbit, Debug by default). */
    listPresets() {
      return Object.freeze(Object.entries(presets).map(([id, preset]) => Object.freeze({
        id,
        title: preset.title ?? id,
        description: preset.description ?? '',
      })));
    },

    applyPreset(id) {
      const preset = presets[id];
      if (!preset) fail('unknown_preset', 'preset', `no workspace "${String(id)}"; known: ${Object.keys(presets).join(', ') || 'none'}`);
      const next = defaultStates(registry);
      applyEntries(next, Object.entries(preset.panels ?? {}).map(([panelId, patch]) => ({ id: panelId, ...patch })));
      replaceState(next);
      return layout;
    },

    /** True at or below the phone breakpoint. */
    isPhone(width) {
      if (!finite(width) || width < 0) throw new RangeError('layout.isPhone: width must be a finite number >= 0');
      return width <= phoneBreakpointPx;
    },

    /**
     * Phone layout: bottom tab bar entries, one per panel group, each with the sheet's panel ids.
     * The same panels are shown as docked rails on a wide screen; only the container changes.
     */
    phoneTabs({ includeHidden = false } = {}) {
      if (typeof includeHidden !== 'boolean') throw new TypeError('layout.phoneTabs: includeHidden must be a boolean');
      return Object.freeze(PANEL_GROUPS.map((group) => Object.freeze({
        id: group,
        label: PANEL_GROUP_LABELS[group],
        panelIds: Object.freeze(definitions
          .filter((panel) => panel.group === group)
          .filter((panel) => includeHidden || !state.get(panel.id).hidden)
          .map((panel) => panel.id)),
      })).filter((tab) => tab.panelIds.length > 0));
    },
  };

  for (const dock of DOCK_ZONES) normalize(dock);
  return Object.freeze(layout);
}
