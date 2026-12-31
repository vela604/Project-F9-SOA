/**
 * Propellant catalog (S05-D).
 *
 * A propellant is DATA: a fuel component, an optional oxidizer component, and the design
 * oxidizer-to-fuel mass ratio (O/F). Nothing here branches on a propellant id; code that
 * consumes a propellant asks the record what it has (an oxidizer? a gas or a liquid?).
 *
 * Record shape (all SI, deeply frozen):
 *   id, name, category: 'propellant', kind, status
 *   fuel, oxidizer | null     component: { name, phase, molarMassKgMol, densityKgM3,
 *                                          storageTemperatureK, normalBoilingPointK,
 *                                          heatCapacityRatio? }
 *   mixtureRatio              bipropellant: { value: O/F by mass, basis, referenceEngine, scope,
 *                             chamber?, gasGenerator? }; otherwise value null + reason
 *   pressurant                null, or a full component (same checks as fuel/oxidizer)
 *   notEstablished            [{ property, reason }]
 *
 * Every number is a `quantity`: value, optional range, the condition it holds at, an
 * evidence level ('direct' | 'approximate' | 'unverified' | 'placeholder'), a confidence,
 * and where it came from. A null value always carries a reason. A range always says what
 * it is (`rangeMeaning`): a spread between sources, an estimate, a physical range, a design
 * spread or a measurement uncertainty are different things and are never mixed. A 'direct'
 * or 'approximate' value must name a source (URL or note).
 *
 * Honest limits: densities of LOX, LCH4 and the cryogen boiling points follow published
 * reference tables. RP-1 density is a typical value (the grade varies lot to lot). Chilled
 * densities come from a secondary source. The hydrazine entry is a placeholder.
 *
 * O/F is NOT a constant of a propellant pair. It is a property of one engine design point,
 * so `mixtureRatio` is an engine-specific reference default (named by `referenceEngine`,
 * `basis` 'overall-engine' = total oxidizer flow / total fuel flow including any gas
 * generator or preburner). The chamber O/F is a different number and is kept separately in
 * `mixtureRatio.chamber` when known. Engine definitions (S07) own the real design point.
 */

import { R_GAS } from '../config/constants.js';
import { celsiusToKelvin } from '../config/units.js';

const NE = 'not established';

const URL_CRYO_TABLE = 'https://digital.library.unt.edu/ark:/67531/metadc884568/m2/1/high_res_d/918566.pdf';
const URL_FNAL_CRYO = 'https://uspas.fnal.gov/materials/21onlineSBU/Cryo/2021%20USPAS%20Lecture%2016.pdf';
const URL_LOX_WIKI = 'https://en.wikipedia.org/wiki/Liquid_oxygen';
const URL_RP1_WIKI = 'https://en.wikipedia.org/wiki/RP-1';
const URL_KEROSENE_TABLE = 'https://www.mao.kiev.ua/biblio/jscans/knit/2018-24/knit-2018-24-2-02-mykhalchyshyn.pdf';
const URL_MERLIN_EIA = 'https://bahamasfalcon9.com/wp-content/uploads/2025/09/2024.022-X06-6.1EN-SpaceX-EIA-Revision-2-August-29-2025-compressed.pdf';
const URL_RAPTOR_EA = 'https://netspublic.grc.nasa.gov/main/20190807_Final_DRAFT_EA_SpaceX_Starship.pdf';
const URL_NISTIR_6646 = 'https://nvlpubs.nist.gov/nistpubs/Legacy/IR/nistir6646.pdf';

const KINDS = Object.freeze(['bipropellant', 'monopropellant', 'cold-gas']);
const STATUSES = Object.freeze(['reference', 'placeholder']);
const PHASES = Object.freeze(['liquid', 'gas']);
const EVIDENCE = Object.freeze(['direct', 'approximate', 'unverified', 'placeholder']);
const CONFIDENCE = Object.freeze(['low', 'medium', 'high']);
const RANGE_MEANINGS = Object.freeze([
  'cross-source-spread', //     different published values for the same thing
  'estimated-spread', //        author's estimate of a plausible band, not a measurement
  'physical-range', //          the property itself spans a range (e.g. a boiling range)
  'design-point-spread', //     spread across engine design points
  'measurement-uncertainty', // stated uncertainty of a measurement
]);
const BASES = Object.freeze(['overall-engine', 'chamber']);
const SCOPE = 'engine-specific-reference';
const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/** A number with provenance. `value: null` requires `reason`. */
const quantity = (fields) => ({
  value: null,
  range: null,
  rangeMeaning: null,
  condition: NE,
  evidence: 'unverified',
  confidence: 'low',
  sourceUrl: null,
  sourceNote: null,
  reason: null,
  ...fields,
});

