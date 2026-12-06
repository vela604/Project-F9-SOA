// Panel registry (S18a, Plan §9.2).
//
// A panel is data: id, title, group, where it docks by default and its default order. The registry
// validates those descriptors and owns an immutable snapshot. It knows no panel behaviour and no
// DOM: the page maps each id to its renderer, and `layout.js` owns dock/float/collapse/hide/reorder.
//
// One file per panel is the intended project convention; this module is the catalogue contract, not
// the catalogue itself (see `sim-panels.js` for the sim-full catalogue).

export const PANEL_GROUPS = Object.freeze(['flight', 'vehicle', 'world', 'debug', 'view']);

export const PANEL_GROUP_LABELS = Object.freeze({
  flight: 'Flight',
  vehicle: 'Vehicle',
  world: 'World',
  debug: 'Debug',
  view: 'View',
});

/** Where a panel can live. `float` is a free window; the others are the three dock rails. */
export const DOCK_ZONES = Object.freeze(['left', 'right', 'bottom', 'float']);

const ID_PATTERN = /^[a-z][a-z0-9-]*$/;

export class PanelRegistryError extends Error {
  constructor(code, path, message) {
    super(`${path}: ${message}`);
    this.name = 'PanelRegistryError';
    this.code = code;
    this.path = path;
  }
}

const fail = (code, path, message) => {
  throw new PanelRegistryError(code, path, message);
};

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Build a panel catalogue.
 * @param {Array<{id:string,title:string,group?:string,description?:string,defaultDock?:string,defaultOrder?:number}>} definitions
 */
export function createPanelRegistry(definitions = []) {
  if (!Array.isArray(definitions)) fail('bad_input', 'panels', 'definitions must be an array');
  const byId = new Map();
  const entries = [];

  definitions.forEach((definition, index) => {
    const path = `panels[${index}]`;
    if (!isObject(definition)) fail('bad_panel', path, 'must be an object');
    const { id, title, group = 'flight', description = '', defaultDock = 'left', defaultOrder = index } = definition;
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
      fail('bad_id', `${path}.id`, `must match ${ID_PATTERN}, got ${String(id)}`);
    }
    if (byId.has(id)) fail('duplicate_id', `${path}.id`, `panel "${id}" is already registered`);
    if (typeof title !== 'string' || title.trim().length === 0) fail('bad_title', `${path}.title`, 'must be a non-empty string');
    if (!PANEL_GROUPS.includes(group)) fail('bad_group', `${path}.group`, `must be one of ${PANEL_GROUPS.join(', ')}, got ${String(group)}`);
    if (typeof description !== 'string') fail('bad_description', `${path}.description`, 'must be a string');
    if (!DOCK_ZONES.includes(defaultDock)) {
      fail('bad_dock', `${path}.defaultDock`, `must be one of ${DOCK_ZONES.join(', ')}, got ${String(defaultDock)}`);
    }
    if (!Number.isSafeInteger(defaultOrder) || defaultOrder < 0) {
      fail('bad_order', `${path}.defaultOrder`, `must be a non-negative safe integer, got ${String(defaultOrder)}`);
    }
    const panel = Object.freeze({ id, title, group, description, defaultDock, defaultOrder });
    byId.set(id, panel);
    entries.push(panel);
  });

  function get(id) {
    const panel = byId.get(id);
    if (!panel) fail('unknown_panel', 'panel', `no panel "${String(id)}"`);
    return panel;
  }

  return Object.freeze({
    size: entries.length,
    list: () => Object.freeze([...entries]),
    get,
    find: (id) => byId.get(id) ?? null,
    has: (id) => byId.has(id),
    byGroup: (group) => {
      if (!PANEL_GROUPS.includes(group)) fail('bad_group', 'group', `must be one of ${PANEL_GROUPS.join(', ')}`);
      return Object.freeze(entries.filter((panel) => panel.group === group));
    },
    ids: () => Object.freeze(entries.map((panel) => panel.id)),
    /** Default layout state for every panel, keyed by id. */
    defaults: () => Object.freeze(Object.fromEntries(entries.map((panel) => [panel.id, Object.freeze({
      dock: panel.defaultDock,
      order: panel.defaultOrder,
      collapsed: false,
      hidden: false,
      rect: null,
    })]))),
  });
}
