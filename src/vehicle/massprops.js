// Vehicle mass properties (Plan §2.3 "derive, never store", §4.3). S08a.
//
// Total mass, centre of mass and the COMPLETE 3x3 inertia tensor are derived from the
// assembly tree. Nothing is stored on the vehicle: removing a subtree removes its mass.
//
// ---- Conventions -----------------------------------------------------------------------
// * Vectors are Float64Array(3); matrices are row-major Float64Array(9) (math/mat3.js).
// * A part's LOCAL mass properties are { mass [kg], centroid [m], inertia [kg m^2] } in the
//   PART frame. `inertia` is the full symmetric tensor about the part's own COM, expressed
//   in the part axes:  I = [[Ixx,-Ixy,-Ixz],[-Ixy,Iyy,-Iyz],[-Ixz,-Iyz,Izz]].
// * A child frame is placed in its parent frame by (position t, rotation matrix R), so
//   p_parent = R p_child + t. Properties move to the parent frame as
//       c' = R c + t        I' = R I R^T          (rotation about the COM, then shift)
//   and parts are combined with the FULL parallel-axis theorem about the combined COM:
//       I_total = sum_i ( I_i' + m_i (|d_i|^2 E - d_i d_i^T) ),  d_i = c_i' - c_total.
//   No scalar Ixx/Iyy/Izz shortcut is used anywhere; off-diagonal terms are preserved.
//
// ---- Accepted local forms (what structures.js / tanks.js already report) --------------
// 1. Axisymmetric (existing S06 contract):
//        { mass, centroidZ, inertia: { Ixx, Iyy?, Izz } }       (volume etc. ignored)
//    The symmetry axis is the part +Z axis, the COM is (0, 0, centroidZ), the tensor is
//    diag(Ixx, Iyy ?? Ixx, Izz) about the COM. (Tank datum: z = 0 at the aft extreme.)
// 2. Full:  { mass, centroid: [x,y,z], inertiaMatrix: [9 numbers row-major] }
//        or { mass, centroid: [x,y,z], inertia: { Ixx, Iyy, Izz } }  (diagonal in part axes)
//
// ---- Contract change: asymmetric centroid for ring sectors (`sector`) -----------------
// A part that keeps only a fraction f of a 360-degree ring (f9b5-fairing-half,
// ringFraction = 0.5) is NOT axisymmetric: its COM lies off the axis. Form 1 may therefore
// carry an optional descriptor
//        sector: { fraction, meanRadius?, radialZMoment? }
// and then the reported { mass, centroidZ, inertia } are read as the properties of the
// retained sector evaluated ABOUT THE AXIS POINT O = (0, 0, centroidZ) with the full-ring
// distribution scaled by `fraction` (this is exactly what structures.js reports today).
// The sector is centred on the part +X axis and spans +-pi*f of azimuth about +Z; the
// placement rotation of the instance decides which side of the vehicle it sits on.
//   meanRadius   mass-weighted mean radius  r_bar = (integral r dm) / m          [m]
//   radialZMoment q = (integral r (z - centroidZ) dm) / m                        [m^2]
// Defaults (constant-radius shell): r_bar = sqrt(Izz / m), q = 0 — exact for a cylinder,
// an approximation for an ogive/frustum. Parts that know the exact values should pass them.
// Resulting COM = (s1 r_bar, 0, centroidZ), s1 = sin(pi f)/(pi f); the tensor gains
// Iyy,Izz -> reduced by the COM shift, Ixx/Iyy split by s2 = sin(2 pi f)/(2 pi f) and a
// product term Ixz = -m s1 q. For f = 1 everything reduces to the axisymmetric form.
//
// ---- Cache --------------------------------------------------------------------------
// Every part node caches its normalised local properties (`local`) and the aggregate of its
// whole subtree in its own frame (`aggregate`). assembly.js clears `aggregate` on the node
// and all ancestors (and `local` on the node itself when its own properties change) for
// attach / detach / placement change / setMassProperties / invalidateMass. A clean subtree
// is never re-evaluated, so per tick only dynamic nodes (function providers) and their
// ancestors are recomputed.

import { DEFAULTS } from '../config/constants.js';
import * as mat3 from '../math/mat3.js';

const REL = DEFAULTS.tolerance.relative;