const notEstablished = (property, reason) => ({ property, reason });

/* ------------------------------------------------------------------ components */

const LOX_MOLAR_MASS = quantity({
  value: 0.031998,
  condition: 'O2, from standard atomic weight of oxygen (15.999)',
  evidence: 'direct',
  confidence: 'high',
  sourceNote: 'Standard atomic weight, 2 atoms per molecule.',
});

const LOX_NBP = quantity({
  value: 90.19,
  condition: '1 bar',
  evidence: 'direct',
  confidence: 'high',
  sourceUrl: URL_CRYO_TABLE,
  sourceNote: 'Cryogenic fluid table: boiling temperature of O2 at 1 bar, 90.19 K.',
});

const liquidOxygen = (densityQuantity, storageTemperatureK) => ({
  name: 'Liquid oxygen (LOX)',
  phase: 'liquid',
  molarMassKgMol: LOX_MOLAR_MASS,
  densityKgM3: densityQuantity,
  storageTemperatureK,
  normalBoilingPointK: LOX_NBP,
});

const LOX_AT_NBP = liquidOxygen(
  quantity({
    value: 1141,
    range: [1141, 1142.2],
    rangeMeaning: 'cross-source-spread',
    condition: 'saturated liquid at the normal boiling point, 90.19 K, 1 bar',
    evidence: 'direct',
    confidence: 'high',
    sourceUrl: URL_CRYO_TABLE,
    sourceNote: 'Cryogenic fluid table: 1141 kg/m^3. A second lecture table (FNAL USPAS) lists 1142.2; the range is that spread.',
  }),
  90.19,
);

const LOX_CHILLED = liquidOxygen(
  quantity({
    value: 1250,
    condition: 'sub-cooled liquid at about -207 C (66.15 K); pressure not stated by the source',
    evidence: 'approximate',
    confidence: 'low',
    sourceUrl: URL_LOX_WIKI,
    sourceNote: 'Secondary source: about 1250 kg/m^3 at -207 C, quoted as ~10 % denser than at the boiling point. The source gives no pressure. The saturation pressure of O2 at this temperature is well below ambient, so the liquid is sub-cooled and its density is set by temperature; any pressure effect is small but was not quantified. A straight line between the two tabulated end points (1306 kg/m^3 at the 54.36 K triple point, 1141 at the 90.19 K boiling point) gives about 1252, consistent with 1250; that is a plausibility check only (the true curve is not linear and was not tabulated here), not a derivation. No range is given because none is supported.',
  }),
  celsiusToKelvin(-207),
);

/* O/F reference defaults: engine-specific, never a property of the propellant pair itself. */

const MERLIN_MIXTURE_RATIO = {
  ...quantity({
    value: 2.356,
    condition: 'overall engine O/F by mass (total flows, including the gas generator)',
    evidence: 'approximate',
    confidence: 'medium',
    sourceUrl: URL_MERLIN_EIA,
    sourceNote: 'Reported (reviewer-supplied citation): Merlin overall engine O/F 2.356, chamber 2.576, gas-generator 0.423, from an engine report cited in the SpaceX Bahamas EIA Rev. 2. This session could not open the cited appendix (the EIA table of contents lists a different Appendix C), so the exact table was not re-read. Independent secondary sources agree on the level: about 2.35 overall and 2.58 chamber (AIAA launch-vehicle guide), 2.36 (comparison table).',
  }),
  basis: 'overall-engine',
  referenceEngine: 'SpaceX Merlin 1D (Falcon 9 / Falcon Heavy)',
  scope: SCOPE,
  chamber: quantity({
    value: 2.576,
    condition: 'main thrust chamber only; excludes the fuel-rich gas generator',
    evidence: 'approximate',
    confidence: 'medium',
    sourceUrl: URL_MERLIN_EIA,
    sourceNote: 'Same report as the overall value. Higher than the overall O/F because the gas generator burns fuel-rich; do not use it as the tank-draw ratio.',
  }),
  gasGenerator: quantity({
    value: 0.423,
    condition: 'gas generator only (fuel-rich)',
    evidence: 'approximate',
    confidence: 'low',
    sourceUrl: URL_MERLIN_EIA,
    sourceNote: 'Same report; single source, no corroboration found.',
  }),
};

