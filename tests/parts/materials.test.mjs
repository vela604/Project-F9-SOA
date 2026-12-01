import { test, assert } from '../harness.mjs';
import {
  MATERIALS,
  getMaterial,
  hasMaterial,
  listMaterials,
  resolveMaterialRef,
} from '../../src/parts/materials.js';

const IDS = [
  'al-li-2195',
  'carbon-epoxy-im7-8552',
  'titanium-ti-6al-4v',
  'stainless-304l',
  'inconel-718',
  'silica-tile-li-900',
];
const EVIDENCE = ['direct', 'approximate', 'proxy', 'not established'];
const CONFIDENCE = ['low', 'medium', 'high'];

const m = (id) => getMaterial(id);
const nearly = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${a} !~ ${b}`);

function walk(value, visit, path = 'root') {
  visit(value, path);
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) walk(v, visit, `${path}.${k}`);
  }
}

// ------------------------------------------------------------------ catalog and lookups

test('catalog holds exactly the six stable IDs, each record id matching its key', () => {
  assert.deepEqual(Object.keys(MATERIALS), IDS);
  for (const id of IDS) assert.equal(MATERIALS[id].id, id);
  assert.equal(listMaterials().length, 6);
});

test('getMaterial and hasMaterial resolve known IDs and reject everything else', () => {
  for (const id of IDS) {
    assert.equal(getMaterial(id), MATERIALS[id]);
    assert.equal(hasMaterial(id), true);
  }
  for (const bad of ['', 'unobtainium', 'AL-LI-2195', '__proto__', 'toString', 'constructor', undefined, null, 7, {}]) {
    assert.equal(getMaterial(bad), undefined);
    assert.equal(hasMaterial(bad), false);
  }
});

test('listMaterials returns the frozen records in catalog order', () => {
  const list = listMaterials();
  assert.equal(Object.isFrozen(list), true);
  assert.deepEqual(list.map((r) => r.id), IDS);
  list.forEach((r, i) => assert.equal(r, MATERIALS[IDS[i]]));
});

test('resolveMaterialRef follows the registry resolveRef contract', () => {
  assert.equal(resolveMaterialRef('material', 'inconel-718'), true);
  assert.equal(resolveMaterialRef('material', 'nope'), false);
  assert.equal(resolveMaterialRef('material', undefined), false);
  assert.equal(resolveMaterialRef('propellant', 'inconel-718'), undefined);
  assert.equal(resolveMaterialRef('Material', 'inconel-718'), undefined);
  assert.equal(resolveMaterialRef(undefined, 'inconel-718'), undefined);
});

// ------------------------------------------------------------------ immutability and determinism

test('MATERIALS, list, records and nested data are deeply frozen', () => {
  assert.equal(Object.isFrozen(MATERIALS), true);
  walk(MATERIALS, (value, path) => {
    if (value !== null && typeof value === 'object') assert.equal(Object.isFrozen(value), true, `${path} not frozen`);
  });
});

test('mutation attempts throw and leave the data unchanged', () => {
  assert.throws(() => { MATERIALS['al-li-2195'] = {}; }, TypeError);
  assert.throws(() => { MATERIALS.extra = {}; }, TypeError);
  assert.throws(() => { m('inconel-718').densityKgM3.value = 1; }, TypeError);
  assert.throws(() => { m('al-li-2195').specificHeat.samples.push({}); }, TypeError);
  assert.throws(() => { listMaterials().push({}); }, TypeError);
  assert.equal(m('inconel-718').densityKgM3.value, 8220);
});

test('catalog data is plain finite JSON-like data (no undefined, NaN, functions)', () => {
  walk(MATERIALS, (value, path) => {
    assert.notEqual(value, undefined, `${path} is undefined`);
    assert.notEqual(typeof value, 'function', `${path} is a function`);
    if (typeof value === 'number') assert.ok(Number.isFinite(value), `${path} not finite`);
  });
  assert.deepEqual(JSON.parse(JSON.stringify(MATERIALS)), MATERIALS);
});

// ------------------------------------------------------------------ provenance on every value

test('every scalar property carries its own source, note, condition, evidence and confidence', () => {
  for (const id of IDS) {
    const r = m(id);
    for (const key of ['densityKgM3', 'yieldStrengthPa']) {
      const p = r[key];
      assert.match(p.sourceUrl, /^https:\/\//, `${id}.${key}.sourceUrl`);
      assert.ok(p.sourceNote.length > 10, `${id}.${key}.sourceNote`);
      assert.equal(typeof p.condition, 'string');
      assert.ok(EVIDENCE.includes(p.evidence), `${id}.${key}.evidence`);
      assert.ok(CONFIDENCE.includes(p.confidence), `${id}.${key}.confidence`);
      if (p.value === null) assert.ok(typeof p.reason === 'string' && p.reason.length > 0, `${id}.${key} null needs reason`);
    }
  }
});

test('specific heat, emissivity, thermal-limit and directional entries carry provenance', () => {
  for (const id of IDS) {
    const r = m(id);
    const sh = r.specificHeat;
    assert.match(sh.sourceUrl, /^https:\/\//);
    assert.ok(sh.sourceNote.length > 10);
    assert.ok(EVIDENCE.includes(sh.evidence));
    for (const group of [r.emissivityObservations, r.thermalLimits, r.directionalStrengthsPa]) {
      for (const e of group) {
        assert.match(e.sourceUrl, /^https:\/\//, `${id} entry sourceUrl`);
        assert.ok(e.sourceNote.length > 10);
        assert.ok(EVIDENCE.includes(e.evidence));
        assert.ok(CONFIDENCE.includes(e.confidence));
      }
    }
  }
});

test('property sources are not blanket-shared: a record cites several distinct URLs', () => {
  for (const id of ['al-li-2195', 'carbon-epoxy-im7-8552', 'titanium-ti-6al-4v', 'inconel-718', 'silica-tile-li-900']) {
    const r = m(id);
    const urls = new Set([
      r.densityKgM3.sourceUrl, r.specificHeat.sourceUrl,
      ...r.emissivityObservations.map((e) => e.sourceUrl),
      ...r.thermalLimits.map((e) => e.sourceUrl),
    ]);
    assert.ok(urls.size >= 3, `${id} cites only ${urls.size} URL(s)`);
  }
});

// ------------------------------------------------------------------ SI values and units

test('density values are SI kg/m^3 at source precision', () => {
  const rho = (id) => m(id).densityKgM3;
  assert.equal(rho('al-li-2195').value, 2713);
  assert.deepEqual(rho('al-li-2195').range, [2710, 2720]);
  assert.match(rho('al-li-2195').sourceNote, /2,712\.63 kg\/m\^3/);
  assert.deepEqual(rho('al-li-2195').corroboratingSourceUrls, [
    'https://ecss.nl/wp-content/uploads/handbooks/ecss-e-hb/ECSS-E-HB-32-20_Part5A.pdf',
    'https://www.mdpi.com/2073-4352/16/8/502',
  ]);
  assert.equal(rho('carbon-epoxy-im7-8552').value, 1570);
  assert.equal(rho('titanium-ti-6al-4v').value, 4429);
  assert.deepEqual(rho('titanium-ti-6al-4v').range, [4428, 4430]);
  assert.match(rho('titanium-ti-6al-4v').sourceNote, /NIST.*4,428.*NASA.*4,430/s);
  assert.deepEqual(rho('titanium-ti-6al-4v').corroboratingSourceUrls, [
    'https://ntrs.nasa.gov/api/citations/20240004217/downloads/SNP-HDBK-0008_SNP-Material-Handbook.pdf',
  ]);
  assert.equal(rho('stainless-304l').value, 7900);
  assert.equal(rho('inconel-718').value, 8220);
  assert.equal(rho('silica-tile-li-900').value, 144);
  assert.equal(rho('silica-tile-li-900').uncertainty, 7.21);
});

test('property keys name their SI units', () => {
  for (const id of IDS) {
    const r = m(id);
    assert.ok('densityKgM3' in r && 'yieldStrengthPa' in r && 'directionalStrengthsPa' in r);
    for (const s of r.specificHeat.samples) assert.ok('valueJPerKgK' in s && 'temperatureK' in s);
    for (const l of r.thermalLimits) assert.ok(Number.isFinite(l.temperatureK) && l.temperatureK > 200);
  }
});

// ------------------------------------------------------------------ yield strength rules

test('metals carry condition-specific yield values with form/orientation/temper context', () => {
  const al = m('al-li-2195').yieldStrengthPa;
  assert.equal(al.value, 455e6);
  assert.equal(al.orientation, '45 deg to longitudinal axis');
  nearly(al.temperatureK, 294.26, 1e-4);
  assert.equal(al.designAllowable, false);

  const ti = m('titanium-ti-6al-4v').yieldStrengthPa;
  assert.equal(ti.value, 825e6);
  assert.equal(ti.confidence, 'low');
  assert.match(ti.sourceNote, /additive/i);

  const ss = m('stainless-304l').yieldStrengthPa;
  assert.equal(ss.value, 170e6);
  assert.equal(ss.productForm, 'plate/sheet');
  assert.match(ss.specificationStatus, /minimum/);

  const inc = m('inconel-718').yieldStrengthPa;
  assert.equal(inc.value, null);
  assert.deepEqual(inc.range, [1034e6, 1276e6]);
  assert.equal(inc.productForm, 'bar');
  assert.equal(inc.temper, 'age-hardened');
  assert.ok(inc.reason.length > 0);
});

test('IM7/8552 and LI-900 have null yield with a reason and directional strengths instead', () => {
  for (const id of ['carbon-epoxy-im7-8552', 'silica-tile-li-900']) {
    const y = m(id).yieldStrengthPa;
    assert.equal(y.value, null);
    assert.equal(y.range, null);
    assert.ok(y.reason.length > 20);
    assert.ok(m(id).directionalStrengthsPa.length >= 3);
  }
  const im7 = m('carbon-epoxy-im7-8552').directionalStrengthsPa;
  const find = (mode, dir) => im7.find((s) => s.mode === mode && s.direction.startsWith(dir));
  assert.equal(find('tensile', '0 deg').valuePa, 2724e6);
  assert.equal(find('tensile', '0 deg').temperatureK, 298.15);
  assert.match(find('tensile', '0 deg').condition, /25 C, dry/);
  assert.equal(find('tensile', '90 deg').valuePa, 64e6);
  assert.equal(find('tensile', '90 deg').temperatureK, 298.15);
  assert.match(find('tensile', '90 deg').condition, /25 C, dry/);
  assert.equal(find('compressive', '0 deg').valuePa, 1483e6);
  assert.equal(find('compressive', '0 deg').temperatureK, 364.15);
  assert.match(find('compressive', '0 deg').condition, /91 C, dry/);
  assert.equal(m('carbon-epoxy-im7-8552').nominalFibreVolume.valuePercent, 57.70);
  assert.match(m('carbon-epoxy-im7-8552').nominalFibreVolume.sourceUrl, /hexcel\.com/);
  assert.equal(m('carbon-epoxy-im7-8552').nominalFibreVolume.evidence, 'direct');

  const li = m('silica-tile-li-900').directionalStrengthsPa;
  const get = (mode, dir) => li.find((s) => s.mode === mode && s.direction === dir);
  assert.deepEqual([get('compressive', 'through-thickness').valuePa, get('compressive', 'through-thickness').uncertaintyPa], [193e3, 9.65e3]);
  assert.deepEqual([get('tensile', 'through-thickness').valuePa, get('tensile', 'through-thickness').uncertaintyPa], [165e3, 34e3]);
  assert.deepEqual([get('tensile', 'in-plane').valuePa, get('tensile', 'in-plane').uncertaintyPa], [469e3, 69e3]);
});

test('no strength is labelled a design allowable; every record says so explicitly', () => {
  for (const id of IDS) {
    const r = m(id);
    assert.equal(r.yieldStrengthPa.designAllowable, false);
    for (const s of r.directionalStrengthsPa) assert.equal(s.designAllowable, false);
    assert.ok(r.notEstablished.some((n) => n.property === 'design allowables'));
  }
});

// ------------------------------------------------------------------ specific heat

test('specific-heat curves preserve the brief samples', () => {
  const al = m('al-li-2195').specificHeat;
  assert.equal(al.kind, 'curve');
  assert.equal(al.sourceAmbiguity, null);
  assert.deepEqual(al.samples.map((s) => s.valueJPerKgK), [740, 780, 820, 860, 970, 970, 1140, 1200]);
  assert.deepEqual(al.samples.map((s) => s.temperatureK),
    [298.15, 323.15, 373.15, 473.15, 573.15, 673.15, 773.15, 873.15]);

  const im7 = m('carbon-epoxy-im7-8552').specificHeat;
  assert.equal(im7.kind, 'curve');
  assert.deepEqual(im7.samples.map((s) => s.valueJPerKgK), [869, 912, 946, 981, 1014, 1047, 1077, 1108, 1138]);
  assert.equal(im7.samples[0].temperatureK, 293.15);
  assert.equal(im7.samples[8].temperatureK, 373.15);

  const li = m('silica-tile-li-900').specificHeat;
  assert.equal(li.samples.length, 9);
  assert.deepEqual(li.samples.map((s) => s.valueJPerKgK), [879, 1060, 1150, 1210, 1240, 1260, 1260, 1270, 1270]);
  assert.deepEqual(li.samples.map((s) => s.uncertaintyJPerKgK), [158, 190, 207, 217, 223, 226, 228, 228, 228]);
  assert.equal(li.samples[0].temperatureK, 394.261);
  assert.equal(li.samples[8].temperatureK, 1533.15);
});

test('curve temperatures are strictly increasing', () => {
  for (const id of IDS) {
    const sh = m(id).specificHeat;
    if (sh.kind !== 'curve') continue;
    const t = sh.samples.map((s) => s.temperatureK);
    for (let i = 1; i < t.length; i += 1) assert.ok(t[i] > t[i - 1], `${id} sample ${i}`);
  }
});

test('single-point specific heats stay single points with their reference temperature', () => {
  const ti = m('titanium-ti-6al-4v').specificHeat;
  assert.equal(ti.kind, 'single-point');
  assert.equal(ti.samples.length, 1);
  assert.equal(ti.samples[0].valueJPerKgK, 538);
  assert.equal(ti.samples[0].temperatureK, null);
  assert.match(ti.samples[0].temperatureNote, /room temperature/);

  const ss = m('stainless-304l').specificHeat;
  assert.equal(ss.kind, 'single-point');
  assert.equal(ss.samples.length, 1);
  assert.equal(ss.samples[0].valueJPerKgK, 500);
  assert.deepEqual(ss.samples[0].temperatureRangeK, [273.15, 373.15]);

  const inc = m('inconel-718').specificHeat;
  assert.equal(inc.kind, 'single-point');
  assert.equal(inc.samples.length, 1);
  assert.equal(inc.samples[0].valueJPerKgK, 435);
  assert.equal(inc.samples[0].temperatureK, 294.15);
});

// ------------------------------------------------------------------ emissivity

test('emissivity is a list of observations; no universal scalar is exposed', () => {
  for (const id of IDS) {
    const r = m(id);
    assert.equal('emissivity' in r, false);
    assert.ok(Array.isArray(r.emissivityObservations) && r.emissivityObservations.length >= 1);
    for (const e of r.emissivityObservations) {
      assert.ok(typeof e.surfaceCondition === 'string' && e.surfaceCondition.length > 0);
      assert.ok(e.temperatureK !== null || e.temperatureRangeK !== null, `${id} needs a reference temperature`);
      assert.ok(e.value !== null || e.range !== null);
      for (const v of [e.value, ...(e.range ?? [])]) if (v !== null) assert.ok(v > 0 && v < 1);
    }
  }
});

test('analog emissivity values are marked proxy and low confidence', () => {
  const proxyIds = ['al-li-2195', 'carbon-epoxy-im7-8552', 'titanium-ti-6al-4v', 'stainless-304l'];
  for (const id of proxyIds) {
    for (const e of m(id).emissivityObservations) {
      assert.equal(e.evidence, 'proxy', id);
      assert.equal(e.confidence, 'low', id);
      assert.ok(e.analogOf, id);
      assert.match(e.sourceNote, /proxy/i);
    }
  }
  const al = m('al-li-2195').emissivityObservations;
  assert.equal(al.length, 6);
  const pick = (cond, t) => al.find((e) => e.surfaceCondition === cond && e.temperatureK === t).value;
  assert.deepEqual([pick('polished', 294), pick('oxidized', 294), pick('nominal', 294)], [0.031, 0.106, 0.068]);
  assert.deepEqual([pick('polished', 422), pick('oxidized', 422), pick('nominal', 422)], [0.034, 0.110, 0.072]);
});

test('other emissivity proxies and direct readings match the brief', () => {
  const byCond = (id, cond) => m(id).emissivityObservations.find((e) => e.surfaceCondition === cond).value;
  assert.deepEqual(['polished', 'oxidized', 'nominal'].map((c) => byCond('titanium-ti-6al-4v', c)), [0.16, 0.66, 0.41]);
  assert.deepEqual(['polished', 'oxidized', 'nominal'].map((c) => byCond('stainless-304l', c)), [0.16, 0.60, 0.38]);
  assert.deepEqual(m('carbon-epoxy-im7-8552').emissivityObservations.map((e) => [e.temperatureK, e.value]), [[294, 0.85], [422, 0.87]]);

  const inc = m('inconel-718').emissivityObservations;
  const direct = inc.filter((e) => e.evidence !== 'proxy');
  const proxy = inc.filter((e) => e.evidence === 'proxy');
  assert.equal(direct.length, 1);
  assert.deepEqual(direct[0].range, [0.24, 0.33]);
  assert.deepEqual(direct[0].temperatureRangeK, [473.15, 1273.15]);
  assert.equal(direct[0].sourceAmbiguity, null);
  assert.equal(direct[0].surfaceCondition, 'unoxidized, as-received');
  assert.match(direct[0].sourceNote, /200-1000 C/);
  assert.deepEqual(proxy.map((e) => [e.surfaceCondition, e.value, e.temperatureK]), [['polished', 0.25, 294], ['oxidized', 0.63, 294]]);

  const li = m('silica-tile-li-900').emissivityObservations;
  assert.equal(li.length, 1);
  assert.deepEqual([li[0].value, li[0].uncertainty, li[0].temperatureK, li[0].evidence], [0.88, 0.044, 300, 'direct']);
});

// ------------------------------------------------------------------ thermal limits

test('metals use solidus/liquidus in kelvin; solidus is below liquidus', () => {
  const expected = {
    'al-li-2195': [920, 960],
    'titanium-ti-6al-4v': [1878.15, 1928.15],
    'stainless-304l': [1672.15, 1694.15],
    'inconel-718': [1533.15, 1609.15],
  };
  for (const [id, [solidus, liquidus]] of Object.entries(expected)) {
    const limits = m(id).thermalLimits;
    const s = limits.find((l) => l.type === 'solidus');
    const l = limits.find((x) => x.type === 'liquidus');
    nearly(s.temperatureK, solidus);
    nearly(l.temperatureK, liquidus);
    assert.ok(s.temperatureK < l.temperatureK);
    assert.equal(s.concept, 'melting');
    assert.equal(l.concept, 'melting');
  }
});

test('IM7/8552 distinguishes Tg from the stated operating temperature and has no melting point', () => {
  const limits = m('carbon-epoxy-im7-8552').thermalLimits;
  const by = (type) => limits.find((l) => l.type === type);
  nearly(by('stated-operating-temperature').temperatureK, 394.15);
  nearly(by('glass-transition-dry').temperatureK, 473.15);
  nearly(by('glass-transition-wet').temperatureK, 427.15);
  assert.equal(by('stated-operating-temperature').concept, 'service-limit');
  assert.equal(by('glass-transition-dry').concept, 'glass-transition');
  assert.equal(limits.some((l) => l.concept === 'melting'), false);
  assert.ok(m('carbon-epoxy-im7-8552').notEstablished.some((n) => n.property === 'melting point'));
});

test('LI-900 has multiple-use and single-use limits with uncertainty and no melting point', () => {
  const limits = m('silica-tile-li-900').thermalLimits;
  const multi = limits.find((l) => l.type === 'multiple-use-limit');
  const single = limits.find((l) => l.type === 'single-use-limit');
  assert.deepEqual([multi.temperatureK, multi.uncertaintyK], [1589, 79]);
  assert.deepEqual([single.temperatureK, single.uncertaintyK], [1756, 88]);
  assert.ok(multi.temperatureK < single.temperatureK);
  for (const l of limits) {
    assert.equal(l.concept, 'service-limit');
    assert.match(l.meaning, /not a melting point/);
  }
  assert.equal(limits.some((l) => l.type === 'solidus' || l.type === 'liquidus'), false);
});

// ------------------------------------------------------------------ honesty and scope

test('non-grade-specific evidence is never presented as direct', () => {
  for (const id of IDS) {
    for (const e of m(id).emissivityObservations) {
      if (e.analogOf !== null) assert.equal(e.evidence, 'proxy');
    }
  }
  assert.ok(m('al-li-2195').notEstablished.some((n) => /emissivity/.test(n.property)));
  assert.ok(m('carbon-epoxy-im7-8552').notEstablished.some((n) => /emissivity/.test(n.property)));
  assert.ok(m('titanium-ti-6al-4v').notEstablished.some((n) => /emissivity/.test(n.property)));
  assert.ok(m('stainless-304l').notEstablished.some((n) => /emissivity/.test(n.property)));
});

test('scope notes keep LI-900 and Inconel 718 from being generalised', () => {
  assert.match(m('silica-tile-li-900').scopeNote, /Shuttle/);
  assert.match(m('silica-tile-li-900').scopeNote, /not a Starship/);
  assert.match(m('inconel-718').scopeNote, /not a universal Inconel/);
});

test('all records share one key shape', () => {
  const keys = Object.keys(m(IDS[0])).sort();
  for (const id of IDS) assert.deepEqual(Object.keys(m(id)).sort(), keys, id);
});
