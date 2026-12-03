// Tanks: pressure-sized shells, domes, baffles, ullage and per-tank propellant masses.
// Plan §4.4 (every tank holds its own fuel/oxidizer/ullage masses) and §5 layer 1
// (wall thickness from pressure, radius and allowable stress). S06a.
//
// A tank is data: a parameter set (radius, barrel, dome heights, MEOP, safety factor,
// allowable fraction, minimum gauge, baffle plate thickness), a material id, a propellant
// id, the contents, baffle positions and an ullage-gas record. Nothing branches on a part
// id or role string; the model asks the catalogs for material and propellant records.
//
// Axial datum: z = 0 is the extreme aft point of the tank. The aft dome (if any) runs from
// z = 0 to its base plane, then the barrel, then the forward dome. Dry mass, propellant
// layers and the ullage gas are all reported in this frame as
//   { mass, centroidZ, inertia: { Ixx, Iyy, Izz } }
// with the symmetry axis along +Z, ready for the vehicle mass-properties pass (S08).
//
// Wall sizing (membrane only), per segment, with sigma_allow = yield x
// allowableFractionOfYield or an explicit `allowableStressPa`, and SF = wallSafetyFactor:
//   barrel   t = p r / sigma_allow * SF
//   dome     ellipsoid of revolution with equatorial radius a and axial height b,
//            parameterised from the apex (theta = 0) to the equator (theta = pi/2) by
//              r = a sin(theta),  z = b (1 - cos(theta))
//              Q(theta) = sqrt(a^2 cos^2(theta) + b^2 sin^2(theta))
//            Vertical equilibrium of the cap and normal equilibrium of the shell give
//              N_phi   = p a Q / (2 b)                    [N/m, tension]
//              N_theta = (p a / b) (Q - a^2 / (2 Q))
//            so the meridional resultant is NOT constant along the meridian:
//              apex    N_phi = N_theta = p a^2 / (2 b)
//              equator N_phi = p a / 2,  N_theta = p a (1 - a^2 / (2 b^2))
//            A shallow dome (b < a) has its largest meridional resultant at the apex,
//            a/b times the equatorial value; a deep dome (b > a) is governed by the
//            equatorial hoop. The dome is therefore sized on the largest tensile resultant
//            over the complete meridian, t = max(N) * SF / sigma_allow, not on the equator
//            alone. (Derivation checked in tests by direct cap equilibrium and by
//            independent closed forms.)
//   A shallow dome has N_theta < 0 near the equator when b < a / sqrt(2): the shell is in
//   circumferential compression there. The model sizes only the tensile membrane state and
//   reports the compression band plus `knuckleCheckRequired`; it does NOT size the dome
//   against axisymmetric buckling or the knuckle/ring bending that compression implies.
//
// Failure modes outside this model (S06a), stated so nothing is silently claimed:
//   - buckling (axial compression, external pressure, dome knuckle), including the
//     compressive hoop of shallow domes;
//   - flat bulkheads (plate bending, edge restraint, deflection): a flat bulkhead keeps a
//     mass placeholder thickness and is reported `pressureQualified: false`, never as a
//     successful pressure design;
//   - welds, weld lands, local stress concentrations, fatigue, fracture, thermal stress;
//   - pressurisation loads on internal structure, slosh dynamics and baffle loads;
//   - the thin-wall idealisation (areal wall mass, uniform thickness per segment) and the
//     inner-dome offset approximation documented at `buildGeometry`.
//
// Fluid model: the geometric cavity is the inner body of revolution. Solid baffle plates
// occupy part of it, so the fluid-available volume is cavity minus baffle solid volume:
//   V_cavity = V_liquid + V_ullage + V_baffle   (non-overlapping physical volumes)
// `fillFraction` is liquid volume / fluid-available volume, not / geometric cavity volume.
// Baffles are annular plates: their central opening stays fluid, the annulus is solid.
//
// Mass properties are thin-wall (areal) for shells and solid for bulkhead/baffle plates.
// Propellant layers fill the fluid-available region from the aft end upward, so a partially
// filled tank has a physically placed centroid instead of a uniform lump.

import { DEFAULTS } from '../config/constants.js';
import { resolveParams, defineSchema, isPlainObject } from './schema.js';
import { getMaterial } from './materials.js';
import { getPropellant, gasDensityKgM3 } from './propellants.js';
import {
  cylinder,
  ellipsoidDome,
  ring,
  createBodyOfRevolution,
  combineMassProperties,
  subtractMassProperties,
} from '../math/geometry.js';

const COMPONENTS = Object.freeze(['fuel', 'oxidizer']);
const LIQUID_PHASE = 'liquid';
const GAS_PHASE = 'gas';
// Documented validity limit of the scaled-ellipsoid inner dome. At t / min(a, b) = 0.02 the
// cavity volume error stays below ~0.3% for representative domes (measured in tests: 0.30%
// for a 1.83 m / 0.61 m dome, 0.15% for 1.0 m / 0.5 m); above it the approximation is
// reported as outside its thin-wall limit.
const INNER_OFFSET_THIN_WALL_LIMIT = 0.02;