const RAPTOR_MIXTURE_RATIO = {
  ...quantity({
    value: 3.6,
    condition: 'nominal engine O/F by mass, Raptor booster configuration',
    evidence: 'approximate',
    confidence: 'low',
    sourceUrl: URL_RAPTOR_EA,
    sourceNote: 'Reported (reviewer-supplied citation): nominal Raptor booster engine O/F 3.60, from an engine report cited in the NASA Starship environmental assessment. This session did not open the cited document; the value also matches the prior recollection. Overall vs chamber O/F is not distinguished in what was seen.',
  }),
  basis: 'overall-engine',
  referenceEngine: 'SpaceX Raptor (booster)',
  scope: SCOPE,
  chamber: quantity({
    reason: 'Not established: no separate chamber O/F was found. For a full-flow staged-combustion engine the overall and chamber values should not be assumed identical.',
  }),
  gasGenerator: quantity({
    reason: 'Not applicable: Raptor is not a gas-generator engine.',
  }),
};

/* ------------------------------------------------------------------ records */

const RECORDS = [
  {
    id: 'rp1-lox',
    name: 'RP-1 / LOX',
    category: 'propellant',
    kind: 'bipropellant',
    status: 'reference',
    description: 'Kerosene (RP-1) with liquid oxygen at normal cryogenic storage conditions.',
    fuel: {
      name: 'RP-1',
      phase: 'liquid',
      molarMassKgMol: quantity({ reason: 'RP-1 is a mixture of >100 hydrocarbons; there is no single molar mass.' }),
      densityKgM3: quantity({
        value: 810,
        range: [800, 820],
        rangeMeaning: 'estimated-spread',
        condition: 'about 15 C, 1 atm; typical value, varies by lot',
        evidence: 'approximate',
        confidence: 'medium',
        sourceUrl: URL_KEROSENE_TABLE,
        sourceNote: 'A kerosene property table lists 809 kg/m^3 at 15 C; a general RP-1 reference gives about 0.81 g/cm^3. The specification density limits (MIL-DTL-25576) were not retrieved or re-checked here.',
      }),
      storageTemperatureK: celsiusToKelvin(15),
      normalBoilingPointK: quantity({
        range: [450, 547],
        rangeMeaning: 'physical-range',
        condition: 'distillation range',
        evidence: 'approximate',
        confidence: 'low',
        sourceUrl: URL_KEROSENE_TABLE,
        reason: 'RP-1 boils over a range, not at one temperature.',
      }),
    },
    oxidizer: LOX_AT_NBP,
    mixtureRatio: MERLIN_MIXTURE_RATIO,
    pressurant: null,
    notEstablished: [
      notEstablished('vapour pressure curves', 'Not catalogued; needed only if ullage/boil-off modelling is added.'),
      notEstablished('RP-1 composition', `See ${URL_NISTIR_6646} if a surrogate model is ever needed.`),
    ],
  },
  {
    id: 'rp1-lox-chilled',
    family: 'rp1-lox', // same chemistry and engines, densified load
    name: 'RP-1 / LOX (chilled)',
    category: 'propellant',
    kind: 'bipropellant',
    status: 'reference',
    description: 'Sub-cooled RP-1 (about -7 C) with sub-cooled LOX (about -207 C): denser than the standard pair, so more mass fits the same tank volume.',
    fuel: {
      name: 'RP-1 (chilled)',
      phase: 'liquid',
      molarMassKgMol: quantity({ reason: 'RP-1 is a mixture of >100 hydrocarbons; there is no single molar mass.' }),
      densityKgM3: quantity({
        value: 835,
        range: [830, 842],
        rangeMeaning: 'estimated-spread',
        condition: 'about -7 C, 1 atm',
        evidence: 'approximate',
        confidence: 'low',
        sourceUrl: URL_RP1_WIKI,
        sourceNote: 'Secondary source reports a 2.5-4 % density increase from sub-cooling RP-1 to -7 C. Applied to 810 kg/m^3 this gives 830-842; 835 is the middle. Not a measurement.',
      }),
      storageTemperatureK: celsiusToKelvin(-7),
      normalBoilingPointK: quantity({
        range: [450, 547],
        rangeMeaning: 'physical-range',
        condition: 'distillation range',
        evidence: 'approximate',
        confidence: 'low',
        sourceUrl: URL_KEROSENE_TABLE,
        reason: 'RP-1 boils over a range, not at one temperature.',
      }),
    },
    oxidizer: LOX_CHILLED,
    mixtureRatio: MERLIN_MIXTURE_RATIO,
    pressurant: null,
    notEstablished: [
      notEstablished('vapour pressure curves', 'Not catalogued.'),
      notEstablished('warm-up / heat-soak rate', 'Chilled propellant warms on the pad; no thermal model here.'),
    ],
  },
  {
    id: 'ch4-lox',
    name: 'CH4 / LOX',
    category: 'propellant',
    kind: 'bipropellant',
    status: 'reference',
    description: 'Liquid methane with liquid oxygen (methalox).',
    fuel: {
      name: 'Liquid methane (LCH4)',
      phase: 'liquid',
      molarMassKgMol: quantity({
        value: 0.016043,
        condition: 'CH4, from standard atomic weights (C 12.011, H 1.008)',
        evidence: 'direct',
        confidence: 'high',
        sourceNote: 'Standard atomic weights.',
      }),
      densityKgM3: quantity({
        value: 422.4,
        range: [422.4, 422.6],
        rangeMeaning: 'cross-source-spread',
        condition: 'saturated liquid at the normal boiling point, 111.67 K, 1 bar',
        evidence: 'direct',
        confidence: 'high',
        sourceUrl: URL_CRYO_TABLE,
        sourceNote: 'Cryogenic fluid table: 422.4 kg/m^3. Another table lists 422.6 at -162 C; the range is that spread.',
      }),
      storageTemperatureK: 111.67,
      normalBoilingPointK: quantity({
        value: 111.67,
        range: [111.51, 111.67],
        rangeMeaning: 'cross-source-spread',
        condition: '1 bar',
        evidence: 'direct',
        confidence: 'high',
        sourceUrl: URL_CRYO_TABLE,
        sourceNote: 'Cryogenic fluid table: 111.67 K; an engineering reference lists 111.51 K.',
      }),
    },
    oxidizer: LOX_AT_NBP,
    mixtureRatio: RAPTOR_MIXTURE_RATIO,
    pressurant: null,
    notEstablished: [
      notEstablished('sub-cooled methane density', 'Only the saturated value is catalogued.'),
      notEstablished('vapour pressure curves', 'Not catalogued.'),
    ],
  },
  {
    id: 'n2-cold-gas',
    name: 'Nitrogen cold gas',
    category: 'propellant',
    kind: 'cold-gas',
    status: 'reference',
    description: 'Compressed nitrogen expelled through a nozzle (RCS). Single component: no oxidizer, no O/F.',
    fuel: {
      name: 'Nitrogen (N2) gas',
      phase: 'gas',
      molarMassKgMol: quantity({
        value: 0.028014,
        condition: 'N2, from standard atomic weight of nitrogen (14.007)',
        evidence: 'direct',
        confidence: 'high',
        sourceNote: 'Standard atomic weight, 2 atoms per molecule.',
      }),
      densityKgM3: quantity({
        reason: 'A gas has no single density: it depends on pressure and temperature. Use gasDensityKgM3(component, pressurePa, temperatureK).',
      }),
      storageTemperatureK: celsiusToKelvin(25),
      normalBoilingPointK: quantity({
        value: 77.35,
        condition: '1 bar',
        evidence: 'direct',
        confidence: 'high',
        sourceUrl: URL_CRYO_TABLE,
        sourceNote: 'Cryogenic fluid table: boiling temperature of N2 at 1 bar, 77.35 K.',
      }),
      heatCapacityRatio: quantity({
        value: 1.4,
        condition: 'ideal diatomic gas near 300 K',
        evidence: 'approximate',
        confidence: 'medium',
        sourceNote: 'Ideal-gas value for a diatomic molecule; real-gas deviation at high tank pressure not modelled.',
      }),
    },
    oxidizer: null,
    mixtureRatio: quantity({ reason: 'Single-component propellant: there is no oxidizer, so no O/F.' }),
    pressurant: null,
    notEstablished: [
      notEstablished('real-gas compressibility', 'gasDensityKgM3 is ideal-gas; at several hundred bar the error is not negligible.'),
      notEstablished('storage pressure', 'Chosen per tank/vehicle, not a property of the gas.'),
    ],
  },
  {
    id: 'he-cold-gas',
    name: 'Helium cold gas',
    category: 'propellant',
    kind: 'cold-gas',
    status: 'reference',
    description: 'Compressed helium used as an inert cold-gas pressurant / RCS gas. Single component: no oxidizer, no O/F.',
    fuel: {
      name: 'Helium (He) gas',
      phase: 'gas',
      molarMassKgMol: quantity({
        value: 0.004002602,
        condition: 'He, from standard atomic weight of helium (4.002602)',
        evidence: 'direct',
        confidence: 'high',
        sourceNote: 'NIST / IUPAC standard atomic weight of helium, 4.002602 g/mol.',
      }),
      densityKgM3: quantity({
        reason: 'A gas has no single density: it depends on pressure and temperature. Use gasDensityKgM3(component, pressurePa, temperatureK).',
      }),
      storageTemperatureK: celsiusToKelvin(20),
      normalBoilingPointK: quantity({
        value: 4.222,
        condition: '1 bar',
        evidence: 'direct',
        confidence: 'high',
        sourceNote: 'NIST chemistry webbook: normal boiling point of helium at 1 bar, 4.222 K.',
      }),
      heatCapacityRatio: quantity({
        value: 1.667,
        condition: 'monatomic ideal gas',
        evidence: 'direct',
        confidence: 'high',
        sourceNote: 'Monatomic ideal gas: gamma = 5/3 = 1.667.',
      }),
    },
    oxidizer: null,
    mixtureRatio: quantity({ reason: 'Cold gas pressurant has no oxidizer.' }),
    pressurant: null,
    notEstablished: [
      notEstablished('real-gas compressibility', 'gasDensityKgM3 is ideal-gas; at several hundred bar the error is not negligible.'),
      notEstablished('storage pressure', 'Chosen per tank/vehicle, not a property of the gas.'),
    ],
  },
  {
    id: 'hydrazine-placeholder',
    name: 'Hydrazine-class monopropellant (placeholder)',
    category: 'propellant',
    kind: 'monopropellant',
    status: 'placeholder',
    description: 'PLACEHOLDER for a hydrazine-class catalytic monopropellant. It exists so RCS/monoprop code paths have data to exercise; do not treat its numbers as design values.',
    fuel: {
      name: 'Hydrazine (N2H4), placeholder',
      phase: 'liquid',
      molarMassKgMol: quantity({
        value: 0.032046,
        condition: 'N2H4, from standard atomic weights',
        evidence: 'placeholder',
        confidence: 'low',
        sourceNote: 'Standard atomic weights (N 14.007, H 1.008); entry is a placeholder.',
      }),
      densityKgM3: quantity({
        value: 1004,
        condition: 'about 25 C',
        evidence: 'placeholder',
        confidence: 'low',
        sourceNote: 'Recalled typical value; not looked up. Placeholder only.',
      }),
      storageTemperatureK: celsiusToKelvin(25),
      normalBoilingPointK: quantity({ reason: 'Not entered for the placeholder.' }),
    },
    oxidizer: null,
    mixtureRatio: quantity({ reason: 'Monopropellant: decomposes catalytically, so there is no oxidizer and no O/F.' }),
    pressurant: null,
    notEstablished: [
      notEstablished('all properties', 'Placeholder: replace with sourced values before use as design data.'),
      notEstablished('decomposition products and temperature', 'No thermochemistry in M1.'),
    ],
  },
];

