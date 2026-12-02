import { test, assert } from '../harness.mjs';
import {
  createTank,
  createTankState,
  createTankStateFromMasses,
  tankMassProperties,
  ellipsoidDomeMembraneForces,
  TANK_PARAMS,
} from '../../src/parts/tanks.js';
import { ellipsoidDome } from '../../src/math/geometry.js';
import { AIR } from '../../src/config/constants.js';
import { getMaterial } from '../../src/parts/materials.js';
import { getPropellant, gasDensityKgM3 } from '../../src/parts/propellants.js';

function close(actual, expected, tolerance = 1e-10, label = '') {
  const scale = Math.max(1, Math.abs(expected));
  assert.ok(
    Math.abs(actual - expected) <= tolerance * scale,
    `${label || 'value'}: expected ${expected}, got ${actual} (tolerance ${tolerance})`,
  );
}

const AL_LI = getMaterial('al-li-2195');
const YIELD = AL_LI.yieldStrengthPa.value;
const DENSITY = AL_LI.densityKgM3.value;
const RP1_LOX = getPropellant('rp1-lox');
const LOX_DENSITY = RP1_LOX.oxidizer.densityKgM3.value;
const CH4_DENSITY = getPropellant('ch4-lox').fuel.densityKgM3.value;
const N2 = getPropellant('n2-cold-gas').fuel;

const ULLAGE = { gas: 'n2-cold-gas', pressure: 3e5, temperature: 90 };
const LOX_CONTENTS = [{ component: 'oxidizer', volumeShare: 1 }];

function spec(overrides = {}) {
  return {
    id: 'test.tank',
    params: { outerRadius: 1, barrelLength: 6, meop: 3e5 },
    material: 'al-li-2195',
    propellant: 'rp1-lox',
    contents: LOX_CONTENTS,
    ullage: ULLAGE,
    ...overrides,
  };
}

const sigmaAllowable = (fraction = 0.6) => YIELD * fraction;
const membrane = (force, fraction = 0.6, safetyFactor = 1.5) => (force * safetyFactor) / sigmaAllowable(fraction);

test('barrel thickness comes from the plan wall formula and reports its own stress', () => {
  const tank = createTank(spec({ params: { outerRadius: 1.83, barrelLength: 10, meop: 3.5e5 } }));
  const p = 3.5e5;
  const expected = (p * 1.83 * 1.5) / sigmaAllowable();
  close(tank.wall.barrel.membraneThickness, expected, 1e-12, 'membrane thickness');
  assert.equal(tank.wall.barrel.governing, 'membrane');
  close(tank.wall.barrel.thickness, expected, 1e-12, 'thickness');
  close(tank.wall.barrel.hoopStressPa, (p * 1.83) / expected, 1e-12, 'hoop stress');
  close(tank.wall.barrel.axialStressPa, tank.wall.barrel.hoopStressPa / 2, 1e-12, 'axial stress');
  assert.ok(tank.wall.barrel.hoopStressPa < sigmaAllowable(), 'design hoop stress stays below the allowable');
  close(tank.allowable.stressPa, sigmaAllowable(), 1e-12, 'allowable');
});

test('dome membrane forces follow ellipsoid equilibrium and size the dome', () => {
  const p = 3.5e5;
  const radius = 1.83;
  const height = 1.83; // hemisphere: hoop tension, no compression
  const tank = createTank(spec({
    params: { outerRadius: radius, barrelLength: 10, aftDomeHeight: height, forwardDomeHeight: height, meop: p },
  }));
  close(tank.wall.aftDome.meridionalForcePerMetre, (p * radius) / 2, 1e-12, 'meridional force');
  close(tank.wall.aftDome.hoopForcePerMetre, p * radius * (1 - (radius * radius) / (2 * height * height)), 1e-12, 'hoop force');
  assert.equal(tank.wall.aftDome.hoopInCompression, false);
  assert.equal(tank.wall.aftDome.knuckleCheckRequired, false);
  const governing = Math.max((p * radius) / 2, tank.wall.aftDome.hoopForcePerMetre);
  close(tank.wall.aftDome.membraneThickness, membrane(governing), 1e-12, 'dome thickness');
  close(tank.wall.forwardDome.thickness, tank.wall.aftDome.thickness, 1e-12, 'symmetric domes');
});

test('an explicit allowable stress replaces the catalog yield; a material without yield needs one', () => {
  const explicit = createTank(spec({ material: 'carbon-epoxy-im7-8552', allowableStressPa: 3e8 }));
  close(explicit.allowable.stressPa, 3e8, 1e-12, 'explicit allowable');
  assert.match(explicit.allowable.source, /allowableStressPa/);
  assert.throws(
    () => createTank(spec({ material: 'carbon-epoxy-im7-8552' })),
    /allowableStressPa/,
  );
  assert.throws(() => createTank(spec({ material: 'unobtainium' })), /no material/);
  assert.throws(() => createTank(spec({ allowableStressPa: -1 })), RangeError);
});

