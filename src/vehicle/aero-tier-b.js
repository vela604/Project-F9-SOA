/**
 * ZADS-5E (B6): Tier B whole-vehicle aero for the F9 booster across Mach 0.3–5 plus SRP hook.
 *
 * The model is a bounded correlation table (bilinear over Mach and angle of attack) built from
 * published retro-propulsion / generic-body trends. It is deliberately NOT a flight-qualified
 * database: every validity block carries the frozen provenance record and low confidence.
 */

import { DEG } from '../config/units.js';

const deepFreeze = (value) => {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
};

export const TIER_B_PROVENANCE = deepFreeze({
  id: 'f9-booster-tier-b-v1',
  kind: 'correlation-table',
  evidence: 'correlation',
  confidence: 'low',
  uncertaintyRel: 0.25,
  sources: [
    {
      name: 'RETALT1 Aerodynamic Data Base 2.0',
      url: 'https://zenodo.org/records/7027367',
      license: 'CC BY 4.0',
      attribution: 'Marwege, Karl, Hantz, Klevanski, Gülhan, Charbonnier, Vos; DLR / CFS Engineering, 2022',
      use: 'Retro-propulsion (tail-first) trends within 180° ± 10° for Mach 0.5–0.9 and 2.0–4.0.',
      retrieved: '2026',
    },
    {
      name: 'Jorgensen, NASA TR R-474; Hoerner fluid-dynamic drag',
      use: 'Transonic Mach 0.9–2.0 bridging and wide flip angles alpha in [10°, 170°].',
    },
    {
      name: 'NASA Langley SRP wind-tunnel trends',
      use: 'Entry-burn drag attenuation factor srpDragFactor(mach, thrustCoeffCt).',
    },
  ],
  caveats: 'Correlation-level whole-vehicle table; interpolate, do not extrapolate beyond Mach 25.',
});

export const TIER_B_MACH_GRID = Object.freeze([0, 0.3, 0.5, 0.8, 0.9, 1.05, 1.3, 2.0, 2.5, 3.5, 4.0, 5.0, 10.0, 25.0]);
export const TIER_B_ALPHA_DEG_GRID = Object.freeze([0, 10, 30, 60, 90, 120, 150, 170, 180]);

// Axial force coefficient CA (drag magnitude along the relative flow). Rows follow MACH_GRID,
// columns follow ALPHA_DEG_GRID. Tail-first (180°) stays inside the 0.90–1.55 webcast band.
const CA_TABLE = [
  [0.82, 0.82, 0.80, 0.78, 0.76, 0.78, 0.80, 0.82, 0.82],
  [0.85, 0.85, 0.82, 0.79, 0.77, 0.79, 0.82, 0.85, 0.85],
  [0.92, 0.91, 0.87, 0.82, 0.80, 0.82, 0.88, 0.93, 0.94],
  [1.02, 1.00, 0.95, 0.88, 0.84, 0.87, 0.96, 1.06, 1.08],
  [1.08, 1.06, 1.00, 0.92, 0.87, 0.90, 1.02, 1.16, 1.18],
  [1.32, 1.29, 1.20, 1.06, 0.96, 0.99, 1.16, 1.43, 1.47],
  [1.42, 1.38, 1.27, 1.10, 0.99, 1.02, 1.22, 1.52, 1.54],
  [1.30, 1.27, 1.17, 1.02, 0.93, 0.96, 1.14, 1.36, 1.39],
  [1.20, 1.18, 1.09, 0.98, 0.90, 0.93, 1.07, 1.25, 1.28],
  [1.06, 1.04, 0.98, 0.91, 0.85, 0.87, 0.97, 1.10, 1.12],
  [1.02, 1.00, 0.95, 0.89, 0.84, 0.86, 0.94, 1.05, 1.07],
  [0.97, 0.96, 0.92, 0.87, 0.82, 0.84, 0.91, 1.00, 1.02],
  [0.92, 0.91, 0.88, 0.84, 0.80, 0.82, 0.87, 0.94, 0.95],
  [0.90, 0.89, 0.87, 0.83, 0.80, 0.81, 0.86, 0.92, 0.93],
];