/** Editable tank parameters (S05-A schema: SI storage, display units for humans). */
export const TANK_PARAMS = defineSchema({
  outerRadius: { unit: 'm', min: 0.02, max: 20, default: 1.83, label: 'Barrel outer radius' },
  barrelLength: { unit: 'm', min: 0, max: 100, default: 10, label: 'Cylindrical barrel length' },
  aftDomeHeight: { unit: 'm', min: 0, max: 20, default: 0, label: 'Aft dome height', description: '0 gives a flat aft bulkhead (not pressure-sized; see the module header)' },
  forwardDomeHeight: { unit: 'm', min: 0, max: 20, default: 0, label: 'Forward dome height', description: '0 gives a flat forward bulkhead (not pressure-sized; see the module header)' },
  meop: { unit: 'Pa', display: 'bar', min: 0, max: 2e7, default: 3e5, label: 'Maximum expected operating pressure' },
  wallSafetyFactor: { unit: '-', min: 1, max: 3, default: 1.5, label: 'Wall safety factor' },
  allowableFractionOfYield: { unit: '-', min: 0.1, max: 1, default: 0.6, label: 'Allowable fraction of yield strength' },
  minimumWallThickness: { unit: 'm', display: 'mm', min: 0, max: 0.05, default: 0.002, label: 'Minimum gauge thickness' },
  baffleThickness: { unit: 'm', display: 'mm', min: 0, max: 0.05, default: 0.004, label: 'Baffle plate thickness', description: '0 means no baffles may be specified' },
});

function text(value, name) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${name}: must be a non-empty string, got ${value}`);
  }
  return value;
}

function positive(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name}: must be a finite number > 0, got ${value}`);
  }
  return value;
}