test('baffles add exactly their plate mass and are reported as pieces', () => {
  const params = { outerRadius: 1, barrelLength: 6, meop: 3e5 };
  const plain = createTank(spec({ params }));
  const baffled = createTank(spec({ params, baffles: [{ z: 3, holeRadius: 0.2 }] }));
  const thickness = baffled.params.baffleThickness;
  const cavityRadius = 1 - baffled.wall.barrel.thickness;
  const expected = Math.PI * (cavityRadius * cavityRadius - 0.2 ** 2) * thickness * DENSITY;
  close(baffled.dry.mass - plain.dry.mass, expected, 1e-10, 'baffle mass');
  const piece = baffled.pieces.find((entry) => entry.id === 'baffle1');
  assert.ok(piece, 'baffle piece is reported');
  close(piece.properties.mass, expected, 1e-12, 'baffle piece mass');
  close(piece.properties.centroidZ, 3, 1e-12, 'baffle station');
});

test('invalid baffles and invalid parameters are rejected with readable errors', () => {
  const params = { outerRadius: 1, barrelLength: 6, meop: 3e5 };
  assert.throws(() => createTank(spec({ params, baffles: [{ z: 99, holeRadius: 0.2 }] })), /outside the inner cavity/);
  assert.throws(() => createTank(spec({ params, baffles: [{ z: 3, holeRadius: 5 }] })), /holeRadius/);
  assert.throws(() => createTank(spec({ params, baffles: [{ z: 3, holeRadius: NaN }] })), RangeError);
  assert.throws(
    () => createTank(spec({ params: { outerRadius: 0.02, barrelLength: 1, meop: 3e5, minimumWallThickness: 0.03 } })),
    /not thinner than/,
  );
  assert.throws(() => createTank(spec({ params: { outerRadius: 1, barrelLength: 0, meop: 3e5 } })), RangeError);
  assert.throws(() => createTank(spec({ params: { outerRadius: 1, barrelLength: 6, meop: -1 } })), Error);
});

test('the parameter schema is exported for editors and applies its defaults', () => {
  assert.equal(TANK_PARAMS.keys.includes('outerRadius'), true);
  const tank = createTank(spec());
  close(tank.params.wallSafetyFactor, 1.5, 1e-12, 'safety factor default');
  close(tank.params.allowableFractionOfYield, 0.6, 1e-12, 'allowable fraction default');
  close(tank.params.minimumWallThickness, 0.002, 1e-12, 'minimum gauge default');
  assert.equal(Object.isFrozen(tank.params), true);
});

test('a full tank has no ullage and an empty tank is all ullage gas', () => {
  const tank = createTank(spec());
  const full = createTankState(tank, { fillFraction: 1 });
  close(full.fillFraction, 1, 1e-9, 'fill fraction');
  close(full.liquidVolume + full.ullageVolume, tank.geometry.innerVolume, 1e-9, 'volumes sum to the cavity');
  assert.ok(full.ullageVolume < 1e-9, 'no ullage volume when full');
  assert.equal(full.ullageMass, 0);
  close(full.oxidizerMass, LOX_DENSITY * tank.geometry.innerVolume, 1e-9, 'full oxidizer mass');

  const empty = createTankState(tank, { fillFraction: 0 });
  assert.equal(empty.liquidVolume, 0);
  close(empty.ullageVolume, tank.geometry.innerVolume, 1e-12, 'empty ullage volume');
  assert.equal(empty.oxidizerMass, 0);
  assert.equal(empty.fuelMass, 0);
  close(empty.ullageMass, tank.ullage.density * tank.geometry.innerVolume, 1e-9, 'ullage gas mass');
  close(tank.ullage.density, gasDensityKgM3(N2, 3e5, 90), 1e-12, 'ideal-gas ullage density');
  assert.equal(empty.mixtureRatio, null);
});

test('propellant layers fill from the aft end and follow their own density', () => {
  const tank = createTank(spec());
  const state = createTankState(tank, { fillFraction: 0.4 });
  assert.equal(state.layers.length, 1);
  const layer = state.layers[0];
  assert.equal(layer.component, 'oxidizer');
  close(layer.zFrom, tank.geometry.inner.zMin, 1e-12, 'layer starts at the aft cavity boundary');
  close(layer.mass, LOX_DENSITY * layer.volume, 1e-10, 'layer mass = density x volume');
  close(layer.zTo, tank.geometry.inner.zAtVolume(layer.volume), 1e-9, 'layer top from the volume inversion');
  close(layer.centroidZ, tank.geometry.inner.solidProperties(LOX_DENSITY, layer.zFrom, layer.zTo).centroidZ, 1e-12, 'layer centroid');
  assert.ok(state.ullage.zFrom >= layer.zTo - 1e-12, 'ullage sits above the liquid');
  close(state.oxidizerMass, state.propellantMass, 1e-12, 'single-component propellant mass');
  assert.equal(state.mixtureRatio, null);
});

test('independent component masses convert through their own densities', () => {
  const tank = createTank(spec());
  const state = createTankStateFromMasses(tank, { oxidizerMass: 10000 });
  close(state.oxidizerMass, 10000, 1e-9, 'requested mass');
  close(state.liquidVolume, 10000 / LOX_DENSITY, 1e-9, 'volume from mass');
  close(state.fillFraction, 10000 / LOX_DENSITY / tank.geometry.innerVolume, 1e-9, 'fill fraction from mass');
  assert.equal(state.fuelMass, 0);
  assert.throws(() => createTankStateFromMasses(tank, { fuelMass: 10 }), /holds no fuel/);
  assert.throws(() => createTankStateFromMasses(tank, { oxidizerMass: 1e9 }), /exceeds the fluid-available volume/);
  assert.throws(() => createTankStateFromMasses(tank, { oxidizerMass: -1 }), RangeError);
});

