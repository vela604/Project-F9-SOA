import { readFileSync } from 'node:fs';
import path from 'node:path';
import { assert, test } from '../harness.mjs';
import { REPO_ROOT } from '../helpers.mjs';
import { near } from '../math/approx.mjs';
import { R_GAS } from '../../src/config/constants.js';
import {
  PROPELLANTS,
  bulkDensity,
  checkPropellantRecord,
  gasDensityKgM3,
  getPropellant,
  hasPropellant,
  listPropellants,
  massFractions,
  propellantVolumes,
  resolvePropellantRef,
  splitMass,
} from '../../src/parts/propellants.js';

const IDS = ['rp1-lox', 'rp1-lox-chilled', 'ch4-lox', 'n2-cold-gas', 'he-cold-gas', 'hydrazine-placeholder'];

/** Unfrozen deep copy of a catalog record, to break on purpose. */
const copyOf = (id) => structuredClone(getPropellant(id));
const codes = (record) => checkPropellantRecord(record).map((e) => e.code);

test('catalog holds exactly the six required propellants in order', () => {
  assert.deepEqual(listPropellants().map((p) => p.id), IDS);
  assert.deepEqual(Object.keys(PROPELLANTS), IDS);
  for (const id of IDS) assert.ok(hasPropellant(id));
  assert.equal(hasPropellant('nope'), false);
  assert.equal(hasPropellant(undefined), false);
  assert.equal(getPropellant('nope'), undefined);
});

test('every shipped record passes the validator', () => {
  for (const record of listPropellants()) {
    assert.deepEqual(checkPropellantRecord(record), [], record.id);
  }
});

test('records are deeply frozen', () => {
  const p = getPropellant('rp1-lox');
  assert.ok(Object.isFrozen(p) && Object.isFrozen(p.fuel) && Object.isFrozen(p.fuel.densityKgM3));
  assert.ok(Object.isFrozen(p.fuel.densityKgM3.range));
  assert.throws(() => { p.fuel.densityKgM3.value = 1; }, TypeError);
  assert.throws(() => { p.mixtureRatio.value = 1; }, TypeError);
});

test('bipropellants have fuel + oxidizer and a positive O/F; others have no oxidizer', () => {
  for (const p of listPropellants()) {
    if (p.kind === 'bipropellant') {
      assert.ok(p.oxidizer, p.id);
      assert.ok(p.mixtureRatio.value > 0, p.id);
    } else {
      assert.equal(p.oxidizer, null, p.id);
      assert.equal(p.mixtureRatio.value, null, p.id);
      assert.ok(p.mixtureRatio.reason.length > 0, p.id);
    }
  }
});

test('reference densities: LOX 1141, LCH4 422.4, RP-1 about 810 kg/m3', () => {
  assert.equal(getPropellant('ch4-lox').oxidizer.densityKgM3.value, 1141);
  assert.equal(getPropellant('ch4-lox').fuel.densityKgM3.value, 422.4);
  near(getPropellant('rp1-lox').fuel.densityKgM3.value, 810, 10);
});

test('chilled pair is denser than the standard pair, component by component', () => {
  const a = getPropellant('rp1-lox');
  const b = getPropellant('rp1-lox-chilled');
  assert.ok(b.fuel.densityKgM3.value > a.fuel.densityKgM3.value);
  assert.ok(b.oxidizer.densityKgM3.value > a.oxidizer.densityKgM3.value);
  assert.ok(b.fuel.storageTemperatureK < a.fuel.storageTemperatureK);
  assert.ok(b.oxidizer.storageTemperatureK < a.oxidizer.storageTemperatureK);
  assert.ok(bulkDensity(b) > bulkDensity(a));
});

test('mass fractions sum to 1 and follow O/F', () => {
  for (const p of listPropellants()) {
    const f = massFractions(p);
    near(f.fuel + f.oxidizer, 1, 1e-15, p.id);
  }
  const p = getPropellant('rp1-lox');
  const of = p.mixtureRatio.value;
  near(massFractions(p).oxidizer, of / (1 + of), 1e-15);
  near(massFractions(p).oxidizer / massFractions(p).fuel, of, 1e-12);
  assert.deepEqual(massFractions(getPropellant('n2-cold-gas')), { fuel: 1, oxidizer: 0 });
});

