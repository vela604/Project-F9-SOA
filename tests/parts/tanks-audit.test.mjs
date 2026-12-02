// S06a audit regressions for src/parts/tanks.js. Expected values come from closed forms or
// independent numerical integration, not from the implementation under test.

import { test, assert } from '../harness.mjs';
import {
  createTank,
  createTankState,
  createTankStateFromMasses,
  tankMassProperties,
  ellipsoidDomeMembraneForces,
} from '../../src/parts/tanks.js';
import { getMaterial } from '../../src/parts/materials.js';
import { getPropellant } from '../../src/parts/propellants.js';
import { AIR } from '../../src/config/constants.js';

function close(actual, expected, tolerance, label) {
  const scale = Math.max(1, Math.abs(expected));
  assert.ok(Math.abs(actual - expected) <= tolerance * scale, `${label}: expected ${expected}, got ${actual}`);
}

const DENSITY = getMaterial('al-li-2195').densityKgM3.value;
const LOX = getPropellant('rp1-lox').oxidizer.densityKgM3.value;
const ULLAGE = { gas: 'n2-cold-gas', pressure: 3e5, temperature: 90 };

function spec(overrides = {}) {
  return {
    id: 'audit.tank',
    params: { outerRadius: 1, barrelLength: 6, meop: 3e5 },
    material: 'al-li-2195',
    propellant: 'rp1-lox',
    contents: [{ component: 'oxidizer', volumeShare: 1 }],
    ullage: ULLAGE,
    ...overrides,
  };
}

// ---- 1/6. pressure qualification claims and zero pressure --------------------------------

test('no wall segment, piece or tank is ever reported as pressure-qualified', () => {
  const domed = createTank(spec({ params: { outerRadius: 1.83, barrelLength: 5, aftDomeHeight: 0.6, forwardDomeHeight: 1.83, meop: 3e5 } }));
  const flat = createTank(spec());
  for (const tank of [domed, flat]) {
    assert.equal(tank.wall.pressureQualified, false);
    assert.equal('fullyPressureQualified' in tank.wall, false, 'the overclaiming flag is gone');
    for (const piece of tank.pieces) assert.notEqual(piece.pressureQualified, true);
    assert.ok(tank.wall.qualificationGaps.some((gap) => /buckling/.test(gap)));
    assert.ok(tank.wall.qualificationGaps.some((gap) => /weld/.test(gap)));
  }
  assert.equal(domed.wall.aftDome.status, 'membraneSizedKnuckleUnchecked');
  assert.equal(domed.wall.forwardDome.status, 'membraneSized');
});

test('zero pressure is consistent: membrane forces vanish, minimum gauge sizes the walls', () => {
  const forces = ellipsoidDomeMembraneForces({ pressure: 0, radius: 1.8, height: 0.6 });
  assert.equal(forces.governingResultant, 0);
  assert.equal(forces.maxTension, 0);
  assert.equal(forces.hoopInCompression, false);
  assert.throws(() => ellipsoidDomeMembraneForces({ pressure: -1, radius: 1, height: 1 }), RangeError);

  const vented = createTank(spec({
    params: { outerRadius: 1, barrelLength: 5, aftDomeHeight: 0.5, forwardDomeHeight: 0.5, meop: 0 },
    ullage: { gas: 'n2-cold-gas', pressure: AIR.seaLevelPressure, temperature: 90 },
  }));
  for (const segment of [vented.wall.barrel, vented.wall.aftDome, vented.wall.forwardDome]) {
    assert.equal(segment.governing, 'minimumGauge');
    close(segment.thickness, vented.params.minimumWallThickness, 1e-12, 'thickness');
  }
  assert.equal(vented.wall.barrel.hoopStressPa, 0);
  const flat = createTank(spec({ params: { outerRadius: 1, barrelLength: 5, meop: 0 }, ullage: { gas: 'n2-cold-gas', pressure: 1e5, temperature: 90 } }));
  close(flat.wall.aftBulkhead.thickness, flat.params.minimumWallThickness, 1e-12, 'flat plate at zero pressure');

  assert.throws(
    () => createTank(spec({ params: { outerRadius: 1, barrelLength: 5, meop: 0, minimumWallThickness: 0 }, ullage: { gas: 'n2-cold-gas', pressure: 1e5, temperature: 90 } })),
    /would be 0 m thick/,
  );
  assert.throws(
    () => createTank(spec({ params: { outerRadius: 1, barrelLength: 5, aftDomeHeight: 0.5, forwardDomeHeight: 0.5, meop: 0, minimumWallThickness: 0 }, ullage: { gas: 'n2-cold-gas', pressure: 1e5, temperature: 90 } })),
    /would be 0 m thick/,
  );
});

