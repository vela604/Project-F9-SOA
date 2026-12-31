/**
 * Aerodynamic surface primitives (S09, Plan §4.6).
 *
 * A surface is DATA a part carries as `capabilities.aeroSurface` (one surface or an array). It knows
 * its own local frame, reference areas, reference length and coefficient tables; vehicle/aero.js finds
 * surfaces by walking the assembly and sums their loads. Nothing here looks at part ids or kinds to
 * decide physics: `kind` is a label (and selects a starter-data factory), `model` selects the maths.
 *
 * CONVENTIONS (binding for aero-surfaces.js and vehicle/aero.js)
 *  Frames   Right-handed. Surface local frame is placed in its part by `frame` = { position, orientation }
 *           (orientation = unit quaternion [w,x,y,z], local -> part, same Hamilton convention as assembly.js).
 *           Local +z is the surface axis (axisymmetric: body axis, forward; planar: chord direction, +z =
 *           leading edge when the vehicle moves along +z). Local +x is the planar surface normal; local +y is
 *           the span / hinge axis. The vehicle body frame is the assembly root frame; assembly +z is forward.
 *  Flow     The air-relative state is the VEHICLE VELOCITY relative to the air, u = v / |v|, expressed in the
 *           surface frame. Wind belongs to the caller (v = v_vehicle - v_wind). Angle `alpha` is the angle
 *           between the surface axis and u, in [0, pi]: 0 = moving nose-first, pi/2 = broadside,
 *           pi = moving tail-first. The full range is valid; there are no small-angle assumptions.
 *  Forces   Per unit dynamic pressure q = 0.5 rho V^2. CA > 0: force along -axis (drag-like when moving
 *           nose-first; negative CA is a force along +axis, e.g. tail-first flight). CN > 0: force opposes
 *           the velocity component perpendicular to the axis (axisymmetric) or along the surface normal
 *           (planar). Force = q * sector * ( -CA*Sa*a_eff + CN*Sn*dirN ).
 *  Planar   alpha_signed = atan2(u . n_eff, u . a_eff); tables are indexed by |alpha_signed| (thin symmetric
 *           surface: CN odd, CA even in the signed angle). Spanwise flow (u . y) is ignored by the
 *           coefficient model (tables are zero-sideslip data), reported as `spanwiseFlow`, and explicitly
 *           marked outside evidence when its magnitude exceeds the absolute tolerance. Deflection delta is a rotation of the
 *           (The in-plane direction (u.n, u.a) is all that is used; if its length is below tolerance, i.e. the flow is
 *           parallel to the hinge axis, alpha is taken as 0 instead of letting round-off pick an angle. The
 *           The load scales with the in-plane speed squared, sn^2 + sa^2 (independence principle).)
 *           surface about local +y through the hinge point (right-hand rule): a_eff = (sin d, 0, cos d),
 *           n_eff = (cos d, 0, -sin d).
 *  CP       XCP is a fraction of referenceLength measured along the surface axis from local z = 0 (the aft end /
 *           chord origin) in the UNDEFLECTED surface. For a planar surface the deflection rotates the surface about
 *           the hinge point (z = hingeChordFraction * referenceLength), so the load acts at
 *           hinge + (XCP * referenceLength - hingeZ) * a_eff: XCP equal to hingeChordFraction puts the CP on the hinge.
 *           The whole surface load acts at that single point. No separate pitching-moment coefficient exists:
 *           moments come from force x CP.
 *  Areas    CA is referenced to referenceAreas.axial and CN to referenceAreas.normal. Each table declares
 *           which one; a table with the wrong reference is rejected. Coefficients with different reference
 *           areas are never added: loads are added as forces.
 *  Domain   Every table has a Mach range, alpha range (and optional deflection range) of EVIDENCE. Lookups
 *           outside it clamp (default) and are FLAGGED; policy 'refuse' throws instead. Between two regime
 *           sets (Mach gap) the default 'bridge' blends the two edge values linearly in Mach and flags the
 *           result as unvalidated; policy 'refuse' throws. No extrapolation is ever performed.
 *           `inDomain` is about clamping only (a bridged value is still `inDomain`, so domainPolicy 'refuse' does
 *           not by itself refuse a bridge: gapPolicy does). `withinEvidence` also requires no unsupported surface condition is the
 *           flag that says "every coefficient came from tabulated evidence". Mach values within the table
 *           tolerance of an evidence edge (outer edges and edges that face a gap) are snapped to that edge so
 *           that Mach = speed / speedOfSound round-off does not flip a lookup into 'below'/'above'/'gap'.
 */
import { DEFAULTS } from '../config/constants.js';
import { createTable2D, interp2D, findInterval } from '../math/interp.js';
import {
  plateSets,
  baseDiscSets,
  latticeGridFinSets,
  newtonianAxisymmetricSet,
  continuumAxisymmetricSet,
  cylinderProfile,
  frustumProfile,
  tangentOgiveProfile,
  joinProfiles,
} from './aero-data.js';

const DEG = Math.PI / 180;
const TOL_ABS = DEFAULTS.tolerance.absolute;
const TOL_UNIT = Math.sqrt(DEFAULTS.tolerance.relative);
const ALPHA_MAX_DEG = Math.PI / DEG;

export const AERO_SURFACE_BRAND = 'aero-surface/v1';
const TABLE_BRAND = 'aero-coefficient-table/v1';