test('splitMass keeps the total and the O/F', () => {
  const p = getPropellant('ch4-lox');
  const { fuelKg, oxidizerKg } = splitMass(p, 1000);
  near(fuelKg + oxidizerKg, 1000, 1e-9);
  near(oxidizerKg / fuelKg, p.mixtureRatio.value, 1e-12);
  assert.throws(() => splitMass(p, -1), /totalMassKg/);
  assert.throws(() => splitMass(p, Number.NaN), /totalMassKg/);
});

test('propellantVolumes times density returns the component masses', () => {
  for (const id of ['rp1-lox', 'rp1-lox-chilled', 'ch4-lox']) {
    const p = getPropellant(id);
    const v = propellantVolumes(p, 5000);
    const m = splitMass(p, 5000);
    near(v.fuelM3 * p.fuel.densityKgM3.value, m.fuelKg, 1e-9, id);
    near(v.oxidizerM3 * p.oxidizer.densityKgM3.value, m.oxidizerKg, 1e-9, id);
    near(v.totalM3, v.fuelM3 + v.oxidizerM3, 1e-15, id);
  }
  const mono = propellantVolumes(getPropellant('hydrazine-placeholder'), 100);
  assert.equal(mono.oxidizerM3, 0);
  near(mono.fuelM3, 100 / 1004, 1e-12);
});

test('bulk density is a volume-weighted mean between the component densities', () => {
  for (const id of ['rp1-lox', 'rp1-lox-chilled', 'ch4-lox']) {
    const p = getPropellant(id);
    const lo = Math.min(p.fuel.densityKgM3.value, p.oxidizer.densityKgM3.value);
    const hi = Math.max(p.fuel.densityKgM3.value, p.oxidizer.densityKgM3.value);
    const rho = bulkDensity(p);
    assert.ok(rho > lo && rho < hi, id);
  }
  assert.ok(bulkDensity(getPropellant('rp1-lox')) > bulkDensity(getPropellant('ch4-lox')));
});

test('bulk density comes from component data: independent formula and golden values', () => {
  // Independent of the helpers: rho = (1 + OF) / (1/rho_fuel + OF/rho_ox), no ullage.
  const expected = { 'rp1-lox': 1017.15, 'rp1-lox-chilled': 1088.76, 'ch4-lox': 832.95 };
  for (const [id, golden] of Object.entries(expected)) {
    const p = getPropellant(id);
    const of = p.mixtureRatio.value;
    const byHand = (1 + of) / (1 / p.fuel.densityKgM3.value + of / p.oxidizer.densityKgM3.value);
    near(bulkDensity(p), byHand, 1e-9, id);
    // Golden values pin the CURRENT catalog data (they move when a density or an O/F is edited).
    // They are regression values, not physical validation: nothing measured them.
    near(bulkDensity(p), golden, 0.01, id);
  }
});

test('legacy 2D effective densities (1080, 1138) are not reproduced and not asserted', () => {
  // The old repo's 1080 / 1138 kg/m3 were simplified effective-density placeholders, not
  // values derived from component densities. The component-derived values differ on purpose.
  assert.ok(Math.abs(bulkDensity(getPropellant('rp1-lox')) - 1080) > 30);
  assert.ok(Math.abs(bulkDensity(getPropellant('rp1-lox-chilled')) - 1138) > 30);
});

test('gas propellant: no fixed density, ideal-gas density from R_GAS', () => {
  const p = getPropellant('n2-cold-gas');
  assert.equal(p.fuel.densityKgM3.value, null);
  const pressure = 2e7;
  const temperature = 300;
  const rho = gasDensityKgM3(p.fuel, pressure, temperature);
  near(rho, (pressure * 0.028014) / (R_GAS * temperature), 1e-9);
  near(rho, 224.6, 0.5);
  near(gasDensityKgM3(p.fuel, 2 * pressure, temperature), 2 * rho, 1e-9);
  assert.throws(() => bulkDensity(p), /no fixed density/);
  assert.throws(() => propellantVolumes(p, 1), /gasDensityKgM3/);
});

