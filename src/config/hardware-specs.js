/**
 * Single Source of Truth (SSOT) for shared vehicle hardware, actuator, and visual-alignment specs.
 *
 * Every simulation, aerodynamic, camera, and 3D rendering module imports shared vehicle hardware
 * parameters from here instead of duplicating magic numbers across files. The Components Library
 * (Technology Bay) updates these live specs via saveHardwareOverrides() and persists them to
 * localStorage so edits automatically apply to both 6-DOF physics and 3D rendering.
 */

import { DEFAULTS } from './constants.js';

const deg2rad = (d) => (d * Math.PI) / (DEFAULTS.angles.fullTurnDeg / 2);

export const HARDWARE_OVERRIDES_KEY = 'f9soa.hardwareOverrides.v1';

const deepFreeze = (obj) => {
  if (!obj || typeof obj !== 'object') return obj;
  Object.freeze(obj);
  for (const v of Object.values(obj)) deepFreeze(v);
  return obj;
};

const deepClone = (obj) => JSON.parse(JSON.stringify(obj));

/** Immutable canonical defaults for all shared hardware specs. */
export const HARDWARE_DEFAULTS = deepFreeze({
  ACTUATOR_SPECS: {
    legDeploy: {
      kind: 'leg',
      domain: 'fraction',
      min: 0,
      max: 1,
      maxRate: 0.25,
      maxAccel: 1.0,
      initial: 0,
    },
    gridFinDeploy: {
      kind: 'gridFinDeploy',
      domain: 'fraction',
      min: 0,
      max: 1,
      maxRate: 0.22,
      maxAccel: 1.0,
      initial: 0,
    },
    gridFinDeflect: {
      kind: 'gridFin',
      domain: 'angle',
      min: -deg2rad(20),
      max: deg2rad(20),
      maxRate: deg2rad(40),
      maxAccel: deg2rad(200),
      initial: 0,
    },
  },
  GRID_FIN_SPEC: {
    spanM: 1.82,
    widthM: 1.38,
    depthM: 0.22,
    seamOffsetZ: 0.78,
    clevisStandoffM: 0.07,
    wallM: 0.030,
    ribM: 0.020,
    stowedDragFactor: 0.06,
  },
  LANDING_LEG_SPEC: {
    hingeBaseZ: 0.45,
    cowlingLengthScale: 1.14,
    minCowlingLengthM: 8.4,
    pistonHullFraction: 0.52,
    visualDeployedTilt: 1.16,
    pistonLegTipFraction: 0.94,
    footReachFactor: 1.03,
    footPadDropM: 0.21,
  },
  INTERSTAGE_SPEC: {
    visualMinLengthM: 6.5,
    sleeveRadiusFactor: 1.008,
    actuatorPodZ: 0.78,
  },
  FAIRING_SPEC: {
    visualOverlapDropM: 0,
    boatTailRadiusFactor: 0.30,
    boatTailMaxCylinderFraction: 0.18,
    noseCapRadiusFactor: 0.25,
    noseconeCapRadiusFactor: 0.30,
    s2RadiusRatio: 0.704,
  },
  ENGINE_VISUAL_SPEC: {
    nozzleLengthFactor: 2.2,
    vacuumBellRadiusM: 0.75,
    vacuumMountLiftMaxM: 2.55,
  },
  TANK_ROLE_THRESHOLDS: {
    s1SkirtMinM: 2.0,
    s1LoxMinM: 20.0,
    s1Rp1MinM: 10.0,
  },
});

/**
 * Immutable canonical physics specs. ACTUATOR_SPECS is the deep-frozen defaults record itself:
 * runtime edits are persisted as overrides and resolved into snapshots, never written here.
 */
export const ACTUATOR_SPECS = HARDWARE_DEFAULTS.ACTUATOR_SPECS;

/** Live visual SSOT objects imported by cameras, 3D renderers and UI controls. */
export const GRID_FIN_SPEC = deepClone(HARDWARE_DEFAULTS.GRID_FIN_SPEC);
export const LANDING_LEG_SPEC = deepClone(HARDWARE_DEFAULTS.LANDING_LEG_SPEC);
export const INTERSTAGE_SPEC = deepClone(HARDWARE_DEFAULTS.INTERSTAGE_SPEC);
export const FAIRING_SPEC = deepClone(HARDWARE_DEFAULTS.FAIRING_SPEC);
export const ENGINE_VISUAL_SPEC = deepClone(HARDWARE_DEFAULTS.ENGINE_VISUAL_SPEC);
export const TANK_ROLE_THRESHOLDS = deepClone(HARDWARE_DEFAULTS.TANK_ROLE_THRESHOLDS);

const LIVE_GROUPS = {
  GRID_FIN_SPEC,
  LANDING_LEG_SPEC,
  INTERSTAGE_SPEC,
  FAIRING_SPEC,
  ENGINE_VISUAL_SPEC,
  TANK_ROLE_THRESHOLDS,
};

/** Mutable runtime override ledger, persisted by saveHardwareOverrides(). */
let userOverrides = {};

function mergeNumeric(target, defaults, patch) {
  if (!patch || typeof patch !== 'object') return;
  for (const [k, defVal] of Object.entries(defaults)) {
    if (!Object.hasOwn(patch, k)) continue;
    const val = patch[k];
    if (typeof defVal === 'number' && typeof val === 'number' && Number.isFinite(val)) {
      target[k] = val;
    } else if (defVal && typeof defVal === 'object' && val && typeof val === 'object') {
      mergeNumeric(target[k], defVal, val);
    }
  }
}

