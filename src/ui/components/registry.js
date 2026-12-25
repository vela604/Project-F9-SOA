/**
 * Components Library (Technology Bay) — Pure Headless Registry Adapter (Zero DOM).
 *
 * Aggregates every canonical hardware catalog in the 3D engine into uniform component-type
 * records matching the Technology Bay schema pattern used by the 2D reference:
 * category, kind, frame, parameterSchema, derived performance and capabilities.
 *
 * Technology Bay is READ-ONLY: parameterized hardware types declare only a schema
 * (`label / key / unit / range`) and never a fixed `.value` or an `editable` flag. The live
 * numeric values for those types are edited on the Vehicle Fleet page instead, through
 * `getFleetHardwareGroups()` below.
 *
 * DESIGN RULE: Display code never branches on a component's `id` — only on generic structure.
 */

import { G0 } from '../../config/constants.js';
import { listMaterials } from '../../parts/materials.js';
import { listPropellants } from '../../parts/propellants.js';
import { listEngines, resolveEngine, engineThrust, engineDryMass, AMBIENT_PRESSURE_PA } from '../../parts/engines.js';
import {
  FAIRING_SPEC,
  GRID_FIN_SPEC,
  INTERSTAGE_SPEC,
  LANDING_LEG_SPEC,
  getHardwareSnapshot,
  saveHardwareOverrides,
  resetHardwareOverrides,
} from '../../config/hardware-specs.js';

export const COMPONENT_CATEGORIES = Object.freeze([
  Object.freeze({ id: 'engineLayout', label: 'Engine Layouts' }),
  Object.freeze({ id: 'recoveryMechanism', label: 'Recovery Mechanisms' }),
  Object.freeze({ id: 'aeroSurface', label: 'Aero Surfaces' }),
  Object.freeze({ id: 'rcsArrangement', label: 'RCS Arrangements' }),
  Object.freeze({ id: 'thruster', label: 'Thrusters' }),
  Object.freeze({ id: 'fuel', label: 'Propellants' }),
  Object.freeze({ id: 'metal', label: 'Materials' }),
  Object.freeze({ id: 'payloadSpace', label: 'Payload Spaces' }),
]);

const fmt = (v, d = 2) => (typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(d)) : null);

/* ── Fixed physical catalogs (Value column) ───────────────────────────── */

function buildThrusterTypes() {
  return listEngines().map((eng) => {
    let resolved = null;
    let thrustVacKn = null;
    let thrustSlKn = null;
    let dryMassKg = null;
    let ispVac = null;
    let ispSl = null;
    try {
      resolved = resolveEngine(eng.id, { acceptLegacy: true });
      if (resolved.veVacMps && resolved.maxMassFlowKgS) {
        const vac = engineThrust(resolved, { massFlowFraction: 1, ambientPressurePa: AMBIENT_PRESSURE_PA.vacuum });
        thrustVacKn = vac.thrustN / 1000;
        ispVac = resolved.veVacMps / G0;
        if (resolved.exitAreaM2) {
          const sl = engineThrust(resolved, { massFlowFraction: 1, ambientPressurePa: AMBIENT_PRESSURE_PA['sea-level'] });
          thrustSlKn = sl.thrustN / 1000;
          ispSl = (sl.thrustN / resolved.maxMassFlowKgS) / G0;
        }
      }
      const dm = engineDryMass(eng.id);
      dryMassKg = dm?.massKg ?? null;
    } catch { /* partial catalog entry renders safely */ }

    const exitDiameterM = resolved?.exitAreaM2
      ? 2 * Math.sqrt(resolved.exitAreaM2 / Math.PI)
      : null;

    return {
      id: eng.id,
      displayName: eng.name ?? eng.id,
      category: 'thruster',
      kind: eng.propellantId ?? 'engine',
      description: eng.cycle ?? eng.description ?? 'Catalog rocket propulsion module.',
      parameterSchema: [
        { label: 'Exhaust velocity (vac)', key: 'veVacMps', unit: 'm/s', value: fmt(resolved?.veVacMps, 1) },
        { label: 'Max mass flow', key: 'maxMassFlowKgS', unit: 'kg/s', value: fmt(resolved?.maxMassFlowKgS, 2) },
        { label: 'Nozzle exit diameter', key: 'exitDiameter', unit: 'm', value: fmt(exitDiameterM, 3) },
        { label: 'Dry mass', key: 'dryMassKg', unit: 'kg', value: fmt(dryMassKg, 0) },
      ],
      derived: [
        { label: 'Thrust (vacuum)', value: thrustVacKn !== null ? `${fmt(thrustVacKn, 1)} kN` : '—' },
        { label: 'Thrust (sea level)', value: thrustSlKn !== null ? `${fmt(thrustSlKn, 1)} kN` : 'vacuum only' },
        { label: 'Isp (vacuum)', value: ispVac !== null ? `${Math.round(ispVac)} s` : '—' },
        { label: 'Isp (sea level)', value: ispSl !== null ? `${Math.round(ispSl)} s` : 'vacuum only' },
      ],
      capabilities: {
        gimbal: Boolean(resolved?.gimbalMaxAngleRad > 0),
        throttleable: Boolean(resolved && resolved.throttleMin < 1),
        restartable: Boolean(resolved?.restartCapable),
      },
    };
  });
}