test('a two-component tank stacks its contents in order and keeps the mass ratio honest', () => {
  const tank = createTank(spec({
    material: 'stainless-304l',
    propellant: 'ch4-lox',
    contents: [{ component: 'oxidizer', volumeShare: 0.8 }, { component: 'fuel', volumeShare: 0.2 }],
  }));
  const state = createTankState(tank, { fillFraction: 0.9 });
  assert.equal(state.layers.length, 2);
  assert.equal(state.layers[0].component, 'oxidizer');
  assert.equal(state.layers[1].component, 'fuel');
  close(state.layers[0].zFrom, tank.geometry.inner.zMin, 1e-12, 'first layer at the aft end');
  assert.ok(state.layers[1].zFrom >= state.layers[0].zTo - 1e-12, 'second layer above the first');
  close(state.oxidizerMass, LOX_DENSITY * state.layers[0].volume, 1e-9, 'oxidizer mass');
  close(state.fuelMass, CH4_DENSITY * state.layers[1].volume, 1e-9, 'fuel mass');
  close(state.mixtureRatio, state.oxidizerMass / state.fuelMass, 1e-12, 'mixture ratio follows the masses');
  close(state.liquidVolume, 0.9 * tank.geometry.innerVolume, 1e-9, 'total liquid volume');
});

test('contents validation: shares, duplicates, components and prodellant type', () => {
  assert.throws(() => createTank(spec({ propellant: 'ch4-lox', contents: undefined })), /contents: required/);
  assert.throws(() => createTank(spec({ contents: [{ component: 'oxidizer', volumeShare: 0.5 }] })), /sum to 1/);
  assert.throws(
    () => createTank(spec({ contents: [{ component: 'oxidizer', volumeShare: 1 }, { component: 'oxidizer', volumeShare: 1 }] })),
    /listed twice/,
  );
  assert.throws(() => createTank(spec({ contents: [{ component: 'pressurant', volumeShare: 1 }] })), /must be "fuel" or "oxidizer"/);
  assert.throws(
    () => createTank(spec({ propellant: 'n2-cold-gas', contents: [{ component: 'fuel', volumeShare: 1 }] })),
    /not a storable liquid/,
  );
  const fuelOnly = createTank(spec({ contents: [{ component: 'fuel', volumeShare: 1 }] }));
  const state = createTankState(fuelOnly, { fillFraction: 0.5 });
  close(state.fuelMass, 810 * state.liquidVolume, 1e-9, 'RP-1 mass');
  assert.equal(state.oxidizerMass, 0);
  assert.equal(state.mixtureRatio, 0);
});

test('ullage must be described and must reference a gas record', () => {
  assert.throws(() => createTank(spec({ ullage: undefined })), /ullage: required/);
  assert.throws(() => createTank(spec({ ullage: { gas: 'nope', pressure: 1e5, temperature: 90 } })), /no propellant/);
  assert.throws(() => createTank(spec({ ullage: { gas: 'rp1-lox', pressure: 1e5, temperature: 90 } })), /not a gas record/);
  assert.throws(() => createTank(spec({ ullage: { gas: 'n2-cold-gas', pressure: 0, temperature: 90 } })), RangeError);
  assert.throws(() => createTank(spec({ ullage: { gas: 'n2-cold-gas', pressure: 1e5, temperature: 0 } })), RangeError);
});

test('the tank centre of mass rises as propellant is loaded', () => {
  const tank = createTank(spec());
  const dry = tank.dry.centroidZ;
  const fractions = [0.2, 0.35, 0.5, 0.65, 0.8, 1];
  const centroids = fractions.map((fillFraction) => tankMassProperties(tank, createTankState(tank, { fillFraction })).centroidZ);
  for (let i = 1; i < centroids.length; i += 1) {
    assert.ok(centroids[i] > centroids[i - 1], `centroid rises from fill ${fractions[i - 1]} to ${fractions[i]}`);
    const liquidHere = createTankState(tank, { fillFraction: fractions[i] }).layers[0].centroidZ;
    const liquidBefore = createTankState(tank, { fillFraction: fractions[i - 1] }).layers[0].centroidZ;
    assert.ok(liquidHere > liquidBefore, "the liquid centroid rises with fill");
  }
});

test('tankMassProperties combines dry, propellant and ullage with a positive inertia tensor', () => {
  const tank = createTank(spec());
  const state = createTankState(tank, { fillFraction: 0.6 });
  const wet = tankMassProperties(tank, state);
  close(wet.mass, tank.dry.mass + state.propellantMass + state.ullageMass, 1e-9, 'total mass');
  assert.equal(wet.inertia.Ixx, wet.inertia.Iyy);
  assert.ok(wet.inertia.Izz > 0 && wet.inertia.Ixx > 0, 'moments of inertia are positive');
  assert.ok(wet.inertia.Izz <= wet.inertia.Ixx + wet.inertia.Iyy + 1e-9, 'Izz obeys the triangle inequality');
  assert.ok(wet.centroidZ > 0 && wet.centroidZ < tank.geometry.overallLength, 'centroid inside the tank');
});

