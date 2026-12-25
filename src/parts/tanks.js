// Tanks: pressure-sized shells, domes, baffles, ullage and per-tank propellant masses.
// Plan §4.4 (every tank holds its own fuel/oxidizer/ullage masses) and §5 layer 1
// (wall thickness from pressure, radius and allowable stress). S06a.
//
// A tank is data: a parameter set (radius, barrel, dome heights, MEOP, safety factor,
// allowable fraction, minimum gauge, baffle plate thickness, bulkhead plate coefficient), a
// material id, a propellant id, the contents, baffle positions and an ullage-gas record.
// Nothing branches on a part id or role string; the model asks the catalogs for material and
// propellant records.
//
// Axial datum: z = 0 is the extreme aft point of the tank. The aft dome (if any) runs from
// z = 0 to its base plane, then the barrel, then the forward dome. Dry mass, propellant
// layers and the ullage gas are all reported in this frame as
//   { mass, centroidZ, inertia: { Ixx, Iyy, Izz } }
// with the symmetry axis along +Z, ready for the vehicle mass-properties pass (S08).
//
// PRESSURE: `meop` is the pressure DIFFERENCE across the wall with vacuum outside (the worst
// case). meop = 0 is a vented/unpressurised tank sized by minimum gauge alone (its ullage gas
// may be at most ambient sea-level pressure); at least one of meop and minimumWallThickness
// must be > 0 so every wall has a thickness. The ullage gas pressure must not exceed meop.
//
// ---- What "sized" means here (and what it never means) -----------------------------------
// Every wall segment is SIZED against a stated yield-type criterion with the safety factor
// SF = wallSafetyFactor and sigma_allow = yield x allowableFractionOfYield (or an explicit
// `allowableStressPa`). No segment is ever reported `pressureQualified: true`: S06a performs
// no buckling, knuckle, weld, fatigue, fracture or proof-test assessment (`wall.qualificationGaps`
// lists them). Each segment carries a `status`:
//   membraneSized                  sized on membrane stress, inside its thin-wall limit
//   membraneSizedThickWall         barrel beyond the thin-wall limit: the outer-radius formula is
//                                  still conservative against the Lame inner-surface hoop
//   membraneSizedKnuckleUnchecked  dome whose circumferential membrane force is compressive
//                                  near the equator; the knuckle/buckling check is NOT done
//   plateBendingSized              flat bulkhead sized on elastic plate-bending stress only
//   outsideThinWallLimit / outsideThinPlateLimit
//                                  the theory used is outside its validity: NOT sized
// and `sized` (true for the first four, false for the last two).
//
// Wall sizing (membrane/plate theory), per segment:
//   barrel   t = p r / sigma_allow x SF   (hoop governs; plan §5; vs Lame: conservative, see tests)
//   dome     ellipsoid of revolution with equatorial radius a and axial height b,
//            parameterised from the apex (theta = 0) to the equator (theta = pi/2) by
//              r = a sin(theta),  z = b (1 - cos(theta))
//              Q(theta) = sqrt(a^2 cos^2(theta) + b^2 sin^2(theta))
//            Vertical equilibrium of the cap and normal equilibrium of the shell give
//              N_phi   = p a Q / (2 b)                    [N/m]
//              N_theta = (p a / b) (Q - a^2 / (2 Q))      [N/m]
//            apex: N_phi = N_theta = p a^2 / (2 b); equator: N_phi = p a / 2,
//            N_theta = p a (1 - a^2 / (2 b^2)). The resultant is NOT constant along the meridian.
//            The yield state is biaxial, so the dome is sized on the larger of the peak
//            principal tension and the peak von Mises resultant
//              N_vm = sqrt(N_phi^2 - N_phi N_theta + N_theta^2)
//                   = (p a / b) sqrt(0.75 Q^2 - 0.75 a^2 + a^4 / (4 Q^2)).
//            The radicand is convex in Q^2, so its maximum over the meridian lies at an end
//            (apex or equator): no scan is needed. Where N_theta < 0 (b < a / sqrt(2)) the
//            von Mises resultant at the equator exceeds the largest tension (about 32% for a
//            2:1 head), and sizing on tension alone would understate the wall.
//            Compression is reported as `knuckleCheckRequired`; the dome is NOT sized against
//            buckling or the knuckle/ring bending that compression implies.
//   flat bulkhead  circular Kirchhoff plate, uniform pressure, elastic bending:
//              sigma_max = beta p (r / t)^2,  t = r sqrt(beta p SF / sigma_allow)
//            with beta = `bulkheadPlateCoefficient`: 0.75 fully clamped edge, 3 (3 + nu) / 8 =
//            1.2375 simply supported with nu = 0.3 (default, conservative). The real edge is
//            between the two. Membrane stiffening, deflection, the edge moment into the barrel
//            and buckling are not modelled; the plate is heavy, which is why real tanks use domes.
//
// Material criterion: the catalog yield is a typical/minimum reference value at the stated
// condition, never a statistical design allowable; it is applied as an isotropic von Mises
// yield limit and is only meaningful for an isotropic ductile material. A material without a
// catalog yield (composites, tiles, some alloys) needs an explicit `allowableStressPa`, which
// must not exceed the strongest strength the catalog lists for that material; for an
// orthotropic laminate the number is the caller's isotropic equivalent and the fibre-direction
// failure modes are not modelled (reported in `allowable.caveats`).
//
// Geometry (exact): the cavity is the INWARD NORMAL OFFSET of the outer surface. Domes use the
// exact parallel curve of the ellipse (geometry.js `ellipsoidDome({ inset })`); the barrel inner
// radius is R - t. Walls are the exact difference outer solid minus cavity solid, so
//   V_envelope = V_wall + V_cavity   and   V_cavity = V_liquid + V_ullage + V_baffle
// hold to rounding. Segments of different thickness step in radius at their joint (the outer
// surface is flush), which is how a stepped wall is built. Flat plates are discs of the barrel
// inner radius, so the barrel shell and plate never overlap.
//
// Baffles: annular plates spanning the cavity at their station. A baffle must leave an open flow
// path (`holeRadius` > 0, or a rim gap from `rimClearance` or from a curved wall): a plate with
// no opening would split the tank into compartments the propellant cannot cross, which the
// quasi-static fill model (liquid stacked from the aft end) cannot represent. Baffles must not
// overlap each other. Failure modes still outside this model: slosh dynamics, baffle loads,
// welds, thermal stress.
//
// Fluid model: V_cavity = V_liquid + V_ullage + V_baffle (non-overlapping physical volumes);
// `fillFraction` is liquid volume / fluid-available volume (cavity minus baffle solid). Layers
// stack from the aft end; a layer or ullage below DEFAULTS.tolerance.relative of the capacity is
// numerical dust and is dropped.

