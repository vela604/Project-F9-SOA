/**
 * Starter aerodynamic data and the theory used to generate it (S09).
 *
 * Pure data/theory: no imports from aero-surfaces.js (which imports this file).
 * Everything returned is a plain SPEC that createAeroSurface()/createCoefficientTable() validate.
 *
 * WHAT IS (AND IS NOT) ESTABLISHED
 *  - No SpaceX / Falcon 9 / grid-fin-specific coefficient set is established in the public sources
 *    checked for S09. NOTHING here is a Falcon 9 measurement.
 *  - Hypersonic regime (Mach 5-25): modified Newtonian impact theory, integrated numerically over
 *    the actual surface profile. Evidence class 'theory', confidence 'low'. Inviscid: skin friction,
 *    base pressure, shock interaction, viscous interaction and real-gas effects are NOT modelled.
 *  - Low-speed flat plate: one directly sourced number (Cd = 1.28 normal to the flow, NASA Glenn);
 *    the angle dependence around it is an unvalidated sin^2 estimate.
 *  - Subsonic, transonic and supersonic (Mach ~0.3-5) data for slender bodies, fins and legs is NOT
 *    ESTABLISHED. The Mach axis of each regime is bounded to its evidence; the gap is exposed by
 *    createAeroSurface()/surfaceLoad() (see aero-surfaces.js), never smoothed away silently.
 *    Research lead, no values transcribed: NASA TN (1967) 'Effects of Configuration Geometry on
 *    the Supersonic Aerodynamic Characteristics of a Simulated Launch Vehicle',
 *    https://ntrs.nasa.gov/citations/19670006628 (Mach 1.60-2.86, limited angle range).
 */
import { AIR } from '../config/constants.js';

export const SOURCES = Object.freeze({
  nasaGlennShape: Object.freeze({
    url: 'https://www1.grc.nasa.gov/beginners-guide-to-aeronautics/shape-effects-on-drag/',
    note: 'NASA Glenn "Shape Effects on Drag" (page last updated 2025-09-09): flat plate Cd = 1.28 on projected frontal area, '
      + 'from low-speed (subsonic) wind-tunnel tests. The page requires matched Mach and Reynolds number for comparisons and '
      + 'states neither for the plate.',
  }),
  newtonian: Object.freeze({
    url: null,
    note: 'Modified Newtonian impact theory, Cp = Cp0 (n.u)^2 on windward faces, Cp0 from the Rayleigh pitot (normal-shock) '
      + 'relation for a perfect gas (gamma = AIR.gamma). Standard hypersonic textbook method (e.g. Anderson, Hypersonic and '
      + 'High-Temperature Gas Dynamics); implemented from the theory, the textbook itself was not retrieved for S09.',
  }),
});

/** Mach nodes of the hypersonic regime. The upper end is a perfect-gas assumption, not a validated limit. */
export const NEWTONIAN_MACH_AXIS = Object.freeze([5, 6, 8, 10, 15, 25]);

/** Mach nodes of the low-speed flat-plate regime (0.3 is an ASSUMED incompressibility bound, not a source value). */
export const LOW_SPEED_MACH_AXIS = Object.freeze([0, 0.3]);

/** Angle axis [deg]: 0..180 inclusive in `step` steps. */
export function alphaAxisDeg(step = 5) {
  const n = Math.round(Math.PI / (step * (Math.PI / 180)));
  return Array.from({ length: n + 1 }, (_, i) => i * step);
}

/**
 * Stagnation pressure coefficient behind a normal shock (Rayleigh pitot), perfect gas.
 * Cp0 = (p02 - p_inf) / q_inf. Defined for Mach > 1; tends to ~1.84 (gamma 1.4) as Mach -> infinity.
 */
export function newtonianCpMax(mach, gamma = AIR.gamma) {
  if (!Number.isFinite(mach) || !(mach > 1)) throw new RangeError(`newtonianCpMax: Mach must be finite and > 1, got ${mach}`);
  if (!Number.isFinite(gamma) || !(gamma > 1)) throw new RangeError(`newtonianCpMax: gamma must be finite and > 1, got ${gamma}`);
  const m2 = mach * mach;
  const shock = (((gamma + 1) ** 2) * m2) / (4 * gamma * m2 - 2 * (gamma - 1));
  const behind = (1 - gamma + 2 * gamma * m2) / (gamma + 1);
  const p02OverP = (shock ** (gamma / (gamma - 1))) * behind;
  return (2 / (gamma * m2)) * (p02OverP - 1);
}