// Part instances are reachable through Assembly.get(). Keep local and aggregate cache
// storage in WeakMaps so callers cannot replace or mutate the arrays used by later results.
const LOCAL_CACHE = new WeakMap();
const AGGREGATE_CACHE = new WeakMap();

function immutableCacheRecord(props) {
  return Object.freeze({
    mass: props.mass,
    centroid: Object.freeze(Array.from(props.centroid)),
    inertia: Object.freeze(Array.from(props.inertia)),
  });
}

export const getCachedLocal = (node) => LOCAL_CACHE.get(node) ?? null;
export const getCachedAggregate = (node) => AGGREGATE_CACHE.get(node) ?? null;
export function setCachedLocal(node, props) {
  const record = immutableCacheRecord(props);
  LOCAL_CACHE.set(node, record);
  return record;
}
export function setCachedAggregate(node, props) {
  const record = immutableCacheRecord(props);
  AGGREGATE_CACHE.set(node, record);
  return record;
}
export const clearCachedLocal = (node) => LOCAL_CACHE.delete(node);
export const clearCachedAggregate = (node) => AGGREGATE_CACHE.delete(node);

function publicMassProperties(result) {
  const out = {};
  for (const [key, value] of Object.entries(result)) {
    if (key === 'centerOfMass' || key === 'inertia' || key === 'inertiaAboutOrigin') {
      Object.defineProperty(out, key, {
        enumerable: true,
        get: () => (value === null ? null : Float64Array.from(value)),
      });
    } else if (key === 'principalMoments') {
      Object.defineProperty(out, key, {
        enumerable: true,
        get: () => (value === null ? null : Array.from(value)),
      });
    } else {
      Object.defineProperty(out, key, { enumerable: true, value });
    }
  }
  return Object.freeze(out);
}

export class MassPropertiesError extends Error {
  constructor(code, message, partId) {
    super(partId === undefined ? message : `part "${partId}": ${message}`);
    this.name = 'MassPropertiesError';
    this.code = code;
    this.partId = partId;
  }
}

const fail = (code, message, partId) => {
  throw new MassPropertiesError(code, message, partId);
};

const finiteArray = (a, n) => a && a.length === n && Array.from(a).every((x) => typeof x === 'number' && Number.isFinite(x));

function symmetrise(m) {
  const a = (m[1] + m[3]) / 2;
  const b = (m[2] + m[6]) / 2;
  const c = (m[5] + m[7]) / 2;
  m[1] = a;
  m[3] = a;
  m[2] = b;
  m[6] = b;
  m[5] = c;
  m[7] = c;
  return m;
}

// ---------------------------------------------------------------------------- inertia checks

/**
 * Principal moments of a symmetric 3x3 tensor, ascending [l0, l1, l2] (closed-form, no
 * iteration, deterministic).
 */
export function principalMoments(inertia) {
  const a = inertia[0];
  const b = inertia[4];
  const c = inertia[8];
  const d = (inertia[1] + inertia[3]) / 2;
  const e = (inertia[2] + inertia[6]) / 2;
  const f = (inertia[5] + inertia[7]) / 2;
  const q = (a + b + c) / 3;
  const p2 = (a - q) ** 2 + (b - q) ** 2 + (c - q) ** 2 + 2 * (d * d + e * e + f * f);
  if (p2 === 0) return [q, q, q];
  const p = Math.sqrt(p2 / 6);
  const b00 = (a - q) / p, b11 = (b - q) / p, b22 = (c - q) / p;
  const b01 = d / p, b02 = e / p, b12 = f / p;
  const det = b00 * (b11 * b22 - b12 * b12) - b01 * (b01 * b22 - b12 * b02) + b02 * (b01 * b12 - b11 * b02);
  const r = Math.min(1, Math.max(-1, det / 2));
  const phi = Math.acos(r) / 3;
  const hi = q + 2 * p * Math.cos(phi);
  const lo = q + 2 * p * Math.cos(phi + (2 * Math.PI) / 3);
  const mid = 3 * q - hi - lo;
  return [lo, mid, hi];
}

/**
 * Physical validity of an inertia tensor: finite, symmetric, positive semi-definite and
 * obeying the triangle inequality of the principal moments (l2 <= l0 + l1).
 * @returns {{ok:boolean, code?:string, message?:string, moments?:number[]}}
 */