/* ------------------------------------------------------------------ validation */

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isPositive = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;

/** Validate a quantity. `positive` also requires value > 0 when a value is given. */
function checkQuantity(q, path, errors, { positive = true } = {}) {
  const fail = (code, message) => errors.push({ path, code, message: `${path}: ${message}` });
  if (!isObject(q)) {
    fail('not_a_quantity', 'must be a quantity object { value, ... }');
    return;
  }
  if (q.value === null) {
    if (typeof q.reason !== 'string' || q.reason.trim() === '') {
      fail('missing_reason', 'value is null, so a non-empty reason is required');
    }
  } else if (typeof q.value !== 'number' || !Number.isFinite(q.value)) {
    fail('bad_value', `value must be a finite number or null, got ${String(q.value)}`);
  } else if (positive && q.value <= 0) {
    fail('not_positive', `value must be greater than 0, got ${q.value}`);
  }
  if (q.range !== null && q.range !== undefined) {
    const ok = Array.isArray(q.range) && q.range.length === 2 && q.range.every(Number.isFinite) && q.range[0] <= q.range[1];
    if (!ok) fail('bad_range', 'range must be [low, high] with low <= high');
    else if (typeof q.value === 'number' && (q.value < q.range[0] || q.value > q.range[1])) {
      fail('value_outside_range', `value ${q.value} is outside its range [${q.range[0]}, ${q.range[1]}]`);
    }
    if (!RANGE_MEANINGS.includes(q.rangeMeaning)) {
      fail('bad_range_meaning', `a range must say what it is: rangeMeaning must be one of ${RANGE_MEANINGS.join(', ')}, got ${String(q.rangeMeaning)}`);
    }
  } else if (q.rangeMeaning !== null && q.rangeMeaning !== undefined) {
    fail('range_meaning_without_range', 'rangeMeaning is set but there is no range');
  }
  for (const field of ['sourceUrl', 'sourceNote', 'reason']) {
    if (q[field] !== null && q[field] !== undefined && typeof q[field] !== 'string') fail('bad_text', `${field} must be a string or null`);
  }
  const hasSource = [q.sourceUrl, q.sourceNote].some((t) => typeof t === 'string' && t.trim() !== '');
  if (q.value !== null && (q.evidence === 'direct' || q.evidence === 'approximate') && !hasSource) {
    fail('missing_source', `evidence "${q.evidence}" needs a sourceUrl or sourceNote`);
  }
  if (!EVIDENCE.includes(q.evidence)) fail('bad_evidence', `evidence must be one of ${EVIDENCE.join(', ')}, got ${String(q.evidence)}`);
  if (!CONFIDENCE.includes(q.confidence)) fail('bad_confidence', `confidence must be one of ${CONFIDENCE.join(', ')}, got ${String(q.confidence)}`);
  if (typeof q.condition !== 'string' || q.condition === '') fail('bad_condition', 'condition must be a non-empty string');
}