test('the ullage gas pressure may not exceed the pressure the walls were sized for', () => {
  assert.throws(() => createTank(spec({ ullage: { gas: 'n2-cold-gas', pressure: 1e7, temperature: 90 } })), /exceeds the tank MEOP/);
  assert.throws(
    () => createTank(spec({ params: { outerRadius: 1, barrelLength: 5, meop: 0 }, ullage: { gas: 'n2-cold-gas', pressure: 3e5, temperature: 90 } })),
    /vented tank/,
  );
  assert.doesNotThrow(() => createTank(spec({ ullage: { gas: 'n2-cold-gas', pressure: 3e5, temperature: 90 } })));
});

// ---- 2/5. dome membrane sizing, knuckle limit, thin-wall limits --------------------------

test('dome von Mises resultant peaks at an end of the meridian (dense independent scan)', () => {
  for (const [a, b] of [[1, 0.25], [1, 0.5], [1, 0.58], [1, 0.8], [1, 1], [1, 1.5], [0.5, 2]]) {
    const forces = ellipsoidDomeMembraneForces({ pressure: 1e6, radius: a, height: b });
    let scanMax = 0;
    for (let i = 0; i <= 20000; i += 1) {
      const theta = (i / 20000) * (Math.PI / 2);
      const q = Math.hypot(a * Math.cos(theta), b * Math.sin(theta));
      const nPhi = (1e6 * a * q) / (2 * b);
      const nTheta = ((1e6 * a) / b) * (q - (a * a) / (2 * q));
      scanMax = Math.max(scanMax, Math.sqrt(nPhi * nPhi - nPhi * nTheta + nTheta * nTheta), nPhi, nTheta);
    }
    close(forces.governingResultant, scanMax, 1e-9, `a=${a} b=${b}`);
  }
  // 2:1 head: the equator (N_phi = pa/2, N_theta = -pa) governs with sqrt(1.75) pa, about 32% above the apex value.
  const twoToOne = ellipsoidDomeMembraneForces({ pressure: 1e6, radius: 1, height: 0.5 });
  close(twoToOne.governingResultant, Math.sqrt(1.75) * 1e6, 1e-12, '2:1 head');
  assert.equal(twoToOne.governingLocation, 'equator');
  assert.equal(twoToOne.governingCriterion, 'vonMises');
  // A hemisphere is the uniform membrane p a / 2.
  close(ellipsoidDomeMembraneForces({ pressure: 1e6, radius: 1, height: 1 }).governingResultant, 5e5, 1e-12, 'hemisphere');
});

test('a dome outside its thin-shell limit is flagged NOT sized; a folding wall is rejected', () => {
  const thick = createTank(spec({
    params: { outerRadius: 1, barrelLength: 3, aftDomeHeight: 0.3, forwardDomeHeight: 1, meop: 2e6 },
    ullage: { gas: 'n2-cold-gas', pressure: 2e6, temperature: 90 },
  }));
  assert.equal(thick.wall.aftDome.status, 'outsideThinWallLimit');
  assert.equal(thick.wall.aftDome.sized, false);
  assert.equal(thick.wall.allSegmentsSized, false);
  assert.ok(thick.warnings.some((warning) => /aftDome.*not valid/.test(warning)));
  assert.throws(
    () => createTank(spec({
      params: { outerRadius: 1, barrelLength: 3, aftDomeHeight: 0.1, meop: 2e7 },
      ullage: { gas: 'n2-cold-gas', pressure: 2e7, temperature: 90 },
    })),
    /radius of curvature|fold/,
  );
});