import { AIR, DEFAULTS } from '../config/constants.js';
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
  invertMonotone,
} from '../math/geometry.js';

const COMPONENTS = Object.freeze(['fuel', 'oxidizer']);
const LIQUID_PHASE = 'liquid';
const GAS_PHASE = 'gas';
const ULLAGE_MODES = Object.freeze(['ambient', 'copv-stored', 'autogenous']);

// Validity limits of the theories used (dimensionless, conventional engineering bounds).
const THIN_SHELL_LIMIT = 0.1; // t / smallest radius of curvature: shell membrane theory
const THIN_PLATE_LIMIT = 0.2; // t / plate radius (t / 2a <= 0.1): Kirchhoff plate theory
// Catalog strengths are quoted at one temperature; flag a service temperature this far away.
const STRENGTH_TEMPERATURE_MISMATCH_K = 10;

/** Failure modes S06a does not assess; reported on every tank so nothing is silently claimed. */
const QUALIFICATION_GAPS = Object.freeze([
  'buckling (axial compression, external pressure, dome knuckle and compressive dome hoop)',
  'welds, weld lands and local stress concentrations',
  'fatigue, fracture and thermal stress',
  'bulkhead edge moments, deflection and load introduction',
  'pressurisation loads on internal structure, slosh dynamics and baffle loads',
  'proof/burst test margins and a statistical design allowable',
]);