test('fill fraction and state inputs are validated', () => {
  const tank = createTank(spec());
  assert.throws(() => createTankState(tank, { fillFraction: -0.1 }), RangeError);
  assert.throws(() => createTankState(tank, { fillFraction: 1.1 }), RangeError);
  assert.throws(() => createTankState(tank, { fillFraction: NaN }), RangeError);
  assert.throws(() => createTankState({}, {}), /createTank/);
  assert.throws(() => tankMassProperties(tank, {}), /createTankState/);
  assert.throws(() => createTank({}), /id/);
});

test('built tanks and their states are immutable snapshots', () => {
  const tank = createTank(spec({ baffles: [{ z: 3, holeRadius: 0.2 }] }));
  const state = createTankState(tank, { fillFraction: 0.5 });
  assert.equal(Object.isFrozen(tank), true);
  assert.equal(Object.isFrozen(tank.geometry), true);
  assert.equal(Object.isFrozen(tank.wall.barrel), true);
  assert.equal(Object.isFrozen(tank.pieces), true);
  assert.equal(Object.isFrozen(state), true);
  assert.equal(Object.isFrozen(state.layers), true);
  assert.equal(Object.isFrozen(state.layers[0].inertia), true);
  assert.throws(() => {
    'use strict';
    state.layers[0].mass = 1;
  }, TypeError);
});

test('a tank with two domes and no barrel is one ellipsoid cavity', () => {
  const tank = createTank(spec({
    params: { outerRadius: 1, barrelLength: 0, aftDomeHeight: 1, forwardDomeHeight: 1, meop: 3e5 },
  }));
  const thickness = tank.wall.aftDome.thickness;
  const innerRadius = 1 - thickness;
  close(tank.geometry.innerVolume, (4 / 3) * Math.PI * innerRadius ** 3, 1e-11, 'sphere volume');
  close(tank.geometry.overallLength, 2, 1e-12, 'two hemispheres');
  const state = createTankState(tank, { fillFraction: 0.5 });
  close(state.liquidVolume + state.ullageVolume, tank.geometry.innerVolume, 1e-9, 'half the sphere');
  assert.throws(
    () => createTank(spec({ params: { outerRadius: 1, barrelLength: 0, forwardDomeHeight: 1, meop: 3e5 } })),
    /inner cavity/,
  );
});

test('dome membrane resultants match independent cap equilibrium along the meridian', () => {
  const p = 3.5e5;
  const a = 1.83;
  const b = 0.61;
  const forces = ellipsoidDomeMembraneForces({ pressure: p, radius: a, height: b });
  const meridian = ellipsoidDome({ radius: a, height: b, direction: 'aft' });
  // Vertical equilibrium of the cap above the parallel at theta:
  //   p * pi r^2 = N_phi * 2 pi r cos(psi),  cos(psi) = tangent component along the axis.
  for (const theta of [0.15, 0.5, 0.9, 1.3]) {
    const point = meridian.at(theta / (Math.PI / 2));
    const cosPsi = point.dz / Math.hypot(point.dz, point.dr);
    const expected = (p * point.r) / (2 * cosPsi);
    close(forces.meridionalAt(theta), expected, 1e-12, `N_phi at theta=${theta}`);
  }
  // Hoop from normal equilibrium, with both principal radii derived independently from the
  // ellipse: R_phi = Q^3 / (a b) and R_theta = r / cos(psi).
  for (const theta of [0.3, 0.8, 1.2]) {
    const q = Math.hypot(a * Math.cos(theta), b * Math.sin(theta));
    const r = a * Math.sin(theta);
    const cosPsi = (b * Math.sin(theta)) / q;
    const radiusMeridional = q ** 3 / (a * b);
    const radiusCircumferential = r / cosPsi;
    const meridional = (p * r) / (2 * cosPsi);
    const expectedHoop = radiusCircumferential * (p - meridional / radiusMeridional);
    close(forces.hoopAt(theta), expectedHoop, 1e-12, `N_theta at theta=${theta}`);
  }
  close(forces.apex.meridional, forces.apex.hoop, 1e-12, 'apex resultants are equal');
  close(forces.equator.hoop, p * a * (1 - (a * a) / (2 * b * b)), 1e-12, 'equatorial hoop closed form');
  assert.equal(forces.maxTension, forces.apex.meridional, 'apex governs an oblate dome');
  // A hemisphere has no preferred station: both resultants equal p a / 2 everywhere.
  const hemisphere = ellipsoidDomeMembraneForces({ pressure: p, radius: a, height: a });
  close(hemisphere.maxTension, (p * a) / 2, 1e-12, 'hemisphere');
  close(hemisphere.maxHoopTension, (p * a) / 2, 1e-12, 'hemisphere hoop');
  assert.equal(hemisphere.hoopInCompression, false);
});

test('a deep dome is governed by the equatorial hoop, not the apex', () => {
  const p = 5e6;
  const a = 0.5;
  const b = 2;
  const tank = createTank(spec({
    params: { outerRadius: a, barrelLength: 3, aftDomeHeight: b, meop: p },
  }));
  const dome = tank.wall.aftDome;
  const hoopEquator = p * a * (1 - (a * a) / (2 * b * b));
  close(dome.equatorHoopForcePerMetre, hoopEquator, 1e-12, 'equatorial hoop');
  close(dome.governingForcePerMetre, hoopEquator, 1e-12, 'governing resultant');
  assert.equal(dome.governingLocation, 'equator');
  close(dome.membraneThickness, membrane(hoopEquator), 1e-12, 'thickness from the equatorial hoop');
  assert.ok(hoopEquator > (p * a) / 2, 'the deep dome hoop exceeds the equatorial meridional value');
  assert.equal(dome.hoopInCompression, false);
  assert.equal(dome.knuckleCheckRequired, false);
});