test('barrel thin-wall formula is conservative against the Lame inner-surface hoop at any thickness', () => {
  for (const meop of [3e5, 3e6, 1.5e7, 2e7]) {
    const tank = createTank(spec({
      params: { outerRadius: 1, barrelLength: 4, aftDomeHeight: 1, forwardDomeHeight: 1, meop },
      ullage: { gas: 'n2-cold-gas', pressure: meop, temperature: 90 },
    }));
    const { thickness } = tank.wall.barrel;
    const ro = 1;
    const ri = 1 - thickness;
    const lame = (meop * (ro * ro + ri * ri)) / (ro * ro - ri * ri);
    assert.ok(tank.wall.barrel.hoopStressPa >= lame * (1 - 1e-12), `meop ${meop}: thin-wall stress ${tank.wall.barrel.hoopStressPa} >= Lame ${lame}`);
  }
  const thickBarrel = createTank(spec({
    params: { outerRadius: 1, barrelLength: 4, aftDomeHeight: 1, forwardDomeHeight: 1, meop: 2e7 },
    ullage: { gas: 'n2-cold-gas', pressure: 2e7, temperature: 90 },
  }));
  assert.equal(thickBarrel.wall.barrel.status, 'membraneSizedThickWall');
  assert.equal(thickBarrel.wall.barrel.sized, true);
});

// ---- 3. flat bulkheads ---------------------------------------------------------------------

test('a flat bulkhead mass is physical: plate bending, not a 2 mm placeholder; no shell/plate overlap', () => {
  const tank = createTank(spec());
  const t = tank.wall.barrel.thickness;
  const plateRadius = 1 - t;
  const plate = tank.wall.aftBulkhead;
  // Independent: sigma = beta p (r/t)^2 must equal sigma_allow / SF at the sized thickness.
  close(1.2375 * 3e5 * (plateRadius / plate.thickness) ** 2, getMaterial('al-li-2195').yieldStrengthPa.value * 0.6 / 1.5, 1e-12, 'plate stress at the allowable');
  const piece = tank.pieces.find((entry) => entry.id === 'aftBulkhead');
  close(piece.properties.mass, DENSITY * Math.PI * plateRadius ** 2 * plate.thickness, 1e-10, 'plate is a disc inside the barrel');
  // Conservation: the wall pieces plus the cavity fill the outer envelope exactly (no double counting at the rim).
  const wallVolume = tank.pieces.reduce((sum, entry) => sum + entry.volume, 0);
  close(wallVolume + tank.capacity.cavityVolume, tank.geometry.outerVolume, 1e-12, 'envelope = wall + cavity');
  assert.ok(plate.thickness > 0.04 && plate.thickness < 0.05, 'about 45 mm for a 1 m radius plate at 3 bar in Al-Li');
});

// ---- 4. baffles ------------------------------------------------------------------------------

test('a baffle that would seal the cavity is rejected; any open path is accepted', () => {
  assert.throws(() => createTank(spec({ baffles: [{ z: 3 }] })), /close the cavity/);
  assert.throws(() => createTank(spec({ baffles: [{ z: 3, holeRadius: 0 }] })), /close the cavity/);
  const hole = createTank(spec({ baffles: [{ z: 3, holeRadius: 0.2 }] })).baffles[0];
  close(hole.openAreaFraction, (0.2 * 0.2) / (1 - 0.002 * 1.5 * 0 - createTank(spec()).wall.barrel.thickness) ** 2, 1e-9, 'open-area fraction');
  const rim = createTank(spec({ baffles: [{ z: 3, rimClearance: 0.05 }] })).baffles[0];
  assert.ok(rim.openArea > 0 && rim.holeRadius === 0);
  const dome = createTank(spec({
    params: { outerRadius: 1, barrelLength: 4, aftDomeHeight: 1, forwardDomeHeight: 1, meop: 3e5 },
    baffles: [{ z: 5.3 }],
  })).baffles[0];
  assert.equal(dome.fit, 'clippedToEnvelope');
  assert.ok(dome.openArea > 0, 'a curved wall leaves a rim gap');
});

test('overlapping baffles are rejected; touching baffles are not double counted', () => {
  assert.throws(() => createTank(spec({ baffles: [{ z: 3, holeRadius: 0.3 }, { z: 3, holeRadius: 0.3 }] })), /overlaps/);
  assert.throws(() => createTank(spec({ baffles: [{ z: 3, holeRadius: 0.3 }, { z: 3.003, holeRadius: 0.3 }] })), /overlaps/);
  assert.throws(() => createTank(spec({ baffles: [{ z: 3.003, holeRadius: 0.3 }, { z: 3, holeRadius: 0.3 }] })), /overlaps/);
  const gap = 0.004; // exactly one plate thickness: the plates touch
  const touching = createTank(spec({ baffles: [{ z: 3, holeRadius: 0.3 }, { z: 3 + gap, holeRadius: 0.3 }] }));
  const single = createTank(spec({ baffles: [{ z: 3, holeRadius: 0.3 }] }));
  close(touching.capacity.baffleVolume, 2 * single.capacity.baffleVolume, 1e-9, 'two touching plates = two plate volumes');
});