export const SURFACE_KINDS = Object.freeze(['cylinder', 'nose', 'flare', 'grid-fin', 'flap', 'leg', 'fairing-half', 'generic-plate', 'base-disc']);
export const SURFACE_MODELS = Object.freeze(['axisymmetric', 'planar']);
export const EVIDENCE_CLASSES = Object.freeze(['direct', 'correlation', 'theory', 'estimate', 'generic-analogue']);
export const CONFIDENCE_LEVELS = Object.freeze(['low', 'medium', 'high']);
export const COEFFICIENT_QUANTITIES = Object.freeze(['CA', 'CN', 'XCP']);
export const GAP_POLICIES = Object.freeze(['bridge', 'refuse']);
export const DOMAIN_POLICIES = Object.freeze(['clamp', 'refuse']);

export class AeroError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AeroError';
    this.code = code;
  }
}
const fail = (code, message) => {
  throw new AeroError(code, message);
};

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const isVec = (v, n) => (Array.isArray(v) || ArrayBuffer.isView(v)) && v.length === n && Array.from(v).every(isNum);
const isList = (v) => Array.isArray(v) || ArrayBuffer.isView(v);

function validId(id, what) {
  if (typeof id !== 'string' || id.length === 0 || id.trim() !== id || id.includes('/')) {
    fail('bad_id', `${what}: must be a non-empty string without surrounding whitespace or "/", got ${String(id)}`);
  }
  return id;
}

function frozenClone(value, path) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail('bad_provenance', `${path}: numbers must be finite`);
    return value;
  }
  if (Array.isArray(value)) return Object.freeze(value.map((v, i) => frozenClone(v, `${path}[${i}]`)));
  if (isObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = frozenClone(v, `${path}.${k}`);
    return Object.freeze(out);
  }
  return fail('bad_provenance', `${path}: only JSON-like data is allowed`);
}

function checkProvenance(p, id) {
  const at = `table "${id}" provenance`;
  if (!isObject(p)) fail('bad_provenance', `${at}: required`);
  if (!EVIDENCE_CLASSES.includes(p.evidence)) fail('bad_provenance', `${at}.evidence must be one of ${EVIDENCE_CLASSES.join(', ')}`);
  if (!CONFIDENCE_LEVELS.includes(p.confidence)) fail('bad_provenance', `${at}.confidence must be one of ${CONFIDENCE_LEVELS.join(', ')}`);
  if (typeof p.sourceNote !== 'string' || p.sourceNote.trim() === '') fail('bad_provenance', `${at}.sourceNote must describe the source`);
  if (p.sourceUrl !== null && p.sourceUrl !== undefined && (typeof p.sourceUrl !== 'string' || p.sourceUrl === '')) {
    fail('bad_provenance', `${at}.sourceUrl must be a non-empty string or null`);
  }
  if (!isObject(p.conditions) || typeof p.conditions.note !== 'string' || p.conditions.note.trim() === '') {
    fail('bad_provenance', `${at}.conditions.note is required (test/validity conditions)`);
  }
  const mr = p.conditions.machRange;
  if (mr !== null && mr !== undefined && !(isVec(mr, 2) && mr[0] <= mr[1])) fail('bad_provenance', `${at}.conditions.machRange must be null or [lo, hi]`);
  const rr = p.conditions.reynoldsRange;
  if (rr !== null && rr !== undefined && !(isVec(rr, 2) && rr[0] > 0 && rr[0] <= rr[1])) fail('bad_provenance', `${at}.conditions.reynoldsRange must be null or [lo, hi] > 0`);
  if (!isObject(p.uncertainty) || typeof p.uncertainty.note !== 'string' || p.uncertainty.note.trim() === '') {
    fail('bad_provenance', `${at}.uncertainty.note is required`);
  }
}

// ------------------------------------------------------------------------- coefficient tables

/**
 * Validated coefficient table over (Mach, alpha[, deflection]).
 * spec: { id, quantity: 'CA'|'CN'|'XCP', referenceArea: 'axial'|'normal'|null, machAxis, alphaAxisDeg,
 *         deflectionAxisDeg?, values, provenance }
 * values[i][j] at (machAxis[i], alphaAxisDeg[j]); with a deflection axis values[k][i][j].
 * Axes must be finite and strictly increasing; alpha in [0, 180] deg; Mach >= 0; every value finite.
 * provenance: { sourceUrl|null, sourceNote, evidence, confidence, conditions: {machRange?, reynoldsRange?, note},
 *               uncertainty: {note, relative?}, ...extra JSON-like fields }.
 */
