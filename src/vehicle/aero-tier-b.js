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

// Jorgensen (NASA TR R-474) slender-body crossflow tables, referenced to the circular base area
// S_ref = pi * 1.83^2. The planform-to-base area ratio (~14.33) scales crossflow normal force to
// the slender-cylinder side area (41.2 m long x 3.66 m diameter), matching Tier A's side force.
const PLANFORM_TO_BASE_RATIO = (41.2 * 3.66) / (Math.PI * 1.83 * 1.83);
const CROSSFLOW_CD_BY_MACH = Object.freeze([
  1.15, 1.15, 1.17, 1.25, 1.32, 1.48, 1.52, 1.40, 1.36, 1.33, 1.32, 1.32, 1.33, 1.33,
]);
const CROSSFLOW_ETA_BY_MACH = Object.freeze([
  0.75, 0.75, 0.75, 0.85, 0.90, 0.92, 0.96, 1.00, 1.00, 1.00, 1.00, 1.00, 1.00, 1.00,
]);
const MOMENT_ARM_RATIO = 0.20;
// Body centre of pressure as a fraction of booster length above the aft plane. When the caller gives
// no live COM, the reference COM sits MOMENT_ARM_RATIO * L below it.
const BODY_CP_FRACTION = 0.52;
// Deployed grid fins and legs: normal-force slope per unit reference area and station (fraction of L).
const FIN_CN = 0.6;
const FIN_STATION = 0.97;
const LEG_CN = 0.24;
const LEG_STATION = 0.05;
const DAMPING_STATIONS = 8;