test('a baffle across a dome/barrel wall step is limited by the smaller radius', () => {
  const tank = createTank(spec({
    params: { outerRadius: 1, barrelLength: 4, aftDomeHeight: 1, forwardDomeHeight: 1, meop: 3e5, minimumWallThickness: 0.0005 },
    baffles: [{ z: 1, holeRadius: 0.1 }],
  }));
  const barrelInner = 1 - tank.wall.barrel.thickness;
  const domeInner = 1 - tank.wall.aftDome.thickness;
  assert.ok(domeInner > barrelInner, 'the thin-walled barrel steps inward from the dome cavity');
  close(tank.baffles[0].outerRadius, barrelInner, 1e-12, 'plate radius = smaller cavity radius at the joint');
});

// ---- 7/10. mass-property and fill consistency ------------------------------------------------

function domedBaffled() {
  return createTank(spec({
    params: { outerRadius: 1.83, barrelLength: 8, aftDomeHeight: 0.6, forwardDomeHeight: 0.9, meop: 3e5 },
    baffles: [{ z: 3, holeRadius: 0.4 }, { z: 6, holeRadius: 0.4 }],
  }));
}

test('volumes and masses conserve at every fill, with baffles and domes', () => {
  const tank = domedBaffled();
  const wallVolume = tank.pieces.filter((piece) => piece.kind !== 'baffle').reduce((sum, piece) => sum + piece.volume, 0);
  close(wallVolume + tank.capacity.cavityVolume, tank.geometry.outerVolume, 1e-11, 'envelope = wall + cavity');
  close(tank.dry.mass, DENSITY * (wallVolume + tank.capacity.baffleVolume), 1e-10, 'dry mass = density x (wall + baffle solid)');
  for (const fillFraction of [0, 1e-6, 0.01, 0.17, 0.5, 0.63, 0.9, 0.999999, 1]) {
    const state = createTankState(tank, { fillFraction });
    close(state.liquidVolume + state.ullageVolume + state.baffleVolume, state.cavityVolume, 1e-11, `volumes at ${fillFraction}`);
    close(state.oxidizerMass, LOX * fillFraction * tank.capacity.availableVolume, 1e-9, `mass at ${fillFraction}`);
    const wet = tankMassProperties(tank, state);
    close(wet.mass, tank.dry.mass + state.propellantMass + state.ullageMass, 1e-12, 'total mass');
    assert.ok(wet.inertia.Ixx > 0 && wet.inertia.Izz > 0 && wet.inertia.Izz <= 2 * wet.inertia.Ixx * (1 + 1e-9));
  }
});

test('fill sweep never throws and keeps mass monotone, even when the surface sits inside a baffle plate', () => {
  const tank = createTank(spec({ baffles: [{ z: 2, holeRadius: 0.01 }, { z: 4, holeRadius: 0.05 }] }));
  let previousMass = -1;
  let previousZ = -Infinity;
  for (let i = 0; i <= 1500; i += 1) {
    const state = createTankState(tank, { fillFraction: i / 1500 });
    assert.ok(state.propellantMass >= previousMass, 'mass non-decreasing');
    assert.ok(state.ullage.zFrom >= previousZ - 1e-12, 'surface non-decreasing');
    previousMass = state.propellantMass;
    previousZ = state.ullage.zFrom;
  }
  // Surface exactly at a plate face and at its middle.
  for (const z of [1.998, 2, 2.002]) {
    const plate = tank.baffles[0].shape;
    const solid = z > plate.zMin ? plate.volume(plate.zMin, Math.min(z, plate.zMax)) : 0;
    const volume = tank.geometry.inner.volume(tank.geometry.inner.zMin, z) - solid;
    assert.doesNotThrow(() => createTankStateFromMasses(tank, { oxidizerMass: volume * LOX }));
  }
});