function checkComponent(c, path, errors, role, kind) {
  const fail = (code, message, sub = '') => errors.push({ path: `${path}${sub}`, code, message: `${path}${sub}: ${message}` });
  if (!isObject(c)) {
    fail('not_a_component', `${role} must be an object`);
    return;
  }
  if (typeof c.name !== 'string' || c.name === '') fail('bad_name', 'must be a non-empty string', '.name');
  if (!PHASES.includes(c.phase)) {
    fail('bad_phase', `phase must be one of ${PHASES.join(', ')}, got ${String(c.phase)}`, '.phase');
  }
  if (!isPositive(c.storageTemperatureK)) {
    fail('bad_temperature', `storageTemperatureK must be a positive number of kelvin, got ${String(c.storageTemperatureK)}`, '.storageTemperatureK');
  }
  checkQuantity(c.molarMassKgMol, `${path}.molarMassKgMol`, errors);
  checkQuantity(c.densityKgM3, `${path}.densityKgM3`, errors);
  checkQuantity(c.normalBoilingPointK, `${path}.normalBoilingPointK`, errors);
  if (c.phase === 'liquid' && isObject(c.densityKgM3) && c.densityKgM3.value === null) {
    fail('liquid_needs_density', 'a liquid component needs a density value (tank volume depends on it)', '.densityKgM3');
  }
  if (c.phase === 'gas') {
    if (isObject(c.densityKgM3) && c.densityKgM3.value !== null) {
      fail('gas_fixed_density', 'a gas has no single density; leave value null and use gasDensityKgM3()', '.densityKgM3');
    }
    if (isObject(c.molarMassKgMol) && c.molarMassKgMol.value === null) {
      fail('gas_needs_molar_mass', 'a gas needs a molar mass for its density', '.molarMassKgMol');
    }
  }
  if (c.heatCapacityRatio !== undefined) checkQuantity(c.heatCapacityRatio, `${path}.heatCapacityRatio`, errors);
  if (kind === 'cold-gas' && role === 'fuel' && c.phase !== 'gas') {
    fail('cold_gas_not_gas', 'a cold-gas propellant must be a gas', '.phase');
  }
}