test('gasDensityKgM3 rejects liquids and bad inputs', () => {
  const gas = getPropellant('n2-cold-gas').fuel;
  assert.throws(() => gasDensityKgM3(getPropellant('rp1-lox').fuel, 1e5, 300), /not a gas/);
  assert.throws(() => gasDensityKgM3(gas, 0, 300), /pressurePa/);
  assert.throws(() => gasDensityKgM3(gas, 1e5, -1), /temperatureK/);
  assert.throws(() => gasDensityKgM3(gas, Number.NaN, 300), /pressurePa/);
});

test('the hydrazine entry is flagged as a placeholder everywhere', () => {
  const p = getPropellant('hydrazine-placeholder');
  assert.equal(p.status, 'placeholder');
  assert.equal(p.fuel.densityKgM3.evidence, 'placeholder');
  assert.match(p.name, /placeholder/i);
  for (const other of listPropellants().filter((r) => r.id !== p.id)) {
    assert.equal(other.status, 'reference');
    assert.notEqual(other.fuel.densityKgM3.evidence, 'placeholder');
  }
});

test('every number with a value has a condition; every null has a reason', () => {
  const walk = (node, where) => {
    if (node === null || typeof node !== 'object') return;
    if (Object.hasOwn(node, 'value') && Object.hasOwn(node, 'evidence')) {
      assert.ok(typeof node.condition === 'string' && node.condition.length > 0, `${where} condition`);
      if (node.value === null) assert.ok(node.reason && node.reason.length > 0, `${where} reason`);
    }
    for (const [k, v] of Object.entries(node)) walk(v, `${where}.${k}`);
  };
  for (const p of listPropellants()) walk(p, p.id);
});

test('validator: rejects a non-object and bad identity fields with readable messages', () => {
  assert.deepEqual(codes(null), ['not_an_object']);
  const bad = copyOf('rp1-lox');
  bad.id = 'RP 1';
  bad.name = '';
  bad.category = 'material';
  bad.kind = 'liquid';
  bad.status = 'maybe';
  const errors = checkPropellantRecord(bad);
  for (const code of ['bad_id', 'bad_name', 'bad_category', 'bad_kind', 'bad_status']) {
    assert.ok(errors.some((e) => e.code === code), code);
  }
  assert.ok(errors.every((e) => typeof e.message === 'string' && e.message.includes(':')));
});

test('validator: bipropellant without oxidizer or O/F is rejected', () => {
  const a = copyOf('rp1-lox');
  a.oxidizer = null;
  assert.ok(codes(a).includes('missing_oxidizer'));
  assert.match(checkPropellantRecord(a)[0].message, /needs an oxidizer/);

  const b = copyOf('rp1-lox');
  b.mixtureRatio.value = null;
  b.mixtureRatio.reason = 'forgot';
  assert.ok(codes(b).includes('missing_mixture_ratio'));
});

test('validator: non-positive or non-finite numbers are rejected', () => {
  for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, '810']) {
    const r = copyOf('rp1-lox');
    r.fuel.densityKgM3.value = bad;
    r.fuel.densityKgM3.range = null;
    assert.ok(checkPropellantRecord(r).length > 0, `density ${String(bad)}`);
  }
  const r = copyOf('rp1-lox');
  r.mixtureRatio.value = 0;
  r.mixtureRatio.range = null;
  assert.ok(codes(r).includes('not_positive'));
  const t = copyOf('rp1-lox');
  t.oxidizer.storageTemperatureK = -90;
  assert.ok(codes(t).includes('bad_temperature'));
});

