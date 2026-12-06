// Vehicle assembly: a TREE of stable-ID part instances (Plan §4.3). S08a.
//
// Identity: every part instance has a caller-supplied stable string id, unique inside an
// assembly and preserved across detach/attach. Parts are found through a Map by id; array
// positions are never identity. Children hang on NAMED attach points (one child per point).
//
// ---- Part spec ---------------------------------------------------------------------------
//   { id, kind, name?, capabilities?,
//     attach?: { [pointName]: { position:[x,y,z], orientation?:[w,x,y,z], accepts?:string[] } },
//     massProperties: <props> | () => <props> }        (forms: see massprops.js)
// `accepts` lists the kinds of the part on the OTHER side of that point; omitted = any kind.
// A function provider marks a dynamic part (propellant, deployables): call
// `part.invalidateMass()` (or `assembly.invalidateMass(id)`) after its state changes.
//
// ---- Transform convention (child frame -> parent frame) ----------------------------------
// Quaternions are [w,x,y,z] Hamilton, q = child -> parent, so  p_parent = R(q) p_child + t.
// Attaching child C with mount point cm (C's own point, default: C's origin, identity) to
// parent point pp, with optional extra { rotation: qx, offset: o } given in the PARENT POINT
// frame, makes the child's mount frame coincide with the parent point frame:
//     q_C = q_pp (x) q_x (x) conj(q_cm)
//     t_C = p_pp + R(q_pp) o - R(q_C) p_cm
// Placement of a part in the assembly (root) frame is the composition down the tree.
//
// ---- Detach ------------------------------------------------------------------------------
// `detach(id)` removes the subtree from this assembly and returns { assembly, placement }:
// a new Assembly rooted at that part with its internal hierarchy, ids and mass caches intact,
// and the subtree root's pose in the SOURCE assembly frame at detach time. No simulation body,
// velocity or momentum is created here (later simulation integration).

import { DEFAULTS } from '../config/constants.js';
import * as quat from '../math/quat.js';
import {
  assemblyMassProperties,
  normalizeLocalProperties,
  getCachedLocal,
  getCachedAggregate,
  setCachedLocal,
  clearCachedLocal,
  clearCachedAggregate,
} from './massprops.js';

const TOL = DEFAULTS.tolerance.relative;

export class AssemblyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AssemblyError';
    this.code = code;
  }
}
const fail = (code, message) => {
  throw new AssemblyError(code, message);
};

// ---------------------------------------------------------------------------- small helpers

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const finite3 = (v) => (Array.isArray(v) || ArrayBuffer.isView(v)) && v.length === 3 && Array.from(v).every((x) => typeof x === 'number' && Number.isFinite(x));
const IDENTITY = () => Float64Array.of(1, 0, 0, 0);

function unitQuat(q, label) {
  if (!((Array.isArray(q) || ArrayBuffer.isView(q)) && q.length === 4 && Array.from(q).every((x) => typeof x === 'number' && Number.isFinite(x)))) {
    fail('bad_orientation', `${label}: orientation must be [w, x, y, z] with finite numbers`);
  }
  const n = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!(Math.abs(n - 1) <= Math.sqrt(TOL))) fail('bad_orientation', `${label}: orientation must be a unit quaternion, |q| = ${n}`);
  return Float64Array.of(q[0] / n, q[1] / n, q[2] / n, q[3] / n);
}

function normalised(q) {
  const n = Math.hypot(q[0], q[1], q[2], q[3]);
  for (let i = 0; i < 4; i += 1) q[i] /= n;
  return q;
}

function validId(id, what) {
  if (typeof id !== 'string' || id.length === 0 || id.trim() !== id || id.includes('/')) {
    fail('bad_id', `${what}: must be a non-empty string without surrounding whitespace or "/", got ${String(id)}`);
  }
  return id;
}

