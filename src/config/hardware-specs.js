/**
 * Single Source of Truth (SSOT) for shared vehicle hardware, actuator, and visual-alignment specs.
 *
 * Every simulation, aerodynamic, camera, and 3D rendering module imports shared vehicle hardware
 * parameters from here instead of duplicating magic numbers across files. Future Technology Bay
 * editors can read/override these specs from one canonical place without breaking module sync.
 */

import { DEFAULTS } from './constants.js';

const deg2rad = (d) => (d * Math.PI) / (DEFAULTS.angles.fullTurnDeg / 2);

/** Deterministic actuator rate/accel limits (S14 + M1-FIX-13). */
export const ACTUATOR_SPECS = Object.freeze({
  /** Landing leg deployment: fraction domain [0, 1], ~4.25 s deploy time. */
  legDeploy: Object.freeze({
    kind: 'leg',
    domain: 'fraction',
    min: 0,
    max: 1,
    maxRate: 0.25,
    maxAccel: 1.0,
    initial: 0,
  }),
  /** Grid-fin stow/deploy hinge: fraction domain [0, 1], ~4.55 s real Falcon 9 Block 5 deploy time. */
  gridFinDeploy: Object.freeze({
    kind: 'gridFinDeploy',
    domain: 'fraction',
    min: 0,
    max: 1,
    maxRate: 0.22,
    maxAccel: 1.0,
    initial: 0,
  }),
  /** Grid-fin aerodynamic steering deflection: ±20 deg, 40 deg/s, 200 deg/s^2. */
  gridFinDeflect: Object.freeze({
    kind: 'gridFin',
    domain: 'angle',
    min: -deg2rad(20),
    max: deg2rad(20),
    maxRate: deg2rad(40),
    maxAccel: deg2rad(200),
    initial: 0,
  }),
});

/** Falcon 9 Block 5 cast-titanium grid-fin structural & aerodynamic coupling specs. */
export const GRID_FIN_SPEC = Object.freeze({
  spanM: 1.82,
  widthM: 1.38,
  depthM: 0.22,
  seamOffsetZ: 0.78,
  clevisStandoffM: 0.07,
  wallM: 0.030,
  ribM: 0.020,
  /** Residual flush parasitic drag fraction when stowed flat against the interstage (0.06 = 6%). */
  stowedDragFactor: 0.06,
});

/** Falcon 9 Block 5 landing leg visual cowling & 2-point telescoping piston geometry ratios. */
export const LANDING_LEG_SPEC = Object.freeze({
  hingeBaseZ: 0.45,
  cowlingLengthScale: 1.14,
  minCowlingLengthM: 8.4,
  pistonHullFraction: 0.65,
  pistonLegTipFraction: 0.94,
});

/** Falcon 9 Block 5 carbon interstage visual sleeve specs. */
export const INTERSTAGE_SPEC = Object.freeze({
  visualMinLengthM: 6.5,
  sleeveRadiusFactor: 1.008,
  actuatorPodZ: 0.78,
});

/** Falcon 9 13.1 m payload fairing visual profile & boat-tail specs. */
export const FAIRING_SPEC = Object.freeze({
  visualOverlapDropM: 2.4,
  boatTailRadiusFactor: 0.30,
  boatTailMaxCylinderFraction: 0.18,
  noseCapRadiusFactor: 0.25,
  noseconeCapRadiusFactor: 0.16,
  s2RadiusRatio: 0.704,
});

/** Engine bell & tank-role visual thresholds. */
export const ENGINE_VISUAL_SPEC = Object.freeze({
  nozzleLengthFactor: 2.4,
  vacuumBellRadiusM: 0.75,
  vacuumMountLiftMaxM: 2.55,
});

export const TANK_ROLE_THRESHOLDS = Object.freeze({
  s1SkirtMinM: 2.0,
  s1LoxMinM: 20.0,
  s1Rp1MinM: 10.0,
});