export function checkInertia(inertia, mass) {
  if (!finiteArray(inertia, 9)) return { ok: false, code: 'non_finite_inertia', message: 'inertia tensor must contain 9 finite numbers' };
  const scale = Math.abs(inertia[0]) + Math.abs(inertia[4]) + Math.abs(inertia[8]);
  if (!(mass > 0)) {
    return scale === 0 && inertia.every((x) => x === 0)
      ? { ok: true, moments: [0, 0, 0] }
      : { ok: false, code: 'inertia_without_mass', message: 'a part with zero mass must have a zero inertia tensor' };
  }
  const tol = REL * scale;
  if (!(Math.abs(inertia[1] - inertia[3]) <= tol && Math.abs(inertia[2] - inertia[6]) <= tol && Math.abs(inertia[5] - inertia[7]) <= tol)) {
    return { ok: false, code: 'asymmetric_inertia', message: 'inertia tensor is not symmetric' };
  }
  const [l0, l1, l2] = principalMoments(inertia);
  if (l0 < -REL * l2) {
    return { ok: false, code: 'negative_inertia', message: `inertia tensor is not positive semi-definite (smallest principal moment ${l0})` };
  }
  if (l2 > l0 + l1 + REL * l2) {
    return { ok: false, code: 'triangle_violation', message: `principal moments ${l0}, ${l1}, ${l2} violate l2 <= l0 + l1; no rigid body has that inertia` };
  }
  return { ok: true, moments: [l0, l1, l2] };
}

// ---------------------------------------------------------------------------- local forms

function sectorLocal(base, sector, label) {
  const { mass: m, centroidZ: zc, inertia } = base;
  if (!(m > 0)) fail('bad_sector', 'a sector needs a positive mass', label);
  const f = sector.fraction;
  if (typeof f !== 'number' || !(f > 0 && f <= 1)) fail('bad_sector', `sector.fraction must be in (0, 1], got ${f}`, label);
  const { Ixx, Izz } = inertia;
  const Iyy = inertia.Iyy ?? Ixx;
  if (!(Math.abs(Iyy - Ixx) <= REL * Math.max(Math.abs(Ixx), Math.abs(Izz)))) {
    fail('bad_sector', 'sector input must be the axisymmetric full-ring form (Iyy == Ixx)', label);
  }
  const A = Izz / m; // mean r^2
  const D = Ixx - Izz / 2; // integral of (z - zc)^2 dm  (axisymmetric: Ixx = Izz/2 + D)
  if (!(A > 0)) fail('bad_sector', 'sector needs Izz > 0', label);
  if (D < -REL * Math.max(Math.abs(Ixx), Math.abs(Izz))) fail('bad_sector', 'axisymmetric input has Ixx < Izz/2', label);
  const dz2 = Math.max(0, D);
  const rBar = sector.meanRadius ?? Math.sqrt(A);
  const q = sector.radialZMoment ?? 0;
  if (!Number.isFinite(rBar) || rBar < 0 || rBar * rBar > A * (1 + REL)) {
    fail('bad_sector', `sector.meanRadius ${rBar} must be finite, >= 0 and <= the rms radius ${Math.sqrt(A)}`, label);
  }
  if (!Number.isFinite(q) || q * q > A * (dz2 / m) * (1 + REL)) {
    fail('bad_sector', `sector.radialZMoment ${q} violates the Cauchy-Schwarz bound`, label);
  }
  // Exact zero for the full ring so f = 1 is bit-identical to the axisymmetric form.
  const s1 = f === 1 ? 0 : Math.sin(Math.PI * f) / (Math.PI * f);
  const s2 = f === 1 ? 0 : Math.sin(2 * Math.PI * f) / (2 * Math.PI * f);
  const cx = s1 * rBar;
  // Tensor about the axis point O = (0, 0, zc).
  const io = mat3.create();
  mat3.set(
    io,
    (m * A * (1 - s2)) / 2 + dz2, 0, -m * s1 * q,
    0, (m * A * (1 + s2)) / 2 + dz2, 0,
    -m * s1 * q, 0, m * A,
  );
  // Shift to the COM: I_com = I_O - m (|c|^2 E - c c^T)  (parallelAxis with -m).
  const com = mat3.create();
  mat3.parallelAxis(com, io, -m, [cx, 0, 0]);
  return { mass: m, centroid: Float64Array.of(cx, 0, zc), inertia: symmetrise(com) };
}