// Normal force coefficient CN and pitching moment coefficient CM (CM = 0.20 * CN, representing an
// ~8.2 m forward CP-to-COM arm on the 41.2 m booster) over TIER_B_MACH_GRID x TIER_B_ALPHA_DEG_GRID.
// CN(M, alpha) = 2 sin(a) |cos(a)| + eta(M) * Cdc(M) * (S_plan / S_ref) * sin^2(a).
const { CN_TABLE, CM_TABLE } = (() => {
  const cnTable = [];
  const cmTable = [];
  for (let mi = 0; mi < TIER_B_MACH_GRID.length; mi += 1) {
    const cd = CROSSFLOW_CD_BY_MACH[mi];
    const eta = CROSSFLOW_ETA_BY_MACH[mi];
    const cnRow = [];
    const cmRow = [];
    for (const alphaDeg of TIER_B_ALPHA_DEG_GRID) {
      const alpha = alphaDeg * DEG;
      const sinA = alphaDeg === 0 || alphaDeg === 180 ? 0 : Math.sin(alpha);
      const cosA = Math.cos(alpha);
      const cn = 2 * sinA * Math.abs(cosA) + eta * cd * PLANFORM_TO_BASE_RATIO * sinA * sinA;
      cnRow.push(cn);
      cmRow.push(MOMENT_ARM_RATIO * cn);
    }
    cnTable.push(Object.freeze(cnRow));
    cmTable.push(Object.freeze(cmRow));
  }
  return { CN_TABLE: Object.freeze(cnTable), CM_TABLE: Object.freeze(cmTable) };
})();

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

 return function evaluate({
    mach, alphaRad, qPa, finsDeployed = 0, legsDeployed = 0, srpThrustN = 0, velocityBody = null,
    omegaBody = null, comRootZ = null, lengthM = null, radiusM = null, density = 0,
  } = {}) {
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
    const length = Number.isFinite(lengthM) && lengthM > 0 ? lengthM : referenceLengthM;
    const radius = Number.isFinite(radiusM) && radiusM > 0 ? radiusM : Math.sqrt(referenceAreaM2 / Math.PI);
    const area = Number.isFinite(radiusM) && radiusM > 0 ? Math.PI * radius * radius : referenceAreaM2;
    const zBody = BODY_CP_FRACTION * length;
    const comZ = Number.isFinite(comRootZ) ? comRootZ : zBody - MOMENT_ARM_RATIO * length;

    // Deploying legs and grid fins adds drag; deployed forward grid fins shift CP further toward
    // the nose (+Z), increasing tail-first restoring stability (larger positive cm magnitude).
    ca *= 1 + 0.07 * legs + 0.05 * fin;
    const sinAlpha = Math.sin(alpha);
    const finCn = fin * FIN_CN * sinAlpha * (0.5 - 0.5 * Math.cos(alpha));
    const legCn = legs * LEG_CN * sinAlpha;
    const cnTotal = cn + finCn + legCn;
    // Instantaneous centre of pressure of body + fins + legs, measured from the aft plane.
    const zCp = cnTotal > 1e-12
      ? (cn * zBody + finCn * FIN_STATION * length + legCn * LEG_STATION * length) / cnTotal
      : zBody;
    cm = (cnTotal * (zCp - comZ)) / referenceLengthM;
    cn = cnTotal;

    // SRP drag attenuation is strongest for tail-first flow (alpha near 180°).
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
    const cosA = Math.cos(alpha);
    const dragAxialN = dynamicPressureArea * ca;
    const normalN = dynamicPressureArea * cn * attenuation;
    const forceBody = new Float64Array(3);
    // Pure body-axis decomposition:
    //   - Axial force along Z opposes cos(alpha): +Z tail-first (180 deg), -Z nose-first (0 deg), 0 at 90 deg.
    //   - Normal force ALWAYS opposes lateral velocity [vx, vy] along -[ux, uy, 0].
    // Energy dissipation check: -F . v_hat = q*A*(ca*cos^2(alpha) + cn*attenuation*sin(alpha)) >= 0 always.
    const fx = -normalN * ux;
    const fy = -normalN * uy;
    forceBody[0] = fx === 0 ? 0 : fx;
    forceBody[1] = fy === 0 ? 0 : fy;
    forceBody[2] = -cosA * dragAxialN;

    // Moment about COM: M = (r_cp - r_com) x F = (0, 0, +dz) x (-F_lat*ux, -F_lat*uy, F_z)
    //   => M_x = +uy * M_mag, M_y = -ux * M_mag (statically restoring in tail-first flight at alpha ≈ 171°!).
    const pitchMomentMag = dynamicPressureArea * referenceLengthM * cm * attenuation;
    const momentBody = new Float64Array(3);
    momentBody[0] = uy * pitchMomentMag;
    momentBody[1] = -ux * pitchMomentMag;
    momentBody[2] = 0;

    // Rotational damping: strip-wise cross-flow increment plus the linear potential term of the two
    // ends, both from the local velocity omega x r, so the wrench only ever removes rotational energy.
    if (omegaBody && velocityBody && density > 0 && (omegaBody[0] !== 0 || omegaBody[1] !== 0)) {
      const axialSpeed = Math.abs(velocityBody[2]);
      const ds = length / DAMPING_STATIONS;
      const addStrip = (z, fx, fy) => {
        const r = z - comZ;
        forceBody[0] += fx;
        forceBody[1] += fy;
        momentBody[0] += -r * fy;
        momentBody[1] += r * fx;
      };
      const cdc = CROSSFLOW_CD_BY_MACH[bracket(TIER_B_MACH_GRID, machClamped).i0];
      for (let k = 0; k < DAMPING_STATIONS; k += 1) {
        const z = (k + 0.5) * ds;
        const dvx = omegaBody[1] * (z - comZ);
        const dvy = -omegaBody[0] * (z - comZ);
        const vx = velocityBody[0];
        const vy = velocityBody[1];
        const s0 = Math.hypot(vx, vy);
        const s1 = Math.hypot(vx + dvx, vy + dvy);
        const kq = 0.5 * density * cdc * 2 * radius * ds;
        addStrip(z, -kq * (s1 * (vx + dvx) - s0 * vx), -kq * (s1 * (vy + dvy) - s0 * vy));
      }
      for (const [z, slope] of [[0, 1], [length, 1 + fin * 2]]) {
        const kl = 0.5 * density * axialSpeed * area * slope;
        addStrip(z, -kl * omegaBody[1] * (z - comZ), kl * omegaBody[0] * (z - comZ));
      }
    }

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
    OUT.cm = cm;
    OUT.forceBody.set(forceBody);
    OUT.momentBody.set(momentBody);
    return {
      ca,
      cn,
      cm: OUT.cm,
      zCp,
      forceBody,
      momentBody,
      validity,
    };
  };
}
