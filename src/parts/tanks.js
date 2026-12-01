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
// Wall sizing (per segment, membrane only):
//   barrel hoop  t = p r / sigma_allow * SF          (Plan §5 layer 1)
//   dome         N_phi = p a / 2                     (axial equilibrium of the dome cap)
//                N_theta = p a (1 - a^2 / (2 h^2))   (normal equilibrium, r1 = h^2/a at the
//                                                    equator of an ellipsoid with semi-axes
//                                                    a, h, and r2 = a)
//                t = max(N_phi, N_theta) / sigma_allow * SF   (tension only, see below)
// with sigma_allow = yield strength x allowableFractionOfYield, or an explicit
// `allowableStressPa`. Catalog strengths are reported/typical values, not design allowables
// (materials.js says so itself), so the fraction is explicit data, never implicit.
// Minimum gauge thickness is applied after the membrane calculation and reported as the
// governing case. A shallow dome has N_theta < 0 (hoop compression at the equator): the
// model sizes the dome on its tensile membrane force and flags the missing knuckle check,
// because buckling of a compression ring is not modelled here.
//
// Mass properties are thin-wall (areal) for shells and solid for baffle plates. Propellant
// layers fill the inner cavity from the aft end upward, so a partially filled tank has a
// physically placed centroid instead of a uniform lump.

import { DEFAULTS } from '../config/constants.js';
import { resolveParams, defineSchema, isPlainObject } from './schema.js';
import { getMaterial } from './materials.js';
import { getPropellant, gasDensityKgM3 } from './propellants.js';
import { cylinder, ellipsoidDome, ring, createBodyOfRevolution, combineMassProperties } from '../math/geometry.js';

const COMPONENTS = Object.freeze(['fuel', 'oxidizer']);
const LIQUID_PHASE = 'liquid';
const GAS_PHASE = 'gas';

/** Editable tank parameters (S05-A schema: SI storage, display units for humans). */
export const TANK_PARAMS = defineSchema({
  outerRadius: { unit: 'm', min: 0.02, max: 20, default: 1.83, label: 'Barrel outer radius' },
  barrelLength: { unit: 'm', min: 0, max: 100, default: 10, label: 'Cylindrical barrel length' },
  aftDomeHeight: { unit: 'm', min: 0, max: 20, default: 0, label: 'Aft dome height', description: '0 gives a flat aft bulkhead' },
  forwardDomeHeight: { unit: 'm', min: 0, max: 20, default: 0, label: 'Forward dome height', description: '0 gives a flat forward bulkhead' },
  meop: { unit: 'Pa', display: 'bar', min: 0, max: 2e7, default: 3e5, label: 'Maximum expected operating pressure' },
  wallSafetyFactor: { unit: '-', min: 1, max: 3, default: 1.5, label: 'Wall safety factor' },
  allowableFractionOfYield: { unit: '-', min: 0.1, max: 1, default: 0.6, label: 'Allowable fraction of yield strength' },
  minimumWallThickness: { unit: 'm', display: 'mm', min: 0, max: 0.05, default: 0.002, label: 'Minimum gauge thickness' },
  baffleThickness: { unit: 'm', display: 'mm', min: 0, max: 0.05, default: 0.004, label: 'Baffle plate thickness' },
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
    membraneThickness: membrane,
    thickness,
    governing: membrane >= params.minimumWallThickness ? 'membrane' : 'minimumGauge',
    hoopStressPa,
    axialStressPa: hoopStressPa / 2,
  });
}

/** Ellipsoidal dome membrane sizing (see the module header for the equilibrium used). */
function sizeDome({ params, allowable, radius, height, kind }) {
  const meridional = (params.meop * radius) / 2;
  const hoop = params.meop * radius * (1 - (radius * radius) / (2 * height * height));
  // A compressive equatorial hoop is a knuckle/support-ring problem that this model does not
  // size; size the dome on its tensile membrane force and flag the compression instead.
  const governingForce = Math.max(meridional, hoop);
  const membrane = (governingForce * params.wallSafetyFactor) / allowable.stressPa;
  const thickness = Math.max(membrane, params.minimumWallThickness);
  return Object.freeze({
    kind,
    radius,
    height,
    meridionalForcePerMetre: meridional,
    hoopForcePerMetre: hoop,
    hoopInCompression: hoop < 0,
    membraneThickness: membrane,
    thickness,
    governing: membrane >= params.minimumWallThickness ? 'membrane' : 'minimumGauge',
    governingMembraneStressPa: thickness > 0 ? governingForce / thickness : 0,
    knuckleCheckRequired: hoop < 0,
  });
}

