import { readFileSync } from 'node:fs';
import { test, assert } from '../harness.mjs';
import { buildStructure, massReport } from '../../src/parts/structures.js';
import { getMaterial } from '../../src/parts/materials.js';

const data = JSON.parse(readFileSync(new URL('../../data/parts/f9b5-structures.json', import.meta.url), 'utf8'));
const shipped = (id) => data.parts.find((p) => p.id === id);
const close = (a, b, rel = 1e-9) => assert.ok(Math.abs(a - b) <= rel * Math.max(1, Math.abs(a), Math.abs(b)), `${a} vs ${b}`);
const MAT = 'carbon-epoxy-im7-8552';
const ALLOW = 300e6;

const P = (unit, min, max, def, extra = {}) => ({ unit, min, max, default: def, ...extra });
const shellParams = {
  material: { type: 'ref', catalog: 'material', default: MAT },
  radius: P('m', 0.1, 6, 1.5), length: P('m', 0.1, 20, 3), axialLoad: P('N', 0, 1e9, 2e6),
  safetyFactor: P('-', 1, 5, 1.4), minGauge: P('m', 1e-5, 0.05, 0.001), stabilityKnockdown: P('-', 0.01, 1, 0.5),
  stiffenerFactor: P('-', 1, 3, 1), coreThickness: P('m', 0.001, 0.2, 0.02), coreDensity: P('kg/m3', 10, 500, 50),
  ringFraction: P('-', 0.1, 1, 1),
};
const def = (construction, extra = {}, structure = {}) => ({
  id: `t-${construction}`, name: 't', kind: 'test', geometry: { type: 'cylinder' },
  params: { ...shellParams, ...(extra.params ?? {}) },
  structure: { construction, allowableStressPa: ALLOW, subsystems: [], ...structure },
  capabilities: { structure: true },
});
const legParams = {
  material: { type: 'ref', catalog: 'material', default: MAT },
  legCount: P('-', 3, 8, 4, { type: 'integer' }), legLength: P('m', 0.5, 15, 6), outerDiameter: P('m', 0.02, 1, 0.2),
  attachRadius: P('m', 0.1, 6, 1.5), stowedTilt: P('rad', 0, 1.5, 0.05), deployedTilt: P('rad', 0, 1.5, 0.9),
  landingLoad: P('N', 0, 1e9, 7e5), safetyFactor: P('-', 1, 5, 1.4), minGauge: P('m', 1e-4, 0.05, 0.003), stabilityKnockdown: P('-', 0.01, 1, 0.5),
};
const legDef = (structure = {}) => ({
  id: 't-legs', name: 't', kind: 'legs', geometry: { type: 'legSet' }, params: legParams,
  structure: { construction: 'strut', allowableStressPa: ALLOW, subsystems: [], ...structure }, capabilities: {},
});
const cal = (residualKg) => ({ reference: 'test', expectedKg: null, residualKg, evidence: 'test' });
const inertiaValid = (p) => {
  const { Ixx, Iyy, Izz } = p.inertia;
  assert.ok(p.mass > 0 && Ixx > 0 && Iyy > 0 && Izz > 0);
  assert.equal(Ixx, Iyy);
  assert.ok(Ixx + Iyy >= Izz * (1 - 1e-9) && Ixx + Izz >= Iyy && Iyy + Izz >= Ixx);
};

// ------------------------------------------------------------------ 1 material references
test('material ids are resolved: valid builds, unknown id is rejected, schema checks stay active', () => {
  const ok = buildStructure(def('monocoque'), { material: MAT });
  assert.equal(ok.material.id, MAT);
  assert.throws(() => buildStructure(def('monocoque'), { material: 'unobtainium' }), /unobtainium/);
  assert.throws(() => buildStructure(def('monocoque'), { material: '' }));
  assert.throws(() => buildStructure(def('monocoque'), { material: 42 }));
  assert.throws(() => buildStructure(def('monocoque'), { radius: 1e3 }), /radius/); // range check
  assert.throws(() => buildStructure(def('monocoque'), { notAParam: 1 }), /notAParam/); // unknown param
  assert.throws(() => buildStructure(legDef(), { material: 'unobtainium' }), /unobtainium/);
  assert.ok(getMaterial(MAT));
});

// ------------------------------------------------------------------ 2 leg residual
const legBase = (res) => buildStructure(legDef({ calibration: cal(res) }));