function normalizeAttachPoints(attach, partId) {
  const out = {};
  if (attach === undefined) return Object.freeze(out);
  if (!isObject(attach)) fail('bad_attach', `part "${partId}": attach must be an object of named points`);
  for (const [name, spec] of Object.entries(attach)) {
    validId(name, `part "${partId}" attach point name`);
    if (!isObject(spec) || !finite3(spec.position)) fail('bad_attach', `part "${partId}" point "${name}": position must be 3 finite numbers`);
    let accepts = null;
    if (spec.accepts !== undefined) {
      if (!Array.isArray(spec.accepts) || !spec.accepts.every((k) => typeof k === 'string' && k.length > 0)) {
        fail('bad_attach', `part "${partId}" point "${name}": accepts must be an array of kind strings`);
      }
      accepts = Object.freeze([...spec.accepts]);
    }
    const storedPosition = Float64Array.from(spec.position);
    const storedOrientation = unitQuat(spec.orientation ?? IDENTITY(), `part "${partId}" point "${name}"`);
    out[name] = Object.freeze({
      get position() { return Float64Array.from(storedPosition); },
      get orientation() { return Float64Array.from(storedOrientation); },
      accepts,
    });
  }
  return Object.freeze(out);
}

// ---------------------------------------------------------------------------- Part

/** A part instance (tree node). Create through an Assembly; do not construct directly. */
export class Part {
  constructor(spec) {
    if (!isObject(spec)) fail('bad_spec', 'part spec must be an object');
    this.id = validId(spec.id, 'part.id');
    if (typeof spec.kind !== 'string' || spec.kind.length === 0) fail('bad_spec', `part "${this.id}": kind must be a non-empty string`);
    this.kind = spec.kind;
    this.name = typeof spec.name === 'string' ? spec.name : this.id;
    this.capabilities = Object.freeze({ ...(spec.capabilities ?? {}) });
    // Resolved data-part parameters and geometry primitive travel with the instance so physics
    // (legs, ground contact) and rendering read the same numbers the part was built from.
    this.params = Object.freeze({ ...(spec.params ?? {}) });
    this.geometry = isObject(spec.geometry) ? Object.freeze({ ...spec.geometry }) : null;
    this.attachPoints = normalizeAttachPoints(spec.attach, this.id);
    const source = spec.massProperties;
    if (typeof source !== 'function' && !isObject(source)) fail('bad_spec', `part "${this.id}": massProperties must be an object or a function`);
    this.massSource = source;
    this.dynamic = typeof source === 'function';
    // tree links and caches (managed by Assembly / massprops.js)
    this.assembly = null;
    this.parent = null;
    this.parentPoint = null;
    this.mate = null; // { childPoint, rotation, offset } of the current attachment
    this.placement = null; // { position, orientation, matrix } child -> parent
    this.children = new Map(); // attach point name -> Part (insertion order = attach order)
    Object.defineProperties(this, {
      local: { enumerable: true, get: () => getCachedLocal(this) },
      aggregate: { enumerable: true, get: () => getCachedAggregate(this) },
    });
    if (!this.dynamic) setCachedLocal(this, normalizeLocalProperties(source, this.id)); // static: validated now
  }

  /** Call after a dynamic part's mass state changed. */
  invalidateMass() {
    if (this.assembly) this.assembly._dirty(this, true);
    else clearCachedLocal(this);
  }
}

// ---------------------------------------------------------------------------- Assembly

export class Assembly {
  constructor() {
    this.root = null;
    this.nodes = new Map(); // id -> Part
    this.revision = 0;
    this.massCache = { result: null, localEvaluations: 0, aggregations: 0 };
  }

  get size() {
    return this.nodes.size;
  }

  has(id) {
    return this.nodes.has(id);
  }

  /** Part by id; throws for an unknown id. */
  get(id) {
    const part = this.nodes.get(id);
    if (!part) fail('unknown_part', `no part with id "${String(id)}" in this assembly`);
    return part;
  }