/**
 * Check one propellant record without throwing.
 * @returns {{ path: string, code: string, message: string }[]} empty when valid
 */
export function checkPropellantRecord(record) {
  const errors = [];
  if (!isObject(record)) {
    return [{ path: 'propellant', code: 'not_an_object', message: 'propellant: record must be an object' }];
  }
  const label = typeof record.id === 'string' ? `propellant "${record.id}"` : 'propellant';
  const fail = (path, code, message) => errors.push({ path: `${label}.${path}`, code, message: `${label}.${path}: ${message}` });

  if (typeof record.id !== 'string' || !ID_PATTERN.test(record.id)) {
    fail('id', 'bad_id', 'must be lower-case letters, digits and hyphens, starting with a letter or digit');
  }
  if (typeof record.name !== 'string' || record.name === '') fail('name', 'bad_name', 'must be a non-empty string');
  if (record.category !== 'propellant') fail('category', 'bad_category', `must be "propellant", got ${String(record.category)}`);
  if (!KINDS.includes(record.kind)) fail('kind', 'bad_kind', `must be one of ${KINDS.join(', ')}, got ${String(record.kind)}`);
  if (!STATUSES.includes(record.status)) fail('status', 'bad_status', `must be one of ${STATUSES.join(', ')}, got ${String(record.status)}`);

  const sub = [];
  checkComponent(record.fuel, 'fuel', sub, 'fuel', record.kind);

  if (record.kind === 'bipropellant') {
    if (!isObject(record.oxidizer)) {
      fail('oxidizer', 'missing_oxidizer', 'a bipropellant needs an oxidizer component');
    } else {
      checkComponent(record.oxidizer, 'oxidizer', sub, 'oxidizer', record.kind);
      if (isObject(record.fuel) && record.fuel.phase !== 'liquid') fail('fuel.phase', 'bipropellant_not_liquid', 'a bipropellant fuel must be a liquid');
      if (record.oxidizer.phase !== 'liquid') fail('oxidizer.phase', 'bipropellant_not_liquid', 'a bipropellant oxidizer must be a liquid');
    }
    const mr = record.mixtureRatio;
    checkQuantity(mr, 'mixtureRatio', sub);
    if (isObject(mr)) {
      if (mr.value === null) fail('mixtureRatio', 'missing_mixture_ratio', 'a bipropellant needs an O/F value');
      if (typeof mr.referenceEngine !== 'string' || mr.referenceEngine.trim() === '') {
        fail('mixtureRatio.referenceEngine', 'missing_reference_engine', 'O/F is engine-specific: name the reference engine it comes from');
      }
      if (!BASES.includes(mr.basis)) {
        fail('mixtureRatio.basis', 'bad_basis', `basis must be one of ${BASES.join(', ')}, got ${String(mr.basis)}`);
      }
      if (mr.scope !== SCOPE) {
        fail('mixtureRatio.scope', 'bad_scope', `scope must be "${SCOPE}": an O/F is not a constant of the propellant pair`);
      }
      for (const part of ['chamber', 'gasGenerator']) {
        if (mr[part] !== undefined) checkQuantity(mr[part], `mixtureRatio.${part}`, sub);
      }
    }
  } else if (KINDS.includes(record.kind)) {
    if (record.oxidizer !== null) fail('oxidizer', 'unexpected_oxidizer', `a ${record.kind} has no oxidizer; it must be null`);
    checkQuantity(record.mixtureRatio, 'mixtureRatio', sub);
    if (isObject(record.mixtureRatio) && record.mixtureRatio.value !== null) {
      fail('mixtureRatio', 'unexpected_mixture_ratio', `a ${record.kind} has no O/F; value must be null`);
    }
  }
  for (const e of sub) errors.push({ path: `${label}.${e.path}`, code: e.code, message: `${label}.${e.message}` });

  if (record.status === 'placeholder' && isObject(record.fuel) && isObject(record.fuel.densityKgM3)) {
    if (record.fuel.densityKgM3.confidence !== 'low') fail('fuel.densityKgM3', 'placeholder_confidence', 'a placeholder record must not claim more than low confidence');
  }
  if (typeof record.description !== 'string' || record.description.trim() === '') {
    fail('description', 'bad_description', 'must be a non-empty string');
  }
  if (record.pressurant === undefined) {
    fail('pressurant', 'missing_pressurant', 'must be null or a component object (use null when there is none)');
  } else if (record.pressurant !== null) {
    const pressurantErrors = [];
    checkComponent(record.pressurant, 'pressurant', pressurantErrors, 'pressurant', record.kind);
    for (const e of pressurantErrors) errors.push({ path: `${label}.${e.path}`, code: e.code, message: `${label}.${e.message}` });
  }
  if (!Array.isArray(record.notEstablished)) {
    fail('notEstablished', 'bad_not_established', 'must be an array of { property, reason }');
  } else {
    record.notEstablished.forEach((entry, i) => {
      const where = `notEstablished[${i}]`;
      if (!isObject(entry)) {
        fail(where, 'bad_not_established_entry', 'must be an object { property, reason }');
        return;
      }
      for (const field of ['property', 'reason']) {
        if (typeof entry[field] !== 'string' || entry[field].trim() === '') {
          fail(`${where}.${field}`, 'bad_not_established_entry', 'must be a non-empty string');
        }
      }
      for (const key of Object.keys(entry)) {
        if (key !== 'property' && key !== 'reason') fail(`${where}.${key}`, 'unknown_field', 'unknown field; only property and reason are allowed');
      }
    });
  }
  return errors;
}