// Normal force coefficient CN (positive toward lift/body +X for positive alpha).
const CN_TABLE = [
  [0, 0.10, 0.28, 0.48, 0.54, 0.44, 0.20, 0.05, 0],
  [0, 0.10, 0.27, 0.46, 0.52, 0.42, 0.19, 0.05, 0],
  [0, 0.09, 0.25, 0.43, 0.49, 0.39, 0.18, 0.04, 0],
  [0, 0.08, 0.23, 0.40, 0.46, 0.36, 0.16, 0.04, 0],
  [0, 0.08, 0.22, 0.38, 0.44, 0.35, 0.16, 0.04, 0],
  [0, 0.11, 0.30, 0.50, 0.57, 0.46, 0.21, 0.05, 0],
  [0, 0.12, 0.33, 0.55, 0.62, 0.50, 0.23, 0.06, 0],
  [0, 0.11, 0.30, 0.50, 0.57, 0.46, 0.21, 0.05, 0],
  [0, 0.10, 0.27, 0.45, 0.52, 0.42, 0.19, 0.05, 0],
  [0, 0.08, 0.22, 0.38, 0.44, 0.35, 0.16, 0.04, 0],
  [0, 0.08, 0.21, 0.36, 0.42, 0.33, 0.15, 0.04, 0],
  [0, 0.07, 0.20, 0.34, 0.40, 0.32, 0.14, 0.04, 0],
  [0, 0.06, 0.18, 0.31, 0.36, 0.29, 0.13, 0.03, 0],
  [0, 0.06, 0.17, 0.30, 0.35, 0.28, 0.12, 0.03, 0],
];

// Pitching moment coefficient about the nose (positive nose-up) at a nominal aerodynamic centre.
const CM_TABLE = [
  [0, 0.02, 0.07, 0.12, 0.13, 0.10, 0.04, 0.01, 0],
  [0, 0.02, 0.07, 0.11, 0.12, 0.10, 0.04, 0.01, 0],
  [0, 0.02, 0.06, 0.11, 0.12, 0.09, 0.04, 0.01, 0],
  [0, 0.02, 0.06, 0.10, 0.11, 0.09, 0.04, 0.01, 0],
  [0, 0.02, 0.05, 0.09, 0.10, 0.08, 0.04, 0.01, 0],
  [0, 0.03, 0.08, 0.13, 0.14, 0.11, 0.05, 0.01, 0],
  [0, 0.03, 0.09, 0.14, 0.15, 0.12, 0.06, 0.01, 0],
  [0, 0.03, 0.08, 0.13, 0.14, 0.11, 0.05, 0.01, 0],
  [0, 0.02, 0.07, 0.11, 0.12, 0.10, 0.04, 0.01, 0],
  [0, 0.02, 0.06, 0.10, 0.11, 0.09, 0.04, 0.01, 0],
  [0, 0.02, 0.05, 0.09, 0.10, 0.08, 0.04, 0.01, 0],
  [0, 0.02, 0.05, 0.08, 0.09, 0.07, 0.03, 0.01, 0],
  [0, 0.01, 0.04, 0.07, 0.08, 0.06, 0.03, 0.01, 0],
  [0, 0.01, 0.04, 0.07, 0.08, 0.06, 0.03, 0.01, 0],
];

const smoothstep = (x) => {
  const t = x <= 0 ? 0 : x >= 1 ? 1 : x;
  return t * t * (3 - 2 * t);
};

/**
 * NASA Langley SRP trend: aft-body drag attenuation during supersonic retro-propulsion.
 * Returns 1 without SRP or below Mach 1.2; smoothly falls to ~0.30–0.45 at high Ct.
 */