  _dirty(part, localChanged) {
    if (localChanged) clearCachedLocal(part);
    for (let n = part; n; n = n.parent) clearCachedAggregate(n);
    this.massCache.result = null;
    this.revision += 1;
  }

  /** Install the root part into an empty assembly. */
  setRoot(spec) {
    if (this.root) fail('root_exists', 'assembly already has a root part');
    const part = new Part(spec);
    part.assembly = this;
    this.root = part;
    this.nodes.set(part.id, part);
    this._dirty(part, false);
    return part;
  }

  // ---- placement ---------------------------------------------------------------------------

  _place(child) {
    const parent = child.parent;
    const point = parent.attachPoints[child.parentPoint];
    const { childPoint, rotation, offset } = child.mate;
    const mount = childPoint === null ? null : child.attachPoints[childPoint];
    const qMate = quat.multiply(new Float64Array(4), point.orientation, rotation);
    const qChild = normalised(quat.multiply(new Float64Array(4), qMate, mount ? quat.invert(new Float64Array(4), mount.orientation) : IDENTITY()));
    const matrix = quat.toMat3(new Float64Array(9), qChild);
    const anchor = quat.rotate(new Float64Array(3), point.orientation, offset);
    const position = new Float64Array(3);
    const shift = mount ? mount.position : new Float64Array(3);
    const rotatedShift = new Float64Array(3);
    quat.rotate(rotatedShift, qChild, shift);
    for (let i = 0; i < 3; i += 1) position[i] = point.position[i] + anchor[i] - rotatedShift[i];
    child.placement = { position, orientation: qChild, matrix };
  }

  _checkMate(parent, pointName, child, childPoint) {
    const point = parent.attachPoints[pointName];
    if (!point) fail('unknown_point', `part "${parent.id}" has no attach point "${pointName}" (have: ${Object.keys(parent.attachPoints).join(', ') || 'none'})`);
    if (parent.children.has(pointName)) fail('point_occupied', `attach point "${pointName}" of "${parent.id}" already holds "${parent.children.get(pointName).id}"`);
    if (point.accepts && !point.accepts.includes(child.kind)) {
      fail('incompatible', `point "${pointName}" of "${parent.id}" accepts [${point.accepts.join(', ')}], not kind "${child.kind}"`);
    }
    if (childPoint !== null) {
      const mount = child.attachPoints[childPoint];
      if (!mount) fail('unknown_point', `part "${child.id}" has no attach point "${childPoint}"`);
      if (mount.accepts && !mount.accepts.includes(parent.kind)) {
        fail('incompatible', `point "${childPoint}" of "${child.id}" accepts [${mount.accepts.join(', ')}], not kind "${parent.kind}"`);
      }
    }
  }

  _mateOptions(options) {
    if (!isObject(options)) fail('bad_options', 'attach options must be an object');
    const childPoint = options.childPoint ?? null;
    if (childPoint !== null && typeof childPoint !== 'string') fail('bad_options', 'options.childPoint must be a point name');
    const offset = options.offset ?? [0, 0, 0];
    if (!finite3(offset)) fail('bad_options', 'options.offset must be 3 finite numbers');
    return {
      childPoint,
      rotation: unitQuat(options.rotation ?? IDENTITY(), 'options.rotation'),
      offset: Float64Array.from(offset),
    };
  }

  _link(parentId, pointName, child, options) {
    const parent = this.get(parentId);
    const mate = this._mateOptions(options);
    this._checkMate(parent, pointName, child, mate.childPoint);
    parent.children.set(pointName, child);
    child.parent = parent;
    child.parentPoint = pointName;
    child.mate = mate;
    this._place(child);
    this._dirty(parent, false);
  }