// ---------------------------------------------------------------- axisymmetric profiles
// A profile is a list of contiguous segments { z0, z1, r(z), dr(z) } with local z from 0 (aft end)
// to L (forward end); the body axis is +z, forward. r is the outer radius.

function positiveFinite(x, name) {
  if (typeof x !== 'number' || !Number.isFinite(x) || !(x > 0)) throw new RangeError(`${name} must be a finite number > 0, got ${x}`);
}
function nonNegativeFinite(x, name) {
  if (typeof x !== 'number' || !Number.isFinite(x) || x < 0) throw new RangeError(`${name} must be a finite number >= 0, got ${x}`);
}

/** Straight cylinder wall of radius R and length L. */
export function cylinderProfile(radius, length, z0 = 0) {
  positiveFinite(radius, 'cylinder radius');
  positiveFinite(length, 'cylinder length');
  return [{ z0, z1: z0 + length, r: () => radius, dr: () => 0 }];
}

/** Frustum from rAft (at z0) to rForward (at z0 + length). rForward = 0 is a cone. rAft > rForward faces forward (nose/flare). */
export function frustumProfile(rAft, rForward, length, z0 = 0) {
  nonNegativeFinite(rAft, 'frustum aft radius');
  nonNegativeFinite(rForward, 'frustum forward radius');
  positiveFinite(length, 'frustum length');
  if (rAft === 0 && rForward === 0) throw new RangeError('frustum: at least one end radius must be > 0');
  const slope = (rForward - rAft) / length;
  return [{ z0, z1: z0 + length, r: (z) => rAft + slope * (z - z0), dr: () => slope }];
}

/** Tangent ogive: base radius R at z0 (tangent to a cylinder), sharp tip at z0 + L. */
export function tangentOgiveProfile(radius, length, z0 = 0) {
  positiveFinite(radius, 'ogive radius');
  positiveFinite(length, 'ogive length');
  const rho = (radius * radius + length * length) / (2 * radius);
  const root = (u) => Math.sqrt(Math.max(rho * rho - u * u, 0));
  return [{
    z0,
    z1: z0 + length,
    r: (z) => root(z - z0) + radius - rho,
    dr: (z) => -(z - z0) / root(z - z0),
  }];
}

/** Concatenate profile segment lists (they must already be contiguous in z). */
export function joinProfiles(...parts) {
  const out = parts.flat();
  for (let i = 1; i < out.length; i += 1) {
    if (out[i].z0 !== out[i - 1].z1) throw new RangeError('joinProfiles: segments must be contiguous in z');
  }
  return out;
}

/**
 * Newtonian aerodynamic SHAPE factors of an axisymmetric profile for every angle in alphaDeg,
 * for unit Cp0 (multiply CA and CN by Cp0(Mach)). Conventions match aero-surfaces.js:
 *   flow (vehicle velocity direction) u = (sin a, 0, cos a) in the surface frame, a in [0, 180] deg;
 *   CA > 0: force along -z (drag-like for nose-first flight); CN > 0: force along -x (opposing the
 *   lateral velocity component). CA is on `axialArea` (pi * max radius^2), CN on `planformArea`
 *   (2 * integral of r dz). XCP is where the normal-force line crosses the axis, as a fraction of
 *   length from z = 0, chosen so a single force on the axis reproduces the TOTAL pitch moment
 *   (including the lateral offset of the axial pressure force).
 * Windward-only (shadowed faces carry zero pressure); inviscid; no interior faces.
 */