function sizeWall({ params, allowable }) {
  const barrel = sizeBarrel({ params, allowable });
  const { outerRadius: radius, aftDomeHeight, forwardDomeHeight } = params;
  const aftDome = aftDomeHeight > 0
    ? sizeDome({ params, allowable, radius, height: aftDomeHeight, kind: 'aftDome' })
    : null;
  const forwardDome = forwardDomeHeight > 0
    ? sizeDome({ params, allowable, radius, height: forwardDomeHeight, kind: 'forwardDome' })
    : null;
  return Object.freeze({ barrel, aftDome, forwardDome });
}

/**
 * Outer and inner bodies of revolution. The inner cavity is the outer profile offset inward
 * by the local wall thickness (uniform per segment, so a thickness step appears at the
 * barrel/dome joint, as a real weld land does). A zero dome height is a flat bulkhead: its
 * plate is part of the dry structure, and the cavity ends at the plate's inner face.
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
    shells.push({ id: 'aftDome', shape, thickness: wall.aftDome.thickness });
  }
  if (barrelLength > 0) {
    const shape = cylinder({ radius, length: barrelLength, z: zBarrel });
    outerShapes.push(shape);
    shells.push({ id: 'barrel', shape, thickness: wall.barrel.thickness });
  }
  if (forwardHeight > 0) {
    const shape = ellipsoidDome({ radius, height: forwardHeight, direction: 'forward', z: zForwardBase });
    outerShapes.push(shape);
    shells.push({ id: 'forwardDome', shape, thickness: wall.forwardDome.thickness });
  }
  if (outerShapes.length === 0) {
    throw new RangeError(`tank "${id}": barrelLength and both dome heights are zero, so the tank has no volume`);
  }
  const outer = createBodyOfRevolution(outerShapes, { name: `tank "${id}" outer` });

  const plateThickness = wall.barrel.thickness;
  const innerRadius = radius - plateThickness;
  if (!(innerRadius > 0)) {
    throw new RangeError(`tank "${id}": barrel wall ${plateThickness} m is not thinner than the outer radius ${radius} m`);
  }
  const innerStart = aftHeight > 0 ? aftHeight : plateThickness;
  const innerEnd = forwardHeight > 0 ? zForwardBase : zForwardBase - plateThickness;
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
      thickness: plateThickness,
      shape: ring({ outerRadius: radius, innerRadius: 0, length: plateThickness, z: 0 }),
    });
  }
  if (forwardHeight === 0) {
    plates.push({
      id: 'forwardBulkhead',
      thickness: plateThickness,
      shape: ring({ outerRadius: radius, innerRadius: 0, length: plateThickness, z: zForwardBase - plateThickness }),
    });
  }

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
  });
}

/** Baffle plates: annular discs spanning the cavity at their station. */
function buildBaffles({ specs, thickness, inner, id }) {
  if (specs === undefined) return Object.freeze([]);
  if (!Array.isArray(specs)) throw new TypeError(`tank "${id}".baffles: must be an array of { z, holeRadius }`);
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
    const outerRadius = inner.radiusAt(z);
    if (holeRadius >= outerRadius) {
      throw new RangeError(`tank "${id}".baffles[${index}].holeRadius: ${holeRadius} m must be below the cavity radius ${outerRadius} m at z = ${z} m`);
    }
    return Object.freeze({
      id: `baffle${index + 1}`,
      z,
      holeRadius,
      thickness,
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
      area: properties.area,
      properties: Object.freeze({ mass: properties.mass, centroidZ: properties.centroidZ, inertia: properties.inertia }),
    });
  }
  for (const plate of geometry.plates) {
    const properties = plate.shape.solidProperties(density);
    pieces.push({
      id: plate.id,
      kind: 'plate',
      thickness: plate.thickness,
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

/**
 * Build a tank from data. See the module header for the model and the axial datum.
 * @returns frozen tank: { id, name, params, material, propellant, contents, ullage,
 *   allowable, wall, geometry, pieces, dry, baffles, defaultFillFraction }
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
  const pieces = structurePieces({ geometry, baffles, material, id });
  const dry = combineMassProperties(pieces.map((piece) => piece.properties));
  const ullage = resolveUllage(spec.ullage, id);

  const defaultFillFraction = spec.defaultFillFraction === undefined ? 1 : spec.defaultFillFraction;
  if (typeof defaultFillFraction !== 'number' || !Number.isFinite(defaultFillFraction) || defaultFillFraction < 0 || defaultFillFraction > 1) {
    throw new RangeError(`tank "${id}".defaultFillFraction: must be a finite number in [0, 1], got ${defaultFillFraction}`);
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
    pieces,
    dry,
    baffles,
    defaultFillFraction,
  });
}

function assertTank(tank, caller) {
  if (!tank || typeof tank !== 'object' || !tank.geometry || !tank.geometry.inner || !Array.isArray(tank.contents)) {
    throw new TypeError(`${caller}: pass a tank built by createTank()`);
  }
}

/**
 * Tank state for a liquid fill fraction. Layers stack from the aft end in `contents` order,
 * so each component's mass, centroid and inertia follow its own density; the remaining
 * volume holds the ullage gas at its design pressure and temperature.
 */
function stateFromVolumes(tank, volumes) {
  const inner = tank.geometry.inner;
  const innerVolume = tank.geometry.innerVolume;
  if (!(innerVolume > 0)) throw new RangeError(`tank "${tank.id}": the inner cavity has no volume`);

  let requested = 0;
  for (const entry of volumes) requested += entry.volume;
  if (!(requested <= innerVolume * (1 + DEFAULTS.tolerance.relative))) {
    throw new RangeError(`tank "${tank.id}": liquid volume ${requested} m^3 exceeds the inner volume ${innerVolume} m^3`);
  }

  let cursor = inner.zMin;
  let loaded = 0;
  const layers = [];
  for (const entry of volumes) {
    const volume = Math.min(entry.volume, innerVolume - loaded);
    if (!(volume > 0)) continue;
    const density = componentDensity(tank.propellant, entry.component, tank.id);
    const target = Math.min(loaded + volume, innerVolume);
    const zTo = inner.zAtVolume(target);
    if (!(zTo > cursor)) continue; // a layer below numerical resolution adds nothing
    const properties = inner.solidProperties(density, cursor, zTo);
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

  const liquidVolume = innerVolume - inner.volume(cursor, inner.zMax);
  const ullageVolume = innerVolume - liquidVolume;
  const ullageProperties = ullageVolume > 0 ? inner.solidProperties(tank.ullage.density, cursor, inner.zMax) : null;

  let fuelMass = 0;
  let oxidizerMass = 0;
  for (const layer of layers) {
    if (layer.component === 'fuel') fuelMass += layer.mass;
    else oxidizerMass += layer.mass;
  }
  const ullageMass = ullageProperties ? ullageProperties.mass : 0;

  return Object.freeze({
    fillFraction: liquidVolume / innerVolume,
    liquidVolume,
    ullageVolume,
    ullageFraction: ullageVolume / innerVolume,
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

/** Tank state from a liquid fill fraction in [0, 1] (default: the tank's design fill). */
export function createTankState(tank, { fillFraction = tank.defaultFillFraction } = {}) {
  assertTank(tank, 'createTankState');
  if (typeof fillFraction !== 'number' || !Number.isFinite(fillFraction) || fillFraction < 0 || fillFraction > 1) {
    throw new RangeError(`tank "${tank.id}": fillFraction must be a finite number in [0, 1], got ${fillFraction}`);
  }
  const liquidVolume = fillFraction * tank.geometry.innerVolume;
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