function buildMaterialTypes() {
  return listMaterials().map((m) => {
    const limit = Array.isArray(m.thermalLimits) && m.thermalLimits.length > 0 ? m.thermalLimits[0] : null;
    return {
      id: m.id,
      displayName: m.name ?? m.id,
      category: 'metal',
      kind: m.status ?? 'material',
      description: m.notes?.[0] ?? m.description ?? 'Canonical structural material record.',
      parameterSchema: [
        { label: 'Density', key: 'densityKgM3', unit: 'kg/m³', value: fmt(m.densityKgM3?.value, 0) },
        { label: 'Yield strength', key: 'yieldStrengthMPa', unit: 'MPa', value: m.yieldStrengthPa?.value ? fmt(m.yieldStrengthPa.value / 1e6, 0) : null },
        { label: 'Thermal limit', key: 'thermalLimitK', unit: 'K', value: fmt(limit?.temperatureK?.value, 0) },
      ],
    };
  });
}

function buildPropellantTypes() {
  return listPropellants().map((p) => ({
    id: p.id,
    displayName: p.name ?? p.id,
    category: 'fuel',
    kind: p.kind ?? 'propellant',
    description: p.mixtureRatio?.referenceEngine
      ? `Reference engine: ${p.mixtureRatio.referenceEngine}`
      : 'Canonical propellant pair.',
    parameterSchema: [
      { label: `Fuel (${p.fuel?.name ?? '—'})`, key: 'fuelDensity', unit: 'kg/m³', value: fmt(p.fuel?.densityKgM3?.value, 0) },
      { label: `Oxidizer (${p.oxidizer?.name ?? 'none'})`, key: 'oxDensity', unit: 'kg/m³', value: fmt(p.oxidizer?.densityKgM3?.value, 0) },
      { label: 'Mixture ratio (O/F)', key: 'mixtureRatio', unit: 'mass', value: fmt(p.mixtureRatio?.value, 2) },
    ],
  }));
}

/* ── Parameterized hardware types (read-only schema, no values) ───────── */

function buildEngineLayoutTypes() {
  return [
    {
      id: 'octaweb-8-plus-1',
      displayName: 'Octaweb 8+1',
      category: 'engineLayout',
      kind: 'ringWithCenter',
      description: 'Nine-engine first-stage thrust structure: 1 center gimbal engine surrounded by 8 outer ring engines at 45° spacing.',
      frame: [
        { label: 'Slots', value: '9 total — 1 center (gimbal) + 8 ring @ 45° spacing' },
        { label: 'Merge topology', value: '4 symmetric pairs' },
        { label: 'Landing burn modes', value: '1-engine center / 3-engine inline / 9-engine ascent' },
      ],
      parameterSchema: [
        { label: 'Ring radius', key: 'ringRadiusM', unit: 'm', min: 0.8, max: 2.0 },
        { label: 'Engine count', key: 'engineCount', unit: 'engines', min: 1, max: 9 },
      ],
      capabilities: { allEngineGimbal: true, engineOutTolerance: true },
    },
    {
      id: 'single-vacuum-center',
      displayName: 'Single Vacuum Center',
      category: 'engineLayout',
      kind: 'singleCenterLayout',
      description: 'One center-mounted vacuum engine for upper-stage or long-coast insertion burns, with no ring engines.',
      frame: [
        { label: 'Slots', value: '1 center vacuum engine' },
        { label: 'Ring engines', value: 'none' },
      ],
      parameterSchema: [
        { label: 'Mount station', key: 'stationFraction', unit: '×H', min: 0.02, max: 0.2 },
        { label: 'Gimbal travel', key: 'gimbalDeg', unit: 'deg', min: 0, max: 10 },
      ],
      capabilities: { vacuumOptimized: true, gimbalCapable: true },
    },
    {
      id: 'tri-core-heavy',
      displayName: 'Tri-Core Heavy',
      category: 'engineLayout',
      kind: 'triCoreCluster',
      description: 'Three parallel cores, each carrying its own Octaweb cluster, joined at the aft and forward attach points.',
      frame: [
        { label: 'Cores', value: '3 (center + 2 side boosters)' },
        { label: 'Total engines', value: '27 — 9 per core' },
        { label: 'Aft attach', value: '2 symmetric side-booster points' },
      ],
      parameterSchema: [
        { label: 'Core count', key: 'coreCount', unit: 'cores', min: 1, max: 3 },
        { label: 'Engines per core', key: 'enginesPerCore', unit: 'engines', min: 1, max: 9 },
        { label: 'Booster separation frame', key: 'separationFrame', unit: 's', min: 50, max: 180 },
      ],
      capabilities: { sideBoosters: true, engineOutTolerance: true },
    },
  ];
}