function nonNegative(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name}: must be a finite number >= 0, got ${value}`);
  }
  return value;
}

function freezeDeep(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
}

function resolveMaterial(materialId, id) {
  const key = text(materialId, `tank "${id}".material`);
  const material = getMaterial(key);
  if (!material) throw new RangeError(`tank "${id}": there is no material with id "${key}"`);
  return material;
}

function resolvePropellant(propellantId, id) {
  const key = text(propellantId, `tank "${id}".propellant`);
  const propellant = getPropellant(key);
  if (!propellant) throw new RangeError(`tank "${id}": there is no propellant with id "${key}"`);
  return propellant;
}

/**
 * Allowable stress [Pa]: an explicit design allowable, or catalog yield strength scaled by
 * the tank's allowable fraction. Catalog strengths are typical/reported values, so the
 * fraction is always explicit data.
 */
function designAllowable(params, material, explicit, id) {
  if (explicit !== undefined) {
    positive(explicit, `tank "${id}".allowableStressPa`);
    return Object.freeze({ stressPa: explicit, source: 'explicit allowableStressPa' });
  }
  const yieldPa = material.yieldStrengthPa?.value ?? null;
  if (yieldPa === null || !(yieldPa > 0)) {
    throw new RangeError(
      `tank "${id}": material "${material.id}" has no yield strength in the catalog; pass allowableStressPa (a design allowable, not a typical strength)`,
    );
  }
  return Object.freeze({
    stressPa: yieldPa * params.allowableFractionOfYield,
    source: `materials "${material.id}" yieldStrengthPa x allowableFractionOfYield`,
  });
}

/** Barrel membrane sizing: hoop stress governs, t = p r / sigma_allow * SF (Plan §5). */
function sizeBarrel({ params, allowable }) {
  const membrane = (params.meop * params.outerRadius * params.wallSafetyFactor) / allowable.stressPa;
  const thickness = Math.max(membrane, params.minimumWallThickness);
  const hoopStressPa = thickness > 0 ? (params.meop * params.outerRadius) / thickness : 0;
  return Object.freeze({
    kind: 'barrel',
    pressureQualified: true,
    membraneThickness: membrane,
    thickness,
    governing: membrane >= params.minimumWallThickness ? 'membrane' : 'minimumGauge',
    hoopStressPa,
    axialStressPa: hoopStressPa / 2,
  });
}

/**
 * Complete meridional and circumferential membrane resultants of a thin ellipsoidal dome
 * under uniform internal pressure, in [N/m] (positive = tension).
 *
 * With a = equatorial radius, b = axial height, theta in [0, pi/2] measuring from the apex:
 *   Q(theta)      = sqrt(a^2 cos^2(theta) + b^2 sin^2(theta))
 *   N_phi(theta)  = p a Q / (2 b)              cap vertical equilibrium
 *   N_theta(theta)= (p a / b)(Q - a^2 / (2 Q))  normal equilibrium, R_phi = Q^3/(a b)
 * Both are exact for the membrane state; they are returned with their distributions so
 * callers can see where the governing point is instead of trusting a single station.
 * Exported for review and tests; tank sizing uses `maxTension`.
 */
export function ellipsoidDomeMembraneForces({ pressure, radius, height } = {}) {
  positive(pressure, 'ellipsoidDomeMembraneForces.pressure');
  positive(radius, 'ellipsoidDomeMembraneForces.radius');
  positive(height, 'ellipsoidDomeMembraneForces.height');
  const a = radius;
  const b = height;
  const meridionalAt = (theta) => {
    const q = Math.hypot(a * Math.cos(theta), b * Math.sin(theta));
    return (pressure * a * q) / (2 * b);
  };
  const hoopAt = (theta) => {
    const q = Math.hypot(a * Math.cos(theta), b * Math.sin(theta));
    return (pressure * a / b) * (q - (a * a) / (2 * q));
  };
  const apexMeridional = meridionalAt(0);
  const apexHoop = hoopAt(0);
  const equatorMeridional = meridionalAt(Math.PI / 2);
  const equatorHoop = hoopAt(Math.PI / 2);

  // b < a  : Q falls from a to b, so both resultants peak at the apex and the hoop falls
  //          monotonically to the equator (where it may be compressive).
  // b >= a : Q rises from a to b, so both resultants peak at the equator.
  const oblate = b < a;
  const maxMeridional = oblate ? apexMeridional : equatorMeridional;
  const maxHoopTension = oblate ? apexHoop : equatorHoop;
  const maxTension = Math.max(maxMeridional, maxHoopTension);
  const hoopInCompression = equatorHoop < 0;
  let compressionStartAngleRad = null;
  if (hoopInCompression) {
    // N_theta < 0 where Q^2 < a^2 / 2. With Q^2 = a^2 cos^2 + b^2 sin^2 this gives
    // cos^2(theta_c) = (a^2/2 - b^2) / (a^2 - b^2); valid for b < a, which compression implies.
    const cosSquared = (a * a / 2 - b * b) / (a * a - b * b);
    compressionStartAngleRad = Math.acos(Math.sqrt(Math.min(1, Math.max(0, cosSquared))));
  }
  return Object.freeze({
    pressurePa: pressure,
    equatorialRadius: a,
    polarRadius: b,
    oblate,
    meridionalAt,
    hoopAt,
    apex: Object.freeze({ meridional: apexMeridional, hoop: apexHoop }),
    equator: Object.freeze({ meridional: equatorMeridional, hoop: equatorHoop }),
    maxMeridional,
    maxMeridionalLocation: oblate ? 'apex' : 'equator',
    maxHoopTension,
    maxTension,
    governingLocation: oblate ? 'apex' : 'equator',
    minHoop: equatorHoop,
    hoopInCompression,
    compressionStartAngleRad,
    compressionEndAngleRad: hoopInCompression ? Math.PI / 2 : null,
  });
}

/** Ellipsoidal dome sizing on the governing tensile resultant over the full meridian. */
function sizeDome({ params, allowable, radius, height, kind }) {
  const forces = ellipsoidDomeMembraneForces({
    pressure: params.meop,
    radius,
    height,
  });
  const membrane = (forces.maxTension * params.wallSafetyFactor) / allowable.stressPa;
  const thickness = Math.max(membrane, params.minimumWallThickness);
  return Object.freeze({
    kind,
    pressureQualified: true,
    radius,
    height,
    apexMeridionalForcePerMetre: forces.apex.meridional,
    apexHoopForcePerMetre: forces.apex.hoop,
    equatorMeridionalForcePerMetre: forces.equator.meridional,
    equatorHoopForcePerMetre: forces.equator.hoop,
    meridionalForcePerMetre: forces.maxMeridional,
    hoopForcePerMetre: forces.maxHoopTension,
    governingForcePerMetre: forces.maxTension,
    governingLocation: forces.governingLocation,
    hoopInCompression: forces.hoopInCompression,
    compressionStartAngleDeg: forces.compressionStartAngleRad === null
      ? null
      : (forces.compressionStartAngleRad * 180) / Math.PI,
    membraneThickness: membrane,
    thickness,
    governing: membrane >= params.minimumWallThickness ? 'membrane' : 'minimumGauge',
    governingMembraneStressPa: thickness > 0 ? forces.maxTension / thickness : 0,
    knuckleCheckRequired: forces.hoopInCompression,
  });
}

/**
 * Flat circular bulkhead. Plate bending under pressure depends on the edge restraint,
 * plate material behaviour and a deflection criterion, none of which S06a establishes, so
 * no plate-sizing model is claimed. The plate keeps a mass placeholder thickness (the
 * barrel membrane thickness) and is reported as NOT pressure-qualified.
 */
function flatBulkhead({ id, thickness, radius, pressure }) {
  return Object.freeze({
    id,
    kind: 'flatBulkhead',
    thickness,
    radius,
    designPressurePa: pressure,
    pressureQualified: false,
    sizingBasis: 'unqualified-mass-placeholder',
    note: `flat circular bulkhead: plate bending, edge restraint and deflection are not modelled; the ${thickness} m thickness is the barrel membrane thickness reused for mass only, not a pressure design`,
  });
}

function sizeWall({ params, allowable }) {
  const barrel = sizeBarrel({ params, allowable });
  const { outerRadius: radius, aftDomeHeight, forwardDomeHeight, meop } = params;
  const aftDome = aftDomeHeight > 0
    ? sizeDome({ params, allowable, radius, height: aftDomeHeight, kind: 'aftDome' })
    : null;
  const forwardDome = forwardDomeHeight > 0
    ? sizeDome({ params, allowable, radius, height: forwardDomeHeight, kind: 'forwardDome' })
    : null;
  const aftBulkhead = aftDome === null
    ? flatBulkhead({ id: 'aftBulkhead', thickness: barrel.thickness, radius, pressure: meop })
    : null;
  const forwardBulkhead = forwardDome === null
    ? flatBulkhead({ id: 'forwardBulkhead', thickness: barrel.thickness, radius, pressure: meop })
    : null;

  const warnings = [];
  for (const [name, dome] of [['aftDome', aftDome], ['forwardDome', forwardDome]]) {
    if (dome && dome.hoopInCompression) {
      warnings.push(
        `${name}: circumferential membrane compression from theta = ${dome.compressionStartAngleDeg.toFixed(1)} deg to 90 deg; dome buckling and knuckle bending are not modelled`,
      );
    }
  }
  for (const plate of [aftBulkhead, forwardBulkhead]) {
    if (plate) warnings.push(`${plate.id}: not pressure-sized (${plate.sizingBasis}); mass-only placeholder thickness`);
  }
  return Object.freeze({
    barrel,
    aftDome,
    forwardDome,
    aftBulkhead,
    forwardBulkhead,
    fullyPressureQualified: warnings.length === 0,
    warnings: Object.freeze(warnings),
  });
}

/**
 * Outer body, inner cavity and flat bulkhead plates.
 *
 * Inner dome approximation: the cavity dome is the ellipsoid with semi-axes (a - t, b - t)
 * and its apex pulled in by t, which matches a true inward normal offset exactly at the apex
 * and at the equator but is NOT the exact offset in between (the normal offset of an
 * ellipse is not an ellipse). It is a thin-wall approximation: the cavity-volume error is
 * zero for a sphere and stays below ~0.15% for representative domes at t / min(a, b) = 0.01
 * (tests quantify it against a numerically integrated exact offset). `innerOffset` reports
 * the ratio and whether it is inside the documented limit (INNER_OFFSET_THIN_WALL_LIMIT).
 *
 * A zero dome height is a flat bulkhead: its plate is part of the dry structure, and the
 * cavity ends at the plate's inner face. The plate thickness is a mass placeholder only.
 */
function buildGeometry({ params, wall, id }) {
  const radius = params.outerRadius;
  const barrelLength = params.barrelLength;
  const aftHeight = params.aftDomeHeight;
  const forwardHeight = params.forwardDomeHeight;
  const zBarrel = aftHeight;
  const zForwardBase = zBarrel + barrelLength;

  const outerShapes = [];
  const shells = [];
  if (aftHeight > 0) {
    const shape = ellipsoidDome({ radius, height: aftHeight, direction: 'aft', z: 0 });
    outerShapes.push(shape);
    shells.push({ id: 'aftDome', shape, thickness: wall.aftDome.thickness, pressureQualified: true });
  }
  if (barrelLength > 0) {
    const shape = cylinder({ radius, length: barrelLength, z: zBarrel });
    outerShapes.push(shape);
    shells.push({ id: 'barrel', shape, thickness: wall.barrel.thickness, pressureQualified: true });
  }
  if (forwardHeight > 0) {
    const shape = ellipsoidDome({ radius, height: forwardHeight, direction: 'forward', z: zForwardBase });
    outerShapes.push(shape);
    shells.push({ id: 'forwardDome', shape, thickness: wall.forwardDome.thickness, pressureQualified: true });
  }
  if (outerShapes.length === 0) {
    throw new RangeError(`tank "${id}": barrelLength and both dome heights are zero, so the tank has no volume`);
  }
  const outer = createBodyOfRevolution(outerShapes, { name: `tank "${id}" outer` });

  const barrelThickness = wall.barrel.thickness;
  const innerRadius = radius - barrelThickness;
  if (!(innerRadius > 0)) {
    throw new RangeError(`tank "${id}": barrel wall ${barrelThickness} m is not thinner than the outer radius ${radius} m`);
  }
  const aftPlate = wall.aftBulkhead;
  const forwardPlate = wall.forwardBulkhead;
  const innerStart = aftHeight > 0 ? aftHeight : barrelThickness;
  const innerEnd = forwardHeight > 0 ? zForwardBase : zForwardBase - barrelThickness;
  if (!(innerEnd > innerStart) && !(aftHeight > 0 && forwardHeight > 0)) {
    throw new RangeError(`tank "${id}": the wall thickness leaves no inner cavity; give a barrel or both domes`);
  }

  const innerShapes = [];
  if (aftHeight > 0) {
    const domeRadius = radius - wall.aftDome.thickness;
    const domeHeight = aftHeight - wall.aftDome.thickness;
    if (!(domeRadius > 0) || !(domeHeight > 0)) {
      throw new RangeError(`tank "${id}": aft dome wall ${wall.aftDome.thickness} m is too thick for radius ${radius} m and height ${aftHeight} m`);
    }
    innerShapes.push(ellipsoidDome({ radius: domeRadius, height: domeHeight, direction: 'aft', z: wall.aftDome.thickness }));
  }
  if (innerEnd > innerStart) {
    innerShapes.push(cylinder({ radius: innerRadius, length: innerEnd - innerStart, z: innerStart }));
  }
  if (forwardHeight > 0) {
    const domeRadius = radius - wall.forwardDome.thickness;
    const domeHeight = forwardHeight - wall.forwardDome.thickness;
    if (!(domeRadius > 0) || !(domeHeight > 0)) {
      throw new RangeError(`tank "${id}": forward dome wall ${wall.forwardDome.thickness} m is too thick for radius ${radius} m and height ${forwardHeight} m`);
    }
    innerShapes.push(ellipsoidDome({ radius: domeRadius, height: domeHeight, direction: 'forward', z: zForwardBase }));
  }
  const inner = createBodyOfRevolution(innerShapes, { name: `tank "${id}" inner` });

  const plates = [];
  if (aftHeight === 0) {
    plates.push({
      id: 'aftBulkhead',
      kind: 'flatBulkhead',
      thickness: aftPlate.thickness,
      pressureQualified: false,
      sizingBasis: aftPlate.sizingBasis,
      shape: ring({ outerRadius: radius, innerRadius: 0, length: aftPlate.thickness, z: 0 }),
    });
  }
  if (forwardHeight === 0) {
    plates.push({
      id: 'forwardBulkhead',
      kind: 'flatBulkhead',
      thickness: forwardPlate.thickness,
      pressureQualified: false,
      sizingBasis: forwardPlate.sizingBasis,
      shape: ring({ outerRadius: radius, innerRadius: 0, length: forwardPlate.thickness, z: zForwardBase - forwardPlate.thickness }),
    });
  }

  const thinWallRatio = Math.max(
    aftHeight > 0 ? wall.aftDome.thickness / Math.min(radius, aftHeight) : 0,
    forwardHeight > 0 ? wall.forwardDome.thickness / Math.min(radius, forwardHeight) : 0,
  );

  return Object.freeze({
    outer,
    inner,
    shells: Object.freeze(shells),
    plates: Object.freeze(plates),
    innerStart,
    innerEnd,
    overallLength: outer.length,
    outerVolume: outer.volume(),
    innerVolume: inner.volume(),
    innerOffset: Object.freeze({
      model: 'scaledEllipsoid',
      exactNormalOffset: false,
      note: 'inner dome uses semi-axes (a - t, b - t); the true normal offset of an ellipsoid is not an ellipsoid',
      thinWallRatio,
      thinWallLimit: INNER_OFFSET_THIN_WALL_LIMIT,
      withinThinWallLimit: thinWallRatio <= INNER_OFFSET_THIN_WALL_LIMIT,
    }),
  });
}

/** Smallest cavity radius over the closed axial interval [zA, zB]. */
function minimumRadiusBetween(inner, zA, zB) {
  const candidates = [zA, zB];
  for (const shape of inner.shapes) {
    if (shape.zMin > zA && shape.zMin < zB) candidates.push(shape.zMin);
    if (shape.zMax > zA && shape.zMax < zB) candidates.push(shape.zMax);
  }
  let minimum = Infinity;
  for (const z of candidates) minimum = Math.min(minimum, inner.radiusAt(z));
  return minimum;
}

/**
 * Baffle plates: annular discs spanning the cavity at their station. The plate radius is the
 * smallest cavity radius across the full plate thickness, so a finite-thickness plate can
 * never intersect a curving dome wall; `fit` records whether the plate spans the cavity at
 * its centre plane or had to be clipped to the envelope.
 */
function buildBaffles({ specs, thickness, inner, id }) {
  if (specs === undefined) return Object.freeze([]);
  if (!Array.isArray(specs)) throw new TypeError(`tank "${id}".baffles: must be an array of { z, holeRadius }`);
  if (specs.length === 0) return Object.freeze([]);
  if (!(thickness > 0)) {
    throw new RangeError(
      `tank "${id}".params.baffleThickness: must be > 0 when baffles are specified, got ${thickness}`,
    );
  }
  const baffles = specs.map((spec, index) => {
    if (!isPlainObject(spec)) throw new TypeError(`tank "${id}".baffles[${index}]: must be an object { z, holeRadius }`);
    const z = spec.z;
    if (!Number.isFinite(z)) throw new RangeError(`tank "${id}".baffles[${index}].z: must be a finite axial position, got ${z}`);
    const holeRadius = spec.holeRadius === undefined ? 0 : nonNegative(spec.holeRadius, `tank "${id}".baffles[${index}].holeRadius`);
    const z0 = z - thickness / 2;
    const z1 = z + thickness / 2;
    if (z0 < inner.zMin || z1 > inner.zMax) {
      throw new RangeError(`tank "${id}".baffles[${index}].z: ${z} m is outside the inner cavity [${inner.zMin}, ${inner.zMax}] m`);
    }
    const centreRadius = inner.radiusAt(z);
    const outerRadius = minimumRadiusBetween(inner, z0, z1);
    const envelopeGap = centreRadius - outerRadius;
    if (holeRadius >= outerRadius) {
      throw new RangeError(`tank "${id}".baffles[${index}].holeRadius: ${holeRadius} m must be below the plate radius ${outerRadius} m at z = ${z} m`);
    }
    const clipped = envelopeGap > Math.max(DEFAULTS.tolerance.absolute, 1e-6 * Math.max(outerRadius, 1));
    return Object.freeze({
      id: `baffle${index + 1}`,
      z,
      holeRadius,
      thickness,
      centreRadius,
      outerRadius,
      envelopeGap,
      fit: clipped ? 'clippedToEnvelope' : 'fullSpan',
      solidVolume: Math.PI * (outerRadius * outerRadius - holeRadius * holeRadius) * thickness,
      shape: ring({ outerRadius, innerRadius: holeRadius, length: thickness, z: z0 }),
    });
  });
  return Object.freeze(baffles);
}

/** Dry structural pieces with their own mass properties: shells, flat bulkheads, baffles. */
function structurePieces({ geometry, baffles, material, id }) {
  const density = material.densityKgM3.value;
  if (!(density > 0)) throw new RangeError(`tank "${id}": material "${material.id}" has no established density`);
  const pieces = [];
  for (const shell of geometry.shells) {
    const properties = shell.shape.shellProperties({ thickness: shell.thickness, density });
    pieces.push({
      id: shell.id,
      kind: 'shell',
      thickness: shell.thickness,
      pressureQualified: shell.pressureQualified,
      area: properties.area,
      properties: Object.freeze({ mass: properties.mass, centroidZ: properties.centroidZ, inertia: properties.inertia }),
    });
  }
  for (const plate of geometry.plates) {
    const properties = plate.shape.solidProperties(density);
    pieces.push({
      id: plate.id,
      kind: plate.kind,
      thickness: plate.thickness,
      pressureQualified: plate.pressureQualified,
      sizingBasis: plate.sizingBasis,
      area: properties.volume / plate.shape.length,
      properties: Object.freeze({ mass: properties.mass, centroidZ: properties.centroidZ, inertia: properties.inertia }),
    });
  }
  for (const baffle of baffles) {
    const properties = baffle.shape.solidProperties(density);
    pieces.push({
      id: baffle.id,
      kind: 'baffle',
      thickness: baffle.thickness,
      area: properties.volume / baffle.shape.length,
      properties: Object.freeze({ mass: properties.mass, centroidZ: properties.centroidZ, inertia: properties.inertia }),
    });
  }
  return Object.freeze(pieces);
}

/** Storable liquid density of one propellant component [kg/m^3]. */
function componentDensity(propellant, component, id) {
  const record = propellant[component];
  if (!record) throw new RangeError(`tank "${id}": propellant "${propellant.id}" has no ${component} component`);
  if (record.phase !== LIQUID_PHASE) {
    throw new RangeError(`tank "${id}": the ${component} of propellant "${propellant.id}" is a ${record.phase}, not a storable liquid`);
  }
  const density = record.densityKgM3?.value ?? null;
  if (!(density > 0)) {
    throw new RangeError(`tank "${id}": the ${component} density of propellant "${propellant.id}" is not established`);
  }
  return density;
}

/**
 * Which propellant components the tank holds, stacked in array order from the aft end.
 * Omitted only when the propellant has exactly one storable liquid component.
 */
function resolveContents(spec, propellant, id) {
  if (spec === undefined) {
    const liquids = COMPONENTS.filter(
      (component) => propellant[component] && propellant[component].phase === LIQUID_PHASE && propellant[component].densityKgM3?.value > 0,
    );
    if (liquids.length !== 1) {
      throw new TypeError(
        `tank "${id}".contents: required because propellant "${propellant.id}" has ${liquids.length} storable liquid components; give [{ component, volumeShare }]`,
      );
    }
    return Object.freeze([Object.freeze({ component: liquids[0], volumeShare: 1 })]);
  }
  if (!Array.isArray(spec) || spec.length === 0) {
    throw new TypeError(`tank "${id}".contents: must be a non-empty array of { component, volumeShare }`);
  }
  const seen = new Set();
  const entries = spec.map((entry, index) => {
    if (!isPlainObject(entry)) throw new TypeError(`tank "${id}".contents[${index}]: must be an object { component, volumeShare }`);
    const { component, volumeShare } = entry;
    if (!COMPONENTS.includes(component)) {
      throw new RangeError(`tank "${id}".contents[${index}].component: must be "fuel" or "oxidizer", got ${component}`);
    }
    if (seen.has(component)) {
      throw new RangeError(`tank "${id}".contents: ${component} is listed twice; give each component one entry`);
    }
    seen.add(component);
    componentDensity(propellant, component, id);
    positive(volumeShare, `tank "${id}".contents[${index}].volumeShare`);
    return Object.freeze({ component, volumeShare });
  });
  const total = entries.reduce((sum, entry) => sum + entry.volumeShare, 0);
  if (Math.abs(total - 1) > DEFAULTS.tolerance.relative) {
    throw new RangeError(`tank "${id}".contents: volumeShare values must sum to 1, got ${total}`);
  }
  return Object.freeze(entries);
}

/** Ullage/pressurant gas: an ideal-gas record plus its pressure and temperature. */
function resolveUllage(spec, id) {
  if (!isPlainObject(spec)) {
    throw new TypeError(`tank "${id}".ullage: required, e.g. { gas: "n2-cold-gas", pressure: 3e5, temperature: 90 }`);
  }
  const gasId = text(spec.gas, `tank "${id}".ullage.gas`);
  const gasPropellant = getPropellant(gasId);
  if (!gasPropellant) throw new RangeError(`tank "${id}".ullage.gas: there is no propellant with id "${gasId}"`);
  const component = gasPropellant.fuel;
  if (!component || component.phase !== GAS_PHASE) {
    throw new RangeError(`tank "${id}".ullage.gas: "${gasId}" is not a gas record; give a gas propellant such as n2-cold-gas`);
  }
  const pressurePa = positive(spec.pressure, `tank "${id}".ullage.pressure`);
  const temperatureK = positive(spec.temperature, `tank "${id}".ullage.temperature`);
  return Object.freeze({
    gasId,
    component,
    pressurePa,
    temperatureK,
    density: gasDensityKgM3(component, pressurePa, temperatureK),
  });
}

/** Non-overlapping capacity split: geometric cavity, solid baffles, fluid-available volume. */
function capacityOf(inner, baffles, id) {
  const cavityVolume = inner.volume();
  let baffleVolume = 0;
  for (const baffle of baffles) baffleVolume += baffle.shape.volume();
  const availableVolume = cavityVolume - baffleVolume;
  if (!(availableVolume > 0)) {
    throw new RangeError(`tank "${id}": baffles occupy the whole cavity; there is no fluid volume`);
  }
  return Object.freeze({ cavityVolume, baffleVolume, availableVolume });
}

/** Solid baffle volume inside the axial band [zA, zB]. */
function baffleVolumeBetween(baffles, zA, zB) {
  let total = 0;
  for (const baffle of baffles) {
    const lo = Math.max(zA, baffle.shape.zMin);
    const hi = Math.min(zB, baffle.shape.zMax);
    if (hi > lo) total += baffle.shape.volume(lo, hi);
  }
  return total;
}

/** Fluid volume inside the axial band [zA, zB]: cavity minus solid baffle material. */
function fluidVolumeBetween(inner, baffles, zA, zB) {
  return inner.volume(zA, zB) - baffleVolumeBetween(baffles, zA, zB);
}

/** Fluid mass properties inside [zA, zB]: cavity properties minus each baffle's solid part. */
function fluidPropertiesBetween(inner, baffles, density, zA, zB) {
  let properties = inner.solidProperties(density, zA, zB);
  for (const baffle of baffles) {
    const lo = Math.max(zA, baffle.shape.zMin);
    const hi = Math.min(zB, baffle.shape.zMax);
    if (hi > lo) properties = subtractMassProperties(properties, baffle.shape.solidProperties(density, lo, hi));
  }
  return properties;
}

/** Axial position at which cumulative fluid volume from the aft end reaches `target`. */
function zAtFluidVolume(inner, baffles, availableVolume, target) {
  if (target <= 0) return inner.zMin;
  if (target >= availableVolume) return inner.zMax;
  let lo = inner.zMin;
  let hi = inner.zMax;
  for (let iteration = 0; iteration < 64; iteration += 1) {
    const mid = 0.5 * (lo + hi);
    if (fluidVolumeBetween(inner, baffles, inner.zMin, mid) < target) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

/**
 * Tank state for a set of component volumes. Layers stack from the aft end in `contents`
 * order; each layer's mass, centroid and inertia come from the fluid-available region, so
 * solid baffles are excluded from liquid and ullage alike. The remaining available volume
 * holds the ullage gas at its design pressure and temperature.
 */
function stateFromVolumes(tank, volumes) {
  const inner = tank.geometry.inner;
  const { baffles, capacity } = tank;
  const availableVolume = capacity.availableVolume;
  if (!(availableVolume > 0)) throw new RangeError(`tank "${tank.id}": there is no fluid-available volume`);

  let requested = 0;
  for (const entry of volumes) requested += entry.volume;
  if (!(requested <= availableVolume * (1 + DEFAULTS.tolerance.relative))) {
    throw new RangeError(`tank "${tank.id}": liquid volume ${requested} m^3 exceeds the fluid-available volume ${availableVolume} m^3`);
  }

  let cursor = inner.zMin;
  let loaded = 0;
  const layers = [];
  for (const entry of volumes) {
    const volume = Math.min(entry.volume, availableVolume - loaded);
    if (!(volume > 0)) continue;
    const density = componentDensity(tank.propellant, entry.component, tank.id);
    const target = Math.min(loaded + volume, availableVolume);
    const zTo = zAtFluidVolume(inner, baffles, availableVolume, target);
    if (!(zTo > cursor)) continue; // a layer below numerical resolution adds nothing
    const properties = fluidPropertiesBetween(inner, baffles, density, cursor, zTo);
    layers.push(Object.freeze({
      component: entry.component,
      volume: properties.volume,
      density,
      mass: properties.mass,
      zFrom: cursor,
      zTo,
      centroidZ: properties.centroidZ,
      inertia: properties.inertia,
    }));
    cursor = zTo;
    loaded = target;
  }

  const liquidVolume = fluidVolumeBetween(inner, baffles, inner.zMin, cursor);
  const ullageVolume = Math.max(0, availableVolume - liquidVolume);
  const ullageProperties = ullageVolume > 0
    ? fluidPropertiesBetween(inner, baffles, tank.ullage.density, cursor, inner.zMax)
    : null;

  let fuelMass = 0;
  let oxidizerMass = 0;
  for (const layer of layers) {
    if (layer.component === 'fuel') fuelMass += layer.mass;
    else oxidizerMass += layer.mass;
  }
  const ullageMass = ullageProperties ? ullageProperties.mass : 0;

  return Object.freeze({
    fillFraction: liquidVolume / availableVolume,
    liquidVolume,
    ullageVolume,
    ullageFraction: ullageVolume / availableVolume,
    cavityVolume: capacity.cavityVolume,
    baffleVolume: capacity.baffleVolume,
    availableVolume,
    fuelMass,
    oxidizerMass,
    ullageMass,
    propellantMass: fuelMass + oxidizerMass,
    mixtureRatio: fuelMass > 0 ? oxidizerMass / fuelMass : null,
    layers: Object.freeze(layers),
    ullage: Object.freeze({
      gasId: tank.ullage.gasId,
      density: tank.ullage.density,
      volume: ullageVolume,
      mass: ullageMass,
      zFrom: cursor,
      centroidZ: ullageProperties ? ullageProperties.centroidZ : cursor,
      inertia: ullageProperties ? ullageProperties.inertia : Object.freeze({ Ixx: 0, Iyy: 0, Izz: 0 }),
    }),
    mass: fuelMass + oxidizerMass + ullageMass,
  });
}

/**
 * Build a tank from data. See the module header for the model and the axial datum.
 * @returns frozen tank: { id, name, params, material, propellant, contents, ullage,
 *   allowable, wall, geometry, baffles, capacity, pieces, dry, warnings, defaultFillFraction }
 */
export function createTank(spec) {
  if (!isPlainObject(spec)) throw new TypeError('createTank: spec must be a plain object');
  const id = text(spec.id, 'createTank.id');
  const name = typeof spec.name === 'string' && spec.name.length > 0 ? spec.name : id;
  const params = resolveParams(TANK_PARAMS, spec.params ?? {}, { subject: `tank "${id}" parameters` });
  const material = resolveMaterial(spec.material, id);
  const propellant = resolvePropellant(spec.propellant, id);
  const contents = resolveContents(spec.contents, propellant, id);
  const allowable = designAllowable(params, material, spec.allowableStressPa, id);
  const wall = sizeWall({ params, allowable });
  const geometry = buildGeometry({ params, wall, id });
  const baffles = buildBaffles({ specs: spec.baffles, thickness: params.baffleThickness, inner: geometry.inner, id });
  const capacity = capacityOf(geometry.inner, baffles, id);
  const pieces = structurePieces({ geometry, baffles, material, id });
  const dry = combineMassProperties(pieces.map((piece) => piece.properties));
  const ullage = resolveUllage(spec.ullage, id);

  const defaultFillFraction = spec.defaultFillFraction === undefined ? 1 : spec.defaultFillFraction;
  if (typeof defaultFillFraction !== 'number' || !Number.isFinite(defaultFillFraction) || defaultFillFraction < 0 || defaultFillFraction > 1) {
    throw new RangeError(`tank "${id}".defaultFillFraction: must be a finite number in [0, 1], got ${defaultFillFraction}`);
  }

  const warnings = [...wall.warnings];
  if (!geometry.innerOffset.withinThinWallLimit) {
    warnings.push(
      `inner dome offset: wall / min(a, b) = ${geometry.innerOffset.thinWallRatio.toFixed(4)} exceeds the thin-wall limit ${geometry.innerOffset.thinWallLimit}; cavity volume error grows above ~0.3%`,
    );
  }

  return freezeDeep({
    id,
    name,
    params,
    material,
    propellant,
    contents,
    ullage,
    allowable,
    wall,
    geometry,
    baffles,
    capacity,
    pieces,
    dry,
    warnings: Object.freeze(warnings),
    defaultFillFraction,
  });
}

function assertTank(tank, caller) {
  if (
    !tank || typeof tank !== 'object'
    || !tank.geometry || !tank.geometry.inner
    || !tank.capacity || !(tank.capacity.availableVolume > 0)
    || !Array.isArray(tank.baffles)
    || !Array.isArray(tank.contents)
  ) {
    throw new TypeError(`${caller}: pass a tank built by createTank()`);
  }
}

/**
 * Tank state from a liquid fill fraction in [0, 1] (default: the tank's design fill).
 * `fillFraction` is liquid volume / fluid-available volume (cavity minus solid baffles).
 */
export function createTankState(tank, { fillFraction = tank.defaultFillFraction } = {}) {
  assertTank(tank, 'createTankState');
  if (typeof fillFraction !== 'number' || !Number.isFinite(fillFraction) || fillFraction < 0 || fillFraction > 1) {
    throw new RangeError(`tank "${tank.id}": fillFraction must be a finite number in [0, 1], got ${fillFraction}`);
  }
  const liquidVolume = fillFraction * tank.capacity.availableVolume;
  return stateFromVolumes(
    tank,
    tank.contents.map((entry) => ({ component: entry.component, volume: entry.volumeShare * liquidVolume })),
  );
}

/**
 * Tank state from independent component masses (the feed system's view, S08b): each mass is
 * converted with its own density and stacked in `contents` order.
 */
export function createTankStateFromMasses(tank, masses = {}) {
  assertTank(tank, 'createTankStateFromMasses');
  if (!isPlainObject(masses)) throw new TypeError('createTankStateFromMasses: masses must be a plain object { fuelMass, oxidizerMass }');
  const volumes = [];
  for (const entry of tank.contents) {
    const supplied = masses[`${entry.component}Mass`];
    const mass = supplied === undefined ? 0 : nonNegative(supplied, `createTankStateFromMasses.${entry.component}Mass`);
    volumes.push({ component: entry.component, volume: mass / componentDensity(tank.propellant, entry.component, tank.id) });
  }
  for (const component of COMPONENTS) {
    const supplied = masses[`${component}Mass`];
    if (supplied !== undefined && supplied > 0 && !tank.contents.some((entry) => entry.component === component)) {
      throw new RangeError(`tank "${tank.id}": the tank holds no ${component}, so ${component}Mass must be 0 or omitted`);
    }
  }
  return stateFromVolumes(tank, volumes);
}

/** Dry + propellant layers + ullage gas, combined in the tank frame. */
export function tankMassProperties(tank, state) {
  assertTank(tank, 'tankMassProperties');
  if (!state || !Array.isArray(state.layers) || !state.ullage) {
    throw new TypeError('tankMassProperties: pass a state built by createTankState() or createTankStateFromMasses()');
  }
  const items = [tank.dry];
  for (const layer of state.layers) items.push({ mass: layer.mass, centroidZ: layer.centroidZ, inertia: layer.inertia });
  if (state.ullage.mass > 0) items.push({ mass: state.ullage.mass, centroidZ: state.ullage.centroidZ, inertia: state.ullage.inertia });
  return combineMassProperties(items);
}