function deepFreeze(value, path) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`${path}: numbers must be finite`);
    return value;
  }
  if (typeof value !== 'object') throw new TypeError(`${path}: unsupported value (${typeof value})`);
  for (const [key, child] of Object.entries(value)) deepFreeze(child, `${path}.${key}`);
  return Object.freeze(value);
}

const catalog = new Map();
for (const record of RECORDS) {
  if (catalog.has(record.id)) throw new RangeError(`duplicate propellant id "${record.id}"`);
  const errors = checkPropellantRecord(record);
  if (errors.length > 0) throw new RangeError(errors.map((e) => e.message).join('\n'));
  catalog.set(record.id, deepFreeze(record, record.id));
}

/** Deeply frozen map of propellant id -> record. */
export const PROPELLANTS = Object.freeze(Object.fromEntries(catalog));

const LIST = Object.freeze([...catalog.values()]);

/** The propellant record for `id`, or undefined. */
export function getPropellant(id) {
  return typeof id === 'string' ? catalog.get(id) : undefined;
}

/** Feed-compatibility key: engines tagged for a propellant also burn its densified variants. */
export function propellantFamily(id) {
  return getPropellant(id)?.family ?? id;
}

/** True when `id` names a catalog propellant. */
export function hasPropellant(id) {
  return typeof id === 'string' && catalog.has(id);
}