function buildAeroSurfaceTypes() {
  const live = getHardwareSnapshot().ACTUATOR_SPECS;
  const deploySec = live.gridFinDeploy.maxRate > 0 ? (1 / live.gridFinDeploy.maxRate) : 0;
  return [
    {
      id: 'grid-fin-titanium-b5',
      displayName: 'Cast-Titanium Grid Fins (Block 5)',
      category: 'aeroSurface',
      kind: 'diamondLatticeFin',
      description: 'Hypersonic ±45° cast-titanium diamond lattice aerodynamic control fins. Per-vehicle geometry and deploy rate are edited on the Vehicle Control.',
      frame: [
        { label: 'Planform', value: `${GRID_FIN_SPEC.spanM.toFixed(2)} m × ${GRID_FIN_SPEC.widthM.toFixed(2)} m × ${GRID_FIN_SPEC.depthM.toFixed(2)} m` },
        { label: 'Deploy time (~1/rate)', value: `${deploySec.toFixed(2)} s` },
        { label: 'Stowed aero scale', value: `${Math.round(GRID_FIN_SPEC.stowedDragFactor * 100)}% flush drag → 100% deployed` },
      ],
      parameterSchema: [
        { label: 'Fin span (length)', key: 'spanM', unit: 'm', min: 0.8, max: 3.0 },
        { label: 'Fin width', key: 'widthM', unit: 'm', min: 0.6, max: 2.5 },
        { label: 'Cell depth', key: 'depthM', unit: 'm', min: 0.08, max: 0.45 },
        { label: 'Interstage seam offset', key: 'seamOffsetZ', unit: 'm', min: 0.2, max: 4.5 },
        { label: 'Stowed drag factor', key: 'stowedDragFactor', unit: 'ratio', min: 0.0, max: 1.0 },
        { label: 'Deploy rate', key: 'maxRate', unit: '1/s', min: 0.05, max: 2.0 },
      ],
      capabilities: { stowable: true, aeroControl: true, hypersonicThermal: true },
    },
    {
      id: 'starship-aero-flaps',
      displayName: 'Starship Aero Flaps (Forward / Aft)',
      category: 'aeroSurface',
      kind: 'hingedBodyFlap',
      description: 'Reserved M3 slot for belly-flop atmospheric reentry body flaps (stainless steel + TPS tiles).',
      frame: [
        { label: 'Flap stations', value: 'forward + aft pair' },
        { label: 'Actuation', value: 'independent hinge deflection' },
      ],
      parameterSchema: [
        { label: 'Flap chord', key: 'chordM', unit: 'm', min: 1.5, max: 4.5 },
        { label: 'Max deflection', key: 'maxDeflectDeg', unit: 'deg', min: 0, max: 90 },
      ],
      capabilities: { stowable: false, aeroControl: true, hypersonicThermal: true },
    },
  ];
}