  /**
   * Attach a new part (from a spec) to `parentId` at its named point.
   * options: { childPoint?, rotation?: [w,x,y,z], offset?: [x,y,z] } (see transform convention).
   */
  attach(parentId, pointName, spec, options = {}) {
    const child = new Part(spec);
    if (this.nodes.has(child.id)) fail('duplicate_id', `part id "${child.id}" already exists in this assembly`);
    this._link(parentId, pointName, child, options);
    child.assembly = this;
    this.nodes.set(child.id, child);
    return child;
  }

  /** Attach a whole (e.g. previously detached) assembly under `parentId`; `other` is consumed. */
  attachAssembly(parentId, pointName, other, options = {}) {
    if (!(other instanceof Assembly) || other === this) fail('bad_assembly', 'attachAssembly needs a different Assembly');
    if (!other.root) fail('empty_assembly', 'cannot attach an empty assembly');
    for (const id of other.nodes.keys()) if (this.nodes.has(id)) fail('duplicate_id', `part id "${id}" already exists in this assembly`);
    this._link(parentId, pointName, other.root, options);
    for (const [id, part] of other.nodes) {
      part.assembly = this;
      this.nodes.set(id, part);
    }
    other.root = null;
    other.nodes.clear();
    other.massCache.result = null;
    other.revision += 1;
    return this.get(this.nodes.get(parentId).children.get(pointName).id);
  }

  /** Re-seat an attached part: change its extra rotation and/or offset (e.g. leg deployment). */
  updatePlacement(id, { rotation, offset } = {}) {
    const part = this.get(id);
    if (!part.parent) fail('root_part', 'the root part has no placement');
    const next = this._mateOptions({
      childPoint: part.mate.childPoint ?? undefined,
      rotation: rotation ?? part.mate.rotation,
      offset: offset ?? part.mate.offset,
    });
    part.mate = next;
    this._place(part);
    this._dirty(part.parent, false);
  }

  /** Replace a static part's mass properties (validated first; the old ones stay on error). */
  setMassProperties(id, props) {
    const part = this.get(id);
    const local = normalizeLocalProperties(props, id);
    part.massSource = props;
    part.dynamic = false;
    setCachedLocal(part, local);
    this._dirty(part, false);
  }

  /**
   * Replace a dynamic part's mass provider (e.g. a tank whose mass now comes from the S08b feed
   * system). The provider is called on every recomputation; invalidate after its state changes.
   */
  setMassProvider(id, provider) {
    const part = this.get(id);
    if (typeof provider !== 'function') fail('bad_spec', `setMassProvider("${id}"): provider must be a function`);
    part.massSource = provider;
    part.dynamic = true;
    this._dirty(part, true);
    return part;
  }

  /** Mark a dynamic part's mass state changed (its provider is re-evaluated on next use). */
  invalidateMass(id) {
    this._dirty(this.get(id), true);
  }

  /**
   * Remove the subtree rooted at `id`. Returns { assembly, placement } where `assembly` is
   * a new Assembly rooted at that part and `placement` = { position, orientation } is its pose
   * in this assembly's frame at detach time.
   */
  detach(id) {
    const part = this.get(id);
    if (part === this.root) fail('root_part', 'cannot detach the root part; discard the assembly instead');
    const pose = this.transformOf(id);
    const parent = part.parent;
    parent.children.delete(part.parentPoint);
    const moved = [];
    const stack = [part];
    while (stack.length > 0) {
      const n = stack.pop();
      moved.push(n);
      for (const c of n.children.values()) stack.push(c);
    }
    part.parent = null;
    part.parentPoint = null;
    part.mate = null;
    part.placement = null;
    const detached = new Assembly();
    detached.root = part;
    for (const n of moved) {
      this.nodes.delete(n.id);
      n.assembly = detached;
      detached.nodes.set(n.id, n);
    }
    this._dirty(parent, false);
    detached.revision += 1;
    return { assembly: detached, placement: { position: pose.position, orientation: pose.orientation } };
  }

  // ---- queries -----------------------------------------------------------------------------

  parentOf(id) {
    return this.get(id).parent?.id ?? null;
  }

