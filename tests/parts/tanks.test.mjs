import { test, assert } from '../harness.mjs';
import { createTank, createTankState, createTankStateFromMasses, tankMassProperties, TANK_PARAMS } from '../../src/parts/tanks.js';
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

test('minimum gauge governs at low pressure and is reported as such', () => {
  const tank = createTank(spec({ params: { outerRadius: 1, barrelLength: 6, meop: 1e5 } }));
  assert.equal(tank.wall.barrel.governing, 'minimumGauge');
  close(tank.wall.barrel.thickness, tank.params.minimumWallThickness, 1e-12, 'thickness');
  close(tank.wall.barrel.hoopStressPa, 1e5 / tank.params.minimumWallThickness, 1e-12, 'hoop stress at gauge');
  assert.ok(tank.wall.barrel.membraneThickness < tank.wall.barrel.thickness);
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

test('a shallow dome reports equatorial hoop compression and requires a knuckle check', () => {
  const p = 3.5e5;
  const radius = 1.83;
  const height = 0.61;
  const tank = createTank(spec({
    params: { outerRadius: radius, barrelLength: 10, aftDomeHeight: height, meop: p },
  }));
  assert.equal(tank.wall.aftDome.hoopInCompression, true);
  assert.equal(tank.wall.aftDome.knuckleCheckRequired, true);
  assert.ok(tank.wall.aftDome.hoopForcePerMetre < 0, 'compressive hoop force');
  // Sized on the tensile membrane force, not on the compressive hoop force.
  close(tank.wall.aftDome.membraneThickness, membrane((p * radius) / 2), 1e-12, 'dome thickness');
  assert.equal(tank.wall.aftDome.governing, 'minimumGauge');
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

test('a cylindrical tank has the exact inner cavity and a dry mass made of its own pieces', () => {
  const tank = createTank(spec());
  const thickness = tank.wall.barrel.thickness;
  const radius = tank.params.outerRadius;
  const length = tank.params.barrelLength;
  close(tank.geometry.outerVolume, Math.PI * radius * radius * length, 1e-12, 'outer volume');
  close(tank.geometry.innerVolume, Math.PI * (radius - thickness) ** 2 * (length - 2 * thickness), 1e-12, 'inner volume');
  close(tank.geometry.inner.zMin, thickness, 1e-12, 'cavity starts at the aft bulkhead face');
  close(tank.geometry.inner.zMax, length - thickness, 1e-12, 'cavity ends at the forward bulkhead face');
  close(tank.geometry.overallLength, length, 1e-12, 'overall length');

  const shell = 2 * Math.PI * radius * length * thickness * DENSITY;
  const plate = Math.PI * radius * radius * thickness * DENSITY;
  close(tank.dry.mass, shell + 2 * plate, 1e-10, 'dry mass');
  close(tank.dry.centroidZ, length / 2, 1e-10, 'dry centroid');
  assert.deepEqual(tank.pieces.map((piece) => piece.id), ['barrel', 'aftBulkhead', 'forwardBulkhead']);
  assert.equal(tank.pieces.every((piece) => piece.properties.mass > 0), true);
});

test('a domed tank adds both dome volumes and the correct cavity length', () => {
  const height = 0.5;
  const params = { outerRadius: 1, barrelLength: 4, aftDomeHeight: height, forwardDomeHeight: height, meop: 3e5 };
  const tank = createTank(spec({ params }));
  const barrelThickness = tank.wall.barrel.thickness;
  const domeThickness = tank.wall.aftDome.thickness;
  const barrelRadius = 1 - barrelThickness;
  const domeRadius = 1 - domeThickness;
  const domeInnerHeight = height - domeThickness;
  const expected = 2 * ((2 / 3) * Math.PI * domeRadius * domeRadius * domeInnerHeight) + Math.PI * barrelRadius * barrelRadius * 4;
  close(tank.geometry.innerVolume, expected, 1e-11, 'domed inner volume');
  close(tank.geometry.overallLength, 5, 1e-12, 'overall length');
  close(tank.geometry.inner.zMin, domeThickness, 1e-12, 'aft dome apex thickness');
  close(tank.geometry.inner.zMax, 4 + height + domeInnerHeight, 1e-12, 'forward apex');
  assert.deepEqual(tank.pieces.map((piece) => piece.id), ['aftDome', 'barrel', 'forwardDome']);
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
  assert.throws(() => createTankStateFromMasses(tank, { oxidizerMass: 1e9 }), /exceeds the inner volume/);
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