test('leg set: layer 1 is the actual tube mass, residual only in layer 3, exactly once', () => {
  const zero = legBase(0);
  const tubes = zero.report.layers.physical.items[0].massKg;
  const mat = zero.material;
  const ro = 0.1;
  const ri = ro - zero.sizing.wallM;
  close(tubes, 4 * mat.densityKgM3.value * Math.PI * (ro * ro - ri * ri) * 6);
  for (const res of [50, -30]) {
    const p = legBase(res);
    close(p.report.layers.physical.items[0].massKg, tubes); // layer 1 unchanged
    close(p.report.layers.physical.totalKg, tubes);
    assert.equal(p.report.layers.calibration.residualKg, res);
    close(p.report.layeredKg, tubes + res);
    close(p.report.totalKg, tubes + res);
    close(p.properties.mass, tubes + res); // mass properties carry it once
    assert.match(p.sizing.residualDistribution, /pro-rata/);
    assert.equal(p.report.layers.calibration.distribution, p.sizing.residualDistribution);
  }
});

test('leg set residual: COM unchanged, inertia scales pro-rata (positive and negative), stays valid', () => {
  const zero = legBase(0);
  const tubes = zero.report.totalKg;
  for (const res of [80, -40]) {
    const p = legBase(res);
    const k = (tubes + res) / tubes;
    close(p.properties.centroidZ, zero.properties.centroidZ);
    close(p.properties.inertia.Izz, zero.properties.inertia.Izz * k, 1e-9);
    close(p.properties.inertia.Ixx, zero.properties.inertia.Ixx * k, 1e-9);
    inertiaValid(p.properties);
  }
  assert.throws(() => legBase(-tubes - 1), /residual/);
});

test('leg set with subsystems: layered sum, COM between attach plane and foot, override rescales shape', () => {
  const subs = [{ name: 'foot pads', massKg: 12, along: 1 }, { name: 'hinges', massKg: 60, along: 0 }];
  const p = buildStructure(legDef({ subsystems: subs, calibration: cal(25) }));
  close(p.report.totalKg, p.report.layers.physical.totalKg + 72 + 25);
  close(p.properties.mass, p.report.totalKg);
  assert.ok(p.properties.centroidZ < 0 && p.properties.centroidZ > -6);
  inertiaValid(p.properties);
  const o = buildStructure(legDef({ subsystems: subs, calibration: cal(25) }), {}, { massOverrideKg: 500 });
  close(o.properties.mass, 500);
  close(o.properties.centroidZ, p.properties.centroidZ);
  close(o.properties.inertia.Izz / p.properties.inertia.Izz, 500 / p.report.totalKg);
  assert.equal(o.report.overridden, true);
  close(o.report.layers.physical.totalKg, p.report.layers.physical.totalKg); // layers still visible
});

// ------------------------------------------------------------------ 3 sandwich
test('sandwich: thickness is per face sheet; both sheets counted in areal mass, thickness and mass', () => {
  const p = buildStructure(def('sandwich'), { axialLoad: 6e6, minGauge: 1e-5 });
  const s = p.sizing;
  const rho = p.material.densityKgM3.value;
  const lineLoad = 6e6 / (2 * Math.PI * 1.5);
  close(s.lineLoadNPerM, lineLoad);
  close(s.faceSheetThicknessM, (lineLoad * 1.4) / (ALLOW * 0.5 * 2)); // two sheets share the load
  assert.equal(s.faceSheetCount, 2);
  close(s.faceSheetsTotalThicknessM, 2 * s.faceSheetThicknessM);
  close(s.totalThicknessM, 2 * s.faceSheetThicknessM + 0.02);
  close(s.faceSheetArealMassKgM2, rho * 2 * s.faceSheetThicknessM);
  close(s.coreArealMassKgM2, 50 * 0.02);
  close(s.arealMassKgM2, s.faceSheetArealMassKgM2 + s.coreArealMassKgM2);
  const area = 2 * Math.PI * 1.5 * 3;
  const undercount = (rho * s.faceSheetThicknessM + 1) * area; // one sheet + core
  assert.ok(p.report.totalKg > undercount * 1.02);
  const face = p.report.layers.physical.items.find((i) => i.name === 'face sheets').massKg;
  close(face / (rho * 2 * s.faceSheetThicknessM * area), 1, 0.03); // both sheets, thin-shell tolerance
  close(p.properties.mass, p.report.totalKg);
  inertiaValid(p.properties);
});