/** Editable tank parameters (S05-A schema: SI storage, display units for humans). */
export const TANK_PARAMS = defineSchema({
  outerRadius: { unit: 'm', min: 0.02, max: 20, default: 1.83, label: 'Barrel outer radius' },
  barrelLength: { unit: 'm', min: 0, max: 100, default: 10, label: 'Cylindrical barrel length' },
  aftDomeHeight: { unit: 'm', min: 0, max: 20, default: 0, label: 'Aft dome height', description: '0 gives a flat aft bulkhead, sized as a bending plate (heavy; see the module header)' },
  forwardDomeHeight: { unit: 'm', min: 0, max: 20, default: 0, label: 'Forward dome height', description: '0 gives a flat forward bulkhead, sized as a bending plate (heavy; see the module header)' },
  meop: { unit: 'Pa', display: 'bar', min: 0, max: 2e7, default: 3e5, label: 'Maximum expected operating pressure', description: 'Pressure difference across the wall, vacuum outside. 0 is an unpressurised tank sized by minimum gauge' },
  wallSafetyFactor: { unit: '-', min: 1, max: 3, default: 1.5, label: 'Wall safety factor' },
  allowableFractionOfYield: { unit: '-', min: 0.1, max: 1, default: 0.6, label: 'Allowable fraction of yield strength' },
  minimumWallThickness: { unit: 'm', display: 'mm', min: 0, max: 0.05, default: 0.002, label: 'Minimum gauge thickness' },
  baffleThickness: { unit: 'm', display: 'mm', min: 0, max: 0.05, default: 0.004, label: 'Baffle plate thickness', description: '0 means no baffles may be specified' },
  bulkheadPlateCoefficient: { unit: '-', min: 0.75, max: 1.5, default: 1.2375, label: 'Flat bulkhead plate stress coefficient', description: 'beta in sigma = beta p (r/t)^2: 0.75 clamped edge, 1.2375 simply supported (nu = 0.3, conservative)' },
  hydrostaticAccelMps2: { unit: 'm/s2', min: 0, max: 100, default: 0, label: 'Design axial acceleration for hydrostatic head' },
  rollCouplingFraction: { unit: '-', min: 0, max: 1, default: 1, label: 'Effective liquid rigid-roll inertia fraction' },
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

/** Strongest strength the catalog lists for a material [Pa], or null when it lists none. */
function referenceStrengthCeiling(material) {
  const yieldRecord = material.yieldStrengthPa ?? {};
  if (Number.isFinite(yieldRecord.value) && yieldRecord.value > 0) return yieldRecord.value;
  if (Array.isArray(yieldRecord.range) && yieldRecord.range.length > 0) {
    const upper = Math.max(...yieldRecord.range.filter(Number.isFinite));
    if (upper > 0) return upper;
  }
  const tensile = (material.directionalStrengthsPa ?? [])
    .filter((entry) => entry.mode === 'tensile' && Number.isFinite(entry.valuePa))
    .map((entry) => entry.valuePa);
  return tensile.length > 0 ? Math.max(...tensile) : null;
}

/**
 * Allowable stress [Pa]: an explicit design allowable, or catalog yield strength scaled by
 * the tank's allowable fraction. The record keeps the strength's provenance (condition,
 * temperature, specification status) and a `caveats` list of what the number does not cover.
 * An explicit allowable may not exceed the strongest strength the catalog lists for the
 * material: an allowable above the material's own strength is not physical.
 */
function designAllowable(params, material, explicit, id, serviceTemperatureK) {
  const yieldRecord = material.yieldStrengthPa ?? {};
  const yieldPa = Number.isFinite(yieldRecord.value) && yieldRecord.value > 0 ? yieldRecord.value : null;
  const caveats = [];
  const reference = {
    referenceStrengthPa: yieldPa,
    referenceCondition: yieldRecord.condition ?? null,
    referenceTemperatureK: Number.isFinite(yieldRecord.temperatureK) ? yieldRecord.temperatureK : null,
    specificationStatus: yieldRecord.specificationStatus ?? null,
    catalogDesignAllowable: yieldRecord.designAllowable === true,
  };
  if (yieldPa !== null && reference.referenceTemperatureK !== null && Number.isFinite(serviceTemperatureK)
    && Math.abs(reference.referenceTemperatureK - serviceTemperatureK) > STRENGTH_TEMPERATURE_MISMATCH_K) {
    caveats.push(
      `catalog yield is a ${reference.referenceTemperatureK} K value and the contents are stored near ${serviceTemperatureK} K; no temperature correction is applied`,
    );
  }
  if (yieldPa !== null && !reference.catalogDesignAllowable) {
    caveats.push(`catalog yield is a reference value (${reference.specificationStatus}), not a statistical design allowable`);
  }

  if (explicit !== undefined) {
    positive(explicit, `tank "${id}".allowableStressPa`);
    const ceiling = referenceStrengthCeiling(material);
    if (ceiling !== null && explicit > ceiling * (1 + DEFAULTS.tolerance.relative)) {
      throw new RangeError(
        `tank "${id}".allowableStressPa: ${explicit} Pa exceeds the strongest strength the catalog lists for material "${material.id}" (${ceiling} Pa); an allowable cannot exceed the material's own strength`,
      );
    }
    if (ceiling === null) caveats.push(`material "${material.id}" lists no strength to check the explicit allowable against`);
    if (yieldPa === null) {
      caveats.push(
        `material "${material.id}" has no isotropic yield strength: the explicit allowable is applied as an isotropic equivalent, and orthotropic/laminate failure (fibre direction, ply strength, hoop versus axial) is not modelled`,
      );
    }
    return Object.freeze({
      stressPa: explicit,
      source: 'explicit allowableStressPa',
      criterion: yieldPa === null ? 'explicit isotropic-equivalent allowable' : 'von Mises yield (explicit allowable)',
      ...reference,
      caveats: Object.freeze(caveats),
    });
  }
  if (yieldPa === null) {
    throw new RangeError(
      `tank "${id}": material "${material.id}" has no yield strength in the catalog; pass allowableStressPa (a design allowable, not a typical strength)`,
    );
  }
  return Object.freeze({
    stressPa: yieldPa * params.allowableFractionOfYield,
    source: `materials "${material.id}" yieldStrengthPa x allowableFractionOfYield`,
    criterion: 'von Mises yield',
    ...reference,
    caveats: Object.freeze(caveats),
  });
}

function requireThickness(thickness, segment, id) {
  if (!(thickness > 0)) {
    throw new RangeError(
      `tank "${id}": the ${segment} wall would be 0 m thick (meop is 0 and minimumWallThickness is 0); give minimumWallThickness > 0 or meop > 0`,
    );
  }
  return thickness;
}

/** Barrel membrane sizing: hoop stress governs, t = p r / sigma_allow * SF (Plan §5). */
function sizeBarrel({ params, allowable, propellant, contents, id }) {
  const liquidDensity = componentDensity(propellant, contents[0].component, id);
  const hydrostaticPa = 0.5 * liquidDensity * params.hydrostaticAccelMps2 * params.barrelLength;
  const designPressurePa = params.meop + hydrostaticPa;
  const membrane = (designPressurePa * params.outerRadius * params.wallSafetyFactor) / allowable.stressPa;
  const thickness = requireThickness(Math.max(membrane, params.minimumWallThickness), 'barrel', id);
  const hoopStressPa = (designPressurePa * params.outerRadius) / thickness;
  const ratio = thickness / params.outerRadius;
  const within = ratio <= THIN_SHELL_LIMIT;
  return Object.freeze({
    kind: 'barrel',
    status: within ? 'membraneSized' : 'membraneSizedThickWall',
    sized: true,
    pressureQualified: false,
    membraneThickness: membrane,
    thickness,
    governing: membrane >= params.minimumWallThickness ? 'membrane' : 'minimumGauge',
    hoopStressPa,
    axialStressPa: hoopStressPa / 2,
    vonMisesStressPa: (Math.sqrt(3) / 2) * hoopStressPa,
    designPressurePa,
    hydrostaticPa,
    thinWall: Object.freeze({ ratio, limit: THIN_SHELL_LIMIT, within }),
  });
}

/**
 * Complete meridional, circumferential and von Mises membrane resultants of a thin
 * ellipsoidal dome under uniform internal pressure, in [N/m] (tension positive).
 *
 * With a = equatorial radius, b = axial height, theta in [0, pi/2] measuring from the apex:
 *   Q(theta)      = sqrt(a^2 cos^2(theta) + b^2 sin^2(theta))
 *   N_phi(theta)  = p a Q / (2 b)                cap vertical equilibrium
 *   N_theta(theta)= (p a / b)(Q - a^2 / (2 Q))   normal equilibrium, R_phi = Q^3/(a b)
 *   N_vm(theta)   = sqrt(N_phi^2 - N_phi N_theta + N_theta^2)
 * Exact for the membrane state; returned with their distributions so callers can see where
 * the governing point is. N_vm^2 = (p a / b)^2 (0.75 Q^2 - 0.75 a^2 + a^4 / (4 Q^2)) is convex in
 * Q^2 and Q is monotone in theta, so every resultant peaks at the apex or the equator.
 * pressure = 0 is allowed and gives zero resultants. Exported for review and tests.
 */
export function ellipsoidDomeMembraneForces({ pressure, radius, height } = {}) {
  nonNegative(pressure, 'ellipsoidDomeMembraneForces.pressure');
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
  const equivalentAt = (theta) => {
    const meridional = meridionalAt(theta);
    const hoop = hoopAt(theta);
    return Math.sqrt(Math.max(0, meridional * meridional - meridional * hoop + hoop * hoop));
  };
  const half = Math.PI / 2;
  const apex = Object.freeze({ meridional: meridionalAt(0), hoop: hoopAt(0), equivalent: equivalentAt(0) });
  const equator = Object.freeze({ meridional: meridionalAt(half), hoop: hoopAt(half), equivalent: equivalentAt(half) });

  // b < a  : Q falls from a to b, so both resultants peak at the apex and the hoop falls
  //          monotonically to the equator (where it may be compressive).
  // b >= a : Q rises from a to b, so both resultants peak at the equator.
  const oblate = b < a;
  const maxMeridional = oblate ? apex.meridional : equator.meridional;
  const maxHoopTension = oblate ? apex.hoop : equator.hoop;
  const maxTension = Math.max(maxMeridional, maxHoopTension);
  const maxEquivalent = Math.max(apex.equivalent, equator.equivalent);
  const maxEquivalentLocation = apex.equivalent >= equator.equivalent ? 'apex' : 'equator';
  const tensionLocation = oblate ? 'apex' : 'equator';
  const vonMisesGoverns = maxEquivalent > maxTension;
  const hoopInCompression = equator.hoop < 0;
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
    equivalentAt,
    apex,
    equator,
    maxMeridional,
    maxMeridionalLocation: tensionLocation,
    maxHoopTension,
    maxTension,
    maxEquivalent,
    maxEquivalentLocation,
    governingResultant: Math.max(maxTension, maxEquivalent),
    governingCriterion: vonMisesGoverns ? 'vonMises' : 'principalTension',
    governingLocation: vonMisesGoverns ? maxEquivalentLocation : tensionLocation,
    minHoop: equator.hoop,
    hoopInCompression,
    compressionStartAngleRad,
    compressionEndAngleRad: hoopInCompression ? half : null,
  });
}

