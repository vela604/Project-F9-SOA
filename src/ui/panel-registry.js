/**
 * S18 mission-control panel registry.
 *
 * One panel = one registered module. The registry is deliberately pure JavaScript: it never
 * touches `window` or `document`, so `tests/ui/s18.test.mjs` can build every layout headlessly on
 * Termux. DOM rendering is supplied later by `src/ui/dom-shell.js` and `src/ui/panels/*`.
 *
 * S19 telemetry/chart/body panels plug into this same registry with no refactoring.
 */

export class UiError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'UiError';
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new UiError(code, message);
};

export const DOCK_ZONES = Object.freeze(['left', 'right', 'bottom', 'float']);
const DOCK_TARGETS = Object.freeze(['left', 'right', 'bottom']);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const DEFAULT_FLOAT = Object.freeze({ x: 24, y: 96, w: 340, h: 420 });

function normaliseFloat(rect = {}) {
  if (!isObject(rect)) fail('bad_float', 'panel float rect must be an object { x, y, w, h }');
  const out = { ...DEFAULT_FLOAT };
  for (const key of ['x', 'y', 'w', 'h']) {
    if (rect[key] === undefined) continue;
    if (!Number.isFinite(rect[key])) fail('bad_float', `float.${key} must be a finite number`);
    out[key] = rect[key];
  }
  out.w = Math.max(120, out.w);
  out.h = Math.max(96, out.h);
  return Object.freeze(out);
}

/**
 * @param {object} spec
 * @param {string} spec.id
 * @param {string} spec.title
 * @param {string} [spec.icon]
 * @param {string} [spec.category='flight']
 * @param {'left'|'right'|'bottom'|'float'} [spec.defaultDock='left']
 * @param {boolean} [spec.defaultVisible=true]
 * @param {boolean} [spec.defaultCollapsed=false]
 * @param {number} [spec.defaultOrder]          defaults to registration order
 * @param {{x:number,y:number,w:number,h:number}} [spec.defaultFloat]
 * @param {(container:object, ctx:object)=>void} spec.render
 */
export function createPanelRegistry() {
  const panels = new Map();
  let nextOrder = 0;

  function register(spec) {
    if (!isObject(spec)) fail('bad_panel', 'register: panel spec must be an object');
    if (typeof spec.id !== 'string' || spec.id.length === 0) fail('bad_panel', 'register: panel needs a non-empty string id');
    if (panels.has(spec.id)) fail('duplicate_panel', `register: panel "${spec.id}" is already registered`);
    if (typeof spec.title !== 'string' || spec.title.length === 0) fail('bad_panel', `register: panel "${spec.id}" needs a title`);
    if (typeof spec.render !== 'function') fail('bad_panel', `register: panel "${spec.id}" needs a render(container, ctx) function`);
    const defaultDock = spec.defaultDock ?? 'left';
    if (!DOCK_ZONES.includes(defaultDock)) fail('bad_dock', `register: panel "${spec.id}" has unknown defaultDock "${String(defaultDock)}"`);

    const order = spec.defaultOrder ?? nextOrder;
    if (!Number.isSafeInteger(order) || order < 0) fail('bad_order', `register: panel "${spec.id}" defaultOrder must be a non-negative integer`);
    nextOrder = Math.max(nextOrder, order + 1);

    const panel = Object.freeze({
      id: spec.id,
      title: spec.title,
      icon: typeof spec.icon === 'string' ? spec.icon : '',
      category: typeof spec.category === 'string' && spec.category.length > 0 ? spec.category : 'flight',
      defaultDock,
      defaultVisible: spec.defaultVisible !== false,
      defaultCollapsed: spec.defaultCollapsed === true,
      defaultOrder: order,
      defaultFloat: normaliseFloat(spec.defaultFloat),
      render: spec.render,
    });
    panels.set(panel.id, panel);
    return panel;
  }

  const sorted = () => [...panels.values()].sort((a, b) => a.defaultOrder - b.defaultOrder || (a.id < b.id ? -1 : 1));

  function get(id) {
    return panels.get(id) ?? null;
  }
  function has(id) {
    return panels.has(id);
  }
  function list() {
    return sorted();
  }
  function byCategory(category) {
    return sorted().filter((panel) => panel.category === category);
  }

  /** Clean default LayoutState derived from every registered panel. */
  function createInitialLayout() {
    return sorted().map((panel) => ({
      id: panel.id,
      dock: panel.defaultDock,
      visible: panel.defaultVisible,
      collapsed: panel.defaultCollapsed,
      order: panel.defaultOrder,
      float: { ...panel.defaultFloat },
    }));
  }

  return Object.freeze({ register, get, has, list, byCategory, createInitialLayout });
}

export { DOCK_TARGETS, DEFAULT_FLOAT };