export function createCoefficientTable(spec) {
  if (!isObject(spec)) fail('bad_table', 'table spec must be an object');
  const id = typeof spec.id === 'string' && spec.id.length > 0 ? spec.id : fail('bad_table', 'table id must be a non-empty string');
  if (!COEFFICIENT_QUANTITIES.includes(spec.quantity)) fail('bad_table', `table "${id}": quantity must be one of ${COEFFICIENT_QUANTITIES.join(', ')}`);
  const wantRef = { CA: 'axial', CN: 'normal', XCP: null }[spec.quantity];
  if ((spec.referenceArea ?? null) !== wantRef) fail('bad_table', `table "${id}": ${spec.quantity} must declare referenceArea ${String(wantRef)}, got ${String(spec.referenceArea)}`);
  checkProvenance(spec.provenance, id);
  if (!isList(spec.machAxis) || !isList(spec.alphaAxisDeg)) fail('bad_table', `table "${id}": machAxis and alphaAxisDeg must be arrays`);
  if (Array.from(spec.machAxis).some((m) => !isNum(m) || m < 0)) fail('bad_table', `table "${id}": Mach breakpoints must be finite and >= 0`);
  if (Array.from(spec.alphaAxisDeg).some((a) => !isNum(a) || a < 0 || a > ALPHA_MAX_DEG + TOL_ABS)) fail('bad_table', `table "${id}": alpha breakpoints must be finite and within [0, 180] deg`);
  const hasDefl = spec.deflectionAxisDeg !== undefined && spec.deflectionAxisDeg !== null;
  let slices;
  let deflXs = null;
  try {
    if (hasDefl) {
      if (!isList(spec.deflectionAxisDeg) || spec.deflectionAxisDeg.length < 1) throw new RangeError('deflectionAxisDeg must be a non-empty array');
      deflXs = Float64Array.from(spec.deflectionAxisDeg);
      for (let i = 0; i < deflXs.length; i += 1) {
        if (!Number.isFinite(deflXs[i]) || (i > 0 && !(deflXs[i] > deflXs[i - 1]))) throw new RangeError('deflection breakpoints must be finite and strictly increasing');
      }
      if (!Array.isArray(spec.values) || spec.values.length !== deflXs.length) throw new RangeError('values must have one [mach][alpha] slice per deflection breakpoint');
      slices = spec.values.map((v) => createTable2D(spec.machAxis, spec.alphaAxisDeg, v));
    } else {
      if (!Array.isArray(spec.values)) throw new RangeError('values must be an array of rows');
      slices = [createTable2D(spec.machAxis, spec.alphaAxisDeg, spec.values)];
    }
  } catch (e) {
    if (e instanceof AeroError) throw e;
    return fail('bad_table', `table "${id}": ${e.message}`);
  }
  const machAxis = slices[0].xs;
  const alphaAxis = slices[0].ys;
  const maxAbsAtAlpha = (deg) => {
    const j = Array.from(alphaAxis).findIndex((a) => Math.abs(a - deg) <= TOL_ABS);
    if (j < 0) return null;
    let m = 0;
    for (const s of slices) for (let i = 0; i < s.nx; i += 1) m = Math.max(m, Math.abs(s.z[i * s.ny + j]));
    return m;
  };
  return Object.freeze({
    brand: TABLE_BRAND,
    id,
    quantity: spec.quantity,
    referenceArea: wantRef,
    machRange: Object.freeze([machAxis[0], machAxis[machAxis.length - 1]]),
    alphaRangeDeg: Object.freeze([alphaAxis[0], alphaAxis[alphaAxis.length - 1]]),
    deflectionRangeDeg: deflXs ? Object.freeze([deflXs[0], deflXs[deflXs.length - 1]]) : null,
    provenance: frozenClone(spec.provenance, `table "${id}".provenance`),
    maxAbsAtAlphaDeg: maxAbsAtAlpha,
    slices,
    deflXs,
  });
}

const axisStatus = (x, lo, hi) => {
  const tol = TOL_ABS * Math.max(1, Math.abs(lo), Math.abs(hi));
  if (x < lo - tol) return 'below';
  if (x > hi + tol) return 'above';
  return 'in';
};

/**
 * Table value at (mach, alpha [rad], deflection [rad]); the value is clamped to the table edge outside
 * the evidence domain and each axis reports 'in' | 'below' | 'above'.
 * @returns {{value:number, mach:string, alpha:string, deflection:string}} deflection is 'n/a' without an axis.
 */
export function evaluateCoefficientTable(table, mach, alpha, deflection = 0) {
  if (!table || table.brand !== TABLE_BRAND) fail('bad_table', 'not a coefficient table created by createCoefficientTable()');
  if (!isNum(mach) || mach < 0) fail('bad_input', `mach must be finite and >= 0, got ${mach}`);
  if (!isNum(alpha)) fail('bad_input', `alpha must be a finite angle [rad], got ${alpha}`);
  if (!isNum(deflection)) fail('bad_input', `deflection must be a finite angle [rad], got ${deflection}`);
  const aDeg = alpha / DEG;
  const out = {
    value: 0,
    mach: axisStatus(mach, table.machRange[0], table.machRange[1]),
    alpha: axisStatus(aDeg, table.alphaRangeDeg[0], table.alphaRangeDeg[1]),
    deflection: 'n/a',
  };
  if (!table.deflXs) {
    out.value = interp2D(table.slices[0], mach, aDeg);
    return out;
  }
  const dDeg = deflection / DEG;
  const xs = table.deflXs;
  out.deflection = axisStatus(dDeg, xs[0], xs[xs.length - 1]);
  if (xs.length === 1 || dDeg <= xs[0]) out.value = interp2D(table.slices[0], mach, aDeg);
  else if (dDeg >= xs[xs.length - 1]) out.value = interp2D(table.slices[xs.length - 1], mach, aDeg);
  else {
    const k = findInterval(xs, dDeg);
    const t = (dDeg - xs[k]) / (xs[k + 1] - xs[k]);
    const a = interp2D(table.slices[k], mach, aDeg);
    const b = interp2D(table.slices[k + 1], mach, aDeg);
    out.value = a + (b - a) * t;
  }
  return out;
}

// --------------------------------------------------------------------------------- surfaces

function asTable(x, what) {
  if (x && x.brand === TABLE_BRAND) return x;
  if (!isObject(x)) fail('bad_surface', `${what}: expected a coefficient table or a table spec`);
  return createCoefficientTable(x);
}