export function srpDragFactor(mach, thrustCoeffCt) {
  if (!(Number.isFinite(mach) && Number.isFinite(thrustCoeffCt))) return 1;
  if (!(thrustCoeffCt > 0) || mach < 1.2) return 1;
  const machRamp = smoothstep((mach - 1.2) / (1.5 - 1.2));
  const ctRamp = 1 - Math.exp(-1.25 * Math.min(thrustCoeffCt, 8));
  const attenuation = Math.min(0.75, 0.70 * ctRamp);
  return Math.max(0.25, 1 - machRamp * attenuation);
}

function bracket(grid, x) {
  if (x <= grid[0]) return { i0: 0, i1: 0, t: 0 };
  const last = grid.length - 1;
  if (x >= grid[last]) return { i0: last, i1: last, t: 0 };
  let i = 0;
  while (i < last && x > grid[i + 1]) i += 1;
  return { i0: i, i1: i + 1, t: (x - grid[i]) / (grid[i + 1] - grid[i]) };
}

function sampleTable(table, mach, alphaDeg) {
  const m = bracket(TIER_B_MACH_GRID, mach);
  const a = bracket(TIER_B_ALPHA_DEG_GRID, alphaDeg);
  const v00 = table[m.i0][a.i0];
  const v01 = table[m.i0][a.i1];
  const v10 = table[m.i1][a.i0];
  const v11 = table[m.i1][a.i1];
  const v0 = v00 + (v01 - v00) * a.t;
  const v1 = v10 + (v11 - v10) * a.t;
  return v0 + (v1 - v0) * m.t;
}

const OUT = {
  ca: 0, cn: 0, cm: 0,
  forceBody: new Float64Array(3),
  momentBody: new Float64Array(3),
};

/**
 * Create a frozen-config Tier B booster aero evaluator.
 * @param {{referenceAreaM2?:number, referenceLengthM?:number}} [options]
 */