test('validator: null value needs a reason; value must sit inside its range', () => {
  const a = copyOf('n2-cold-gas');
  a.fuel.densityKgM3.reason = '';
  assert.ok(codes(a).includes('missing_reason'));

  const b = copyOf('rp1-lox');
  b.fuel.densityKgM3.range = [900, 950];
  const e = checkPropellantRecord(b).find((x) => x.code === 'value_outside_range');
  assert.ok(e);
  assert.match(e.message, /outside its range/);

  const c = copyOf('rp1-lox');
  c.fuel.densityKgM3.range = [820, 800];
  assert.ok(codes(c).includes('bad_range'));
});

test('validator: evidence and confidence must be known labels', () => {
  const r = copyOf('rp1-lox');
  r.fuel.densityKgM3.evidence = 'trust me';
  r.fuel.densityKgM3.confidence = 'certain';
  const c = codes(r);
  assert.ok(c.includes('bad_evidence') && c.includes('bad_confidence'));
});

test('validator: phase rules (gas has no fixed density, liquid needs one, cold gas must be gas)', () => {
  const a = copyOf('n2-cold-gas');
  a.fuel.densityKgM3 = { ...a.fuel.densityKgM3, value: 1.25, reason: null };
  assert.ok(codes(a).includes('gas_fixed_density'));

  const b = copyOf('n2-cold-gas');
  b.fuel.molarMassKgMol = { ...b.fuel.molarMassKgMol, value: null, reason: 'unknown' };
  assert.ok(codes(b).includes('gas_needs_molar_mass'));

  const c = copyOf('hydrazine-placeholder');
  c.fuel.densityKgM3 = { ...c.fuel.densityKgM3, value: null, reason: 'unknown' };
  assert.ok(codes(c).includes('liquid_needs_density'));

  const d = copyOf('n2-cold-gas');
  d.fuel.phase = 'liquid';
  assert.ok(codes(d).includes('cold_gas_not_gas'));

  const e = copyOf('rp1-lox');
  e.oxidizer.phase = 'gas';
  assert.ok(codes(e).includes('bipropellant_not_liquid'));

  const f = copyOf('rp1-lox');
  f.fuel.phase = 'plasma';
  assert.ok(codes(f).includes('bad_phase'));
});

test('validator: single-component propellants may not carry an oxidizer or an O/F', () => {
  const a = copyOf('n2-cold-gas');
  a.oxidizer = copyOf('rp1-lox').oxidizer;
  assert.ok(codes(a).includes('unexpected_oxidizer'));

  const b = copyOf('hydrazine-placeholder');
  b.mixtureRatio = { ...b.mixtureRatio, value: 2.5, reason: null };
  assert.ok(codes(b).includes('unexpected_mixture_ratio'));
});

test('validator: a placeholder may not claim more than low confidence', () => {
  const r = copyOf('hydrazine-placeholder');
  r.fuel.densityKgM3.confidence = 'high';
  assert.ok(codes(r).includes('placeholder_confidence'));
});

test('validator: a missing component or a malformed quantity is reported, not thrown', () => {
  const a = copyOf('rp1-lox');
  delete a.fuel;
  assert.ok(codes(a).includes('not_a_component'));
  const b = copyOf('rp1-lox');
  b.fuel.densityKgM3 = 810;
  assert.ok(codes(b).includes('not_a_quantity'));
  const c = copyOf('rp1-lox');
  c.notEstablished = 'none';
  assert.ok(codes(c).includes('bad_not_established'));
});

test('resolvePropellantRef follows the registry resolveRef contract', () => {
  assert.equal(resolvePropellantRef('material', 'rp1-lox'), undefined);
  assert.equal(resolvePropellantRef('propellant', 'rp1-lox'), true);
  assert.equal(resolvePropellantRef('propellant', 'nope'), false);
  assert.equal(resolvePropellantRef('propellant', 42), false);
});