function buildSet(raw, index) {
  if (!isObject(raw)) fail('bad_surface', `coefficient set ${index} must be an object`);
  const id = validId(raw.id, `coefficient set ${index} id`);
  const CA = asTable(raw.CA, `set "${id}".CA`);
  const CN = asTable(raw.CN, `set "${id}".CN`);
  const XCP = asTable(raw.XCP, `set "${id}".XCP`);
  if (CA.quantity !== 'CA' || CN.quantity !== 'CN' || XCP.quantity !== 'XCP') fail('bad_surface', `set "${id}": needs tables CA, CN and XCP in those slots`);
  const [lo, hi] = CA.machRange;
  for (const t of [CN, XCP]) {
    if (Math.abs(t.machRange[0] - lo) > TOL_ABS || Math.abs(t.machRange[1] - hi) > TOL_ABS) {
      fail('bad_surface', `set "${id}": CA, CN and XCP must cover the same Mach range (${t.id} differs)`);
    }
  }
  return Object.freeze({ id, machRange: Object.freeze([lo, hi]), CA, CN, XCP });
}

function unitQuat(q, label) {
  if (!(isVec(q, 4))) fail('bad_frame', `${label}: orientation must be [w, x, y, z] with finite numbers`);
  const n = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!(Math.abs(n - 1) <= TOL_UNIT)) fail('bad_frame', `${label}: orientation must be a unit quaternion, |q| = ${n}`);
  return Float64Array.of(q[0] / n, q[1] / n, q[2] / n, q[3] / n);
}

/**
 * Create a validated, frozen aerodynamic surface.
 * spec: { id, kind, model: 'axisymmetric'|'planar', frame?: {position, orientation},
 *         referenceAreas: {axial, normal} [m^2], referenceLength [m], sectorFraction?: (0,1],
 *         hingeChordFraction?: [0,1] (planar), sets: [{id, CA, CN, XCP}], heating?, notes? }
 * heating (optional): { kind: 'stagnation-point', effectiveNoseRadius [m], basis: string } - the ONLY way a surface
 * opts in to stagnation-point heating (see thermal.js); surfaces without it are not heated by that correlation.
 * Coefficient sets are sorted by Mach; sets must not overlap (touching is allowed); a gap is allowed and exposed.
 * Axisymmetric surfaces additionally need CN = 0 wherever the table has alpha = 0 or 180 deg (the normal-force
 * direction is undefined on the axis).
 */
export function createAeroSurface(spec) {
  if (!isObject(spec)) fail('bad_surface', 'surface spec must be an object');
  const id = validId(spec.id, 'surface.id');
  if (!SURFACE_KINDS.includes(spec.kind)) fail('bad_surface', `surface "${id}": kind must be one of ${SURFACE_KINDS.join(', ')}`);
  if (!SURFACE_MODELS.includes(spec.model)) fail('bad_surface', `surface "${id}": model must be one of ${SURFACE_MODELS.join(', ')}`);
  const frameSpec = spec.frame ?? {};
  if (!isObject(frameSpec)) fail('bad_frame', `surface "${id}": frame must be an object`);
  const position = frameSpec.position ?? [0, 0, 0];
  if (!isVec(position, 3)) fail('bad_frame', `surface "${id}": frame.position must be 3 finite numbers`);
  const orientation = unitQuat(frameSpec.orientation ?? [1, 0, 0, 0], `surface "${id}" frame`);
  const ra = spec.referenceAreas;
  if (!isObject(ra) || !isNum(ra.axial) || !(ra.axial > 0) || !isNum(ra.normal) || !(ra.normal > 0)) {
    fail('bad_surface', `surface "${id}": referenceAreas.axial and .normal must be finite numbers > 0 [m^2]`);
  }
  if (!isNum(spec.referenceLength) || !(spec.referenceLength > 0)) fail('bad_surface', `surface "${id}": referenceLength must be a finite number > 0 [m]`);
  const sector = spec.sectorFraction ?? 1;
  if (!isNum(sector) || !(sector > 0) || sector > 1) fail('bad_surface', `surface "${id}": sectorFraction must be in (0, 1]`);
  const hinge = spec.hingeChordFraction ?? 0;
  if (!isNum(hinge) || hinge < 0 || hinge > 1) fail('bad_surface', `surface "${id}": hingeChordFraction must be in [0, 1]`);
  if (spec.model === 'axisymmetric' && hinge !== 0) fail('bad_surface', `surface "${id}": hingeChordFraction applies to planar surfaces only`);
  if (!Array.isArray(spec.sets) || spec.sets.length === 0) fail('bad_surface', `surface "${id}": needs at least one coefficient set`);
  const sets = spec.sets.map(buildSet).sort((a, b) => a.machRange[0] - b.machRange[0]);
  const seen = new Set();
  for (let i = 0; i < sets.length; i += 1) {
    if (seen.has(sets[i].id)) fail('bad_surface', `surface "${id}": duplicate coefficient set id "${sets[i].id}"`);
    seen.add(sets[i].id);
    if (i > 0 && sets[i].machRange[0] < sets[i - 1].machRange[1]) {
      fail('bad_surface', `surface "${id}": coefficient sets "${sets[i - 1].id}" and "${sets[i].id}" overlap in Mach`);
    }
    if (spec.model === 'axisymmetric') {
      for (const deg of [0, ALPHA_MAX_DEG]) {
        const m = sets[i].CN.maxAbsAtAlphaDeg(deg);
        if (m !== null && m > TOL_ABS) fail('bad_surface', `surface "${id}": axisymmetric CN must be 0 at alpha = ${deg} deg (set "${sets[i].id}" has ${m})`);
      }
    }
  }
  let heating = null;
  if (spec.heating !== undefined && spec.heating !== null) {
    const h = spec.heating;
    if (!isObject(h) || h.kind !== 'stagnation-point' || !isNum(h.effectiveNoseRadius) || !(h.effectiveNoseRadius > 0)
      || typeof h.basis !== 'string' || h.basis.trim() === '') {
      fail('bad_surface', `surface "${id}": heating must be { kind: 'stagnation-point', effectiveNoseRadius > 0, basis: string }`);
    }
    heating = Object.freeze({ kind: h.kind, effectiveNoseRadius: h.effectiveNoseRadius, basis: h.basis });
  }
  return Object.freeze({
    brand: AERO_SURFACE_BRAND,
    id,
    kind: spec.kind,
    model: spec.model,
    frame: Object.freeze({ position: Float64Array.from(position), orientation }),
    referenceAreas: Object.freeze({ axial: ra.axial, normal: ra.normal }),
    referenceLength: spec.referenceLength,
    sectorFraction: sector,
    hingeChordFraction: hinge,
    sets: Object.freeze(sets),
    heating,
    notes: typeof spec.notes === 'string' ? spec.notes : '',
  });
}