/** Ellipsoidal dome sizing on the governing resultant over the full meridian. */
function sizeDome({ params, allowable, radius, height, kind, id }) {
  const forces = ellipsoidDomeMembraneForces({ pressure: params.meop, radius, height });
  const membrane = (forces.governingResultant * params.wallSafetyFactor) / allowable.stressPa;
  const thickness = requireThickness(Math.max(membrane, params.minimumWallThickness), kind, id);
  const radiusOfCurvature = Math.min((radius * radius) / height, (height * height) / radius);
  if (!(thickness < radiusOfCurvature)) {
    throw new RangeError(
      `tank "${id}": ${kind} wall ${thickness} m is not thinner than the dome's smallest radius of curvature ${radiusOfCurvature} m (radius ${radius} m, height ${height} m); the inward offset would fold over itself`,
    );
  }
  const ratio = thickness / radiusOfCurvature;
  const within = ratio <= THIN_SHELL_LIMIT;
  return Object.freeze({
    kind,
    status: !within ? 'outsideThinWallLimit' : forces.hoopInCompression ? 'membraneSizedKnuckleUnchecked' : 'membraneSized',
    sized: within,
    pressureQualified: false,
    radius,
    height,
    apexMeridionalForcePerMetre: forces.apex.meridional,
    apexHoopForcePerMetre: forces.apex.hoop,
    apexVonMisesForcePerMetre: forces.apex.equivalent,
    equatorMeridionalForcePerMetre: forces.equator.meridional,
    equatorHoopForcePerMetre: forces.equator.hoop,
    equatorVonMisesForcePerMetre: forces.equator.equivalent,
    meridionalForcePerMetre: forces.maxMeridional,
    hoopForcePerMetre: forces.maxHoopTension,
    maxTensionForcePerMetre: forces.maxTension,
    governingForcePerMetre: forces.governingResultant,
    governingCriterion: forces.governingCriterion,
    governingLocation: forces.governingLocation,
    hoopInCompression: forces.hoopInCompression,
    compressionStartAngleDeg: forces.compressionStartAngleRad === null
      ? null
      : (forces.compressionStartAngleRad * 180) / Math.PI,
    membraneThickness: membrane,
    thickness,
    governing: membrane >= params.minimumWallThickness ? 'membrane' : 'minimumGauge',
    governingMembraneStressPa: forces.governingResultant / thickness,
    knuckleCheckRequired: forces.hoopInCompression,
    thinWall: Object.freeze({ ratio, limit: THIN_SHELL_LIMIT, within, radiusOfCurvature }),
  });
}

/**
 * Flat circular bulkhead as a Kirchhoff plate under uniform pressure: elastic bending stress
 * sigma = beta p (r / t)^2 against sigma_allow / SF, so t = r sqrt(beta p SF / sigma_allow).
 * `radius` is the unsupported span (the barrel inner radius). Deflection, membrane stiffening,
 * the edge moment into the barrel and buckling are not modelled; never `pressureQualified`.
 */