function buildRecoveryTypes() {
  const live = getHardwareSnapshot().ACTUATOR_SPECS;
  const legSec = live.legDeploy.maxRate > 0 ? (1 / live.legDeploy.maxRate) : 0;
  return [
    {
      id: 'swing-out-legs-b5',
      displayName: 'Swing-Out Carbon/Al Landing Legs',
      category: 'recoveryMechanism',
      kind: 'legsOnVehicle',
      description: '4-leg pneumatic telescoping A-frame landing gear hinged at the Octaweb base. Per-vehicle geometry, kinematics and deploy rate are edited on the Vehicle Control.',
      frame: [
        { label: 'Leg count', value: '4 @ 90° spacing' },
        { label: 'Deploy time (~1/rate)', value: `${legSec.toFixed(2)} s` },
        { label: 'Piston geometry', value: `${Math.round(LANDING_LEG_SPEC.pistonHullFraction * 100)}% hull → ${Math.round(LANDING_LEG_SPEC.pistonLegTipFraction * 100)}% tip` },
      ],
      parameterSchema: [
        { label: 'Cowling length', key: 'minCowlingLengthM', unit: 'm', min: 4.0, max: 14.0 },
        { label: 'Piston hull anchor', key: 'pistonHullFraction', unit: 'ratio', min: 0.3, max: 0.95 },
        { label: 'Piston leg attach', key: 'pistonLegTipFraction', unit: 'ratio', min: 0.5, max: 0.99 },
        { label: 'Deploy rate', key: 'maxRate', unit: '1/s', min: 0.05, max: 2.0 },
      ],
      capabilities: { stowable: true, groundContact: true, crushCore: true },
    },
    {
      id: 'catch-fitting-pins',
      displayName: 'Super Heavy Catch Fitting Pins',
      category: 'recoveryMechanism',
      kind: 'catchFittingOnVehicle',
      description: 'Reserved M3 slot for tower-catch load-bearing pins mounted below the forward grid fins.',
      frame: [
        { label: 'Fittings', value: '2 (one per catch side)' },
        { label: 'Mount station', value: 'below forward grid fins' },
      ],
      parameterSchema: [
        { label: 'Pin count', key: 'pinCount', unit: 'count', min: 2, max: 4 },
        { label: 'Mount station', key: 'stationFraction', unit: '×H', min: 0.80, max: 0.96 },
      ],
      capabilities: { stowable: false, towerCatch: true },
    },
    {
      id: 'starship-catch-fittings',
      displayName: 'Starship Forward Catch Fittings',
      category: 'recoveryMechanism',
      kind: 'shipCatchFitting',
      description: 'Low-profile aerodynamic TPS-shrouded catch outgrowths mounted beneath Starship’s forward flaps for Mechazilla upper-stage tower catch.',
      frame: [
        { label: 'Fittings', value: '2 (port & starboard, below forward flaps)' },
        { label: 'Thermal shroud', value: 'matte TPS wedge fairing + forged load lug' },
        { label: 'Mount station', value: 'forward barrel / ogive shoulder transition' },
      ],
      parameterSchema: [
        { label: 'Fitting count', key: 'fittingCount', unit: 'count', min: 2, max: 2 },
        { label: 'Outgrowth span', key: 'outgrowthSpanM', unit: 'm', min: 0.4, max: 1.2 },
        { label: 'Mount station', key: 'stationFraction', unit: '×H', min: 0.65, max: 0.80 },
      ],
      capabilities: { stowable: false, towerCatch: true, hypersonicThermal: true },
    },
  ];
}

function buildRcsTypes() {
  return [
    {
      id: 'cold-gas-n2-interstage',
      displayName: 'Cold-Gas N2 Interstage Pods',
      category: 'rcsArrangement',
      kind: 'cornerPods',
      description: 'Four cold-gas nitrogen thruster pods on the interstage for roll, pitch and yaw authority outside the atmosphere.',
      frame: [
        { label: 'Pods', value: 'c1, c2, c3, c4 (90° spacing)' },
        { label: 'Nozzles per pod', value: '2 (tangential + radial)' },
        { label: 'Propellant', value: 'cold-gas N2' },
      ],
      parameterSchema: [
        { label: 'Pod count', key: 'podCount', unit: 'pods', min: 2, max: 8 },
        { label: 'Nozzles per pod', key: 'nozzlesPerPod', unit: 'nozzles', min: 1, max: 4 },
        { label: 'Thrust per nozzle', key: 'thrustN', unit: 'N', min: 10, max: 2000 },
        { label: 'Station height', key: 'stationFraction', unit: '×H', min: 0.55, max: 0.85 },
      ],
      capabilities: { coldGas: true, vacuumOnly: false, attitudeControl: true },
    },
    {
      id: 'upper-stage-rcs',
      displayName: 'Upper-Stage Reaction Control',
      category: 'rcsArrangement',
      kind: 'ringPods',
      description: 'Ring-mounted upper-stage reaction-control thrusters sized for coast attitude hold and payload pointing.',
      frame: [
        { label: 'Pods', value: '4-pod ring' },
        { label: 'Nozzles per pod', value: '1' },
        { label: 'Mount station', value: 'forward skirt' },
      ],
      parameterSchema: [
        { label: 'Pod count', key: 'podCount', unit: 'pods', min: 2, max: 8 },
        { label: 'Thrust per nozzle', key: 'thrustN', unit: 'N', min: 1, max: 500 },
        { label: 'Ring radius', key: 'ringRadiusM', unit: 'm', min: 0.3, max: 2.0 },
      ],
      capabilities: { coldGas: false, vacuumOnly: true, attitudeControl: true },
    },
  ];
}