export function isAeroSurface(x) {
  return x !== null && typeof x === 'object' && x.brand === AERO_SURFACE_BRAND;
}

// ------------------------------------------------------------------------------- evaluation

function evalSet(set, mach, alpha, deflection, flags) {
  const ca = evaluateCoefficientTable(set.CA, mach, alpha, deflection);
  const cn = evaluateCoefficientTable(set.CN, mach, alpha, deflection);
  const xc = evaluateCoefficientTable(set.XCP, mach, alpha, deflection);
  for (const r of [ca, cn, xc]) {
    if (r.alpha !== 'in') flags.add(`alpha:${r.alpha}-domain`);
    if (r.deflection !== 'n/a' && r.deflection !== 'in') flags.add(`deflection:${r.deflection}-domain`);
  }
  return { CA: ca.value, CN: cn.value, XCP: xc.value };
}

/**
 * Snap `mach` onto an evidence edge it only misses by round-off. Only the OUTER edges and edges that face a gap
 * are snapped: an edge shared by two touching sets is left exact, because the jump across it is real evidence.
 */
function snapMachToEdge(sets, mach) {
  const edges = [sets[0].machRange[0], sets[sets.length - 1].machRange[1]];
  for (let k = 0; k + 1 < sets.length; k += 1) {
    if (sets[k + 1].machRange[0] - sets[k].machRange[1] > TOL_ABS) edges.push(sets[k].machRange[1], sets[k + 1].machRange[0]);
  }
  for (const e of edges) if (Math.abs(mach - e) <= TOL_ABS * Math.max(1, Math.abs(e))) return e;
  return mach;
}

function evaluateSets(surface, machRaw, alpha, deflection, gapPolicy) {
  const { sets } = surface;
  const mach = snapMachToEdge(sets, machRaw);
  const flags = new Set();
  const first = sets[0];
  const last = sets[sets.length - 1];
  let values;
  let setId;
  let primary;
  if (mach < first.machRange[0]) {
    flags.add('mach:below-domain');
    primary = first;
  } else if (mach > last.machRange[1]) {
    flags.add('mach:above-domain');
    primary = last;
  } else {
    primary = sets.find((s) => mach >= s.machRange[0] && mach <= s.machRange[1]);
  }
  if (primary) {
    values = evalSet(primary, mach, alpha, deflection, flags);
    setId = primary.id;
  } else {
    const i = sets.findIndex((s, k) => k < sets.length - 1 && mach > s.machRange[1] && mach < sets[k + 1].machRange[0]);
    const lo = sets[i];
    const hi = sets[i + 1];
    if (gapPolicy === 'refuse') {
      fail('mach_gap', `surface "${surface.id}": Mach ${machRaw} lies in the evidence gap (${lo.machRange[1]}, ${hi.machRange[0]}) between sets "${lo.id}" and "${hi.id}"`);
    }
    flags.add('mach:bridged-gap');
    const a = evalSet(lo, lo.machRange[1], alpha, deflection, flags);
    const b = evalSet(hi, hi.machRange[0], alpha, deflection, flags);
    const t = (mach - lo.machRange[1]) / (hi.machRange[0] - lo.machRange[1]);
    values = { CA: a.CA + (b.CA - a.CA) * t, CN: a.CN + (b.CN - a.CN) * t, XCP: a.XCP + (b.XCP - a.XCP) * t };
    setId = `${lo.id}~${hi.id}`;
    primary = t < 0.5 ? lo : hi;
  }
  return { ...values, setId, flags, provenance: primary.CN.provenance, reynoldsRange: primary.CN.provenance.conditions.reynoldsRange ?? null };
}