export function newtonianAxisymmetricShape(segments, alphaDeg, { nz = 64, nphi = 120 } = {}) {
  if (!Array.isArray(segments) || segments.length === 0) throw new RangeError('profile must be a non-empty segment list');
  const zMin = segments[0].z0;
  const zMax = segments[segments.length - 1].z1;
  const length = zMax - zMin;
  positiveFinite(length, 'profile length');
  let rMax = 0;
  let planform = 0;
  const cells = [];
  for (const seg of segments) {
    const span = seg.z1 - seg.z0;
    const count = Math.max(16, Math.ceil((nz * span) / length));
    const dz = span / count;
    rMax = Math.max(rMax, seg.r(seg.z0), seg.r(seg.z1));
    for (let k = 0; k < count; k += 1) {
      const z = seg.z0 + (k + 0.5) * dz;
      const r = seg.r(z);
      const rp = seg.dr(z);
      if (!Number.isFinite(r) || !Number.isFinite(rp) || r < 0) throw new RangeError('profile produced a non-finite or negative radius');
      rMax = Math.max(rMax, r);
      planform += 2 * r * dz;
      cells.push({ z: z - zMin, r, rp, dz });
    }
  }
  const axialArea = Math.PI * rMax * rMax;
  const dphi = (2 * Math.PI) / nphi;
  const cosPhi = Array.from({ length: nphi }, (_, j) => Math.cos((j + 0.5) * dphi));
  const CA = [];
  const CN = [];
  const XCP = [];
  for (const a of alphaDeg) {
    const rad = a * (Math.PI / 180);
    const sa = Math.sin(rad);
    const ca = Math.cos(rad);
    let sumN = 0;
    let sumA = 0;
    let sumM = 0;
    for (const c of cells) {
      const inv = 1 / (1 + c.rp * c.rp);
      for (let j = 0; j < nphi; j += 1) {
        const un = sa * cosPhi[j] - c.rp * ca;
        if (un <= 0) continue;
        const w = un * un * inv * c.r * dphi * c.dz;
        sumN += w * cosPhi[j];
        sumA += w * -c.rp;
        sumM += w * cosPhi[j] * (c.z + c.r * c.rp);
      }
    }
    const negligible = Math.abs(sumN) <= planform * 1e-12; // rounding residue where the normal force is exactly zero
    CA.push(sumA / axialArea);
    CN.push(negligible ? 0 : sumN / planform);
    XCP.push(negligible ? null : sumM / sumN / length);
  }
  // XCP is undefined where the resultant normal force is zero (notably alpha = 0/180).
  // Use the nearest station where XCP is defined. Ties prefer lower alpha.
  // Do not mask non-finite computed values.
  const definedXcp = [];
  for (let i = 0; i < XCP.length; i += 1) {
    if (XCP[i] === null) continue;
    if (!Number.isFinite(XCP[i])) {
      throw new RangeError(`axisymmetric profile produced non-finite XCP at alpha = ${alphaDeg[i]} deg`);
    }
    definedXcp.push(i);
  }
  if (definedXcp.length === 0) {
    throw new RangeError('axisymmetric profile has no alpha station with a defined centre of pressure');
  }
  for (let i = 0; i < XCP.length; i += 1) {
    if (XCP[i] !== null) continue;
    let nearest = definedXcp[0];
    let distance = Math.abs(nearest - i);
    for (let k = 1; k < definedXcp.length; k += 1) {
      const candidate = definedXcp[k];
      const candidateDistance = Math.abs(candidate - i);
      if (candidateDistance < distance) {
        nearest = candidate;
        distance = candidateDistance;
      }
    }
    XCP[i] = XCP[nearest];
  }
  return { axialArea, planformArea: planform, length, maxRadius: rMax, CA, CN, XCP };
}

const TABLE_NOTE_NEWTONIAN = 'Inviscid windward-only pressure; no skin friction, base pressure, viscous/real-gas or shock-interaction effects. '
  + 'Perfect gas at gamma = AIR.gamma. Accuracy is not validated against test data for these shapes.';

function newtonianProvenance(extraNote) {
  return {
    sourceUrl: SOURCES.newtonian.url,
    sourceNote: SOURCES.newtonian.note,
    evidence: 'theory',
    confidence: 'low',
    conditions: {
      machRange: [NEWTONIAN_MACH_AXIS[0], NEWTONIAN_MACH_AXIS[NEWTONIAN_MACH_AXIS.length - 1]],
      reynoldsRange: null,
      note: `Hypersonic (Mach >= 5) only. ${TABLE_NOTE_NEWTONIAN}${extraNote ? ` ${extraNote}` : ''}`,
    },
    uncertainty: {
      relative: null,
      note: 'Not quantified. Newtonian theory is typically poorest for low-angle windward surfaces and at low Mach; expect tens of percent error.',
    },
  };
}

/**
 * Coefficient set (spec) for the hypersonic regime of an axisymmetric profile.
 * Returns { set, referenceAreas: {axial, normal}, referenceLength }.
 */