/**
 * Normalise and validate one part's local mass properties (see the header for the accepted
 * forms). Throws MassPropertiesError for invalid mass, centroid or inertia.
 * @returns {{mass:number, centroid:Float64Array, inertia:Float64Array}} frozen object
 */
export function normalizeLocalProperties(props, label) {
  if (!props || typeof props !== 'object') fail('bad_properties', 'mass properties must be an object', label);
  const { mass } = props;
  if (typeof mass !== 'number' || !Number.isFinite(mass) || mass < 0) {
    fail('invalid_mass', `mass must be a finite number >= 0, got ${mass}`, label);
  }
  let centroid;
  let inertia;
  if (props.sector !== undefined) {
    if (props.centroidZ === undefined || props.inertia === undefined || props.centroid !== undefined) {
      fail('bad_sector', 'sector needs the axisymmetric form { mass, centroidZ, inertia }', label);
    }
    if (!Number.isFinite(props.centroidZ)) fail('invalid_centroid', `centroidZ must be finite, got ${props.centroidZ}`, label);
    const s = sectorLocal(props, props.sector, label);
    centroid = s.centroid;
    inertia = s.inertia;
  } else if (props.centroid !== undefined) {
    if (!finiteArray(props.centroid, 3)) fail('invalid_centroid', 'centroid must be 3 finite numbers', label);
    centroid = Float64Array.from(props.centroid);
    if (props.inertiaMatrix !== undefined) {
      if (!finiteArray(props.inertiaMatrix, 9)) fail('non_finite_inertia', 'inertiaMatrix must be 9 finite numbers', label);
      inertia = Float64Array.from(props.inertiaMatrix);
    } else if (props.inertia) {
      const { Ixx, Iyy, Izz } = props.inertia;
      if (!finiteArray([Ixx, Iyy, Izz], 3)) fail('non_finite_inertia', 'inertia needs finite Ixx, Iyy, Izz', label);
      inertia = mat3.diag(mat3.create(), Ixx, Iyy, Izz);
    } else fail('bad_properties', 'missing inertia or inertiaMatrix', label);
  } else if (props.centroidZ !== undefined) {
    if (!Number.isFinite(props.centroidZ)) fail('invalid_centroid', `centroidZ must be finite, got ${props.centroidZ}`, label);
    const { Ixx, Izz } = props.inertia ?? {};
    const Iyy = props.inertia?.Iyy ?? Ixx;
    if (!finiteArray([Ixx, Iyy, Izz], 3)) fail('non_finite_inertia', 'inertia needs finite Ixx and Izz', label);
    centroid = Float64Array.of(0, 0, props.centroidZ);
    inertia = mat3.diag(mat3.create(), Ixx, Iyy, Izz);
  } else {
    fail('bad_properties', 'expected { mass, centroidZ, inertia } or { mass, centroid, inertia | inertiaMatrix }', label);
  }
  const verdict = checkInertia(inertia, mass);
  if (!verdict.ok) fail(verdict.code, verdict.message, label);
  return Object.freeze({ mass, centroid, inertia });
}

/**
 * Local properties of a built structure part (structures.js `buildStructure` result).
 * Adds the `sector` descriptor when the part keeps only a fraction of the ring
 * (params.ringFraction < 1). Pass exact `meanRadius` / `radialZMoment` when known.
 */
export function structureMassProperties(part, sectorExtras = {}) {
  if (!part || !part.properties) throw new TypeError('structureMassProperties: pass a part built by buildStructure()');
  const f = part.params?.ringFraction;
  if (f === undefined || f === 1) return part.properties;
  return { ...part.properties, sector: { fraction: f, ...sectorExtras, ...(part.sectorMoments ?? {}) } };
}

// ---------------------------------------------------------------------------- combination