function mergeNumericOverride(target, defaults, patch) {
  if (!patch || typeof patch !== 'object') return;
  for (const [k, defVal] of Object.entries(defaults)) {
    if (!Object.hasOwn(patch, k)) continue;
    const val = patch[k];
    if (typeof defVal === 'number' && typeof val === 'number' && Number.isFinite(val)) {
      target[k] = val;
    } else if (defVal && typeof defVal === 'object' && val && typeof val === 'object' && !Array.isArray(val)) {
      if (!target[k] || typeof target[k] !== 'object') target[k] = {};
      mergeNumericOverride(target[k], defVal, val);
    }
  }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function validateHardwareGroup(patch, defaults, prefix) {
  if (!isPlainObject(patch)) {
    throw new RangeError(`hardwareOverrides group "${prefix}" must be a plain object`);
  }
  for (const [key, value] of Object.entries(patch)) {
    const path = `${prefix}.${key}`;
    if (!Object.hasOwn(defaults, key)) {
      throw new RangeError(`unknown hardwareOverrides key "${path}"; expected one of ${Object.keys(defaults).join(', ')}`);
    }
    const def = defaults[key];
    if (typeof def === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new RangeError(`hardwareOverrides "${path}" must be a finite number`);
      }
    } else if (def && typeof def === 'object') {
      validateHardwareGroup(value, def, path);
    }
  }
}

/**
 * Resolve the full hardware spec set for a given overrides payload without mutating any live
 * object. Returns a deep-frozen snapshot (safe to embed in a run manifest).
 * With `strict: true`, unknown groups/keys and non-finite numeric leaves throw RangeError.
 */
export function resolveHardwareSpecs(overrides = null, { strict = false } = {}) {
  const snapshot = deepClone(HARDWARE_DEFAULTS);
  if (strict && overrides !== null && overrides !== undefined) {
    if (!isPlainObject(overrides)) throw new RangeError('hardwareOverrides must be a plain object');
    for (const [groupName, patch] of Object.entries(overrides)) {
      if (!Object.hasOwn(HARDWARE_DEFAULTS, groupName)) {
        throw new RangeError(`unknown hardwareOverrides group "${groupName}"; expected one of ${Object.keys(HARDWARE_DEFAULTS).join(', ')}`);
      }
      validateHardwareGroup(patch, HARDWARE_DEFAULTS[groupName], groupName);
    }
  }
  if (isPlainObject(overrides)) {
    for (const [groupName, defGroup] of Object.entries(HARDWARE_DEFAULTS)) {
      if (isPlainObject(overrides[groupName])) mergeNumeric(snapshot[groupName], defGroup, overrides[groupName]);
    }
  }
  return deepFreeze(snapshot);
}

export function getHardwareSnapshot() {
  return resolveHardwareSpecs(userOverrides);
}

export function resetHardwareOverrides(storage = null) {
  userOverrides = {};
  for (const [groupName, defGroup] of Object.entries(LIVE_GROUPS)) {
    mergeNumeric(defGroup, HARDWARE_DEFAULTS[groupName], HARDWARE_DEFAULTS[groupName]);
  }
  if (storage && typeof storage.setItem === 'function') {
    try { storage.setItem(HARDWARE_OVERRIDES_KEY, '{}'); } catch { /* ignore */ }
  }
  return getHardwareSnapshot();
}

export function applyHardwareOverrides(overrides) {
  if (!isPlainObject(overrides)) return getHardwareSnapshot();
  for (const [groupName, defGroup] of Object.entries(HARDWARE_DEFAULTS)) {
    const patch = overrides[groupName];
    if (!isPlainObject(patch)) continue;
    const next = {};
    if (isPlainObject(userOverrides[groupName])) mergeNumericOverride(next, defGroup, userOverrides[groupName]);
    mergeNumericOverride(next, defGroup, patch);
    userOverrides[groupName] = next;
    if (Object.hasOwn(LIVE_GROUPS, groupName)) {
      mergeNumeric(LIVE_GROUPS[groupName], defGroup, patch);
    }
  }
  return getHardwareSnapshot();
}

export function saveHardwareOverrides(overrides, storage = null) {
  const snap = applyHardwareOverrides(overrides);
  if (storage && typeof storage.setItem === 'function') {
    try { storage.setItem(HARDWARE_OVERRIDES_KEY, JSON.stringify(snap)); } catch { /* ignore */ }
  }
  return snap;
}

export function loadHardwareOverrides(storage = null) {
  if (!storage || typeof storage.getItem !== 'function') return getHardwareSnapshot();
  try {
    const raw = storage.getItem(HARDWARE_OVERRIDES_KEY);
    if (!raw) return getHardwareSnapshot();
    const parsed = JSON.parse(raw);
    return applyHardwareOverrides(parsed);
  } catch {
    return getHardwareSnapshot();
  }
}

/**
 * Deployed footpad stance, shared by the contact model and the 3D mesh so both touch the ground at
 * the same place. `radius` is from the vehicle axis; `drop` is how far the pad underside sits below
 * the aft skirt plane (z = 0).
 */
export function legFootStance({ attachRadius, legLength, deployedTilt }, spec = HARDWARE_DEFAULTS.LANDING_LEG_SPEC) {
  const cowlingLength = Math.max(spec.minCowlingLengthM, legLength * spec.cowlingLengthScale);
  const reach = cowlingLength * spec.footReachFactor;
  return {
    cowlingLength,
    reach,
    radius: attachRadius + reach * Math.sin(deployedTilt),
    drop: reach * Math.cos(deployedTilt) + spec.footPadDropM - spec.hingeBaseZ,
  };
}