export function newtonianAxisymmetricSet(segments, { id = 'newtonian-hypersonic', note = '' } = {}) {
  const alpha = alphaAxisDeg();
  const shape = newtonianAxisymmetricShape(segments, alpha);
  const cp0 = NEWTONIAN_MACH_AXIS.map((m) => newtonianCpMax(m));
  const common = () => ({ machAxis: [...NEWTONIAN_MACH_AXIS], alphaAxisDeg: [...alpha] });
  const prov = () => newtonianProvenance(note);
  return {
    set: {
      id,
      CA: { id: `${id}/CA`, quantity: 'CA', referenceArea: 'axial', ...common(), values: cp0.map((c) => shape.CA.map((s) => c * s)), provenance: prov() },
      CN: { id: `${id}/CN`, quantity: 'CN', referenceArea: 'normal', ...common(), values: cp0.map((c) => shape.CN.map((s) => c * s)), provenance: prov() },
      XCP: { id: `${id}/XCP`, quantity: 'XCP', referenceArea: null, ...common(), values: cp0.map(() => [...shape.XCP]), provenance: prov() },
    },
    referenceAreas: { axial: shape.axialArea, normal: shape.planformArea },
    referenceLength: shape.length,
  };
}

/**
 * Coefficient sets (specs) for a flat plate (also the generic analogue for flap, leg, grid fin).
 * Planar model: angle = incidence between the flow and the plate's chord direction, folded to [0, 180] deg
 * (thin symmetric plate: CN odd, CA even in the signed angle). CA = 0 in both regimes: skin friction is not
 * established and is neglected. Two regimes, with the gap between them left open:
 *  - 'low-speed-estimate' (Mach 0-0.3, assumed): CN = 1.28 sin^2(a). The 1.28 at 90 deg is a direct NASA Glenn
 *    measurement (frontal-area reference, Mach/Re unstated); the sin^2 angle law is an unvalidated estimate.
 *    CP (XCP, measured from the aft/z = 0 end, leading edge at +z when the flow runs along +z): 0.75 at 0 deg (quarter chord
 *    from the leading edge), 0.5 at 90 deg (symmetric load), 0.25 at 180 deg; linear in angle (estimate).
 *  - 'newtonian-hypersonic' (Mach 5-25): CN = Cp0(M) sin^2(a), CP at mid-chord (uniform windward pressure).
 */
export function plateSets({ generic = false } = {}) {
  const alpha = alphaAxisDeg();
  const rad = alpha.map((a) => a * (Math.PI / 180));
  const zeros = (m) => m.map(() => alpha.map(() => 0));
  const analog = generic ? ' Used as a generic analogue for a different surface type: its real shape, solidity, thickness and interference are not modelled.' : '';
  const lowMach = [...LOW_SPEED_MACH_AXIS];
  const lowProv = (what) => ({
    sourceUrl: SOURCES.nasaGlennShape.url,
    sourceNote: SOURCES.nasaGlennShape.note,
    evidence: generic ? 'generic-analogue' : 'estimate',
    confidence: 'low',
    anchors: [{ alphaDeg: 90, quantity: 'CN', value: 1.28, evidence: 'direct', sourceUrl: SOURCES.nasaGlennShape.url }],
    conditions: {
      machRange: [lowMach[0], lowMach[1]],
      reynoldsRange: null,
      note: `Low-speed (subsonic) only; ${what}.${analog}`,
    },
    uncertainty: { relative: null, note: 'Only the 90-degree CN anchor is a measurement; Mach and Reynolds number of that measurement are not stated by the source.' },
  });
  const hyperProv = () => ({
    ...newtonianProvenance(`Flat plate, windward face only.${analog}`),
    evidence: generic ? 'generic-analogue' : 'theory',
  });
  const cp0 = NEWTONIAN_MACH_AXIS.map((m) => newtonianCpMax(m));
  const hyperMach = [...NEWTONIAN_MACH_AXIS];
  return [
    {
      id: 'low-speed-estimate',
      CA: { id: 'low-speed-estimate/CA', quantity: 'CA', referenceArea: 'axial', machAxis: lowMach, alphaAxisDeg: alpha, values: zeros(lowMach), provenance: lowProv('CA = 0: skin friction is not established and is neglected') },
      CN: { id: 'low-speed-estimate/CN', quantity: 'CN', referenceArea: 'normal', machAxis: [...lowMach], alphaAxisDeg: [...alpha], values: lowMach.map(() => rad.map((r) => 1.28 * Math.sin(r) ** 2)), provenance: lowProv('CN = 1.28 sin^2(angle)') },
      XCP: { id: 'low-speed-estimate/XCP', quantity: 'XCP', referenceArea: null, machAxis: [...lowMach], alphaAxisDeg: [...alpha], values: lowMach.map(() => rad.map((r) => 0.75 - 0.5 * (r / Math.PI))), provenance: lowProv('CP at the quarter chord from the leading edge at small angle, mid-chord at 90 deg, linear in angle (estimate)') },
    },
    {
      id: 'newtonian-hypersonic',
      CA: { id: 'newtonian-hypersonic/CA', quantity: 'CA', referenceArea: 'axial', machAxis: [...hyperMach], alphaAxisDeg: [...alpha], values: zeros(hyperMach), provenance: hyperProv() },
      CN: { id: 'newtonian-hypersonic/CN', quantity: 'CN', referenceArea: 'normal', machAxis: [...hyperMach], alphaAxisDeg: [...alpha], values: cp0.map((c) => rad.map((r) => c * Math.sin(r) ** 2)), provenance: hyperProv() },
      XCP: { id: 'newtonian-hypersonic/XCP', quantity: 'XCP', referenceArea: null, machAxis: [...hyperMach], alphaAxisDeg: [...alpha], values: hyperMach.map(() => rad.map(() => 0.5)), provenance: hyperProv() },
    },
  ];
}