test('createTankStateFromMasses returns the requested mass (round trip), two components included', () => {
  const tank = domedBaffled();
  for (const mass of [1, 123.4, 5000, 12345.6, 60000]) {
    const state = createTankStateFromMasses(tank, { oxidizerMass: mass });
    close(state.oxidizerMass, mass, 1e-9, `round trip ${mass}`);
  }
  const methane = createTank(spec({
    material: 'stainless-304l',
    propellant: 'ch4-lox',
    params: { outerRadius: 1.83, barrelLength: 8, aftDomeHeight: 0.9, forwardDomeHeight: 0.9, meop: 3e5 },
    contents: [{ component: 'oxidizer', volumeShare: 0.75 }, { component: 'fuel', volumeShare: 0.25 }],
    baffles: [{ z: 4, holeRadius: 0.5 }],
  }));
  const state = createTankStateFromMasses(methane, { oxidizerMass: 40000, fuelMass: 5000 });
  close(state.oxidizerMass, 40000, 1e-9, 'oxidizer');
  close(state.fuelMass, 5000, 1e-9, 'fuel');
  close(state.mixtureRatio, 8, 1e-9, 'mixture ratio');
});

test('liquid centroid and inertia of a baffled cylinder match an independent closed form', () => {
  const tank = createTank(spec({ baffles: [{ z: 3, holeRadius: 0.3 }] }));
  const t = tank.wall.barrel.thickness;
  const plate = tank.wall.aftBulkhead.thickness;
  const rc = 1 - t;
  const fill = 0.7;
  const state = createTankState(tank, { fillFraction: fill });
  const layer = state.layers[0];
  const z0 = plate;
  const zTop = layer.zTo;
  // Independent composition: full cylinder of fluid [z0, zTop] minus the baffle ring slab.
  const bz0 = 3 - 0.002;
  const bz1 = 3 + 0.002;
  const cylM = LOX * Math.PI * rc * rc * (zTop - z0);
  const cylC = (z0 + zTop) / 2;
  const cylIzz = 0.5 * cylM * rc * rc;
  const cylIxx = cylM * (rc * rc / 4 + (zTop - z0) ** 2 / 12);
  const ringM = LOX * Math.PI * (rc * rc - 0.3 * 0.3) * (bz1 - bz0);
  const ringIzz = 0.5 * ringM * (rc * rc + 0.3 * 0.3);
  const ringIxx = ringM * ((rc * rc + 0.09) / 4 + (bz1 - bz0) ** 2 / 12);
  const mass = cylM - ringM;
  const centroid = (cylM * cylC - ringM * 3) / mass;
  const Izz = cylIzz - ringIzz;
  const Ixx = cylIxx + cylM * (cylC - centroid) ** 2 - (ringIxx + ringM * (3 - centroid) ** 2);
  close(layer.mass, mass, 1e-10, 'mass');
  close(layer.centroidZ, centroid, 1e-10, 'centroid');
  close(layer.inertia.Izz, Izz, 1e-9, 'Izz');
  close(layer.inertia.Ixx, Ixx, 1e-9, 'Ixx');
});

// ---- 8. material-specific criteria -----------------------------------------------------------

test('an explicit allowable cannot exceed the strongest strength the catalog lists', () => {
  assert.throws(() => createTank(spec({ material: 'silica-tile-li-900', allowableStressPa: 2e8 })), /exceeds the strongest strength/);
  assert.throws(() => createTank(spec({ allowableStressPa: 1e9 })), /exceeds the strongest strength/);
  const composite = createTank(spec({ material: 'carbon-epoxy-im7-8552', allowableStressPa: 3e8 }));
  assert.equal(composite.allowable.criterion, 'explicit isotropic-equivalent allowable');
  assert.ok(composite.allowable.caveats.some((caveat) => /orthotropic/.test(caveat)));
  const inconel = createTank(spec({ material: 'inconel-718', allowableStressPa: 3e8 }));
  assert.ok(inconel.allowable.stressPa === 3e8);
});

test('the catalog allowable keeps its provenance and states what it does not cover', () => {
  const tank = createTank(spec());
  assert.equal(tank.allowable.criterion, 'von Mises yield');
  assert.equal(tank.allowable.referenceStrengthPa, getMaterial('al-li-2195').yieldStrengthPa.value);
  assert.equal(tank.allowable.catalogDesignAllowable, false);
  assert.ok(tank.allowable.referenceCondition.length > 0);
  assert.ok(tank.allowable.caveats.some((caveat) => /not a statistical design allowable/.test(caveat)));
  assert.ok(tank.allowable.caveats.some((caveat) => /no temperature correction/.test(caveat)), 'room-temperature yield used for LOX service');
});