/**
 * Load of one surface in ITS OWN LOCAL FRAME, per unit dynamic pressure.
 * @param {object} surface from createAeroSurface()
 * @param {{flowDirLocal:ArrayLike<number>, mach:number, deflection?:number, gapPolicy?:string, domainPolicy?:string}} input
 *        flowDirLocal: unit vector, direction of the VEHICLE VELOCITY relative to the air, in the surface frame.
 *        deflection [rad]: planar surfaces only (see header); must be 0 for axisymmetric surfaces.
 * @returns {{alpha:number, alphaSigned:number, mach:number, CA:number, CN:number, XCP:number, normalSign:number,
 *   forcePerQ:Float64Array, cp:Float64Array, spanwiseFlow:number, setId:string, flags:string[], inDomain:boolean,
 *   bridged:boolean, withinEvidence:boolean, provenance:object, reynoldsRange:(number[]|null)}}
 *   forcePerQ [m^2] times dynamic pressure [Pa] is the force [N] in the surface frame; cp is the point of
 *   application [m] in the surface frame.
 */
export function surfaceLoad(surface, input) {
  if (!isAeroSurface(surface)) fail('bad_surface', 'surfaceLoad: not an aero surface created by createAeroSurface()');
  if (!isObject(input)) fail('bad_input', 'surfaceLoad: input must be an object');
  const { flowDirLocal: u, mach, deflection = 0, gapPolicy = 'bridge', domainPolicy = 'clamp' } = input;
  if (!isVec(u, 3)) fail('bad_input', 'flowDirLocal must be 3 finite numbers');
  const un = Math.hypot(u[0], u[1], u[2]);
  if (!(Math.abs(un - 1) <= TOL_UNIT)) fail('bad_input', `flowDirLocal must be a unit vector, |u| = ${un}`);
  if (!isNum(mach) || mach < 0) fail('bad_input', `mach must be finite and >= 0, got ${mach}`);
  if (!isNum(deflection)) fail('bad_input', `deflection must be a finite angle [rad], got ${deflection}`);
  if (!GAP_POLICIES.includes(gapPolicy)) fail('bad_input', `gapPolicy must be one of ${GAP_POLICIES.join(', ')}`);
  if (!DOMAIN_POLICIES.includes(domainPolicy)) fail('bad_input', `domainPolicy must be one of ${DOMAIN_POLICIES.join(', ')}`);
  const ux = u[0] / un;
  const uy = u[1] / un;
  const uz = u[2] / un;

  const L = surface.referenceLength;
  let axis;
  let nDir = null; // direction of the force for positive (folded) CN
  let alphaSigned;
  let normalSign = 1;
  let spanwiseFlow = 0;
  let inPlaneQ = 1; // fraction of q carried by the in-plane flow (planar surfaces)
  let hingeZ = 0;
  if (surface.model === 'axisymmetric') {
    if (deflection !== 0) fail('deflection_unsupported', `surface "${surface.id}" is axisymmetric: deflection must be 0`);
    axis = [0, 0, 1];
    const sinA = Math.hypot(ux, uy);
    alphaSigned = Math.atan2(sinA, uz);
    if (sinA > TOL_ABS) nDir = [-ux / sinA, -uy / sinA, 0];
  } else {
    const s = Math.sin(deflection);
    const c = Math.cos(deflection);
    axis = [s, 0, c];
    const n = [c, 0, -s];
    const sn = ux * n[0] + uz * n[2];
    const sa = ux * axis[0] + uz * axis[2];
    // Flow (almost) parallel to the hinge axis: the in-plane direction is then round-off noise, and atan2 of noise
    // would turn a grazing flow into a full broadside load. Below tolerance the angle is taken as 0, deterministically.
    const inPlane = Math.hypot(sn, sa) > TOL_ABS;
    alphaSigned = inPlane ? Math.atan2(sn, sa) : 0;
    normalSign = inPlane && sn < 0 ? -1 : 1;
    inPlaneQ = Math.min(1, sn * sn + sa * sa);
    nDir = [-normalSign * n[0], 0, -normalSign * n[2]];
    spanwiseFlow = uy;
    hingeZ = surface.hingeChordFraction * L;
  }
  const alpha = Math.abs(alphaSigned);
  const hit = evaluateSets(surface, mach, alpha, deflection, gapPolicy);
  const flags = [...hit.flags].sort();
  const bridged = flags.includes('mach:bridged-gap');
  const inDomain = !flags.some((f) => f !== 'mach:bridged-gap');
  const evidenceIssues = [];
  if (surface.model === 'planar' && Math.abs(spanwiseFlow) > TOL_ABS) {
    evidenceIssues.push('spanwise-flow-outside-evidence');
  }
  for (const issue of evidenceIssues) flags.push(`condition:${issue}`);
  flags.sort();
  const conditionsWithinEvidence = evidenceIssues.length === 0;
  const withinEvidence = inDomain && !bridged && conditionsWithinEvidence;
  if (domainPolicy === 'refuse' && !inDomain) {
    fail('out_of_domain', `surface "${surface.id}": outside the evidence domain (${flags.join(', ')}) and domainPolicy is 'refuse'`);
  }
  const k = surface.sectorFraction * inPlaneQ;
  const axialMag = hit.CA * surface.referenceAreas.axial * k;
  const normalMag = hit.CN * surface.referenceAreas.normal * k;
  const force = new Float64Array(3);
  for (let i = 0; i < 3; i += 1) force[i] = -axialMag * axis[i] + (nDir ? normalMag * nDir[i] : 0);
  const cp = new Float64Array(3);
  if (surface.model === 'axisymmetric') cp[2] = hit.XCP * L;
  else {
    const reach = hit.XCP * L - hingeZ;
    cp[0] = reach * axis[0];
    cp[2] = hingeZ + reach * axis[2];
  }
  return {
    alpha,
    alphaSigned,
    mach,
    CA: hit.CA,
    CN: hit.CN,
    XCP: hit.XCP,
    normalSign,
    forcePerQ: force,
    cp,
    spanwiseFlow,
    setId: hit.setId,
    flags,
    inDomain,
    bridged,
    conditionsWithinEvidence,
    evidenceIssues: Object.freeze(evidenceIssues),
    withinEvidence,
    provenance: hit.provenance,
    reynoldsRange: hit.reynoldsRange,
  };
}