export function createF9BoosterTierBAero({ referenceAreaM2 = Math.PI * 1.83 * 1.83, referenceLengthM = 41.2 } = {}) {
  if (!(Number.isFinite(referenceAreaM2) && referenceAreaM2 > 0)) throw new RangeError('createF9BoosterTierBAero: referenceAreaM2 must be > 0');
  if (!(Number.isFinite(referenceLengthM) && referenceLengthM > 0)) throw new RangeError('createF9BoosterTierBAero: referenceLengthM must be > 0');

  return function evaluate({ mach, alphaRad, qPa, finsDeployed = 0, legsDeployed = 0, srpThrustN = 0, velocityBody = null } = {}) {
    const M = Number.isFinite(mach) ? mach : 0;
    let alpha = Number.isFinite(alphaRad) ? alphaRad : 0;
    // Fold |alpha| into [0, pi] without flipping a nose-first negative angle into tail-first.
    const wrapped = Math.abs(alpha) % (2 * Math.PI);
    alpha = wrapped > Math.PI ? 2 * Math.PI - wrapped : wrapped;
    const alphaDeg = alpha / DEG;
    const q = Number.isFinite(qPa) && qPa > 0 ? qPa : 0;
    const fin = Number.isFinite(finsDeployed) ? Math.max(0, Math.min(1, finsDeployed)) : 0;
    const legs = Number.isFinite(legsDeployed) ? Math.max(0, Math.min(1, legsDeployed)) : 0;

    const inMachDomain = M >= 0 && M <= 25;
    const inAlphaDomain = alpha >= 0 && alpha <= Math.PI;
    const allInDomain = inMachDomain && inAlphaDomain;

    const machClamped = Math.max(TIER_B_MACH_GRID[0], Math.min(TIER_B_MACH_GRID[TIER_B_MACH_GRID.length - 1], M));
    let ca = Math.abs(sampleTable(CA_TABLE, machClamped, alphaDeg));
    let cn = sampleTable(CN_TABLE, machClamped, alphaDeg);
    let cm = sampleTable(CM_TABLE, machClamped, alphaDeg);

    // Deploying legs and grid fins adds drag; deployed forward grid fins shift CP further toward
    // the nose (+Z), increasing tail-first restoring stability (larger positive cm magnitude).
    ca *= 1 + 0.07 * legs + 0.05 * fin;
    const finStabilizingCm = fin * 0.08 * Math.sin(alpha) * (0.5 - 0.5 * Math.cos(alpha));
    const legCm = legs * 0.015 * Math.sin(alpha);
    const cmMag = Math.max(0, cm + finStabilizingCm - legCm);

    // SRP drag attenuation is strongest for tail-first flow (alpha near 180°).
    const area = referenceAreaM2;
    const Ct = q > 1e-9 && srpThrustN > 0 ? srpThrustN / (q * area) : 0;
    const tailFirst = Math.exp(-(((Math.PI - alpha) / (20 * DEG)) ** 2));
    const srpFactor = srpDragFactor(machClamped, Ct);
    const attenuation = 1 - tailFirst * (1 - srpFactor);
    ca *= attenuation;

    const dynamicPressureArea = q * area;
    // Flow direction in body axes: alpha is the angle between velocity and body +Z. With a
    // velocityBody vector supplied, resolve the lateral flow plane from its actual X/Y direction.
    let ux = 1;
    let uy = 0;
    if (velocityBody && Number.isFinite(velocityBody[0] + velocityBody[1])) {
      const vLat = Math.hypot(velocityBody[0], velocityBody[1]);
      if (vLat > 1e-9) {
        ux = velocityBody[0] / vLat;
        uy = velocityBody[1] / vLat;
      }
    }
    const sinA = Math.sin(alpha);
    const cosA = Math.cos(alpha);
    const dragAxialN = dynamicPressureArea * ca;
    const normalN = dynamicPressureArea * cn * attenuation;
    const forceBody = new Float64Array(3);
    // Body-axis convention (matching aero-surfaces.js):
    //   - Axial force along Z opposes cos(alpha): +Z in tail-first flight (alpha=180), -Z in nose-first (alpha=0).
    //   - Lateral normal force ALWAYS opposes lateral velocity [vx, vy] along -[ux, uy, 0].
    forceBody[0] = -(sinA * dragAxialN + normalN) * ux;
    forceBody[1] = -(sinA * dragAxialN + normalN) * uy;
    forceBody[2] = -cosA * dragAxialN;

    // Moment about COM: M = (r_cp - r_com) x F = (0, 0, +dz) x (-F_lat*ux, -F_lat*uy, F_z)
    //   => M_x = +uy * M_mag, M_y = -ux * M_mag (statically restoring in tail-first flight at alpha ≈ 171°!).
    const pitchMomentMag = dynamicPressureArea * referenceLengthM * cmMag;
    const momentBody = new Float64Array(3);
    momentBody[0] = uy * pitchMomentMag;
    momentBody[1] = -ux * pitchMomentMag;
    momentBody[2] = 0;

    const outOfDomain = [];
    if (!(M >= 0)) outOfDomain.push('mach_below_0');
    if (M > 25) outOfDomain.push('mach_above_25');
    if (!(alpha >= 0 && alpha <= Math.PI)) outOfDomain.push('alpha_out_of_range');
    const allWithinEvidence = (M >= 0.5 && M <= 4.0) && (alphaDeg >= 170 || alphaDeg <= 10);
    const bridged = [];
    if (allInDomain && !allWithinEvidence) bridged.push(M > 0.9 && M < 2.0 ? 'transonic_bridge' : 'flip_angle_bridge');
    const outsideEvidence = allWithinEvidence ? [] : ['outside_tier_b_evidence'];
    const validity = {
      allInDomain,
      allWithinEvidence,
      outOfDomain,
      bridged,
      outsideEvidence,
      provenance: TIER_B_PROVENANCE,
    };

    OUT.ca = ca;
    OUT.cn = cn;
    OUT.cm = cmMag;
    OUT.forceBody.set(forceBody);
    OUT.momentBody.set(momentBody);
    return {
      ca,
      cn,
      cm: OUT.cm,
      forceBody,
      momentBody,
      validity,
    };
  };
}