function sizeFlatBulkhead({ id, params, allowable, radius, segment }) {
  const coefficient = params.bulkheadPlateCoefficient;
  const required = radius * Math.sqrt((coefficient * params.meop * params.wallSafetyFactor) / allowable.stressPa);
  const thickness = requireThickness(Math.max(required, params.minimumWallThickness), segment, id);
  const ratio = thickness / radius;
  const within = ratio <= THIN_PLATE_LIMIT;
  return Object.freeze({
    kind: 'flatBulkhead',
    status: within ? 'plateBendingSized' : 'outsideThinPlateLimit',
    sized: within,
    pressureQualified: false,
    thickness,
    requiredThickness: required,
    governing: required >= params.minimumWallThickness ? 'plateBending' : 'minimumGauge',
    radius,
    designPressurePa: params.meop,
    plateCoefficient: coefficient,
    bendingStressPa: coefficient * params.meop * (radius / thickness) ** 2,
    thinPlate: Object.freeze({ ratio, limit: THIN_PLATE_LIMIT, within }),
    basis: 'circular Kirchhoff plate, uniform pressure, elastic bending stress',
  });
}

function sizeWall({ params, allowable, propellant, contents, id }) {
  const barrel = sizeBarrel({ params, allowable, propellant, contents, id });
  const radius = params.outerRadius;
  const plateRadius = radius - barrel.thickness;
  if (!(plateRadius > 0)) {
    throw new RangeError(`tank "${id}": barrel wall ${barrel.thickness} m is not thinner than the outer radius ${radius} m`);
  }
  const end = (height, domeKind, plateSegment) => (height > 0
    ? { dome: sizeDome({ params, allowable, radius, height, kind: domeKind, id }), bulkhead: null }
    : { dome: null, bulkhead: sizeFlatBulkhead({ id, params, allowable, radius: plateRadius, segment: plateSegment }) });
  const aft = end(params.aftDomeHeight, 'aftDome', 'aftBulkhead');
  const forward = end(params.forwardDomeHeight, 'forwardDome', 'forwardBulkhead');

  const segments = [
    ['barrel', barrel],
    ['aftDome', aft.dome],
    ['forwardDome', forward.dome],
    ['aftBulkhead', aft.bulkhead],
    ['forwardBulkhead', forward.bulkhead],
  ].filter(([, segment]) => segment !== null);
  const warnings = [];
  for (const [name, segment] of segments) {
    if (segment.status === 'membraneSizedKnuckleUnchecked') {
      warnings.push(
        `${name}: circumferential membrane compression from theta = ${segment.compressionStartAngleDeg.toFixed(1)} deg to 90 deg; dome buckling and knuckle bending are not modelled`,
      );
    } else if (segment.status === 'outsideThinWallLimit') {
      warnings.push(
        `${name}: wall / smallest radius of curvature = ${segment.thinWall.ratio.toFixed(3)} exceeds the thin-shell limit ${THIN_SHELL_LIMIT}; membrane theory is not valid, the dome is NOT sized`,
      );
    } else if (segment.status === 'membraneSizedThickWall') {
      warnings.push(
        `${name}: wall / radius = ${segment.thinWall.ratio.toFixed(3)} exceeds the thin-wall limit ${THIN_SHELL_LIMIT}; the outer-radius hoop formula is conservative against the thick-wall (Lame) stress`,
      );
    } else if (segment.status === 'outsideThinPlateLimit') {
      warnings.push(
        `${name}: plate thickness / radius = ${segment.thinPlate.ratio.toFixed(3)} exceeds the thin-plate limit ${THIN_PLATE_LIMIT}; Kirchhoff plate theory is not valid, the plate is NOT sized`,
      );
    }
  }
  return Object.freeze({
    barrel,
    aftDome: aft.dome,
    forwardDome: forward.dome,
    aftBulkhead: aft.bulkhead,
    forwardBulkhead: forward.bulkhead,
    allSegmentsSized: segments.every(([, segment]) => segment.sized),
    pressureQualified: false,
    qualificationGaps: QUALIFICATION_GAPS,
    warnings: Object.freeze(warnings),
  });
}

/**
 * Outer body, exact cavity and the wall solids.
 *
 * The cavity dome is the exact inward normal offset (geometry.js `inset`), the barrel cavity
 * has radius R - t, and a flat bulkhead is a disc of the barrel inner radius so it never
 * overlaps the barrel shell. Walls are outer solid minus cavity solid (see `wallPieces`).
 */