// ---------------------------------------------------------------- blunt base / end-face data

/** Mach nodes of the blunt-base / end-face correlation (0-25). */
export const BASE_DISC_MACH_AXIS = Object.freeze([0, 0.3, 0.6, 0.85, 1.05, 1.3, 2.0, 3.5, 5.0, 10.0, 25.0]);

const BASE_WINDWARD_CD = Object.freeze([
  0.95, 0.95, 0.95, 1.15, 1.35, 1.32, 1.20, 1.45,
  newtonianCpMax(5), newtonianCpMax(10), newtonianCpMax(25),
]);
const BASE_SUCTION_CD = Object.freeze([0.18, 0.18, 0.18, 0.20, 0.35, 0.30, 0.15, 0.08, 0.04, 0, 0]);

/**
 * Blunt base / end-face correlation sets. For an aft-facing base face (the booster engine-bay
 * base at z = 0), tail-first flow sees windward blunt-base drag (CA < 0) and nose-first flow sees
 * leeward base suction (CA > 0); both scale with cos^2(alpha), CN = 0, XCP = 0.
 * Returns an array of coefficient-set specs (one set) for createAeroSurface({ kind: 'base-disc' }).
 */
export function baseDiscSets({ facing = 'aft' } = {}) {
  const alpha = alphaAxisDeg(5);
  const rad = alpha.map((a) => (a * Math.PI) / 180);
  const machAxis = [...BASE_DISC_MACH_AXIS];
  const CA = machAxis.map((m, i) => rad.map((r) => {
    const c = Math.cos(r);
    if (c > 0) return BASE_SUCTION_CD[i] * c * c;
    if (c < 0) return -BASE_WINDWARD_CD[i] * c * c;
    return 0;
  }));
  const zeros = machAxis.map(() => alpha.map(() => 0));
  const id = `base-disc-${facing}`;
  const provenance = () => ({
    sourceUrl: null,
    sourceNote: 'Correlation trends from Hoerner blunt-base drag, Jorgensen high-alpha crossflow and DLR RETALT1 (Zenodo 7027367, CC BY 4.0): transonic base-drag peak near M 1.05, subsonic blunt-base drag ~0.95, hypersonic approach to modified Newtonian Cp_max, and leeward base suction during nose-first flow. Not a Falcon 9 measurement.',
    evidence: 'correlation',
    confidence: 'low',
    conditions: {
      machRange: [0, 25],
      reynoldsRange: null,
      note: 'Axisymmetric blunt base / end-face correlation trend; base heating, plume interaction and fin/body interference are not modelled.',
    },
    uncertainty: { relative: 0.25, note: '±25% correlation trend uncertainty; not a validated Falcon 9 coefficient set.' },
  });
  const xcpZeros = machAxis.map(() => alpha.map(() => 0));
  return [{
    id,
    CA: { id: `${id}/CA`, quantity: 'CA', referenceArea: 'axial', machAxis: [...machAxis], alphaAxisDeg: [...alpha], values: CA, provenance: provenance() },
    CN: { id: `${id}/CN`, quantity: 'CN', referenceArea: 'normal', machAxis: [...machAxis], alphaAxisDeg: [...alpha], values: zeros, provenance: provenance() },
    XCP: { id: `${id}/XCP`, quantity: 'XCP', referenceArea: null, machAxis: [...machAxis], alphaAxisDeg: [...alpha], values: xcpZeros, provenance: provenance() },
  }];
}