test('solid baffles are excluded from fluid volume and the volumes conserve', () => {
  const params = { outerRadius: 1, barrelLength: 6, meop: 3e5 };
  const plain = createTank(spec({ params }));
  const baffles = [{ z: 2, holeRadius: 0.25 }, { z: 4, holeRadius: 0.1 }];
  const baffled = createTank(spec({ params, baffles }));
  const plateThickness = baffled.params.baffleThickness;
  const cavityRadius = 1 - baffled.wall.barrel.thickness;
  const expected = Math.PI * (cavityRadius ** 2 - 0.25 ** 2) * plateThickness
    + Math.PI * (cavityRadius ** 2 - 0.1 ** 2) * plateThickness;
  close(baffled.capacity.baffleVolume, expected, 1e-12, 'baffle solid volume');
  close(baffled.capacity.availableVolume, baffled.capacity.cavityVolume - expected, 1e-12, 'available volume');
  assert.ok(baffled.capacity.availableVolume < plain.capacity.availableVolume, 'baffles reduce fluid capacity');
  assert.equal(plain.capacity.baffleVolume, 0);

  // The same solid volume is already in the dry mass: it is not counted twice.
  close(baffled.dry.mass - plain.dry.mass, expected * DENSITY, 1e-10, 'baffle mass in the dry structure');

  const full = createTankState(baffled, { fillFraction: 1 });
  close(full.liquidVolume, baffled.capacity.availableVolume, 1e-9, 'full fill uses available volume');
  assert.ok(full.ullageVolume < 1e-9, 'no ullage when full');
  close(full.liquidVolume + full.ullageVolume + full.baffleVolume, full.cavityVolume, 1e-9, 'V_liq + V_ull + V_baffle = V_cavity');
  close(full.oxidizerMass, LOX_DENSITY * baffled.capacity.availableVolume, 1e-9, 'fluid mass excludes baffles');

  const empty = createTankState(baffled, { fillFraction: 0 });
  close(empty.ullageVolume, baffled.capacity.availableVolume, 1e-12, 'empty tank is all ullage');
  close(empty.liquidVolume + empty.ullageVolume + empty.baffleVolume, empty.cavityVolume, 1e-9, 'empty conservation');

  const half = createTankState(baffled, { fillFraction: 0.5 });
  close(half.fillFraction, 0.5, 1e-9, 'fill fraction is measured on available volume');
  close(half.liquidVolume, 0.5 * baffled.capacity.availableVolume, 1e-9, 'half the available volume');
  close(half.liquidVolume + half.ullageVolume + half.baffleVolume, half.cavityVolume, 1e-9, 'partial conservation');
  assert.ok(half.layers[0].volume <= half.liquidVolume + 1e-12);
});

test('partial fills with baffles keep layer mass, centroid and inertia physical', () => {
  const tank = createTank(spec({
    params: { outerRadius: 1, barrelLength: 6, meop: 3e5 },
    baffles: [{ z: 2, holeRadius: 0.3 }, { z: 4.5, holeRadius: 0.3 }],
  }));
  let previousMass = 0;
  let previousCentroid = -Infinity;
  for (const fillFraction of [0.1, 0.3, 0.5, 0.7, 0.9, 1]) {
    const state = createTankState(tank, { fillFraction });
    assert.ok(state.propellantMass > previousMass, 'propellant mass grows with fill');
    previousMass = state.propellantMass;
    const layer = state.layers[0];
    assert.ok(layer.volume > 0);
    close(layer.mass, LOX_DENSITY * layer.volume, 1e-9, 'layer mass from its own density');
    assert.ok(layer.centroidZ > previousCentroid, 'liquid centroid rises with fill');
    previousCentroid = layer.centroidZ;
    assert.ok(layer.inertia.Izz > 0 && layer.inertia.Ixx > 0);
    assert.ok(layer.inertia.Izz <= 2 * layer.inertia.Ixx + 1e-9, 'inertia obeys the triangle inequality');
    close(state.liquidVolume + state.ullageVolume + state.baffleVolume, state.cavityVolume, 1e-9, 'conservation at every fill');
  }
});

test('a flat baffle in a dome is clipped to the cavity envelope instead of crossing the wall', () => {
  const tank = createTank(spec({
    params: { outerRadius: 1, barrelLength: 4, aftDomeHeight: 1, forwardDomeHeight: 1, meop: 3e5 },
    baffles: [{ z: 5.3, holeRadius: 0.1 }],
  }));
  const baffle = tank.baffles[0];
  const inner = tank.geometry.inner;
  assert.equal(baffle.fit, 'clippedToEnvelope');
  assert.ok(baffle.outerRadius < baffle.centreRadius, 'the plate is smaller than the centre-plane vacancy');
  // The plate radius is the minimum cavity radius across the plate, so neither face crosses the wall.
  assert.ok(baffle.outerRadius <= inner.radiusAt(baffle.z - baffle.thickness / 2) + 1e-12, 'aft face fits');
  assert.ok(baffle.outerRadius <= inner.radiusAt(baffle.z + baffle.thickness / 2) + 1e-12, 'forward face fits');
  // Independent hemisphere geometry for the forward inner dome.
  const innerRadius = 1 - tank.wall.forwardDome.thickness;
  // The barrel runs from z = 1 to z = 5, so the forward inner dome starts at z = 5.
  const expected = Math.sqrt(innerRadius ** 2 - (baffle.z + baffle.thickness / 2 - 5) ** 2);
  close(baffle.outerRadius, expected, 1e-12, 'envelope radius');
  close(baffle.solidVolume, Math.PI * (baffle.outerRadius ** 2 - 0.1 ** 2) * baffle.thickness, 1e-12, 'clipped plate volume');

  const barrelBaffle = createTank(spec({
    params: { outerRadius: 1, barrelLength: 6, meop: 3e5 },
    baffles: [{ z: 3, holeRadius: 0.1 }],
  })).baffles[0];
  assert.equal(barrelBaffle.fit, 'fullSpan');
  assert.equal(barrelBaffle.envelopeGap, 0);
});

