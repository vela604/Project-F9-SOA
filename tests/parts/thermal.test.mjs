import { test, assert } from '../harness.mjs';
import {
  ThermalError, STAGNATION_CORRELATIONS, stagnationHeatFlux, surfaceStagnationHeating, specificHeatAt,
  thermalLimitReport, emissivityReport, createThermalNode, stepThermalNode,
} from '../../src/parts/thermal.js';
import { getMaterial, listMaterials } from '../../src/parts/materials.js';
import { noseSurface, cylinderSurface, plateSurface } from '../../src/parts/aero-surfaces.js';

const near = (a, b, rel = 1e-9, msg = '') => assert.ok(Math.abs(a - b) <= rel * Math.max(1, Math.abs(b)), `${msg} ${a} !~ ${b}`);
const rejects = (fn, code) => assert.throws(fn, (e) => e instanceof ThermalError && e.code === code, `expected ThermalError ${code}`);
const K = 1.7415e-4;

test('Sutton-Graves: numerical result, scaling laws, zero cases, declared unverified status', () => {
  const r = stagnationHeatFlux({ density: 1, speed: 1000, noseRadius: 1 });
  near(r.heatFluxWm2, K * 1e9, 1e-12);
  assert.equal(r.validityVerified, false);
  assert.equal(r.evidence, 'correlation');
  assert.equal(r.confidence, 'medium');
  assert.ok(r.notes.length >= 3);
  near(stagnationHeatFlux({ density: 4, speed: 1000, noseRadius: 1 }).heatFluxWm2, 2 * r.heatFluxWm2, 1e-12);
  near(stagnationHeatFlux({ density: 1, speed: 1000, noseRadius: 4 }).heatFluxWm2, 0.5 * r.heatFluxWm2, 1e-12);
  near(stagnationHeatFlux({ density: 1, speed: 2000, noseRadius: 1 }).heatFluxWm2, 8 * r.heatFluxWm2, 1e-12);
  assert.equal(stagnationHeatFlux({ density: 0, speed: 3000, noseRadius: 0.1 }).heatFluxWm2, 0);
  assert.equal(stagnationHeatFlux({ density: 1, speed: 0, noseRadius: 0.1 }).heatFluxWm2, 0);
  const c = STAGNATION_CORRELATIONS['sutton-graves-air'];
  assert.equal(c.source.primaryReportRead, false);
  assert.equal(c.validity.speedRange, null);
  assert.equal(Object.isFrozen(c), true);
});

test('Sutton-Graves: invalid inputs and unknown correlations are refused', () => {
  for (const bad of [{ density: -1 }, { density: NaN }, { speed: -1 }, { speed: Infinity }, { noseRadius: 0 }, { noseRadius: -1 }, { noseRadius: NaN }, { density: '1' }]) {
    rejects(() => stagnationHeatFlux({ density: 1, speed: 1000, noseRadius: 1, ...bad }), 'bad_input');
  }
  rejects(() => stagnationHeatFlux(), 'bad_input');
  rejects(() => stagnationHeatFlux({ density: 1e300, speed: 1e300, noseRadius: 1 }), 'bad_input');
  for (const id of ['nope', 'constructor', '__proto__', 'toString', undefined === 1 ? '' : '']) {
    rejects(() => stagnationHeatFlux({ density: 1, speed: 1, noseRadius: 1, correlationId: id }), 'unknown_correlation');
  }
});