test('sandwich: minGauge applies per face sheet; monocoque keeps a single skin', () => {
  const g = buildStructure(def('sandwich'), { axialLoad: 0, minGauge: 0.001 });
  assert.equal(g.sizing.governing, 'minGauge');
  close(g.sizing.faceSheetThicknessM, 0.001);
  close(g.sizing.faceSheetsTotalThicknessM, 0.002);
  const m = buildStructure(def('monocoque'), { axialLoad: 6e6, minGauge: 1e-5 });
  close(m.sizing.thicknessM, (6e6 / (2 * Math.PI * 1.5) * 1.4) / (ALLOW * 0.5));
  close(m.sizing.totalThicknessM, m.sizing.thicknessM);
});

// ------------------------------------------------------------------ 4 lattice via structures
const latticeDef = (structure = {}, extraParams = {}) => ({
  ...def('lattice', { params: {
    longeronCount: P('-', 3, 64, 8, { type: 'integer' }), hoopCount: P('-', 0, 64, 0, { type: 'integer' }),
    diagonalCount: P('-', 0, 64, 0, { type: 'integer' }), hoopAreaRatio: P('-', 0, 2, 0.3), diagonalAreaRatio: P('-', 0, 2, 0.5),
    minLongeronArea: P('m2', 1e-6, 1e-2, 1e-4), diagonalSweepAngle: P('rad', -6.2, 6.2, 0.5), ...extraParams } }, structure),
  geometry: { type: 'cylinder' },
});
test('lattice construction: optional groups off, on, and consistent disabled handling', () => {
  const plain = buildStructure(latticeDef(), { axialLoad: 4e6 });
  assert.deepEqual(plain.report.layers.physical.items.map((i) => i.name), ['longerons']);
  const full = buildStructure(latticeDef(), { axialLoad: 4e6, hoopCount: 3, diagonalCount: 8 });
  assert.deepEqual(full.report.layers.physical.items.map((i) => i.name), ['longerons', 'hoops', 'diagonals']);
  assert.ok(full.report.totalKg > plain.report.totalKg);
  const zeroArea = buildStructure(latticeDef(), { axialLoad: 4e6, hoopAreaRatio: 0, diagonalAreaRatio: 0 });
  close(zeroArea.report.totalKg, plain.report.totalKg);
  close(full.properties.mass, full.report.totalKg);
  inertiaValid(full.properties);
  assert.equal(full.properties.inertia.Ixx, full.properties.inertia.Iyy);
});
test('lattice construction: invalid / asymmetric layouts are rejected', () => {
  assert.throws(() => buildStructure(latticeDef(), { diagonalCount: 2 }), /diagonals\.count/);
  assert.throws(() => buildStructure(latticeDef(), { hoopCount: 2, hoopAreaRatio: 0 }), /hoops\.area/);
  assert.throws(() => buildStructure(latticeDef(), { diagonalCount: 4, diagonalSweepAngle: 6.1 + 0.19 }), /sweepAngle|diagonalSweepAngle/);
  assert.throws(() => buildStructure(latticeDef(), { longeronCount: 2 }), /longeron/);
  const frustumLattice = { ...latticeDef(), geometry: { type: 'frustum' } };
  assert.throws(() => buildStructure(frustumLattice, {}), /./);
});

// ------------------------------------------------------------------ overrides & arithmetic
test('subsystem overrides: applied, reported as override, unknown name rejected', () => {
  const d = def('monocoque', {}, { subsystems: [{ name: 'harness', massKg: 30, at: 0.5 }, { name: 'sep', massKg: 80, at: 1 }] });
  const base = buildStructure(d);
  const o = buildStructure(d, {}, { subsystemOverridesKg: { sep: 55 } });
  const row = (part, n) => part.report.layers.subsystems.items.find((i) => i.name === n);
  assert.equal(row(o, 'sep').source, 'override');
  assert.equal(row(o, 'sep').massKg, 55);
  assert.equal(row(o, 'sep').modelKg, 80);
  assert.equal(row(o, 'harness').source, 'model');
  close(o.report.totalKg, base.report.totalKg - 25);
  close(o.properties.mass, o.report.totalKg);
  assert.throws(() => buildStructure(d, {}, { subsystemOverridesKg: { nope: 1 } }), /nope/);
});

test('part massOverrideKg replaces the total, keeps layers, shape and rescales inertia', () => {
  const d = def('sandwich', {}, { subsystems: [{ name: 'sep', massKg: 20, at: 0 }], calibration: cal(15) });
  const p = buildStructure(d, { axialLoad: 3e6 });
  const o = buildStructure(d, { axialLoad: 3e6 }, { massOverrideKg: 123 });
  assert.equal(o.report.totalKg, 123);
  assert.equal(o.report.overridden, true);
  close(o.report.layeredKg, p.report.layeredKg);
  close(o.properties.mass, 123);
  close(o.properties.centroidZ, p.properties.centroidZ);
  close(o.properties.inertia.Izz, p.properties.inertia.Izz * 123 / p.report.totalKg);
  assert.throws(() => buildStructure(d, {}, { massOverrideKg: -1 }), /massOverrideKg/);
});