/** Frozen array of the frozen propellant RECORDS (not ids), in catalog order. */
export function listPropellants() {
  return LIST;
}

/**
 * Adapter for registry.js's resolveRef(catalog, id) contract:
 * undefined = this module has no such catalog; otherwise true/false for whether the id exists.
 * Combine with the materials adapter using `??` (false is not nullish).
 */
export function resolvePropellantRef(catalogName, id) {
  if (catalogName !== 'propellant') return undefined;
  return hasPropellant(id);
}

/* ------------------------------------------------------------------ derived helpers */

function requireLiquidDensity(component, role, propellant) {
  const rho = component.densityKgM3.value;
  if (rho === null) {
    throw new RangeError(
      `propellant "${propellant.id}": ${role} is a ${component.phase} with no fixed density; use gasDensityKgM3() with a pressure and temperature`,
    );
  }
  return rho;
}

/**
 * Mass fractions of the loaded propellant: { fuel, oxidizer }, summing to 1.
 * A single-component propellant is all fuel.
 */
export function massFractions(propellant) {
  const of = propellant.oxidizer ? propellant.mixtureRatio.value : 0;
  return { fuel: 1 / (1 + of), oxidizer: of / (1 + of) };
}

/** Split a total propellant mass [kg] into { fuelKg, oxidizerKg } at the design O/F. */
export function splitMass(propellant, totalMassKg) {
  if (!Number.isFinite(totalMassKg) || totalMassKg < 0) {
    throw new RangeError(`splitMass: totalMassKg must be a finite number >= 0, got ${totalMassKg}`);
  }
  const f = massFractions(propellant);
  return { fuelKg: totalMassKg * f.fuel, oxidizerKg: totalMassKg * f.oxidizer };
}

/** Tank volumes [m^3] needed for a total propellant mass at the design O/F (liquids only). */
export function propellantVolumes(propellant, totalMassKg) {
  const { fuelKg, oxidizerKg } = splitMass(propellant, totalMassKg);
  const fuelM3 = fuelKg / requireLiquidDensity(propellant.fuel, 'fuel', propellant);
  const oxidizerM3 = propellant.oxidizer
    ? oxidizerKg / requireLiquidDensity(propellant.oxidizer, 'oxidizer', propellant)
    : 0;
  return { fuelM3, oxidizerM3, totalM3: fuelM3 + oxidizerM3 };
}

/**
 * Bulk density [kg/m^3] of the loaded propellant (total mass / total tank volume, no ullage),
 * at the design O/F. Liquids only.
 */
export function bulkDensity(propellant) {
  const unit = propellantVolumes(propellant, 1);
  return 1 / unit.totalM3;
}

/** Ideal-gas density [kg/m^3] of a gas component at pressure [Pa] and temperature [K]. */
export function gasDensityKgM3(component, pressurePa, temperatureK) {
  if (component.phase !== 'gas') {
    throw new RangeError(`gasDensityKgM3: ${component.name} is a ${component.phase}, not a gas`);
  }
  if (!isPositive(pressurePa)) throw new RangeError(`gasDensityKgM3: pressurePa must be a finite number > 0, got ${pressurePa}`);
  if (!isPositive(temperatureK)) throw new RangeError(`gasDensityKgM3: temperatureK must be a finite number > 0, got ${temperatureK}`);
  return (pressurePa * component.molarMassKgMol.value) / (R_GAS * temperatureK);
}