test('surface heating applies only to surfaces that declare it', () => {
  const nose = noseSurface({ id: 'n', radius: 1, length: 3, tipRadius: 0.05 });
  const r = surfaceStagnationHeating(nose, { density: 0.01, speed: 3000 });
  assert.equal(r.applicable, true);
  assert.equal(r.noseRadius, 0.05);
  assert.match(r.basis, /caller-supplied/);
  near(r.heatFluxWm2, stagnationHeatFlux({ density: 0.01, speed: 3000, noseRadius: 0.05 }).heatFluxWm2, 1e-12);
  assert.equal(r.validityVerified, false);
  for (const s of [noseSurface({ id: 'n2', radius: 1, length: 3 }), cylinderSurface({ id: 'c', radius: 1, length: 2 }), plateSurface({ id: 'p', area: 1, chord: 1 })]) {
    const x = surfaceStagnationHeating(s, { density: 0.01, speed: 3000 });
    assert.equal(x.applicable, false);
    assert.ok(x.reason.length > 10);
  }
  for (const bad of [undefined, null, {}, { heating: { effectiveNoseRadius: 0.1, basis: 'x' } }]) rejects(() => surfaceStagnationHeating(bad, { density: 1, speed: 1 }), 'bad_surface');
});

test('specific heat: exact samples, interpolation, inclusive bounds, no extrapolation', () => {
  const ok = (id, t) => specificHeatAt(id, t);
  assert.equal(ok('al-li-2195', 298.15).value, 740);
  assert.equal(ok('al-li-2195', 873.15).value, 1200);
  near(ok('al-li-2195', 310.65).value, 760, 1e-12);
  assert.equal(ok('al-li-2195', 600).value, 970); // flat segment 573.15-673.15
  assert.match(ok('al-li-2195', 400).basis, /linear interpolation/);
  for (const t of [298.14, 100, 873.16, 2000]) {
    const r = ok('al-li-2195', t);
    assert.equal(r.established, false, `Al-Li ${t}`);
    assert.equal('value' in r, false);
  }
  assert.equal(ok('silica-tile-li-900', 394.261).value, 879);
  assert.equal(ok('silica-tile-li-900', 300).established, false);
  assert.equal(ok('silica-tile-li-900', 1533.15).value, 1270);
  assert.equal(ok('silica-tile-li-900', 1534).established, false);
  for (const bad of [0, -1, NaN, Infinity, '300']) rejects(() => specificHeatAt('al-li-2195', bad), 'bad_input');
  rejects(() => specificHeatAt('unobtainium', 300), 'unknown_material');
});

test('specific heat: single-point and range-only data are not stretched', () => {
  assert.equal(specificHeatAt('inconel-718', 294.15).value, 435);
  assert.match(specificHeatAt('inconel-718', 294.15).basis, /single sample/);
  assert.equal(specificHeatAt('inconel-718', 400).established, false);
  assert.match(specificHeatAt('inconel-718', 400).reason, /only one/);
  for (const t of [273.15, 300, 373.15]) assert.equal(specificHeatAt('stainless-304l', t).value, 500);
  for (const t of [273, 374]) assert.equal(specificHeatAt('stainless-304l', t).established, false);
  // titanium: one value at an unspecified "room temperature" (temperatureK null): never established
  for (const t of [293.15, 294.15, 300]) assert.equal(specificHeatAt('titanium-ti-6al-4v', t).established, false);
  // synthetic records
  assert.match(specificHeatAt({ id: 'x', specificHeat: { samples: [] } }, 300).reason, /no specific-heat samples/);
  assert.match(specificHeatAt({ id: 'x' }, 300).reason, /no specific-heat samples/);
  const dup = { id: 'd', specificHeat: { samples: [{ temperatureK: 300, valueJPerKgK: 1 }, { temperatureK: 300, valueJPerKgK: 2 }] } };
  assert.match(specificHeatAt(dup, 300).reason, /strictly increasing/);
  const unsorted = { id: 'u', specificHeat: { samples: [{ temperatureK: 400, valueJPerKgK: 200 }, { temperatureK: 300, valueJPerKgK: 100 }] } };
  near(specificHeatAt(unsorted, 350).value, 150, 1e-12);
});