  /** [{ point, id }] in attach order. */
  childrenOf(id) {
    return [...this.get(id).children].map(([point, child]) => ({ point, id: child.id }));
  }

  /** Ids of the part and all descendants (depth-first, attach order). */
  subtreeIds(id) {
    const out = [];
    const walk = (n) => {
      out.push(n.id);
      for (const c of n.children.values()) walk(c);
    };
    walk(this.get(id));
    return out;
  }

  /** Pose of part `id` in the assembly (root) frame: { position, orientation, matrix }. */
  transformOf(id) {
    const chain = [];
    for (let n = this.get(id); n && n.parent; n = n.parent) chain.push(n);
    let q = IDENTITY();
    const p = new Float64Array(3);
    const step = new Float64Array(3);
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const { position, orientation } = chain[i].placement;
      quat.rotate(step, q, position);
      for (let k = 0; k < 3; k += 1) p[k] += step[k];
      q = normalised(quat.multiply(new Float64Array(4), q, orientation));
    }
    return { position: p, orientation: q, matrix: quat.toMat3(new Float64Array(9), q) };
  }

  /** Position of a named attach point of part `id` in the assembly frame. */
  pointPosition(id, pointName) {
    const part = this.get(id);
    const point = part.attachPoints[pointName];
    if (!point) fail('unknown_point', `part "${id}" has no attach point "${pointName}"`);
    const pose = this.transformOf(id);
    const out = quat.rotate(new Float64Array(3), pose.orientation, point.position);
    for (let k = 0; k < 3; k += 1) out[k] += pose.position[k];
    return out;
  }

  /** Derived mass, COM and full inertia tensor in the root frame (cached; see massprops.js). */
  massProperties() {
    return assemblyMassProperties(this);
  }

  /** Structural self-check. @returns {{ok:boolean, errors:{code:string,message:string}[]}} */
  validate() {
    const errors = [];
    const bad = (code, message) => errors.push({ code, message });
    if ((this.root === null) !== (this.nodes.size === 0)) bad('root_mismatch', 'root and node map disagree about emptiness');
    const seen = new Set();
    const visit = (n) => {
      if (seen.has(n.id)) {
        bad('cycle_or_duplicate', `part "${n.id}" is reachable twice`);
        return;
      }
      seen.add(n.id);
      if (this.nodes.get(n.id) !== n) bad('map_mismatch', `part "${n.id}" is not the node registered under its id`);
      if (n.assembly !== this) bad('owner_mismatch', `part "${n.id}" belongs to another assembly`);
      if (n !== this.root) {
        const finiteMotion = finite3(n.placement?.position) && n.placement?.orientation?.length === 4
          && Math.abs(Math.hypot(...n.placement.orientation) - 1) <= Math.sqrt(TOL);
        if (!finiteMotion) bad('bad_placement', `part "${n.id}" has an invalid placement`);
      }
      for (const [point, c] of n.children) {
        if (c.parent !== n || c.parentPoint !== point) bad('link_mismatch', `child link "${n.id}"/"${point}" is inconsistent`);
        const spec = n.attachPoints[point];
        if (!spec) bad('unknown_point', `part "${n.id}" has no point "${point}"`);
        else if (spec.accepts && !spec.accepts.includes(c.kind)) bad('incompatible', `"${c.id}" (${c.kind}) is not accepted at "${n.id}"/"${point}"`);
        visit(c);
      }
    };
    if (this.root) {
      if (this.root.parent !== null) bad('root_has_parent', 'the root part has a parent');
      visit(this.root);
    }
    if (seen.size !== this.nodes.size) bad('unreachable', `${this.nodes.size - seen.size} registered part(s) are not reachable from the root`);
    return { ok: errors.length === 0, errors };
  }
}

/** Create an assembly, optionally with a root part spec. */
export function createAssembly({ root } = {}) {
  const assembly = new Assembly();
  if (root !== undefined) assembly.setRoot(root);
  return assembly;
}