function buildPayloadSpaceTypes() {
  return [
    {
      id: 'clamshell-fairing-5m2',
      displayName: '5.2 m Clamshell Payload Fairing',
      category: 'payloadSpace',
      kind: 'ogiveCylinder',
      description: 'Two-piece clamshell payload fairing with an ogive nose, sized for the 5.2 m envelope. Dimensions are edited per vehicle on the Vehicle Control.',
      frame: [
        { label: 'Outer diameter', value: '5.2 m' },
        { label: 'Cylinder length', value: '6.5 m' },
        { label: 'Ogive length', value: '6.6 m' },
        { label: 'Jettison', value: 'two equal clamshell halves' },
      ],
      parameterSchema: [
        { label: 'Outer diameter', key: 'diameterM', unit: 'm', min: 2.0, max: 8.0 },
        { label: 'Cylinder length', key: 'cylinderLengthM', unit: 'm', min: 1.0, max: 12.0 },
        { label: 'Ogive length', key: 'ogiveLengthM', unit: 'm', min: 1.0, max: 14.0 },
        { label: 'Wall thickness', key: 'wallThicknessM', unit: 'm', min: 0.001, max: 0.05 },
      ],
      capabilities: { clamshell: true, jettisonable: true, payloadEnclosure: true },
    },
    {
      id: 'composite-interstage-sleeve',
      displayName: 'Composite Interstage Sleeve',
      category: 'payloadSpace',
      kind: 'compositeSleeve',
      description: 'Carbon-composite interstage overlap sleeve carrying the forward grid fins and the stage-separation interface.',
      frame: [
        { label: 'Visual height', value: `${INTERSTAGE_SPEC.visualMinLengthM.toFixed(2)} m` },
        { label: 'Sleeve radius factor', value: `×${INTERSTAGE_SPEC.sleeveRadiusFactor}` },
        { label: 'Actuator pod station', value: `${INTERSTAGE_SPEC.actuatorPodZ.toFixed(2)} m` },
      ],
      parameterSchema: [
        { label: 'Interstage length', key: 'visualMinLengthM', unit: 'm', min: 4.0, max: 10.0 },
        { label: 'Sleeve radius factor', key: 'sleeveRadiusFactor', unit: 'ratio', min: 0.95, max: 1.10 },
        { label: 'Actuator pod station', key: 'actuatorPodZ', unit: 'm', min: 0.2, max: 3.0 },
      ],
      capabilities: { stageSeparation: true, composite: true, gridFinMount: true },
    },
  ];
}

export function getComponentsByCategory(categoryId) {
  switch (categoryId) {
    case 'engineLayout': return buildEngineLayoutTypes();
    case 'recoveryMechanism': return buildRecoveryTypes();
    case 'aeroSurface': return buildAeroSurfaceTypes();
    case 'rcsArrangement': return buildRcsTypes();
    case 'thruster': return buildThrusterTypes();
    case 'fuel': return buildPropellantTypes();
    case 'metal': return buildMaterialTypes();
    case 'payloadSpace': return buildPayloadSpaceTypes();
    default: return [];
  }
}

/* ── Fleet-only live hardware editor ──────────────────────────────────── */

/**
 * Live-editable SSOT groups used ONLY by the Vehicle Control.
 * Every field reads its current value from the live hardware-specs objects at call time.
 * @returns {Array<{id:string, displayName:string, description:string, fields:Array<object>}>}
 */