test('baffleThickness may be zero only when no baffles are specified', () => {
  const params = { outerRadius: 1, barrelLength: 6, meop: 3e5, baffleThickness: 0 };
  const plain = createTank(spec({ params }));
  assert.equal(plain.baffles.length, 0);
  assert.equal(plain.capacity.baffleVolume, 0);
  assert.throws(
    () => createTank(spec({ params, baffles: [{ z: 3, holeRadius: 0.1 }] })),
    /baffleThickness/,
  );
});

/** Exact volume of the inward normal offset of one ellipsoidal dome, integrated numerically. */
function exactOffsetDomeVolume(a, b, wallThickness, divisions = 20000) {
  const point = (theta) => {
    const q = Math.hypot(a * Math.cos(theta), b * Math.sin(theta));
    return [
      a * Math.sin(theta) - (wallThickness * b * Math.sin(theta)) / q,
      b * (1 - Math.cos(theta)) + (wallThickness * a * Math.cos(theta)) / q,
    ];
  };
  const dTheta = Math.PI / 2 / divisions;
  let integral = 0;
  for (let i = 0; i < divisions; i += 1) {
    const theta = (i + 0.5) * dTheta;
    const [radius] = point(theta);
    const [, zForward] = point(theta + 1e-7);
    const [, zAft] = point(theta - 1e-7);
    integral += radius * radius * ((zForward - zAft) / 2e-7) * dTheta;
  }
  return Math.PI * integral;
}

test('fill inversion matches the fluid volume around a baffle', () => {
  const tank = createTank(spec({
    params: { outerRadius: 1, barrelLength: 6, meop: 3e5 },
    baffles: [{ z: 3, holeRadius: 0.4 }],
  }));
  const inner = tank.geometry.inner;
  for (const fillFraction of [0.2, 0.45, 0.52, 0.8, 1]) {
    const state = createTankState(tank, { fillFraction });
    let solid = 0;
    for (const baffle of tank.baffles) {
      const lo = Math.max(inner.zMin, baffle.shape.zMin);
      const hi = Math.min(state.ullage.zFrom, baffle.shape.zMax);
      if (hi > lo) solid += baffle.shape.volume(lo, hi);
    }
    const fluid = inner.volume(inner.zMin, state.ullage.zFrom) - solid;
    close(fluid, state.liquidVolume, 1e-6, `fluid volume at ${fillFraction}`);
    if (state.layers.length > 0) close(state.ullage.zFrom, state.layers[state.layers.length - 1].zTo, 1e-12, 'surface is the layer top');
  }
});

// ---- tests revised by the S06a audit (exact cavity, von Mises dome, plate bulkhead, honest status) ----

const LOW_P_ULLAGE = { gas: 'n2-cold-gas', pressure: 1e5, temperature: 90 };

test('minimum gauge governs at low pressure and is reported as such', () => {
  const tank = createTank(spec({ params: { outerRadius: 1, barrelLength: 6, meop: 1e5 }, ullage: LOW_P_ULLAGE }));
  assert.equal(tank.wall.barrel.governing, 'minimumGauge');
  close(tank.wall.barrel.thickness, tank.params.minimumWallThickness, 1e-12, 'thickness');
  close(tank.wall.barrel.hoopStressPa, 1e5 / tank.params.minimumWallThickness, 1e-12, 'hoop stress at gauge');
  assert.ok(tank.wall.barrel.membraneThickness < tank.wall.barrel.thickness);
});

test('a cylindrical tank has an exact cavity and a dry mass equal to envelope minus cavity', () => {
  const tank = createTank(spec());
  const t = tank.wall.barrel.thickness;
  const plate = tank.wall.aftBulkhead.thickness;
  const radius = tank.params.outerRadius;
  const length = tank.params.barrelLength;
  close(tank.geometry.outerVolume, Math.PI * radius * radius * length, 1e-12, 'outer volume');
  close(tank.geometry.innerVolume, Math.PI * (radius - t) ** 2 * (length - 2 * plate), 1e-12, 'inner volume');
  close(tank.geometry.inner.zMin, plate, 1e-12, 'cavity starts at the aft plate face');
  close(tank.geometry.inner.zMax, length - plate, 1e-12, 'cavity ends at the forward plate face');
  const tube = Math.PI * (radius ** 2 - (radius - t) ** 2) * length;
  const disc = Math.PI * (radius - t) ** 2 * plate;
  close(tank.dry.mass, DENSITY * (tube + 2 * disc), 1e-10, 'dry mass');
  close(tank.dry.mass / DENSITY, tank.geometry.outerVolume - tank.geometry.innerVolume, 1e-10, 'wall volume = envelope - cavity');
  close(tank.dry.centroidZ, length / 2, 1e-10, 'dry centroid');
  assert.deepEqual(tank.pieces.map((piece) => piece.id), ['barrel', 'aftBulkhead', 'forwardBulkhead']);
  assert.equal(tank.pieces.every((piece) => piece.properties.mass > 0), true);
});