test('thermal node: areal mass and thickness/density construction, validation, immutability', () => {
  const a = createThermalNode({ materialId: 'al-li-2195', areaM2: 2, initialTemperatureK: 400, arealMassKgM2: 10 });
  assert.deepEqual([a.massKg, a.arealMassKgM2, a.temperatureK, a.absorbedEnergyJ], [20, 10, 400, 0]);
  assert.equal(Object.isFrozen(a), true);
  const rho = getMaterial('al-li-2195').densityKgM3.value;
  const t = createThermalNode({ materialId: 'al-li-2195', areaM2: 2, initialTemperatureK: 400, thicknessM: 0.003 });
  near(t.arealMassKgM2, rho * 0.003, 1e-12);
  near(t.massKg, 2 * rho * 0.003, 1e-12);
  near(createThermalNode({ materialId: 'silica-tile-li-900', areaM2: 1, initialTemperatureK: 500, thicknessM: 0.05 }).arealMassKgM2, 7.2, 1e-12);
  const base = { materialId: 'al-li-2195', areaM2: 1, initialTemperatureK: 300 };
  rejects(() => createThermalNode({ ...base }), 'bad_spec');
  rejects(() => createThermalNode({ ...base, arealMassKgM2: 1, thicknessM: 1 }), 'bad_spec');
  for (const bad of [0, -1, NaN, Infinity]) {
    rejects(() => createThermalNode({ ...base, arealMassKgM2: bad }), 'bad_spec');
    rejects(() => createThermalNode({ ...base, thicknessM: bad }), 'bad_spec');
    rejects(() => createThermalNode({ ...base, arealMassKgM2: 1, areaM2: bad }), 'bad_spec');
    rejects(() => createThermalNode({ ...base, arealMassKgM2: 1, initialTemperatureK: bad }), 'bad_spec');
  }
  rejects(() => createThermalNode(null), 'bad_spec');
  rejects(() => createThermalNode({ ...base, materialId: 'nope', arealMassKgM2: 1 }), 'unknown_material');
  // density is never guessed
  const noRho = { id: 'nr', densityKgM3: { value: null } };
  rejects(() => createThermalNode({ ...base, materialId: noRho, thicknessM: 0.01 }), 'density_not_established');
  rejects(() => createThermalNode({ ...base, materialId: { id: 'nr2' }, thicknessM: 0.01 }), 'density_not_established');
  assert.equal(createThermalNode({ ...base, materialId: noRho, arealMassKgM2: 3 }).massKg, 3);
  // such a node cannot be stepped: the catalog does not know it (loud, not silent)
  rejects(() => stepThermalNode(createThermalNode({ ...base, materialId: noRho, arealMassKgM2: 3 }), { heatFluxWm2: 1, dtS: 1 }), 'unknown_material');
  for (const m of listMaterials()) assert.ok(m.densityKgM3.value > 0, m.id);
});

test('energy integration with midpoint heat capacity', () => {
  const lerp = (t, t0, v0, t1, v1) => v0 + ((t - t0) / (t1 - t0)) * (v1 - v0);
  const node = createThermalNode({ materialId: 'al-li-2195', areaM2: 2, initialTemperatureK: 400, arealMassKgM2: 10 });
  const flux = 5e4;
  const E = flux * 2 * 1;
  const cp = (t) => lerp(t, 373.15, 820, 473.15, 860); // independent oracle from the brief samples
  const tPred = 400 + (0.5 * E) / (20 * cp(400));
  const cpMid = cp(tPred);
  const r = stepThermalNode(node, { heatFluxWm2: flux, dtS: 1 });
  assert.equal(r.ok, true);
  near(r.cpJPerKgK, cpMid, 1e-12);
  near(r.node.temperatureK, 400 + E / (20 * cpMid), 1e-12);
  near(20 * r.cpJPerKgK * (r.node.temperatureK - 400), E, 1e-9, 'energy balance');
  assert.equal(r.node.absorbedEnergyJ, E);
  assert.equal(node.temperatureK, 400, 'the original node is untouched');
  assert.ok(r.limits.summary.length > 0);
  // constant-cp segment is exact
  const flat = createThermalNode({ materialId: 'al-li-2195', areaM2: 1, initialTemperatureK: 600, arealMassKgM2: 10 });
  const f = stepThermalNode(flat, { heatFluxWm2: 9700, dtS: 1 });
  near(f.node.temperatureK, 601, 1e-12);
  // cooling mirrors heating; zero flux changes nothing (no hidden radiative cooling) even for a hot proxy-emissivity node
  const cool = stepThermalNode(f.node, { heatFluxWm2: -9700, dtS: 1 });
  near(cool.node.temperatureK, 600, 1e-9);
  assert.equal(cool.node.absorbedEnergyJ, 0);
  const hot = createThermalNode({ materialId: 'al-li-2195', areaM2: 1, initialTemperatureK: 800, arealMassKgM2: 5 });
  const idle = stepThermalNode(hot, { heatFluxWm2: 0, dtS: 1000 });
  assert.equal(idle.node.temperatureK, 800);
  assert.equal(idle.node.absorbedEnergyJ, 0);
});