/** Move properties from a child frame to its parent frame: c' = R c + t, I' = R I R^T. */
export function transformProperties(props, rotation, position) {
  const centroid = mat3.mulVec(new Float64Array(3), rotation, props.centroid);
  for (let i = 0; i < 3; i += 1) centroid[i] += position[i];
  const tmp = mat3.multiply(mat3.create(), rotation, props.inertia);
  const inertia = symmetrise(mat3.multiply(mat3.create(), tmp, mat3.transpose(mat3.create(), rotation)));
  return { mass: props.mass, centroid, inertia };
}

const ZERO_PROPS = () => ({ mass: 0, centroid: new Float64Array(3), inertia: mat3.create() });

/**
 * Combine items that are already expressed in ONE frame (each about its own COM) with the
 * full parallel-axis theorem. Zero-mass items are skipped; no mass -> zero properties.
 */
export function combineProperties(items) {
  let mass = 0;
  for (const item of items) mass += item.mass;
  if (!(mass > 0)) return Object.freeze(ZERO_PROPS());
  const centroid = new Float64Array(3);
  for (const item of items) for (let i = 0; i < 3; i += 1) centroid[i] += item.mass * item.centroid[i];
  for (let i = 0; i < 3; i += 1) centroid[i] /= mass;
  const inertia = mat3.create();
  const shifted = mat3.create();
  const d = new Float64Array(3);
  for (const item of items) {
    for (let i = 0; i < 3; i += 1) d[i] = item.centroid[i] - centroid[i];
    mat3.parallelAxis(shifted, item.inertia, item.mass, d);
    mat3.add(inertia, inertia, shifted);
  }
  return Object.freeze({ mass, centroid, inertia: symmetrise(inertia) });
}

// ---------------------------------------------------------------------------- tree + cache

function localOf(node, stats) {
  const cached = getCachedLocal(node);
  if (cached) return cached;
  const raw = typeof node.massSource === 'function' ? node.massSource() : node.massSource;
  stats.localEvaluations += 1;
  return setCachedLocal(node, normalizeLocalProperties(raw, node.id));
}

/**
 * Aggregate of the subtree rooted at `node`, in the node's own frame (cached on the node).
 * `node` needs: id, massSource, local, aggregate, children (Map), placement.{matrix,position}.
 */
export function aggregateNode(node, stats) {
  const cached = getCachedAggregate(node);
  if (cached) return cached;
  const items = [];
  const own = localOf(node, stats);
  if (own.mass > 0) items.push(own);
  const children = [...node.children.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const child of children) {
    const sub = aggregateNode(child, stats);
    if (sub.mass > 0) items.push(transformProperties(sub, child.placement.matrix, child.placement.position));
  }
  stats.aggregations += 1;
  return setCachedAggregate(node, combineProperties(items));
}

/**
 * Mass properties of a whole assembly, in the root part frame. Cached on `assembly.massCache`
 * ({ result, localEvaluations, aggregations }); assembly.js clears `result` on every mutation.
 *
 * status: 'ok' | 'empty' (no parts) | 'massless' (parts but total mass 0). For the last two
 * mass is 0 and centerOfMass / inertia / inertiaAboutOrigin / principalMoments are null —
 * explicit, never NaN. A physically invalid tensor throws MassPropertiesError.
 */
export function assemblyMassProperties(assembly) {
  const cache = assembly.massCache;
  if (cache.result) return cache.result;
  let result;
  if (!assembly.root) {
    result = { status: 'empty', mass: 0, centerOfMass: null, inertia: null, inertiaAboutOrigin: null, principalMoments: null };
  } else {
    const agg = aggregateNode(assembly.root, cache);
    if (!(agg.mass > 0)) {
      result = { status: 'massless', mass: 0, centerOfMass: null, inertia: null, inertiaAboutOrigin: null, principalMoments: null };
    } else {
      const verdict = checkInertia(agg.inertia, agg.mass);
      if (!verdict.ok) fail(verdict.code, `assembly: ${verdict.message}`);
      const about = mat3.parallelAxis(mat3.create(), agg.inertia, agg.mass, agg.centroid.map((x) => -x));
      result = {
        status: 'ok',
        mass: agg.mass,
        centerOfMass: agg.centroid,
        inertia: agg.inertia,
        inertiaAboutOrigin: symmetrise(about),
        principalMoments: verdict.moments,
      };
    }
  }
  cache.result = publicMassProperties(result);
  return cache.result;
}