// ---------------------------------------------------------------- lattice grid-fin data

/** Mach nodes of the lattice grid-fin correlation (0-25). */
export const LATTICE_GRID_FIN_MACH_AXIS = Object.freeze([0, 0.5, 0.85, 1.05, 1.3, 2.0, 3.5, 5.0, 10.0, 25.0]);
const LATTICE_CN_ALPHA = Object.freeze([3.5, 3.5, 2.8, 1.8, 2.1, 2.5, 2.2, 1.8, 1.6, 1.5]);
const LATTICE_CA0 = Object.freeze([0.70, 0.72, 0.95, 1.35, 1.15, 0.95, 0.88, 0.85, 0.85, 0.85]);
const LATTICE_CN_MAX = 1.45;

/**
 * Lattice grid-fin cascade correlation sets, referenced to the gross frontal outline area.
 * Normal force follows a linear low-angle slope with smooth stall saturation and a transonic
 * cell-choking dip; axial drag opposes the axial flow (CA > 0 nose-first, CA < 0 tail-first);
 * XCP is 0.5 (centered on the hinge). Returns an array with one coefficient-set spec.
 */
export function latticeGridFinSets() {
  const alpha = alphaAxisDeg(5);
  const rad = alpha.map((a) => (a * Math.PI) / 180);
  const machAxis = [...LATTICE_GRID_FIN_MACH_AXIS];
  const CN = machAxis.map((m, i) => rad.map((r) => {
    const aEff = Math.min(r, Math.PI - r);
    return LATTICE_CN_MAX * Math.tanh((LATTICE_CN_ALPHA[i] * aEff) / LATTICE_CN_MAX);
  }));
  const CA = machAxis.map((m, i) => rad.map((r) => LATTICE_CA0[i] * Math.cos(r)));
  const XCP = machAxis.map(() => alpha.map(() => 0.5));
  const id = 'lattice-grid-fin';
  const provenance = () => ({
    sourceUrl: null,
    sourceNote: 'Correlation trends from Washington & Miller (1993) and Burkhalter & Frank (1996) lattice grid-fin wind-tunnel studies: linear lift slope, transonic cell-choking dip around M 0.85-1.3, smooth stall saturation and axial lattice drag. Not a Falcon 9 grid-fin measurement.',
    evidence: 'correlation',
    confidence: 'low',
    conditions: {
      machRange: [0, 25],
      reynoldsRange: null,
      note: 'Lattice cascade correlation referenced to gross frontal outline area; finite thickness, frame blockage, body interference and hinge-gap detail are not modelled.',
    },
    uncertainty: { relative: 0.25, note: '±25% correlation trend uncertainty; not a validated Falcon 9 grid-fin coefficient set.' },
  });
  return [{
    id,
    CA: { id: `${id}/CA`, quantity: 'CA', referenceArea: 'axial', machAxis: [...machAxis], alphaAxisDeg: [...alpha], values: CA, provenance: provenance() },
    CN: { id: `${id}/CN`, quantity: 'CN', referenceArea: 'normal', machAxis: [...machAxis], alphaAxisDeg: [...alpha], values: CN, provenance: provenance() },
    XCP: { id: `${id}/XCP`, quantity: 'XCP', referenceArea: null, machAxis: [...machAxis], alphaAxisDeg: [...alpha], values: XCP, provenance: provenance() },
  }];
}

// ---------------------------------------------------------------- continuum (Mach 0-5) body data

/** Mach nodes of the continuum correlation; the last node touches the Newtonian set. */
export const CONTINUUM_MACH_AXIS = Object.freeze([0, 0.3, 0.6, 0.8, 0.9, 1.05, 1.2, 1.5, 2, 3, 4, NEWTONIAN_MACH_AXIS[0]]);

/**
 * Effective forebody pressure coefficient (multiplies the unit-Cp0 Newtonian axial shape factor,
 * so it scales with nose fineness): low subsonic, wave-drag rise through M 0.85-1.3, supersonic
 * decay. The last node is replaced by the Newtonian Cp0 so both sets meet exactly.
 */