test('a failed step returns the SAME node unchanged; invalid arguments and nonphysical steps throw', () => {
  const tile = createThermalNode({ materialId: 'silica-tile-li-900', areaM2: 1, initialTemperatureK: 300, arealMassKgM2: 5 });
  const r1 = stepThermalNode(tile, { heatFluxWm2: 1e3, dtS: 1 });
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'specific_heat_not_established');
  assert.equal(r1.node, tile);
  const ti = createThermalNode({ materialId: 'titanium-ti-6al-4v', areaM2: 1, initialTemperatureK: 294.15, arealMassKgM2: 5 });
  assert.equal(stepThermalNode(ti, { heatFluxWm2: 1, dtS: 1 }).node, ti);
  // end temperature leaves the sampled range although the predictor midpoint is inside it
  const edge = createThermalNode({ materialId: 'al-li-2195', areaM2: 1, initialTemperatureK: 860, arealMassKgM2: 20 });
  const r2 = stepThermalNode(edge, { heatFluxWm2: 4.77e5, dtS: 1 });
  assert.equal(r2.ok, false);
  assert.match(r2.reason, /at the new temperature/);
  assert.equal(r2.node, edge);
  assert.equal(edge.temperatureK, 860);
  // predictor midpoint already outside
  assert.match(stepThermalNode(edge, { heatFluxWm2: 3e6, dtS: 1 }).reason, /predictor midpoint/);
  const n = createThermalNode({ materialId: 'al-li-2195', areaM2: 1, initialTemperatureK: 400, arealMassKgM2: 1 });
  for (const bad of [{ heatFluxWm2: NaN, dtS: 1 }, { heatFluxWm2: Infinity, dtS: 1 }, { heatFluxWm2: 1, dtS: 0 }, { heatFluxWm2: 1, dtS: -1 }, { heatFluxWm2: 1e308, dtS: 1e10 }, undefined]) {
    rejects(() => stepThermalNode(n, bad), 'bad_input');
  }
  rejects(() => stepThermalNode(n, { heatFluxWm2: -1e9, dtS: 1 }), 'nonphysical');
  for (const bad of [null, {}, { ...n, areaM2: undefined }, { ...n, absorbedEnergyJ: undefined }, { ...n, materialId: undefined }, { ...n, massKg: 0 }, { ...n, temperatureK: -1 }]) {
    rejects(() => stepThermalNode(bad, { heatFluxWm2: 1, dtS: 1 }), 'bad_node');
  }
});