test('O/F is an engine-specific reference: overall vs chamber kept apart', () => {
  const merlin = getPropellant('rp1-lox').mixtureRatio;
  assert.equal(merlin.scope, 'engine-specific-reference');
  assert.equal(merlin.basis, 'overall-engine');
  assert.match(merlin.referenceEngine, /Merlin/);
  near(merlin.value, 2.356, 1e-12);
  near(merlin.chamber.value, 2.576, 1e-12);
  near(merlin.gasGenerator.value, 0.423, 1e-12);
  assert.ok(merlin.chamber.value > merlin.value);
  assert.equal(merlin.range, null, 'no range: the overall and chamber values are different quantities');
  assert.equal(getPropellant('rp1-lox-chilled').mixtureRatio.value, merlin.value);

  const raptor = getPropellant('ch4-lox').mixtureRatio;
  assert.match(raptor.referenceEngine, /Raptor/);
  near(raptor.value, 3.6, 1e-12);
  assert.equal(raptor.range, null);
  assert.equal(raptor.chamber.value, null);
  assert.ok(raptor.chamber.reason.length > 0);
});

test('O/F evidence is not overstated', () => {
  for (const id of ['rp1-lox', 'rp1-lox-chilled', 'ch4-lox']) {
    const mr = getPropellant(id).mixtureRatio;
    assert.notEqual(mr.evidence, 'direct', id);
    assert.ok(mr.sourceUrl && mr.sourceNote, id);
  }
  assert.equal(getPropellant('ch4-lox').mixtureRatio.confidence, 'low');
});

test('every range says what it is', () => {
  const meanings = new Set();
  const walk = (node) => {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node.range)) {
      assert.ok(node.rangeMeaning, 'range without rangeMeaning');
      meanings.add(node.rangeMeaning);
    } else if (Object.hasOwn(node, 'evidence')) {
      assert.equal(node.rangeMeaning, null);
    }
    for (const v of Object.values(node)) walk(v);
  };
  for (const p of listPropellants()) walk(p);
  assert.equal(meanings.has('measurement-uncertainty'), false, 'no catalog range is a measurement uncertainty');
  assert.ok(meanings.has('cross-source-spread') && meanings.has('physical-range'));
});

test('chilled LOX: pressure is flagged as not stated and no range is invented', () => {
  const lox = getPropellant('rp1-lox-chilled').oxidizer.densityKgM3;
  assert.equal(lox.value, 1250);
  assert.equal(lox.range, null);
  assert.equal(lox.confidence, 'low');
  assert.equal(lox.evidence, 'approximate');
  assert.match(lox.condition, /pressure not stated/);
  assert.match(lox.sourceNote, /plausibility check/);
  near(getPropellant('rp1-lox-chilled').oxidizer.storageTemperatureK, 66.15, 1e-9);
});

test('validator: range meaning and provenance are enforced', () => {
  const a = copyOf('rp1-lox');
  a.fuel.densityKgM3.rangeMeaning = null;
  assert.ok(codes(a).includes('bad_range_meaning'));
  const b = copyOf('rp1-lox');
  b.fuel.densityKgM3.rangeMeaning = 'vibes';
  assert.ok(codes(b).includes('bad_range_meaning'));
  const c = copyOf('n2-cold-gas');
  c.fuel.densityKgM3.rangeMeaning = 'estimated-spread';
  assert.ok(codes(c).includes('range_meaning_without_range'));
  const d = copyOf('rp1-lox');
  d.fuel.densityKgM3.sourceUrl = null;
  d.fuel.densityKgM3.sourceNote = null;
  assert.ok(codes(d).includes('missing_source'));
  const e = copyOf('rp1-lox');
  e.fuel.densityKgM3.sourceNote = 42;
  assert.ok(codes(e).includes('bad_text'));
});

test('validator: bipropellant O/F must name its engine, basis and scope', () => {
  const a = copyOf('ch4-lox');
  a.mixtureRatio.referenceEngine = '';
  assert.ok(codes(a).includes('missing_reference_engine'));
  const b = copyOf('ch4-lox');
  b.mixtureRatio.basis = 'average';
  assert.ok(codes(b).includes('bad_basis'));
  const c = copyOf('ch4-lox');
  c.mixtureRatio.scope = 'universal';
  const e = checkPropellantRecord(c).find((x) => x.code === 'bad_scope');
  assert.ok(e);
  assert.match(e.message, /not a constant of the propellant pair/);
  const d = copyOf('rp1-lox');
  d.mixtureRatio.chamber.value = -1;
  assert.ok(codes(d).includes('not_positive'));
});