test('shell residual (positive/negative): L1 excludes it, total = L1+L2+L3, mass properties once', () => {
  const d = (r) => def('monocoque', {}, { subsystems: [{ name: 'x', massKg: 10, at: 0.5 }], calibration: cal(r) });
  const z = buildStructure(d(0));
  for (const r of [40, -20]) {
    const p = buildStructure(d(r));
    close(p.report.layers.physical.totalKg, z.report.layers.physical.totalKg);
    close(p.report.totalKg, p.report.layers.physical.totalKg + p.report.layers.subsystems.totalKg + r);
    close(p.properties.mass, z.properties.mass + r);
    inertiaValid(p.properties);
  }
});

test('ring fraction: full-ring load sizing is unchanged; retained structural mass scales with the fraction', () => {
  // Monocoque: the same full-ring load gives the same wall thickness for a complete or half ring.
  const monoFull = buildStructure(def('monocoque'), { axialLoad: 4e6, minGauge: 1e-5, ringFraction: 1 });
  const monoHalf = buildStructure(def('monocoque'), { axialLoad: 4e6, minGauge: 1e-5, ringFraction: 0.5 });
  close(monoHalf.sizing.thicknessM, monoFull.sizing.thicknessM);
  close(monoHalf.report.layers.physical.totalKg, monoFull.report.layers.physical.totalKg * 0.5);
  close(monoHalf.report.totalKg / monoFull.report.totalKg, 0.5, 1e-6);
  close(monoHalf.properties.inertia.Izz / monoFull.properties.inertia.Izz, 0.5, 1e-6);
  inertiaValid(monoHalf.properties);

  // Sandwich: both face sheets use the same full-ring load; both sheets' mass is then halved.
  const sandwichFull = buildStructure(def('sandwich'), { axialLoad: 4e6, minGauge: 1e-5, ringFraction: 1 });
  const sandwichHalf = buildStructure(def('sandwich'), { axialLoad: 4e6, minGauge: 1e-5, ringFraction: 0.5 });
  close(sandwichHalf.sizing.faceSheetThicknessM, sandwichFull.sizing.faceSheetThicknessM);
  close(sandwichHalf.report.totalKg / sandwichFull.report.totalKg, 0.5, 1e-6);
  inertiaValid(sandwichHalf.properties);

  // Lattice: full-ring axial load determines longeron area; the half-ring retains half the members' mass.
  const latticeFull = buildStructure(latticeDef(), { axialLoad: 4e6, ringFraction: 1 });
  const latticeHalf = buildStructure(latticeDef(), { axialLoad: 4e6, ringFraction: 0.5 });
  close(latticeHalf.sizing.longeronAreaM2, latticeFull.sizing.longeronAreaM2);
  close(latticeHalf.report.layers.physical.totalKg, latticeFull.report.layers.physical.totalKg * 0.5);
  close(latticeHalf.report.totalKg / latticeFull.report.totalKg, 0.5, 1e-6);
  inertiaValid(latticeHalf.properties);
});

test('every shipped part builds with defaults, reports its 3 layers and a valid inertia', () => {
  assert.equal(data.parts.length, 5);
  for (const d of data.parts) {
    const p = buildStructure(d);
    const r = massReport(p);
    const l = r.layers;
    assert.ok(l.physical.items.length > 0, d.id);
    close(r.totalKg, l.physical.totalKg + l.subsystems.totalKg + (l.calibration?.residualKg ?? 0));
    close(r.modelKg, l.physical.totalKg + l.subsystems.totalKg);
    close(p.properties.mass, r.totalKg);
    inertiaValid(p.properties);
    assert.ok(Array.isArray(p.sizing.qualificationGaps) && p.sizing.qualificationGaps.length > 0);
    assert.throws(() => buildStructure(d, { material: 'unobtainium' }), /unobtainium/);
  }
  assert.throws(() => massReport({}), TypeError);
});

test('shipped fairing half: sandwich sizing exposed, both sheets counted', () => {
  const p = buildStructure(shipped('f9b5-fairing-half'), { axialLoad: 2e6 });
  assert.equal(p.sizing.faceSheetCount, 2);
  close(p.sizing.faceSheetsTotalThicknessM, 2 * p.sizing.faceSheetThicknessM);
  assert.equal(p.sizing.thicknessM, undefined); // no ambiguous single "thickness" for sandwiches
});