function buildGeometry({ params, wall, id }) {
  const radius = params.outerRadius;
  const barrelLength = params.barrelLength;
  const aftHeight = params.aftDomeHeight;
  const forwardHeight = params.forwardDomeHeight;
  const barrelThickness = wall.barrel.thickness;
  const innerRadius = radius - barrelThickness;
  const zBarrel = aftHeight;
  const zForwardBase = zBarrel + barrelLength;

  const outerShapes = [];
  const walls = [];
  if (aftHeight > 0) {
    const outer = ellipsoidDome({ radius, height: aftHeight, direction: 'aft', z: 0 });
    const cavity = ellipsoidDome({ radius, height: aftHeight, direction: 'aft', z: 0, inset: wall.aftDome.thickness });
    outerShapes.push(outer);
    walls.push({ id: 'aftDome', kind: 'shell', segment: wall.aftDome, outer, cavity, outerArea: outer.surfaceArea() });
  }
  if (barrelLength > 0) {
    const outer = cylinder({ radius, length: barrelLength, z: zBarrel });
    outerShapes.push(outer);
    const solid = ring({ outerRadius: radius, innerRadius, length: barrelLength, z: zBarrel });
    walls.push({ id: 'barrel', kind: 'shell', segment: wall.barrel, solid, outerArea: outer.surfaceArea() });
  }
  if (forwardHeight > 0) {
    const outer = ellipsoidDome({ radius, height: forwardHeight, direction: 'forward', z: zForwardBase });
    const cavity = ellipsoidDome({
      radius, height: forwardHeight, direction: 'forward', z: zForwardBase, inset: wall.forwardDome.thickness,
    });
    outerShapes.push(outer);
    walls.push({ id: 'forwardDome', kind: 'shell', segment: wall.forwardDome, outer, cavity, outerArea: outer.surfaceArea() });
  }
  if (outerShapes.length === 0) {
    throw new RangeError(`tank "${id}": barrelLength and both dome heights are zero, so the tank has no volume`);
  }
  const outer = createBodyOfRevolution(outerShapes, { name: `tank "${id}" outer` });

  const aftPlate = wall.aftBulkhead;
  const forwardPlate = wall.forwardBulkhead;
  const innerStart = aftHeight > 0 ? aftHeight : aftPlate.thickness;
  const innerEnd = forwardHeight > 0 ? zForwardBase : zForwardBase - forwardPlate.thickness;
  if (!(innerEnd > innerStart) && !(aftHeight > 0 && forwardHeight > 0)) {
    throw new RangeError(`tank "${id}": the wall thickness leaves no inner cavity; give a barrel or both domes`);
  }
  if (aftPlate) {
    const solid = ring({ outerRadius: innerRadius, innerRadius: 0, length: aftPlate.thickness, z: 0 });
    walls.push({ id: 'aftBulkhead', kind: 'flatBulkhead', segment: aftPlate, solid, outerArea: Math.PI * innerRadius * innerRadius });
  }
  if (forwardPlate) {
    const solid = ring({ outerRadius: innerRadius, innerRadius: 0, length: forwardPlate.thickness, z: zForwardBase - forwardPlate.thickness });
    walls.push({ id: 'forwardBulkhead', kind: 'flatBulkhead', segment: forwardPlate, solid, outerArea: Math.PI * innerRadius * innerRadius });
  }

  const innerShapes = [];
  if (aftHeight > 0) innerShapes.push(walls.find((entry) => entry.id === 'aftDome').cavity);
  if (innerEnd > innerStart) innerShapes.push(cylinder({ radius: innerRadius, length: innerEnd - innerStart, z: innerStart }));
  if (forwardHeight > 0) innerShapes.push(walls.find((entry) => entry.id === 'forwardDome').cavity);
  const inner = createBodyOfRevolution(innerShapes, { name: `tank "${id}" inner` });

  const thinWallRatio = Math.max(
    wall.aftDome ? wall.aftDome.thinWall.ratio : 0,
    wall.forwardDome ? wall.forwardDome.thinWall.ratio : 0,
  );
  return Object.freeze({
    outer,
    inner,
    walls: Object.freeze(walls),
    innerStart,
    innerEnd,
    overallLength: outer.length,
    outerVolume: outer.volume(),
    innerVolume: inner.volume(),
    innerOffset: Object.freeze({
      model: 'exactNormalOffset',
      exactNormalOffset: true,
      note: 'cavity dome is the exact parallel curve of the outer ellipse (geometry.js ellipsoidDome inset)',
      thinWallRatio,
      thinWallLimit: THIN_SHELL_LIMIT,
      withinThinWallLimit: thinWallRatio <= THIN_SHELL_LIMIT,
    }),
  });
}

/**
 * Baffle plates: annular discs spanning the cavity at their station. The plate radius is the
 * smallest cavity radius across the full plate thickness (every shape of the cavity is
 * considered, so a radial step at a wall joint is honoured) minus `rimClearance`, so a plate
 * can never intersect the wall; `fit` records whether it spans the cavity at its centre plane.
 *
 * Every baffle must leave an open flow path (hole, rim clearance or the gap a curved wall
 * leaves) and baffles may not overlap one another.
 */
function buildBaffles({ specs, thickness, inner, id }) {
  if (specs === undefined) return Object.freeze([]);
  if (!Array.isArray(specs)) throw new TypeError(`tank "${id}".baffles: must be an array of { z, holeRadius, rimClearance }`);
  if (specs.length === 0) return Object.freeze([]);
  if (!(thickness > 0)) {
    throw new RangeError(
      `tank "${id}".params.baffleThickness: must be > 0 when baffles are specified, got ${thickness}`,
    );
  }
  const baffles = specs.map((spec, index) => {
    const label = `tank "${id}".baffles[${index}]`;
    if (!isPlainObject(spec)) throw new TypeError(`${label}: must be an object { z, holeRadius, rimClearance }`);
    const z = spec.z;
    if (!Number.isFinite(z)) throw new RangeError(`${label}.z: must be a finite axial position, got ${z}`);
    const holeRadius = spec.holeRadius === undefined ? 0 : nonNegative(spec.holeRadius, `${label}.holeRadius`);
    const rimClearance = spec.rimClearance === undefined ? 0 : nonNegative(spec.rimClearance, `${label}.rimClearance`);
    const z0 = z - thickness / 2;
    const z1 = z + thickness / 2;
    if (z0 < inner.zMin || z1 > inner.zMax) {
      throw new RangeError(`${label}.z: ${z} m is outside the inner cavity [${inner.zMin}, ${inner.zMax}] m`);
    }
    const centreRadius = inner.minRadiusBetween(z, z);
    const envelopeRadius = inner.minRadiusBetween(z0, z1);
    const outerRadius = envelopeRadius - rimClearance;
    if (!(outerRadius > 0)) {
      throw new RangeError(`${label}.rimClearance: ${rimClearance} m leaves no plate inside the cavity radius ${envelopeRadius} m`);
    }
    if (holeRadius >= outerRadius) {
      throw new RangeError(`${label}.holeRadius: ${holeRadius} m must be below the plate radius ${outerRadius} m at z = ${z} m`);
    }
    const envelopeGap = centreRadius - envelopeRadius;
    const openArea = Math.PI * (holeRadius * holeRadius + (centreRadius * centreRadius - outerRadius * outerRadius));
    const centreArea = Math.PI * centreRadius * centreRadius;
    if (!(openArea > DEFAULTS.tolerance.relative * centreArea)) {
      throw new RangeError(
        `${label}: the plate would close the cavity at z = ${z} m (no hole and no rim gap), so propellant could not cross it; give holeRadius > 0 or rimClearance > 0`,
      );
    }
    const clipped = envelopeGap > Math.max(DEFAULTS.tolerance.absolute, 1e-6 * Math.max(outerRadius, 1));
    const shape = ring({ outerRadius, innerRadius: holeRadius, length: thickness, z: z0 });
    return Object.freeze({
      id: `baffle${index + 1}`,
      z,
      holeRadius,
      rimClearance,
      thickness,
      centreRadius,
      outerRadius,
      envelopeGap,
      openArea,
      openAreaFraction: openArea / centreArea,
      fit: clipped ? 'clippedToEnvelope' : 'fullSpan',
      solidVolume: Math.PI * (outerRadius * outerRadius - holeRadius * holeRadius) * thickness,
      shape,
    });
  });
  const byStation = baffles.map((baffle, index) => ({ index, lo: baffle.shape.zMin, hi: baffle.shape.zMax }))
    .sort((left, right) => left.lo - right.lo);
  for (let i = 1; i < byStation.length; i += 1) {
    if (byStation[i].lo < byStation[i - 1].hi - DEFAULTS.tolerance.absolute) {
      throw new RangeError(
        `tank "${id}".baffles[${byStation[i].index}] overlaps baffles[${byStation[i - 1].index}] (plates of ${thickness} m thickness at z = ${baffles[byStation[i].index].z} m and ${baffles[byStation[i - 1].index].z} m); overlapping plates would be counted twice`,
      );
    }
  }
  return Object.freeze(baffles);
}