test('a domed tank cavity is the exact normal offset of both domes plus the barrel', () => {
  const height = 0.5;
  const params = { outerRadius: 1, barrelLength: 4, aftDomeHeight: height, forwardDomeHeight: height, meop: 3e5 };
  const tank = createTank(spec({ params }));
  const barrelRadius = 1 - tank.wall.barrel.thickness;
  const domeThickness = tank.wall.aftDome.thickness;
  const expected = 2 * exactOffsetDomeVolume(1, height, domeThickness) + Math.PI * barrelRadius * barrelRadius * 4;
  close(tank.geometry.innerVolume, expected, 1e-9, 'domed inner volume');
  close(tank.geometry.overallLength, 5, 1e-12, 'overall length');
  close(tank.geometry.inner.zMin, domeThickness, 1e-12, 'aft dome apex thickness');
  close(tank.geometry.inner.zMax, 4 + height + height - domeThickness, 1e-12, 'forward apex');
  assert.deepEqual(tank.pieces.map((piece) => piece.id), ['aftDome', 'barrel', 'forwardDome']);
});

test('a shallow dome that goes into hoop compression is sized on von Mises, not tension alone', () => {
  const p = 3.5e5;
  const radius = 1.83;
  const height = 0.61; // b / a = 0.333 < 1 / sqrt(3): the equator governs the yield state
  const tank = createTank(spec({ params: { outerRadius: radius, barrelLength: 10, aftDomeHeight: height, meop: p } }));
  const dome = tank.wall.aftDome;
  const apex = (p * radius * radius) / (2 * height);
  const nPhi = (p * radius) / 2;
  const nTheta = p * radius * (1 - (radius * radius) / (2 * height * height));
  const vonMises = Math.sqrt(nPhi * nPhi - nPhi * nTheta + nTheta * nTheta);
  close(dome.apexMeridionalForcePerMetre, apex, 1e-12, 'apex meridional resultant');
  close(dome.equatorMeridionalForcePerMetre, nPhi, 1e-12, 'equator meridional resultant');
  close(dome.equatorHoopForcePerMetre, nTheta, 1e-12, 'equatorial hoop');
  assert.ok(nTheta < 0 && vonMises > apex, 'compressive hoop makes the equator von Mises the largest resultant');
  close(dome.governingForcePerMetre, vonMises, 1e-12, 'governing resultant is the equatorial von Mises value');
  assert.equal(dome.governingCriterion, 'vonMises');
  assert.equal(dome.governingLocation, 'equator');
  close(dome.membraneThickness, membrane(vonMises), 1e-12, 'thickness from von Mises');
  assert.ok(dome.membraneThickness > membrane(apex), 'tension-only sizing would understate the wall');
  assert.equal(dome.hoopInCompression, true);
  assert.equal(dome.knuckleCheckRequired, true);
  assert.equal(dome.status, 'membraneSizedKnuckleUnchecked');
  assert.equal(dome.pressureQualified, false);
  const onset = (Math.acos(Math.sqrt((radius * radius / 2 - height * height) / (radius * radius - height * height))) * 180) / Math.PI;
  close(dome.compressionStartAngleDeg, onset, 1e-12, 'compression onset angle');
  assert.ok(tank.warnings.some((warning) => /knuckle|buckling/.test(warning)), 'unmodelled knuckle is reported');
});

test('aft and forward domes of identical shape size identically', () => {
  const params = { outerRadius: 1, barrelLength: 5, aftDomeHeight: 0.55, forwardDomeHeight: 0.55, meop: 1e6 };
  const tank = createTank(spec({ params, ullage: { gas: 'n2-cold-gas', pressure: 1e6, temperature: 90 } }));
  close(tank.wall.aftDome.thickness, tank.wall.forwardDome.thickness, 1e-12, 'equal thickness');
  close(tank.wall.aftDome.governingForcePerMetre, tank.wall.forwardDome.governingForcePerMetre, 1e-12, 'equal resultant');
  assert.equal(tank.wall.aftDome.governingLocation, tank.wall.forwardDome.governingLocation);
  const forces = ellipsoidDomeMembraneForces({ pressure: 1e6, radius: 1, height: 0.55 });
  close(tank.wall.aftDome.compressionStartAngleDeg, (forces.compressionStartAngleRad * 180) / Math.PI, 1e-12);
});