/**
 * Report how a surface's Mach regimes join. For each adjacent pair of coefficient sets: 'touching' (shared
 * Mach edge: the largest CA/CN/XCP jump over the angles tested, so a real discontinuity is visible) or 'gap'
 * (no evidence between machFrom and machTo; the default policy bridges it linearly and flags it).
 * Interpolation continuity inside a table is guaranteed by the bilinear lookup and says nothing about physics.
 */
export function machContinuityReport(surface, { alphaDeg = [0, 15, 45, 90, 135, 180] } = {}) {
  if (!isAeroSurface(surface)) fail('bad_surface', 'machContinuityReport: not an aero surface');
  const out = [];
  for (let i = 0; i + 1 < surface.sets.length; i += 1) {
    const a = surface.sets[i];
    const b = surface.sets[i + 1];
    const from = a.machRange[1];
    const to = b.machRange[0];
    if (to - from > TOL_ABS) {
      out.push({ between: [a.id, b.id], kind: 'gap', machFrom: from, machTo: to });
      continue;
    }
    const jump = { CA: 0, CN: 0, XCP: 0 };
    for (const deg of alphaDeg) {
      for (const q of ['CA', 'CN', 'XCP']) {
        const va = evaluateCoefficientTable(a[q], from, deg * DEG).value;
        const vb = evaluateCoefficientTable(b[q], to, deg * DEG).value;
        jump[q] = Math.max(jump[q], Math.abs(va - vb));
      }
    }
    out.push({ between: [a.id, b.id], kind: 'touching', machFrom: from, machTo: to, maxJump: jump });
  }
  return out;
}

// -------------------------------------------------------------------------- starter factories
// Convenience constructors for the primitive list. They generate starter data (see aero-data.js for what
// that data is and is not) from geometry. Data for another purpose: pass your own `sets` to createAeroSurface.

function axisymmetricSurface(kind, common, profile, extra = {}) {
  const { set, referenceAreas, referenceLength } = newtonianAxisymmetricSet(profile, { note: extra.setNote ?? '' });
  return createAeroSurface({
    id: common.id,
    kind,
    model: 'axisymmetric',
    frame: common.frame,
    referenceAreas,
    referenceLength,
    sectorFraction: extra.sectorFraction,
    sets: [continuumAxisymmetricSet(profile), set],
    heating: extra.heating,
    notes: extra.notes ?? '',
  });
}

/** Cylindrical body wall (side wall only; end faces belong to nose/base surfaces). Local z = 0 at the aft end. */
export function cylinderSurface({ id, radius, length, frame }) {
  return axisymmetricSurface('cylinder', { id, frame }, cylinderProfile(radius, length), {
    notes: 'Side wall only. Continuum correlation Mach 0-5, modified Newtonian Mach 5-25.',
  });
}

/**
 * Nose. shape: 'tangent-ogive' (default) or 'cone'. Local z = 0 at the base, tip at z = length.
 * `tipRadius` [m] is the physical bluntness radius of the tip: it is used ONLY as the effective nose radius for
 * stagnation-point heating (the aerodynamic shape stays sharp). Without it the surface is not heated by that
 * correlation (a sharp tip has no defined nose radius).
 */
export function noseSurface({ id, radius, length, shape = 'tangent-ogive', tipRadius, frame }) {
  if (shape !== 'tangent-ogive' && shape !== 'cone') fail('bad_surface', `noseSurface "${id}": shape must be 'tangent-ogive' or 'cone'`);
  const profile = shape === 'cone' ? frustumProfile(radius, 0, length) : tangentOgiveProfile(radius, length);
  const heating = tipRadius === undefined ? undefined : { kind: 'stagnation-point', effectiveNoseRadius: tipRadius, basis: 'caller-supplied physical tip radius' };
  return axisymmetricSurface('nose', { id, frame }, profile, { heating, notes: `${shape} nose. Continuum correlation Mach 0-5, Newtonian above.` });
}

/** Flare/skirt widening aft: aftRadius > forwardRadius gives a forward-facing conical frustum. Local z = 0 at the aft end. */
export function flareSurface({ id, aftRadius, forwardRadius, length, frame }) {
  return axisymmetricSurface('flare', { id, frame }, frustumProfile(aftRadius, forwardRadius, length), {
    notes: 'Outer wall only (interior faces not modelled). Continuum correlation Mach 0-5, Newtonian above.',
  });
}

/**
 * One fairing half: ogive-cylinder shell with `sectorFraction` (default 0.5) of the full axisymmetric load.
 * LIMITATION: the load is applied on the body axis; the lateral offset of a half-shell's own centre of
 * pressure and any side force from the asymmetric half are NOT modelled (only the pair sums correctly).
 */