/**
 * Dry structural pieces with their own mass properties: wall segments, flat bulkheads and
 * baffles. Shell walls are the exact outer-minus-cavity solids, so no thin-wall error enters.
 */
function structurePieces({ geometry, baffles, material, id }) {
  const density = material.densityKgM3.value;
  if (!(density > 0)) throw new RangeError(`tank "${id}": material "${material.id}" has no established density`);
  const pieces = [];
  const asPiece = (entry, properties, extra = {}) => Object.freeze({
    id: entry.id,
    kind: entry.kind,
    thickness: entry.segment.thickness,
    status: entry.segment.status,
    sized: entry.segment.sized,
    pressureQualified: false,
    outerArea: entry.outerArea,
    volume: properties.volume,
    properties: Object.freeze({ mass: properties.mass, centroidZ: properties.centroidZ, inertia: properties.inertia }),
    ...extra,
  });
  const shells = geometry.walls.filter((entry) => entry.kind === 'shell');
  const plates = geometry.walls.filter((entry) => entry.kind === 'flatBulkhead');
  for (const entry of shells) {
    const properties = entry.solid
      ? entry.solid.solidProperties(density)
      : subtractMassProperties(entry.outer.solidProperties(density), entry.cavity.solidProperties(density));
    pieces.push(asPiece(entry, properties));
  }
  for (const entry of plates) pieces.push(asPiece(entry, entry.solid.solidProperties(density), { sizingBasis: entry.segment.basis }));
  for (const baffle of baffles) {
    const properties = baffle.shape.solidProperties(density);
    pieces.push(Object.freeze({
      id: baffle.id,
      kind: 'baffle',
      thickness: baffle.thickness,
      outerArea: Math.PI * (baffle.outerRadius * baffle.outerRadius - baffle.holeRadius * baffle.holeRadius),
      volume: properties.volume,
      properties: Object.freeze({ mass: properties.mass, centroidZ: properties.centroidZ, inertia: properties.inertia }),
    }));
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
function resolveUllage(spec, meop, id) {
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
  // A vented tank (meop = 0) holds gas at most at ambient sea-level pressure.
  const limit = meop > 0 ? meop : AIR.seaLevelPressure;
  if (pressurePa > limit * (1 + DEFAULTS.tolerance.relative)) {
    throw new RangeError(
      `tank "${id}".ullage.pressure: ${pressurePa} Pa exceeds ${meop > 0 ? `the tank MEOP ${meop} Pa` : `ambient ${limit} Pa (meop is 0, a vented tank)`} the walls were sized for; raise params.meop or lower the ullage pressure`,
    );
  }
  const mode = spec.mode ?? 'ambient';
  if (!ULLAGE_MODES.includes(mode)) {
    throw new RangeError(`tank "${id}".ullage.mode: must be one of ${ULLAGE_MODES.join(', ')}, got ${String(mode)}`);
  }
  const copvStationFraction = spec.copvStationFraction ?? 0.5;
  if (typeof copvStationFraction !== 'number' || !Number.isFinite(copvStationFraction) || copvStationFraction < 0 || copvStationFraction > 1) {
    throw new RangeError(`tank "${id}".ullage.copvStationFraction: must be a finite number in [0, 1], got ${copvStationFraction}`);
  }
  return Object.freeze({
    gasId,
    component,
    pressurePa,
    temperatureK,
    density: gasDensityKgM3(component, pressurePa, temperatureK),
    mode,
    copvStationFraction,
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
  return invertMonotone(
    (z) => (z > inner.zMin ? fluidVolumeBetween(inner, baffles, inner.zMin, z) : 0),
    target,
    inner.zMin,
    inner.zMax,
    {
      derivative: (z) => {
        let area = inner.crossSectionAt(z);
        for (const baffle of baffles) {
          if (z > baffle.shape.zMin && z < baffle.shape.zMax) {
            area -= Math.PI * (baffle.outerRadius * baffle.outerRadius - baffle.holeRadius * baffle.holeRadius);
          }
        }
        return area;
      },
      tolerance: 8 * Number.EPSILON * availableVolume,
    },
  );
}

/**
 * Tank state for a set of component volumes. Layers stack from the aft end in `contents`
 * order; each layer's mass, centroid and inertia come from the fluid-available region, so
 * solid baffles are excluded from liquid and ullage alike. The remaining available volume
 * holds the ullage gas at its design pressure and temperature. Volumes below the numerical
 * resolution (DEFAULTS.tolerance.relative of the capacity) are dropped.
 */
function stateFromVolumes(tank, volumes) {
  const inner = tank.geometry.inner;
  const { baffles, capacity } = tank;
  const availableVolume = capacity.availableVolume;
  if (!(availableVolume > 0)) throw new RangeError(`tank "${tank.id}": there is no fluid-available volume`);
  const resolution = DEFAULTS.tolerance.relative * availableVolume;

  let requested = 0;
  for (const entry of volumes) requested += entry.volume;
  if (!(requested <= availableVolume * (1 + DEFAULTS.tolerance.relative))) {
    throw new RangeError(`tank "${tank.id}": liquid volume ${requested} m^3 exceeds the fluid-available volume ${availableVolume} m^3`);
  }

  let cursor = inner.zMin;
  let loaded = 0;
  let liquidVolume = 0;
  const layers = [];
  for (const entry of volumes) {
    const volume = Math.min(entry.volume, availableVolume - loaded);
    if (!(volume > resolution)) continue; // numerical dust
    const density = componentDensity(tank.propellant, entry.component, tank.id);
    const target = Math.min(loaded + volume, availableVolume);
    const zTo = zAtFluidVolume(inner, baffles, availableVolume, target);
    if (!(zTo > cursor)) continue;
    const properties = fluidPropertiesBetween(inner, baffles, density, cursor, zTo);
    const rollFrac = tank.params.rollCouplingFraction;
    const layerInertia = rollFrac === 1
      ? properties.inertia
      : Object.freeze({ Ixx: properties.inertia.Ixx, Iyy: properties.inertia.Iyy, Izz: properties.inertia.Izz * rollFrac });
    layers.push(Object.freeze({
      component: entry.component,
      volume: properties.volume,
      density,
      mass: properties.mass,
      zFrom: cursor,
      zTo,
      centroidZ: properties.centroidZ,
      inertia: layerInertia,
    }));
    liquidVolume += properties.volume;
    cursor = zTo;
    loaded = target;
  }

  const ullageVolume = availableVolume - liquidVolume > resolution ? availableVolume - liquidVolume : 0;
  const ullageProperties = ullageVolume > 0 && cursor < inner.zMax
    ? fluidPropertiesBetween(inner, baffles, tank.ullage.density, cursor, inner.zMax)
    : null;

  let fuelMass = 0;
  let oxidizerMass = 0;
  for (const layer of layers) {
    if (layer.component === 'fuel') fuelMass += layer.mass;
    else oxidizerMass += layer.mass;
  }
  const ullageMass = ullageProperties ? ullageProperties.mass : 0;
  const ullageMode = tank.ullage.mode;
  const copvGasRemainingKg = ullageMode === 'copv-stored'
    ? Math.max(0, tank.copvSupplyMassKg - ullageMass)
    : 0;
  const copvStationZ = inner.zMin + tank.ullage.copvStationFraction * (inner.zMax - inner.zMin);
  const ullageExtras = ullageMode === 'copv-stored'
    ? { mode: ullageMode, copvGasRemainingKg, copvStationZ }
    : ullageMode === 'autogenous'
      ? { mode: ullageMode, autogenousGasKg: ullageMass }
      : {};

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
      ...ullageExtras,
    }),
    mass: fuelMass + oxidizerMass + ullageMass + copvGasRemainingKg,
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
  const storageTemperatureK = propellant[contents[0].component]?.storageTemperatureK;
  const allowable = designAllowable(params, material, spec.allowableStressPa, id, storageTemperatureK);
  const wall = sizeWall({ params, allowable, propellant, contents, id });
  const geometry = buildGeometry({ params, wall, id });
  const baffles = buildBaffles({ specs: spec.baffles, thickness: params.baffleThickness, inner: geometry.inner, id });
  const capacity = capacityOf(geometry.inner, baffles, id);
  const pieces = structurePieces({ geometry, baffles, material, id });
  const dry = combineMassProperties(pieces.map((piece) => ({ ...piece.properties, volume: piece.volume })));
  const ullage = resolveUllage(spec.ullage, params.meop, id);
  const copvSupplyMassKg = ullage.mode === 'copv-stored' ? ullage.density * capacity.availableVolume : 0;

  const defaultFillFraction = spec.defaultFillFraction === undefined ? 1 : spec.defaultFillFraction;
  if (typeof defaultFillFraction !== 'number' || !Number.isFinite(defaultFillFraction) || defaultFillFraction < 0 || defaultFillFraction > 1) {
    throw new RangeError(`tank "${id}".defaultFillFraction: must be a finite number in [0, 1], got ${defaultFillFraction}`);
  }

  const warnings = [...wall.warnings];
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
    copvSupplyMassKg,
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
  const items = [{ mass: tank.dry.mass, centroidZ: tank.dry.centroidZ, inertia: tank.dry.inertia }];
  for (const layer of state.layers) items.push({ mass: layer.mass, centroidZ: layer.centroidZ, inertia: layer.inertia });
  if (state.ullage.mass > 0) items.push({ mass: state.ullage.mass, centroidZ: state.ullage.centroidZ, inertia: state.ullage.inertia });
  const copvKg = state.ullage.copvGasRemainingKg;
  if (copvKg > 0) {
    const sphereI = 0.4 * copvKg * 0.3 * 0.3;
    items.push({
      mass: copvKg,
      centroidZ: state.ullage.copvStationZ,
      inertia: { Ixx: sphereI, Iyy: sphereI, Izz: sphereI },
    });
  }
  return combineMassProperties(items);
}