test('a moderately shallow dome stays in tension and is governed by the apex', () => {
  const p = 1e6;
  const a = 1;
  const b = 0.8; // b > a / sqrt(2): N_theta > 0 everywhere
  const tank = createTank(spec({
    params: { outerRadius: a, barrelLength: 4, aftDomeHeight: b, forwardDomeHeight: b, meop: p },
    ullage: { gas: 'n2-cold-gas', pressure: 1e6, temperature: 90 },
  }));
  const dome = tank.wall.aftDome;
  assert.equal(dome.hoopInCompression, false);
  assert.equal(dome.knuckleCheckRequired, false);
  assert.equal(dome.governingLocation, 'apex');
  assert.equal(dome.governingCriterion, 'principalTension');
  close(dome.apexMeridionalForcePerMetre, (p * a * a) / (2 * b), 1e-12, 'apex resultant');
  close(dome.membraneThickness, membrane((p * a * a) / (2 * b)), 1e-12, 'apex-governed thickness');
  assert.equal(dome.status, 'membraneSized');
  assert.equal(tank.wall.allSegmentsSized, true);
  assert.equal(tank.wall.pressureQualified, false, 'S06a never claims a pressure qualification');
});

test('a low-pressure shallow dome reports minimum gauge while keeping the correct resultant', () => {
  const p = 1e5;
  const a = 1;
  const b = 0.5;
  const tank = createTank(spec({ params: { outerRadius: a, barrelLength: 5, aftDomeHeight: b, meop: p }, ullage: LOW_P_ULLAGE }));
  const dome = tank.wall.aftDome;
  const forces = ellipsoidDomeMembraneForces({ pressure: p, radius: a, height: b });
  close(dome.governingForcePerMetre, forces.governingResultant, 1e-12, 'governing resultant');
  close(dome.membraneThickness, membrane(forces.governingResultant), 1e-12, 'required membrane thickness');
  close(dome.thickness, tank.params.minimumWallThickness, 1e-12, 'minimum gauge applies');
  assert.equal(dome.governing, 'minimumGauge');
  close(dome.governingMembraneStressPa, forces.governingResultant / dome.thickness, 1e-12, 'stress at gauge');
});

test('flat bulkheads are sized as Kirchhoff plates and are never reported as qualified', () => {
  const tank = createTank(spec());
  const plate = tank.wall.aftBulkhead;
  const radius = 1 - tank.wall.barrel.thickness;
  const expected = radius * Math.sqrt((1.2375 * 3e5 * 1.5) / sigmaAllowable());
  close(plate.thickness, expected, 1e-12, 'plate thickness from sigma = beta p (r/t)^2');
  close(plate.bendingStressPa, 1.2375 * 3e5 * (radius / plate.thickness) ** 2, 1e-12, 'plate stress');
  assert.ok(plate.thickness > 10 * tank.wall.barrel.thickness, 'a flat plate is an order of magnitude thicker than the barrel');
  assert.equal(plate.status, 'plateBendingSized');
  assert.equal(plate.sized, true);
  assert.equal(plate.pressureQualified, false);
  assert.equal(tank.wall.pressureQualified, false);
  assert.equal(tank.wall.qualificationGaps.length > 0, true);
  const clamped = createTank(spec({ params: { outerRadius: 1, barrelLength: 6, meop: 3e5, bulkheadPlateCoefficient: 0.75 } }));
  assert.ok(clamped.wall.aftBulkhead.thickness < plate.thickness, 'a clamped edge needs a thinner plate');
  const piece = tank.pieces.find((entry) => entry.id === 'aftBulkhead');
  assert.equal(piece.kind, 'flatBulkhead');
  assert.equal(piece.pressureQualified, false);
  close(piece.properties.mass, DENSITY * Math.PI * radius * radius * plate.thickness, 1e-10, 'plate mass');
});

test('domed ends replace the plates; sized does not mean qualified', () => {
  const tank = createTank(spec({ params: { outerRadius: 1, barrelLength: 4, aftDomeHeight: 1, forwardDomeHeight: 1, meop: 3e5 } }));
  assert.equal(tank.wall.aftBulkhead, null);
  assert.equal(tank.wall.forwardBulkhead, null);
  assert.equal(tank.wall.allSegmentsSized, true);
  assert.equal(tank.wall.pressureQualified, false);
  assert.equal(tank.wall.aftDome.status, 'membraneSized');
  assert.equal(tank.pieces.every((piece) => piece.pressureQualified === false || piece.kind === 'baffle'), true);
  assert.equal(tank.warnings.length, 0);
});

test('the cavity dome is the exact normal offset (volume checked against an independent integral)', () => {
  const a = 1.83;
  const b = 0.61;
  const tank = createTank(spec({ params: { outerRadius: a, barrelLength: 0, aftDomeHeight: b, forwardDomeHeight: b, meop: 3.5e5 } }));
  const thickness = tank.wall.aftDome.thickness;
  assert.ok(thickness > a * 0.002, 'the dome wall is membrane-governed, not minimum gauge');
  close(tank.geometry.innerVolume, 2 * exactOffsetDomeVolume(a, b, thickness), 1e-9, 'exact offset cavity');
  const scaled = 2 * (2 / 3) * Math.PI * (a - thickness) ** 2 * (b - thickness);
  assert.ok(Math.abs(scaled - tank.geometry.innerVolume) / tank.geometry.innerVolume > 5e-4, 'the old scaled ellipsoid was measurably wrong');
  assert.equal(tank.geometry.innerOffset.exactNormalOffset, true);
  const sphere = createTank(spec({ params: { outerRadius: 1, barrelLength: 0, aftDomeHeight: 1, forwardDomeHeight: 1, meop: 3e5 } }));
  close(sphere.geometry.innerVolume, (4 / 3) * Math.PI * (1 - sphere.wall.aftDome.thickness) ** 3, 1e-11, 'sphere');
});
