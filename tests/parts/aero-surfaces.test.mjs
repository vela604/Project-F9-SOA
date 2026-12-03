import { test, assert } from '../harness.mjs';
import {
  AeroError,
  createCoefficientTable,
  evaluateCoefficientTable,
  createAeroSurface,
  surfaceLoad,
  machContinuityReport,
  cylinderSurface,
  noseSurface,
  flareSurface,
  fairingHalfSurface,
  plateSurface,
  flapSurface,
  legSurface,
  gridFinSurface,
  EVIDENCE_CLASSES,
} from '../../src/parts/aero-surfaces.js';
import { newtonianCpMax, NEWTONIAN_MACH_AXIS } from '../../src/parts/aero-data.js';

const DEG = Math.PI / 180;
const near = (a, b, tol = 1e-9, msg = '') => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${msg} ${a} !~ ${b}`);
const nearVec = (a, b, tol = 1e-9, msg = '') => b.forEach((x, i) => near(a[i], x, tol, `${msg}[${i}]`));
const rejects = (fn, code) => assert.throws(fn, (e) => e instanceof AeroError && e.code === code, `expected AeroError ${code}`);

const prov = (extra = {}) => ({
  sourceUrl: null,
  sourceNote: 'unit-test fixture',
  evidence: 'estimate',
  confidence: 'low',
  conditions: { machRange: null, reynoldsRange: null, note: 'fixture' },
  uncertainty: { note: 'fixture' },
  ...extra,
});
const tbl = (o = {}) => ({
  id: 't',
  quantity: 'CN',
  referenceArea: 'normal',
  machAxis: [1, 2],
  alphaAxisDeg: [0, 90, 180],
  values: [[0, 1, 0], [0, 2, 0]],
  provenance: prov(),
  ...o,
});
const unit = (x, y, z) => {
  const n = Math.hypot(x, y, z);
  return [x / n, y / n, z / n];
};
const set = (id, lo, hi, v) => ({
  id,
  CA: { ...tbl({ id: `${id}/CA`, quantity: 'CA', referenceArea: 'axial', machAxis: [lo, hi], values: [[v, v, v], [v, v, v]] }) },
  CN: { ...tbl({ id: `${id}/CN`, machAxis: [lo, hi], values: [[0, v, 0], [0, v, 0]] }) },
  XCP: { ...tbl({ id: `${id}/XCP`, quantity: 'XCP', referenceArea: null, machAxis: [lo, hi], values: [[0.5, 0.5, 0.5], [0.5, 0.5, 0.5]] }) },
});
const planarFixture = (sets, extra = {}) => createAeroSurface({
  id: 'p', kind: 'generic-plate', model: 'planar', referenceAreas: { axial: 2, normal: 2 }, referenceLength: 1, sets, ...extra,
});

test('newtonianCpMax: Rayleigh-pitot values, limit, and invalid inputs', () => {
  near(newtonianCpMax(2), 1.6573, 1e-4); // textbook value at Mach 2, gamma 1.4
  assert.ok(newtonianCpMax(1000) > 1.839 && newtonianCpMax(1000) < 1.8395);
  assert.ok(newtonianCpMax(10) > newtonianCpMax(5) && newtonianCpMax(25) > newtonianCpMax(10));
  for (const bad of [1, 0.5, NaN, Infinity, -3]) assert.throws(() => newtonianCpMax(bad), RangeError);
  assert.throws(() => newtonianCpMax(5, 1), RangeError);
});

test('coefficient table: malformed grids and metadata are rejected', () => {
  rejects(() => createCoefficientTable(null), 'bad_table');
  rejects(() => createCoefficientTable(tbl({ machAxis: [2, 1] })), 'bad_table');
  rejects(() => createCoefficientTable(tbl({ machAxis: [1, 1] })), 'bad_table');
  rejects(() => createCoefficientTable(tbl({ machAxis: [-1, 2] })), 'bad_table');
  rejects(() => createCoefficientTable(tbl({ machAxis: [1, NaN] })), 'bad_table');
  rejects(() => createCoefficientTable(tbl({ alphaAxisDeg: [0, 90, 181] })), 'bad_table');
  rejects(() => createCoefficientTable(tbl({ alphaAxisDeg: [-1, 90, 180] })), 'bad_table');
  rejects(() => createCoefficientTable(tbl({ alphaAxisDeg: [0, 0, 180] })), 'bad_table');
  rejects(() => createCoefficientTable(tbl({ values: [[0, 1, 0]] })), 'bad_table');
  rejects(() => createCoefficientTable(tbl({ values: [[0, 1], [0, 2, 0]] })), 'bad_table');
  rejects(() => createCoefficientTable(tbl({ values: [[0, 1, 0], [0, Infinity, 0]] })), 'bad_table');
  rejects(() => createCoefficientTable(tbl({ values: [[0, 1, 0], [0, NaN, 0]] })), 'bad_table');
  rejects(() => createCoefficientTable(tbl({ values: 'x' })), 'bad_table');
  rejects(() => createCoefficientTable(tbl({ quantity: 'CD' })), 'bad_table');
  rejects(() => createCoefficientTable(tbl({ referenceArea: 'axial' })), 'bad_table'); // CN must be on the normal area
  rejects(() => createCoefficientTable(tbl({ quantity: 'XCP', referenceArea: 'normal' })), 'bad_table');
  rejects(() => createCoefficientTable(tbl({ id: '' })), 'bad_table');
  rejects(() => createCoefficientTable(tbl({ deflectionAxisDeg: [0, 0], values: [[[0, 1, 0], [0, 1, 0]], [[0, 1, 0], [0, 1, 0]]] })), 'bad_table');
  rejects(() => createCoefficientTable(tbl({ deflectionAxisDeg: [0, 10], values: [[[0, 1, 0], [0, 1, 0]]] })), 'bad_table');
});

test('coefficient table: provenance, evidence class, conditions and uncertainty are mandatory', () => {
  rejects(() => createCoefficientTable(tbl({ provenance: undefined })), 'bad_provenance');
  rejects(() => createCoefficientTable(tbl({ provenance: prov({ evidence: 'measured-by-vibes' }) })), 'bad_provenance');
  rejects(() => createCoefficientTable(tbl({ provenance: prov({ confidence: 'certain' }) })), 'bad_provenance');
  rejects(() => createCoefficientTable(tbl({ provenance: prov({ sourceNote: '  ' }) })), 'bad_provenance');
  rejects(() => createCoefficientTable(tbl({ provenance: prov({ conditions: { note: '' } }) })), 'bad_provenance');
  rejects(() => createCoefficientTable(tbl({ provenance: prov({ conditions: { note: 'x', machRange: [3, 1] } }) })), 'bad_provenance');
  rejects(() => createCoefficientTable(tbl({ provenance: prov({ conditions: { note: 'x', reynoldsRange: [0, 1] } }) })), 'bad_provenance');
  rejects(() => createCoefficientTable(tbl({ provenance: prov({ uncertainty: {} }) })), 'bad_provenance');
  rejects(() => createCoefficientTable(tbl({ provenance: prov({ sourceUrl: '' }) })), 'bad_provenance');
  const ok = createCoefficientTable(tbl());
  assert.equal(Object.isFrozen(ok), true);
  assert.equal(Object.isFrozen(ok.provenance), true);
  assert.equal(Object.isFrozen(ok.provenance.conditions), true);
});

test('coefficient table lookup: nodes, bilinear midpoint, clamping with flags, bad inputs', () => {
  const t = createCoefficientTable(tbl());
  near(evaluateCoefficientTable(t, 1, 90 * DEG).value, 1);
  near(evaluateCoefficientTable(t, 2, 90 * DEG).value, 2);
  const mid = evaluateCoefficientTable(t, 1.5, 45 * DEG);
  near(mid.value, 0.75);
  assert.deepEqual([mid.mach, mid.alpha, mid.deflection], ['in', 'in', 'n/a']);
  const lo = evaluateCoefficientTable(t, 0.5, 90 * DEG);
  assert.equal(lo.mach, 'below');
  near(lo.value, 1, 1e-12, 'clamped, not extrapolated');
  const hi = evaluateCoefficientTable(t, 5, 90 * DEG);
  assert.equal(hi.mach, 'above');
  near(hi.value, 2, 1e-12);
  assert.equal(evaluateCoefficientTable(t, 1.5, Math.PI).alpha, 'in'); // 180 deg is in the domain despite rounding
  const narrow = createCoefficientTable(tbl({ alphaAxisDeg: [0, 30, 60], values: [[0, 1, 2], [0, 1, 2]] }));
  const beyond = evaluateCoefficientTable(narrow, 1.5, Math.PI / 2);
  assert.equal(beyond.alpha, 'above');
  near(beyond.value, 2);
  rejects(() => evaluateCoefficientTable(t, NaN, 1), 'bad_input');
  rejects(() => evaluateCoefficientTable(t, -1, 1), 'bad_input');
  rejects(() => evaluateCoefficientTable(t, 1, Infinity), 'bad_input');
  rejects(() => evaluateCoefficientTable(t, 1, 1, NaN), 'bad_input');
  rejects(() => evaluateCoefficientTable({}, 1, 1), 'bad_table');
});

test('coefficient table with a deflection axis interpolates linearly and flags the range', () => {
  const t = createCoefficientTable(tbl({
    deflectionAxisDeg: [-10, 10],
    values: [[[0, 1, 0], [0, 1, 0]], [[0, 3, 0], [0, 3, 0]]],
  }));
  const r = evaluateCoefficientTable(t, 1.5, 90 * DEG, 0);
  near(r.value, 2);
  assert.equal(r.deflection, 'in');
  near(evaluateCoefficientTable(t, 1.5, 90 * DEG, 5 * DEG).value, 2.5);
  const out = evaluateCoefficientTable(t, 1.5, 90 * DEG, 30 * DEG);
  assert.equal(out.deflection, 'above');
  near(out.value, 3);
  assert.equal(evaluateCoefficientTable(t, 1.5, 90 * DEG, -30 * DEG).deflection, 'below');
});

test('surface spec validation: geometry, frame, sets, overlap and axisymmetric axis rules', () => {
  const good = { id: 'p', kind: 'generic-plate', model: 'planar', referenceAreas: { axial: 1, normal: 1 }, referenceLength: 1, sets: [set('a', 1, 2, 1)] };
  assert.ok(createAeroSurface(good));
  rejects(() => createAeroSurface(null), 'bad_surface');
  rejects(() => createAeroSurface({ ...good, id: 'a/b' }), 'bad_id');
  rejects(() => createAeroSurface({ ...good, id: ' x' }), 'bad_id');
  rejects(() => createAeroSurface({ ...good, kind: 'wing' }), 'bad_surface');
  rejects(() => createAeroSurface({ ...good, model: 'blob' }), 'bad_surface');
  for (const bad of [0, -1, NaN, Infinity]) {
    rejects(() => createAeroSurface({ ...good, referenceAreas: { axial: bad, normal: 1 } }), 'bad_surface');
    rejects(() => createAeroSurface({ ...good, referenceAreas: { axial: 1, normal: bad } }), 'bad_surface');
    rejects(() => createAeroSurface({ ...good, referenceLength: bad }), 'bad_surface');
  }
  rejects(() => createAeroSurface({ ...good, sectorFraction: 0 }), 'bad_surface');
  rejects(() => createAeroSurface({ ...good, sectorFraction: 1.5 }), 'bad_surface');
  rejects(() => createAeroSurface({ ...good, hingeChordFraction: 2 }), 'bad_surface');
  rejects(() => createAeroSurface({ ...good, model: 'axisymmetric', hingeChordFraction: 0.5 }), 'bad_surface');
  rejects(() => createAeroSurface({ ...good, frame: { position: [0, NaN, 0] } }), 'bad_frame');
  rejects(() => createAeroSurface({ ...good, frame: { orientation: [2, 0, 0, 0] } }), 'bad_frame');
  rejects(() => createAeroSurface({ ...good, frame: { orientation: [1, 0, 0] } }), 'bad_frame');
  rejects(() => createAeroSurface({ ...good, sets: [] }), 'bad_surface');
  rejects(() => createAeroSurface({ ...good, sets: [set('a', 1, 2, 1), set('a', 3, 4, 1)] }), 'bad_surface'); // duplicate set id
  rejects(() => createAeroSurface({ ...good, sets: [set('a', 1, 3, 1), set('b', 2, 4, 1)] }), 'bad_surface'); // overlap
  rejects(() => createAeroSurface({ ...good, sets: [{ ...set('a', 1, 2, 1), XCP: tbl({ id: 'x', quantity: 'XCP', referenceArea: null, machAxis: [1, 3], values: [[0.5, 0.5, 0.5], [0.5, 0.5, 0.5]] }) }] }), 'bad_surface'); // Mach ranges differ
  rejects(() => createAeroSurface({ ...good, sets: [{ ...set('a', 1, 2, 1), CN: set('a', 1, 2, 1).CA }] }), 'bad_surface'); // CA table in the CN slot
  const touching = createAeroSurface({ ...good, sets: [set('b', 2, 3, 1), set('a', 1, 2, 1)] });
  assert.deepEqual(touching.sets.map((s) => s.id), ['a', 'b'], 'sets sorted by Mach; touching allowed');
  // axisymmetric CN must vanish on the axis, otherwise the normal-force direction is undefined
  const onAxis = { ...set('n', 1, 2, 1), CN: tbl({ id: 'n/CN', values: [[0.1, 1, 0], [0.1, 1, 0]] }) };
  rejects(() => createAeroSurface({ ...good, model: 'axisymmetric', sets: [onAxis] }), 'bad_surface');
  assert.ok(createAeroSurface({ ...good, model: 'planar', sets: [onAxis] }), 'planar surfaces may have CN(0) != 0');
  for (const h of [{ kind: 'x', effectiveNoseRadius: 1, basis: 'b' }, { kind: 'stagnation-point', effectiveNoseRadius: 0, basis: 'b' }, { kind: 'stagnation-point', effectiveNoseRadius: 1, basis: '' }]) {
    rejects(() => createAeroSurface({ ...good, heating: h }), 'bad_surface');
  }
  assert.equal(createAeroSurface({ ...good, heating: { kind: 'stagnation-point', effectiveNoseRadius: 0.1, basis: 'b' } }).heating.effectiveNoseRadius, 0.1);
  assert.equal(touching.heating, null);
});

test('starter factories: invalid dimensions are rejected, valid ones carry provenance and honest evidence classes', () => {
  rejects(() => plateSurface({ id: 'x', area: 0, chord: 1 }), 'bad_surface');
  rejects(() => plateSurface({ id: 'x', area: 1, chord: NaN }), 'bad_surface');
  rejects(() => flapSurface({ id: 'x', span: -1, chord: 1 }), 'bad_surface');
  rejects(() => legSurface({ id: 'x', length: 1, width: 0 }), 'bad_surface');
  rejects(() => gridFinSurface({ id: 'x', frontalArea: 1, solidity: 0, chord: 1 }), 'bad_surface');
  rejects(() => gridFinSurface({ id: 'x', frontalArea: 1, solidity: 1.2, chord: 1 }), 'bad_surface');
  rejects(() => noseSurface({ id: 'x', radius: 1, length: 2, shape: 'cube' }), 'bad_surface');
  assert.throws(() => cylinderSurface({ id: 'x', radius: -1, length: 2 }), RangeError);
  assert.throws(() => cylinderSurface({ id: 'x', radius: 1, length: 0 }), RangeError);
  assert.throws(() => flareSurface({ id: 'x', aftRadius: 0, forwardRadius: 0, length: 1 }), RangeError);
  assert.throws(() => noseSurface({ id: 'x', radius: 1, length: NaN }), RangeError);
  const all = [
    cylinderSurface({ id: 'c', radius: 1.8, length: 20 }),
    noseSurface({ id: 'n', radius: 1.8, length: 5 }),
    noseSurface({ id: 'n2', radius: 1.8, length: 5, shape: 'cone' }),
    flareSurface({ id: 'f', aftRadius: 2, forwardRadius: 1.8, length: 1 }),
    fairingHalfSurface({ id: 'h', radius: 2.6, cylinderLength: 6.5, ogiveLength: 6.6 }),
    plateSurface({ id: 'p', area: 2, chord: 1 }),
    flapSurface({ id: 'fl', span: 2, chord: 1 }),
    legSurface({ id: 'l', length: 6, width: 0.4 }),
    gridFinSurface({ id: 'g', frontalArea: 1.5, solidity: 0.3, chord: 0.5 }),
  ];
  assert.deepEqual(all.map((s) => s.kind), ['cylinder', 'nose', 'nose', 'flare', 'fairing-half', 'generic-plate', 'flap', 'leg', 'grid-fin']);
  for (const s of all) {
    for (const st of s.sets) {
      for (const q of ['CA', 'CN', 'XCP']) {
        const p = st[q].provenance;
        assert.ok(EVIDENCE_CLASSES.includes(p.evidence), `${s.id}/${q}`);
        assert.ok(p.sourceNote.length > 20 && p.uncertainty.note.length > 10 && p.conditions.note.length > 10);
        assert.equal(p.confidence, 'low', 'starter data is never more than low confidence');
        assert.notEqual(p.evidence, 'direct', 'no starter TABLE is a direct measurement as a whole');
      }
    }
  }
  const grid = all[8].sets[0].CN.provenance;
  assert.equal(grid.evidence, 'generic-analogue');
  assert.match(grid.conditions.note, /not (modelled|grid-fin)|Used as a generic analogue/);
  assert.equal(all[5].sets[0].CN.provenance.anchors[0].evidence, 'direct');
  assert.equal(all[5].sets[0].CN.provenance.anchors[0].value, 1.28);
  assert.equal(all[0].sets.length, 1, 'slender bodies only have the hypersonic regime: nothing is invented below Mach 5');
  assert.deepEqual([...all[0].sets[0].machRange], [NEWTONIAN_MACH_AXIS[0], NEWTONIAN_MACH_AXIS[NEWTONIAN_MACH_AXIS.length - 1]]);
  assert.equal(all[2].heating, null, 'no tip radius, no stagnation heating');
  assert.equal(noseSurface({ id: 'n', radius: 1, length: 3, tipRadius: 0.05 }).heating.effectiveNoseRadius, 0.05);
  assert.equal(all[8].referenceAreas.normal, 1.5 * 0.3);
});

test('Newtonian cylinder: analytic crossflow CN = (2/3) Cp0 on the planform, CP at mid-length, CA = 0', () => {
  const R = 1.5;
  const L = 12;
  const s = cylinderSurface({ id: 'c', radius: R, length: L });
  near(s.referenceAreas.normal, 2 * R * L, 1e-6);
  near(s.referenceAreas.axial, Math.PI * R * R, 1e-9);
  for (const mach of [5, 10, 25]) {
    const r = surfaceLoad(s, { flowDirLocal: [1, 0, 0], mach });
    near(r.CN, (2 / 3) * newtonianCpMax(mach), 1e-6, `CN M${mach}`);
    near(r.CA, 0, 1e-12);
    near(r.XCP, 0.5, 1e-9);
    near(r.alpha, Math.PI / 2, 1e-12);
    nearVec(r.forcePerQ, [-r.CN * s.referenceAreas.normal, 0, 0], 1e-12);
    nearVec(r.cp, [0, 0, 0.5 * L], 1e-9);
  }
  // axial flow along the wall carries no Newtonian load; tail-first as well
  nearVec(surfaceLoad(s, { flowDirLocal: [0, 0, 1], mach: 8 }).forcePerQ, [0, 0, 0], 1e-12);
  nearVec(surfaceLoad(s, { flowDirLocal: [0, 0, -1], mach: 8 }).forcePerQ, [0, 0, 0], 1e-12);
});

test('Newtonian cone nose: CA(0) = Cp0 sin^2(half angle) on the base area; zero normal force on the axis; CP near 1/3 from the base', () => {
  const R = 0.5;
  const L = 5;
  const cone = noseSurface({ id: 'n', radius: R, length: L, shape: 'cone' });
  const sin2 = (R * R) / (R * R + L * L);
  const r = surfaceLoad(cone, { flowDirLocal: [0, 0, 1], mach: 10 });
  near(r.CA, newtonianCpMax(10) * sin2, 1e-6);
  nearVec(r.forcePerQ, [0, 0, -r.CA * Math.PI * R * R], 1e-9);
  assert.equal(r.CN, 0);
  const small = surfaceLoad(cone, { flowDirLocal: unit(Math.sin(5 * DEG), 0, Math.cos(5 * DEG)), mach: 10 });
  assert.ok(small.CN > 0 && small.forcePerQ[0] < 0, 'force opposes the lateral velocity component');
  near(small.XCP, 1 / 3, 0.02);
  // tail-first the forward-facing cone is shadowed
  nearVec(surfaceLoad(cone, { flowDirLocal: [0, 0, -1], mach: 10 }).forcePerQ, [0, 0, 0], 1e-12);
});

test('flare faces forward (positive drag nose-first) and an ogive nose has a regular tangent base', () => {
  const flare = flareSurface({ id: 'f', aftRadius: 2, forwardRadius: 1.5, length: 1 });
  assert.ok(surfaceLoad(flare, { flowDirLocal: [0, 0, 1], mach: 8 }).forcePerQ[2] < 0);
  const ogive = noseSurface({ id: 'o', radius: 1, length: 4 });
  const r = surfaceLoad(ogive, { flowDirLocal: [0, 0, 1], mach: 8 });
  assert.ok(r.CA > 0 && Number.isFinite(r.CA));
  const half = fairingHalfSurface({ id: 'h', radius: 1, cylinderLength: 2, ogiveLength: 3 });
  const full = fairingHalfSurface({ id: 'h2', radius: 1, cylinderLength: 2, ogiveLength: 3, sectorFraction: 1 });
  nearVec(surfaceLoad(half, { flowDirLocal: [1, 0, 0], mach: 8 }).forcePerQ, surfaceLoad(full, { flowDirLocal: [1, 0, 0], mach: 8 }).forcePerQ.map((x) => x * 0.5), 1e-12);
});

test('planar plate: sign, odd symmetry in the signed angle, 90 degrees, tail-first, no singularity', () => {
  const p = plateSurface({ id: 'p', area: 2, chord: 1 });
  const cp0 = newtonianCpMax(10);
  // flow along +n at 90 deg: force along -n
  const a = surfaceLoad(p, { flowDirLocal: [1, 0, 0], mach: 10 });
  near(a.alpha, Math.PI / 2, 1e-12);
  near(a.alphaSigned, Math.PI / 2, 1e-12);
  nearVec(a.forcePerQ, [-cp0 * 2, 0, 0], 1e-9);
  // flow along -n (other face): force along +n, same magnitude (odd symmetry)
  const b = surfaceLoad(p, { flowDirLocal: [-1, 0, 0], mach: 10 });
  near(b.alphaSigned, -Math.PI / 2, 1e-12);
  nearVec(b.forcePerQ, [cp0 * 2, 0, 0], 1e-9);
  // edge-on: zero force, CA = 0 in the starter data
  nearVec(surfaceLoad(p, { flowDirLocal: [0, 0, 1], mach: 10 }).forcePerQ, [0, 0, 0], 1e-12);
  nearVec(surfaceLoad(p, { flowDirLocal: [0, 0, -1], mach: 10 }).forcePerQ, [0, 0, 0], 1e-12);
  // 45 deg: Cp0 sin^2 on the plate normal
  const c = surfaceLoad(p, { flowDirLocal: unit(1, 0, 1), mach: 10 });
  nearVec(c.forcePerQ, [-cp0 * 0.5 * 2, 0, 0], 1e-9);
  // spanwise flow only: reported, ignored, finite
  const d = surfaceLoad(p, { flowDirLocal: [0, 1, 0], mach: 10 });
  assert.equal(d.spanwiseFlow, 1);
  assert.ok(d.forcePerQ.every(Number.isFinite));
  // tail-first oblique (alpha > 90 deg) is regular
  const e = surfaceLoad(p, { flowDirLocal: unit(1, 0, -1), mach: 10 });
  near(e.alpha, 135 * DEG, 1e-12);
  assert.ok(e.forcePerQ[0] < 0 && e.forcePerQ.every(Number.isFinite));
});

test('planar deflection rotates the surface about +y: a plate turned broadside to an axial flow produces drag; cp follows the hinge', () => {
  const flap = flapSurface({ id: 'f', span: 2, chord: 1 });
  const cp0 = newtonianCpMax(10);
  const r = surfaceLoad(flap, { flowDirLocal: [0, 0, 1], mach: 10, deflection: Math.PI / 2 });
  nearVec(r.forcePerQ, [0, 0, -cp0 * 2], 1e-9);
  near(Math.abs(r.alphaSigned), Math.PI / 2, 1e-12);
  nearVec(r.cp, [0.5, 0, 0], 1e-9); // chord a_eff = +x, CP at mid-chord from the hinge at the origin
  const hinged = flapSurface({ id: 'f', span: 2, chord: 1, hingeChordFraction: 0.5 });
  const h = surfaceLoad(hinged, { flowDirLocal: [0, 0, 1], mach: 10, deflection: Math.PI / 2 });
  nearVec(h.cp, [0, 0, 0.5], 1e-9, 'CP at the hinge when XCP equals the hinge fraction');
  const zero = surfaceLoad(flap, { flowDirLocal: [0, 0, 1], mach: 10, deflection: 0 });
  nearVec(zero.forcePerQ, [0, 0, 0], 1e-12);
  rejects(() => surfaceLoad(flap, { flowDirLocal: [0, 0, 1], mach: 10, deflection: NaN }), 'bad_input');
  rejects(() => surfaceLoad(cylinderSurface({ id: 'c', radius: 1, length: 2 }), { flowDirLocal: [0, 0, 1], mach: 10, deflection: 0.1 }), 'deflection_unsupported');
});

test('axisymmetric surface at alpha = 90 degrees with the flow in any azimuth: force opposes the lateral velocity, no singularity', () => {
  const s = cylinderSurface({ id: 'c', radius: 1, length: 4 });
  for (const az of [0, 0.7, 2.1, -1.3, Math.PI]) {
    const u = [Math.cos(az), Math.sin(az), 0];
    const r = surfaceLoad(s, { flowDirLocal: u, mach: 10 });
    const f = r.forcePerQ;
    near(f[0] * u[0] + f[1] * u[1], -Math.hypot(f[0], f[1]), 1e-9, 'anti-parallel to u');
    assert.ok(Math.hypot(f[0], f[1]) > 0 && f.every(Number.isFinite));
  }
  // exactly on the axis: direction undefined but CN = 0 so the force is a finite axial force only
  const nose = noseSurface({ id: 'n', radius: 1, length: 3 });
  for (const u of [[0, 0, 1], [0, 0, -1]]) {
    const r = surfaceLoad(nose, { flowDirLocal: u, mach: 10 });
    assert.ok(r.forcePerQ.every(Number.isFinite));
    assert.equal(r.forcePerQ[0], 0);
    assert.equal(r.forcePerQ[1], 0);
  }
});

test('Mach regimes: in-domain, below/above flags, gap bridging flagged, refuse policies, no silent extrapolation', () => {
  const p = plateSurface({ id: 'p', area: 2, chord: 1 });
  const u = [1, 0, 0];
  const low = surfaceLoad(p, { flowDirLocal: u, mach: 0.1 });
  assert.equal(low.setId, 'low-speed-estimate');
  assert.equal(low.inDomain, true);
  near(low.CN, 1.28, 1e-12, 'NASA Glenn anchor at 90 deg');
  assert.equal(low.bridged, false);
  const gap = surfaceLoad(p, { flowDirLocal: u, mach: 1.5 });
  assert.equal(gap.bridged, true);
  assert.ok(gap.flags.includes('mach:bridged-gap'));
  assert.equal(gap.setId, 'low-speed-estimate~newtonian-hypersonic');
  assert.ok(gap.CN > low.CN && gap.CN < surfaceLoad(p, { flowDirLocal: u, mach: 5 }).CN);
  const edgeLo = surfaceLoad(p, { flowDirLocal: u, mach: 0.3 });
  const edgeHi = surfaceLoad(p, { flowDirLocal: u, mach: 5 });
  assert.equal(edgeLo.bridged, false);
  assert.equal(edgeHi.bridged, false);
  const above = surfaceLoad(p, { flowDirLocal: u, mach: 40 });
  assert.ok(above.flags.includes('mach:above-domain'));
  assert.equal(above.inDomain, false);
  near(above.CN, surfaceLoad(p, { flowDirLocal: u, mach: 25 }).CN, 1e-12, 'clamped to the last node');
  const cyl = cylinderSurface({ id: 'c', radius: 1, length: 3 });
  const sub = surfaceLoad(cyl, { flowDirLocal: u, mach: 0.5 });
  assert.ok(sub.flags.includes('mach:below-domain'), 'a hypersonic-only body queried subsonic is flagged out of evidence');
  assert.equal(sub.inDomain, false);
  rejects(() => surfaceLoad(cyl, { flowDirLocal: u, mach: 0.5, domainPolicy: 'refuse' }), 'out_of_domain');
  rejects(() => surfaceLoad(p, { flowDirLocal: u, mach: 1.5, gapPolicy: 'refuse' }), 'mach_gap');
  rejects(() => surfaceLoad(p, { flowDirLocal: u, mach: 1.5, gapPolicy: 'smooth' }), 'bad_input');
  rejects(() => surfaceLoad(p, { flowDirLocal: u, mach: 1.5, domainPolicy: 'extrapolate' }), 'bad_input');
});

test('surfaceLoad rejects invalid flow vectors and Mach numbers', () => {
  const p = plateSurface({ id: 'p', area: 2, chord: 1 });
  for (const bad of [[0, 0, 0], [NaN, 0, 1], [1, 2], [0, 0, 2], [Infinity, 0, 0], 'x', null]) {
    rejects(() => surfaceLoad(p, { flowDirLocal: bad, mach: 10 }), 'bad_input');
  }
  for (const bad of [NaN, -1, Infinity, '5']) rejects(() => surfaceLoad(p, { flowDirLocal: [1, 0, 0], mach: bad }), 'bad_input');
  rejects(() => surfaceLoad({}, { flowDirLocal: [1, 0, 0], mach: 10 }), 'bad_surface');
  rejects(() => surfaceLoad(p, null), 'bad_input');
});

test('alpha outside the evidence of a table: flagged, clamped, finite at 90 degrees', () => {
  const narrow = {
    id: 'w', kind: 'generic-plate', model: 'planar', referenceAreas: { axial: 1, normal: 1 }, referenceLength: 1,
    sets: [{
      id: 'n',
      CA: tbl({ id: 'n/CA', quantity: 'CA', referenceArea: 'axial', alphaAxisDeg: [0, 30, 60], values: [[0, 0, 0], [0, 0, 0]] }),
      CN: tbl({ id: 'n/CN', alphaAxisDeg: [0, 30, 60], values: [[0, 0.5, 1], [0, 0.5, 1]] }),
      XCP: tbl({ id: 'n/XCP', quantity: 'XCP', referenceArea: null, alphaAxisDeg: [0, 30, 60], values: [[0.5, 0.5, 0.5], [0.5, 0.5, 0.5]] }),
    }],
  };
  const s = createAeroSurface(narrow);
  const r = surfaceLoad(s, { flowDirLocal: [1, 0, 0], mach: 1.5 });
  assert.ok(r.flags.includes('alpha:above-domain'));
  assert.equal(r.inDomain, false);
  near(r.CN, 1, 1e-12, 'clamped to the last supported angle: not claimed as validated');
  assert.ok(r.forcePerQ.every(Number.isFinite));
  rejects(() => surfaceLoad(s, { flowDirLocal: [1, 0, 0], mach: 1.5, domainPolicy: 'refuse' }), 'out_of_domain');
});

test('machContinuityReport exposes gaps and real discontinuities instead of hiding them', () => {
  const plate = plateSurface({ id: 'p', area: 2, chord: 1 });
  const rep = machContinuityReport(plate);
  assert.equal(rep.length, 1);
  assert.equal(rep[0].kind, 'gap');
  assert.deepEqual([rep[0].machFrom, rep[0].machTo], [0.3, 5]);
  assert.equal(machContinuityReport(cylinderSurface({ id: 'c', radius: 1, length: 3 })).length, 0);

  const matched = planarFixture([set('a', 1, 2, 0.7), set('b', 2, 3, 0.7)]);
  const m = machContinuityReport(matched)[0];
  assert.equal(m.kind, 'touching');
  assert.equal(m.maxJump.CN, 0);
  assert.equal(m.maxJump.CA, 0);
  // continuous across the shared edge for the lookup too
  const lo = surfaceLoad(matched, { flowDirLocal: [1, 0, 0], mach: 2 - 1e-9 });
  const hi = surfaceLoad(matched, { flowDirLocal: [1, 0, 0], mach: 2 + 1e-9 });
  near(lo.CN, hi.CN, 1e-6);

  const jumpy = planarFixture([set('a', 1, 2, 0.7), set('b', 2, 3, 1.4)]);
  const j = machContinuityReport(jumpy)[0];
  assert.equal(j.kind, 'touching');
  near(j.maxJump.CN, 0.7, 1e-12);
  const below = surfaceLoad(jumpy, { flowDirLocal: [1, 0, 0], mach: 2 - 1e-9 });
  const above = surfaceLoad(jumpy, { flowDirLocal: [1, 0, 0], mach: 2 + 1e-9 });
  assert.ok(Math.abs(above.CN - below.CN) > 0.5, 'a real discontinuity in the evidence is preserved, not smoothed');
});

test('Newtonian tables stay continuous between their own Mach nodes (interpolation continuity only)', () => {
  const s = cylinderSurface({ id: 'c', radius: 1, length: 3 });
  let prev = surfaceLoad(s, { flowDirLocal: [1, 0, 0], mach: 5 }).CN;
  for (let m = 5.01; m <= 25; m += 0.37) {
    const v = surfaceLoad(s, { flowDirLocal: [1, 0, 0], mach: m }).CN;
    assert.ok(Math.abs(v - prev) < 0.05, `jump near Mach ${m}`);
    prev = v;
  }
});