export function getFleetHardwareGroups() {
  const liveActuators = getHardwareSnapshot().ACTUATOR_SPECS;
  const dose = (group, subKey, key, label, unit, min, max, step, value) => ({ group, subKey, key, label, unit, min, max, step, value });
  return [
    {
      id: 'gridFins',
      displayName: 'Cast-Titanium Grid Fins',
      description: 'Planform, lattice depth, stowed drag and deploy actuator rate. Applies to 6-DOF aero scaling and the 3D mesh.',
      fields: [
        dose('GRID_FIN_SPEC', null, 'spanM', 'Fin span (length)', 'm', 0.8, 3.0, 0.02, GRID_FIN_SPEC.spanM),
        dose('GRID_FIN_SPEC', null, 'widthM', 'Fin width', 'm', 0.6, 2.5, 0.02, GRID_FIN_SPEC.widthM),
        dose('GRID_FIN_SPEC', null, 'depthM', 'Cell depth', 'm', 0.08, 0.45, 0.01, GRID_FIN_SPEC.depthM),
        dose('GRID_FIN_SPEC', null, 'seamOffsetZ', 'Interstage seam offset', 'm', 0.2, 4.5, 0.02, GRID_FIN_SPEC.seamOffsetZ),
        dose('GRID_FIN_SPEC', null, 'stowedDragFactor', 'Stowed drag factor', 'ratio', 0.0, 1.0, 0.01, GRID_FIN_SPEC.stowedDragFactor),
        dose('ACTUATOR_SPECS', 'gridFinDeploy', 'maxRate', 'Deploy rate', '1/s', 0.05, 2.0, 0.01, liveActuators.gridFinDeploy.maxRate),
      ],
    },
    {
      id: 'landingLegs',
      displayName: 'Swing-Out Landing Legs',
      description: 'Cowling length, piston anchors and deploy actuator rate. Applies to leg kinematics and ground contact.',
      fields: [
        dose('LANDING_LEG_SPEC', null, 'minCowlingLengthM', 'Cowling length', 'm', 4.0, 14.0, 0.1, LANDING_LEG_SPEC.minCowlingLengthM),
        dose('LANDING_LEG_SPEC', null, 'pistonHullFraction', 'Piston hull anchor', 'ratio', 0.3, 0.95, 0.01, LANDING_LEG_SPEC.pistonHullFraction),
        dose('LANDING_LEG_SPEC', null, 'pistonLegTipFraction', 'Piston leg attach', 'ratio', 0.5, 0.99, 0.01, LANDING_LEG_SPEC.pistonLegTipFraction),
        dose('ACTUATOR_SPECS', 'legDeploy', 'maxRate', 'Deploy rate', '1/s', 0.05, 2.0, 0.01, liveActuators.legDeploy.maxRate),
      ],
    },
    {
      id: 'interstageFairing',
      displayName: 'Interstage & Fairing',
      description: 'Interstage sleeve length, fairing overlap and boat-tail profile. Applies to the 3D hull and separation visuals.',
      fields: [
        dose('INTERSTAGE_SPEC', null, 'visualMinLengthM', 'Interstage length', 'm', 4.0, 10.0, 0.1, INTERSTAGE_SPEC.visualMinLengthM),
        dose('FAIRING_SPEC', null, 'visualOverlapDropM', 'Fairing S2 overlap', 'm', 0.0, 4.0, 0.1, FAIRING_SPEC.visualOverlapDropM),
        dose('FAIRING_SPEC', null, 'boatTailRadiusFactor', 'Boat-tail ratio', 'ratio', 0.15, 0.80, 0.02, FAIRING_SPEC.boatTailRadiusFactor),
      ],
    },
  ];
}

/**
 * Apply a batch of live SSOT field updates and persist the resulting snapshot.
 * Each update: { group, subKey?, key, value }.
 */
export function commitComponentFieldUpdates(updates, storage = null) {
  const patch = {};
  for (const u of updates) {
    if (!Number.isFinite(u.value)) continue;
    patch[u.group] ??= {};
    if (u.subKey) {
      patch[u.group][u.subKey] ??= {};
      patch[u.group][u.subKey][u.key] = u.value;
    } else {
      patch[u.group][u.key] = u.value;
    }
  }
  return saveHardwareOverrides(patch, storage);
}

export { resetHardwareOverrides };