const FOREBODY_CP = Object.freeze([0.12, 0.12, 0.12, 0.22, 0.52, 0.92, 1.02, 0.95, 0.82, 0.90, 1.30, null]);
/** Cylinder cross-flow drag coefficient at alpha = 90 deg (Jorgensen / Hoerner trends). */
const CROSSFLOW_CD = Object.freeze([1.20, 1.20, 1.25, 1.40, 1.55, 1.75, 1.70, 1.50, 1.35, 1.28, 1.24, null]);
/** Turbulent skin-friction coefficient at launch-vehicle Reynolds numbers; faded out by Mach 5. */
const SKIN_FRICTION = Object.freeze([0.0022, 0.0022, 0.0021, 0.0021, 0.0020, 0.0020, 0.0019, 0.0017, 0.0015, 0.0011, 0.0007, 0]);
/** Newtonian cross-flow CD of a circular cylinder is (2/3) Cp0. */
const NEWTONIAN_CYLINDER_CROSSFLOW = 2 / 3;

/**
 * Coefficient set (spec) for Mach 0-5 of an axisymmetric profile. CA = forebody pressure and wave
 * drag plus skin friction on the wetted side area; CN = cross-flow plus, for tapered profiles, the
 * slender-body potential lift 2 sin(a) cos(a) (A_aft - A_forward); XCP is the Newtonian station.
 */
export function continuumAxisymmetricSet(segments, { id = 'continuum-correlation' } = {}) {
  const alpha = alphaAxisDeg();
  const rad = alpha.map((a) => a * (Math.PI / 180));
  const shape = newtonianAxisymmetricShape(segments, alpha);
  const machAxis = [...CONTINUUM_MACH_AXIS];
  const last = machAxis.length - 1;
  const cpJoin = newtonianCpMax(NEWTONIAN_MACH_AXIS[0]);
  const forebody = FOREBODY_CP.map((v) => v ?? cpJoin);
  const cross = CROSSFLOW_CD.map((v) => (v === null ? cpJoin : v / NEWTONIAN_CYLINDER_CROSSFLOW));
  const tail = segments[segments.length - 1];
  const taperArea = Math.PI * (segments[0].r(segments[0].z0) ** 2 - tail.r(tail.z1) ** 2);
  // Wetted side area of the profile = pi * planform area (planform = integral of 2 r dz).
  const wettedRatio = (Math.PI * shape.planformArea) / shape.axialArea;
  const CA = machAxis.map((m, i) => rad.map((r, j) => {
    const c = Math.cos(r);
    const s = Math.sin(r);
    return shape.CA[j] * (forebody[i] * c * c + cross[i] * s * s) + SKIN_FRICTION[i] * wettedRatio * c * Math.abs(c);
  }));
  const CN = machAxis.map((m, i) => rad.map((r, j) => {
    if (j === 0 || j === rad.length - 1) return 0;
    const lift = i === last ? 0 : (2 * Math.sin(r) * Math.abs(Math.cos(r)) * taperArea) / shape.planformArea;
    return shape.CN[j] * cross[i] + lift;
  }));
  const common = () => ({ machAxis: [...machAxis], alphaAxisDeg: [...alpha] });
  const provenance = () => ({
    sourceUrl: null,
    sourceNote: 'Correlation trends: Hoerner fluid-dynamic drag (forebody wave drag, turbulent skin friction), Jorgensen NASA TR R-474 (cross-flow and slender-body lift), joined to modified Newtonian theory at Mach 5. Not a Falcon 9 measurement.',
    evidence: 'correlation',
    confidence: 'low',
    conditions: { machRange: [machAxis[0], machAxis[last]], reynoldsRange: null, note: 'Attached turbulent flow; interference, plume and protuberance effects are not modelled.' },
    uncertainty: { relative: 0.3, note: 'About +/-30 % correlation-level uncertainty.' },
  });
  return {
    id,
    CA: { id: `${id}/CA`, quantity: 'CA', referenceArea: 'axial', ...common(), values: CA, provenance: provenance() },
    CN: { id: `${id}/CN`, quantity: 'CN', referenceArea: 'normal', ...common(), values: CN, provenance: provenance() },
    XCP: { id: `${id}/XCP`, quantity: 'XCP', referenceArea: null, ...common(), values: machAxis.map(() => [...shape.XCP]), provenance: provenance() },
  };
}