export function fairingHalfSurface({ id, radius, cylinderLength, ogiveLength, sectorFraction = 0.5, frame }) {
  const profile = joinProfiles(cylinderProfile(radius, cylinderLength), tangentOgiveProfile(radius, ogiveLength, cylinderLength));
  return axisymmetricSurface('fairing-half', { id, frame }, profile, {
    sectorFraction,
    notes: 'Half shell modelled as a sector fraction of the full axisymmetric body on the axis (see fairingHalfSurface docs).',
  });
}

function planarSurface(kind, { id, area, chord, frame, hingeChordFraction }, generic, notes) {
  if (!isNum(area) || !(area > 0)) fail('bad_surface', `${kind} "${id}": area must be a finite number > 0 [m^2]`);
  if (!isNum(chord) || !(chord > 0)) fail('bad_surface', `${kind} "${id}": chord must be a finite number > 0 [m]`);
  return createAeroSurface({
    id,
    kind,
    model: 'planar',
    frame,
    referenceAreas: { axial: area, normal: area },
    referenceLength: chord,
    hingeChordFraction,
    sets: plateSets({ generic }),
    notes,
  });
}

/** Flat plate of planform `area` and `chord` (local +z along the chord, +x normal). Starter data: see aero-data.js. */
export function plateSurface({ id, area, chord, frame, hingeChordFraction }) {
  return planarSurface('generic-plate', { id, area, chord, frame, hingeChordFraction }, false, 'Thin flat plate; CA = 0 (skin friction not established).');
}

/** Control flap: plate analogue hinged at `hingeChordFraction` of the chord from the aft edge (default aft edge). */
export function flapSurface({ id, span, chord, frame, hingeChordFraction }) {
  if (!isNum(span) || !(span > 0)) fail('bad_surface', `flap "${id}": span must be a finite number > 0 [m]`);
  if (!isNum(chord) || !(chord > 0)) fail('bad_surface', `flap "${id}": chord must be a finite number > 0 [m]`);
  return planarSurface('flap', { id, area: span * chord, chord, frame, hingeChordFraction }, true, 'Flat-plate analogue for a flap; hinge geometry through hingeChordFraction.');
}

/** Landing leg (strut) as a flat-plate analogue of area length * width. Leg deployment is an assembly placement, not a deflection. */
export function legSurface({ id, length, width, frame }) {
  if (!isNum(length) || !(length > 0)) fail('bad_surface', `leg "${id}": length must be a finite number > 0 [m]`);
  if (!isNum(width) || !(width > 0)) fail('bad_surface', `leg "${id}": width must be a finite number > 0 [m]`);
  return planarSurface('leg', { id, area: length * width, chord: length, frame }, true, 'Flat-plate analogue for a leg strut; cross-section shape, truss structure and wake interference are not modelled.');
}

/**
 * Grid fin as a flat-plate analogue of effective area frontalArea * solidity. NOT grid-fin data: lattice
 * interference, choking, and transonic behaviour are not modelled and no public grid-fin coefficient set is
 * established. `solidity` in (0, 1] is the caller's assumption (opaque-area fraction of the fin frame).
 */
export function gridFinSurface({ id, frontalArea, solidity, chord, frame, hingeChordFraction, mode = 'flat-plate' }) {
  if (!isNum(frontalArea) || !(frontalArea > 0)) fail('bad_surface', `grid fin "${id}": frontalArea must be a finite number > 0 [m^2]`);
  if (mode !== 'flat-plate' && mode !== 'lattice') fail('bad_surface', `grid fin "${id}": mode must be 'flat-plate' or 'lattice'`);
  if (mode === 'lattice') {
    if (solidity !== undefined && (!isNum(solidity) || !(solidity > 0) || solidity > 1)) fail('bad_surface', `grid fin "${id}": solidity must be in (0, 1]`);
    if (!isNum(chord) || !(chord > 0)) fail('bad_surface', `grid-fin "${id}": chord must be a finite number > 0 [m]`);
    return createAeroSurface({
      id,
      kind: 'grid-fin',
      model: 'planar',
      frame,
      referenceAreas: { axial: frontalArea, normal: frontalArea },
      referenceLength: chord,
      hingeChordFraction,
      sets: latticeGridFinSets(),
      notes: 'Lattice grid-fin cascade correlation referenced to gross frontal outline area; see aero-data.js latticeGridFinSets.',
    });
  }
  if (!isNum(solidity) || !(solidity > 0) || solidity > 1) fail('bad_surface', `grid fin "${id}": solidity must be in (0, 1]`);
  return planarSurface('grid-fin', { id, area: frontalArea * solidity, chord, frame, hingeChordFraction }, true,
    `Flat-plate analogue with effective area = frontalArea * solidity (${solidity}); not grid-fin data.`);
}

/** Blunt base / end-face disc of radius `radius` (axisymmetric, axial CA; see baseDiscSets). */
export function baseDiscSurface({ id, radius, facing = 'aft', frame }) {
  if (!isNum(radius) || !(radius > 0)) fail('bad_surface', `base disc "${id}": radius must be a finite number > 0 [m]`);
  const area = Math.PI * radius * radius;
  return createAeroSurface({
    id,
    kind: 'base-disc',
    model: 'axisymmetric',
    frame,
    referenceAreas: { axial: area, normal: area },
    referenceLength: Math.max(radius, 0.1),
    sets: baseDiscSets({ facing }),
    notes: 'Blunt base / end-face correlation: windward blunt-base drag tail-first, leeward base suction nose-first; CN = 0, XCP = 0.',
  });
}
