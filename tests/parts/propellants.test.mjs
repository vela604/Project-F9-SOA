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

const IDS = ['rp1-lox', 'rp1-lox-chilled', 'ch4-lox', 'n2-cold-gas', 'hydrazine-placeholder'];

/** Unfrozen deep copy of a catalog record, to break on purpose. */
const copyOf = (id) => structuredClone(getPropellant(id));
const codes = (record) => checkPropellantRecord(record).map((e) => e.code);

test('catalog holds exactly the five required propellants in order', () => {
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

test('loose cross-check against the old 2D repo bulk values (1080 / 1138): within 8 %', () => {
  near(bulkDensity(getPropellant('rp1-lox')), 1080, 0.08 * 1080);
  near(bulkDensity(getPropellant('rp1-lox-chilled')), 1138, 0.08 * 1138);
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

test('source has no branching on part or propellant ids', () => {
  const full = readFileSync(path.join(REPO_ROOT, 'src/parts/propellants.js'), 'utf8');
  // `typeof x.id !== 'string'` is a type check, not a branch on a value.
  const source = full.split('\n').filter((line) => !line.includes('typeof')).join('\n');
  assert.equal(/\bid\s*[!=]==?\s*['"`]/.test(source), false);
  assert.equal(/\bswitch\s*\(\s*[\w.]*\bid\b/.test(source), false);
});