const PRESSURANT = () => ({
  name: 'Helium (pressurant)',
  phase: 'gas',
  molarMassKgMol: { value: 0.004, range: null, rangeMeaning: null, condition: 'He', evidence: 'direct', confidence: 'high', sourceUrl: null, sourceNote: 'standard atomic weight', reason: null },
  densityKgM3: { value: null, range: null, rangeMeaning: null, condition: 'depends on p, T', evidence: 'unverified', confidence: 'low', sourceUrl: null, sourceNote: null, reason: 'gas' },
  storageTemperatureK: 300,
  normalBoilingPointK: { value: null, range: null, rangeMeaning: null, condition: 'not established', evidence: 'unverified', confidence: 'low', sourceUrl: null, sourceNote: null, reason: 'not entered' },
});

test('validator: a well-formed pressurant component is accepted', () => {
  const r = copyOf('rp1-lox');
  r.pressurant = PRESSURANT();
  assert.deepEqual(checkPropellantRecord(r), []);
});

test('validator: the pressurant gets full component validation, not just an object check', () => {
  const a = copyOf('rp1-lox');
  a.pressurant = {};
  const c = codes(a);
  for (const code of ['bad_name', 'bad_phase', 'bad_temperature', 'not_a_quantity']) assert.ok(c.includes(code), code);
  assert.ok(checkPropellantRecord(a).every((e) => e.message.includes('pressurant')));

  const b = copyOf('rp1-lox');
  b.pressurant = PRESSURANT();
  b.pressurant.storageTemperatureK = -3;
  b.pressurant.molarMassKgMol.value = 0;
  assert.ok(codes(b).includes('bad_temperature'));
  assert.ok(codes(b).includes('not_positive'));

  const c2 = copyOf('rp1-lox');
  c2.pressurant = PRESSURANT();
  c2.pressurant.densityKgM3.value = 0.16;
  c2.pressurant.densityKgM3.reason = null;
  assert.ok(codes(c2).includes('gas_fixed_density'));

  const d = copyOf('rp1-lox');
  d.pressurant = 'helium';
  assert.ok(codes(d).includes('not_a_component'));
  const e = copyOf('rp1-lox');
  delete e.pressurant;
  assert.ok(codes(e).includes('missing_pressurant'));
});

test('validator: notEstablished entries are checked one by one', () => {
  const a = copyOf('rp1-lox');
  a.notEstablished = [{ property: 'x', reason: 'ok' }, 'just a string', { property: '', reason: 'r' }, { property: 'p', reason: '  ' }, { property: 'p', reason: 'r', extra: 1 }];
  const errors = checkPropellantRecord(a);
  const bad = errors.filter((e) => e.code === 'bad_not_established_entry');
  assert.equal(bad.length, 3);
  assert.ok(errors.some((e) => e.code === 'unknown_field' && e.path.includes('notEstablished[4].extra')));
  assert.ok(errors.some((e) => e.path.includes('notEstablished[1]')));
  assert.equal(errors.some((e) => e.path.includes('notEstablished[0]')), false);
  const b = copyOf('rp1-lox');
  b.description = '';
  assert.ok(codes(b).includes('bad_description'));
});

test('source has no branching on part or propellant ids', () => {
  const full = readFileSync(path.join(REPO_ROOT, 'src/parts/propellants.js'), 'utf8');
  // `typeof x.id !== 'string'` is a type check, not a branch on a value.
  const source = full.split('\n').filter((line) => !line.includes('typeof')).join('\n');
  assert.equal(/\bid\s*[!=]==?\s*['"`]/.test(source), false);
  assert.equal(/\bswitch\s*\(\s*[\w.]*\bid\b/.test(source), false);
});