test('thermal limits are reported per concept and never merged', () => {
  const im7 = (t) => thermalLimitReport('carbon-epoxy-im7-8552', t);
  let r = im7(400);
  assert.deepEqual(r.byConcept['service-limit'], { established: true, exceeded: true, crossed: ['stated-operating-temperature'] });
  assert.equal(r.byConcept['glass-transition'].exceeded, false);
  assert.deepEqual(r.byConcept.melting, { established: false, exceeded: null, crossed: [] });
  assert.ok(r.notEstablished.some((n) => n.property === 'melting point'));
  r = im7(450);
  assert.deepEqual(r.byConcept['glass-transition'].crossed, ['glass-transition-wet']);
  assert.deepEqual(im7(480).byConcept['glass-transition'].crossed.sort(), ['glass-transition-dry', 'glass-transition-wet']);
  assert.equal(im7(394.15).limits.find((l) => l.type === 'stated-operating-temperature').state, 'at-or-above');
  assert.equal(im7(394.14).limits.find((l) => l.type === 'stated-operating-temperature').state, 'below');
  const al = thermalLimitReport('al-li-2195', 940);
  assert.deepEqual(al.byConcept.melting.crossed, ['solidus']);
  assert.equal(al.byConcept['service-limit'].established, false);
  assert.match(al.summary, /solidus \(melting\)/);
  const li = thermalLimitReport('silica-tile-li-900', 1600);
  const by = (t) => li.limits.find((l) => l.type === t);
  assert.deepEqual([by('multiple-use-limit').state, by('multiple-use-limit').withinUncertainty], ['at-or-above', true]);
  assert.deepEqual([by('single-use-limit').state, by('single-use-limit').withinUncertainty], ['below', false]);
  assert.equal(by('multiple-use-limit').uncertaintyK, 79);
  assert.equal(li.byConcept.melting.established, false);
  assert.equal(thermalLimitReport('titanium-ti-6al-4v', 300).summary, 'below all catalogued limits');
  rejects(() => thermalLimitReport('al-li-2195', 0), 'bad_input');
  rejects(() => thermalLimitReport('nope', 300), 'unknown_material');
});

test('emissivity report keeps observations as observations; proxies and ranges survive; no cooling is implied', () => {
  for (const m of listMaterials()) {
    const rep = emissivityReport(m.id);
    assert.equal(rep.radiativeCoolingModelled, false);
    assert.equal('emissivity' in rep, false);
    assert.equal(rep.observations.length, m.emissivityObservations.length);
  }
  const inc = emissivityReport('inconel-718').observations;
  const direct = inc.filter((o) => !o.isProxy);
  assert.equal(direct.length, 1);
  assert.equal(direct[0].value, null);
  assert.deepEqual(direct[0].range, [0.24, 0.33]);
  assert.deepEqual(direct[0].temperatureRangeK, [473.15, 1273.15]);
  assert.equal(direct[0].evidence, 'approximate');
  assert.deepEqual(inc.filter((o) => o.isProxy).map((o) => [o.value, o.temperatureK]), [[0.25, 294], [0.63, 294]]);
  const li = emissivityReport('silica-tile-li-900').observations[0];
  assert.deepEqual([li.value, li.uncertainty, li.temperatureK, li.evidence, li.isProxy], [0.88, 0.044, 300, 'direct', false]);
  assert.ok(emissivityReport('al-li-2195').observations.every((o) => o.isProxy && o.confidence === 'low' && o.analogOf && /proxy/i.test(o.sourceNote)));
  // the report is a copy: mutating it does not touch the frozen catalog
  const rep = emissivityReport('inconel-718');
  rep.observations[0].range[0] = 99;
  assert.deepEqual(emissivityReport('inconel-718').observations[0].range, [0.24, 0.33]);
});

test('integration: declared stagnation heating drives a node whose limits are then reported', () => {
  const nose = noseSurface({ id: 'n', radius: 1, length: 3, tipRadius: 0.1 });
  const h = surfaceStagnationHeating(nose, { density: 1e-3, speed: 3000 });
  const node = createThermalNode({ materialId: 'silica-tile-li-900', areaM2: 0.5, initialTemperatureK: 500, arealMassKgM2: 7.2 });
  const r = stepThermalNode(node, { heatFluxWm2: h.heatFluxWm2, dtS: 0.5 });
  assert.equal(r.ok, true);
  assert.ok(r.node.temperatureK > 500);
  near(r.node.absorbedEnergyJ, h.heatFluxWm2 * 0.5 * 0.5, 1e-12);
  assert.equal(r.limits.materialId, 'silica-tile-li-900');
});
