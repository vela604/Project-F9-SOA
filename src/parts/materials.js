// Starter materials catalog (S05-C).
//
// SIMULATION REFERENCE DATA, NOT A DESIGN-ALLOWABLES DATABASE. Every number keeps its own
// provenance (source URL, note, test condition, evidence class, confidence); no source claim is
// shared across a whole record. Test/typical/nominal strengths are never design allowables.
//
// Conventions
//   - SI storage, units in the key name: densityKgM3 (kg/m^3), *Pa (Pa), *K (K),
//     specific heat in J/(kg*K) (valueJPerKgK). Emissivity is dimensionless.
//   - Every scalar property is { value, range, uncertainty, valueBasis, condition, evidence,
//     confidence, sourceUrl, sourceNote, sourceAmbiguity, reason }. `value` is null when the
//     source gives no single number (range only, or not applicable); `reason` then says why.
//   - evidence: 'direct' (grade-specific source value) | 'approximate' (rounded, ranged or
//     converted; grade-specific) | 'proxy' (different grade/analog) | 'not established'.
//   - Unknown conditions are the literal string 'not established'; nothing is invented.
//   - Metal solidus/liquidus, epoxy Tg / operating temperature and LI-900 use limits are
//     different concepts: see thermalLimits[].concept ('melting' | 'glass-transition' |
//     'service-limit').
//
// Lookups: getMaterial(id) -> record | undefined; hasMaterial(id) -> boolean;
// listMaterials() -> frozen array of the (frozen) records, in catalog order.
// resolveMaterialRef(catalog, id) matches registry.js's resolveRef(catalog, id) contract.

const NE = 'not established';

// ---------------------------------------------------------------------------- source URLs

const URL_NASA_EMIT = 'https://ntrs.nasa.gov/api/citations/19740010393/downloads/19740010393.pdf';
const NOTE_NASA_EMIT = 'NASA CR-134554, Appendix Table B1 (surface emittance)';
const URL_AIAA = 'https://www.cs.odu.edu/~mln/ltrs-pdfs/NASA-aiaa-99-0835.pdf';
const URL_ECSS_AL_LI = 'https://ecss.nl/wp-content/uploads/handbooks/ecss-e-hb/ECSS-E-HB-32-20_Part5A.pdf';
const URL_SUN = 'https://www.mdpi.com/2073-4352/16/8/502';
const URL_AL_LI_MELT = 'https://www.degruyterbrill.com/document/doi/10.1515/htmp-2021-0043/html';
const URL_HEXPLY = 'https://www.hexcel.com/wp-content/uploads/2025/12/HexPly_8552_eu_DataSheet1.pdf';
const URL_ULU = 'https://digital.library.ncat.edu/theses/264';
const URL_NIST_TI = 'https://tsapps.nist.gov/publication/get_pdf.cfm?pub_id=928052';
const URL_NASA_SNP = 'https://ntrs.nasa.gov/api/citations/20240004217/downloads/SNP-HDBK-0008_SNP-Material-Handbook.pdf';
const URL_ATI_304L = 'https://www.atimaterials.com/products/Pages/ati-304l.aspx';
const URL_ATI_TDS = 'https://www.gibsonstainless.com/wp-content/uploads/ati_302_304_304l_305_tds_en3_v1.pdf';
const URL_SM_718 = 'https://www.specialmetals.com/documents/technical-bulletins/inconel/inconel-alloy-718.pdf';
const URL_SM_FAB = 'https://www.specialmetals.com/assets/local/documents/smw/fab.pdf';
const URL_GREEN = 'https://www.sciencedirect.com/science/article/pii/S0894177700000212';
const tpsx = (property) => `https://tpsx.arc.nasa.gov/MaterialProperty?id=1&property=${property}`;

// ---------------------------------------------------------------------------- record builders
// Generic builders: they fill defaults only. No material-specific logic lives here.

/** Scalar property with provenance. `value` null requires `reason`. */
const scalar = (fields) => ({
  value: null,
  range: null,
  uncertainty: null,
  valueBasis: null,
  condition: NE,
  confidence: 'medium',
  sourceAmbiguity: null,
  reason: null,
  ...fields,
});

/** Yield-strength property: scalar plus the conditions that make the number meaningful. */
const yieldStrength = (fields) => scalar({
  productForm: NE,
  orientation: NE,
  temper: NE,
  temperatureK: null,
  specificationStatus: NE,
  designAllowable: false,
  ...fields,
});

/** Directional (orthotropic / anisotropic) failure strength entry. */
const directional = (fields) => ({
  uncertaintyPa: null,
  productForm: NE,
  temperatureK: null,
  designAllowable: false,
  confidence: 'medium',
  ...fields,
});

/** Specific-heat table. A curve has many samples; a single point has exactly one. */
const specificHeat = (kind, samples, fields) => ({
  kind,
  samples: samples.map((sample) => {
    const base = { temperatureK: null, temperatureRangeK: null, temperatureNote: null, uncertaintyJPerKgK: null };
    if (!Array.isArray(sample)) return { ...base, ...sample };
    const [temperatureK, valueJPerKgK, uncertaintyJPerKgK = null] = sample;
    return { ...base, temperatureK, valueJPerKgK, uncertaintyJPerKgK };
  }),
  confidence: 'medium',
  sourceAmbiguity: null,
  ...fields,
});

/** One emissivity observation: a surface reading, never a universal scalar. */
const emissivity = (fields) => ({
  value: null,
  range: null,
  uncertainty: null,
  temperatureK: null,
  temperatureRangeK: null,
  analogOf: null,
  confidence: 'low',
  sourceAmbiguity: null,
  ...fields,
});

/** Thermal limit entry. `concept` keeps melting, Tg and service limits apart. */
const limit = (fields) => ({
  uncertaintyK: null,
  confidence: 'medium',
  sourceAmbiguity: null,
  ...fields,
});

const proxyEmissivity = (analogOf, surfaceCondition, temperatureK, value, note = '') => emissivity({
  value,
  surfaceCondition,
  temperatureK,
  analogOf,
  evidence: 'proxy',
  confidence: 'low',
  sourceUrl: URL_NASA_EMIT,
  sourceNote: `${NOTE_NASA_EMIT}: ${analogOf}; proxy only, not a measurement of this grade.${note}`,
});

const notEstablished = (property, reason) => ({ property, reason });

const DESIGN_ALLOWABLES_NE = notEstablished(
  'design allowables',
  'Catalog strengths are reported/typical/nominal/specification values, not statistically derived design allowables.',
);

// ---------------------------------------------------------------------------- records

const RECORDS = [
  {
    id: 'al-li-2195',
    name: 'Al-Li alloy 2195',
    designation: 'Aluminum-lithium alloy 2195',
    category: 'metal',
    nominalFibreVolume: null,
    scopeNote: 'Grade-specific 2195; temper and product form are only given where a source states them.',
    densityKgM3: scalar({
      value: 2713,
      range: [2710, 2720],
      valueBasis: '0.098 lb/in^3 converts to 2,712.63 kg/m^3 and is stored rounded to 2,713; range is a cross-source spread, not statistical uncertainty',
      condition: 'published reference values for alloy 2195; AIAA table is a nominal 45-deg plate dataset, while the ECSS and Sun references are general alloy data',
      evidence: 'approximate',
      confidence: 'medium',
      sourceUrl: URL_AIAA,
      corroboratingSourceUrls: [URL_ECSS_AL_LI, URL_SUN],
      sourceNote: 'NASA Langley AIAA 99-0835 Table 3 reports 0.098 lb/in^3 (2,712.63 kg/m^3); ECSS-E-HB-32-20 Part 5A Table 46.5-1 gives 2,710 kg/m^3; Sun et al. 2026 Table 4 gives 2.72 g/cm^3 (2,720 kg/m^3) at 25 C. The 2,710-2,720 span is a cross-source reference spread, not measurement uncertainty.',
    }),
    yieldStrengthPa: yieldStrength({
      value: 455e6,
      valueBasis: '66 ksi converted to SI at source precision',
      condition: 'nominal, 45 deg to longitudinal axis, +70 F',
      evidence: 'approximate',
      confidence: 'medium',
      sourceUrl: URL_AIAA,
      sourceNote: 'NASA Langley AIAA 99-0835 Table 3: 66 ksi (~455 MPa). Condition-specific nominal value, not a universal minimum. Other 2195 datasets differ (e.g. 517 MPa for one specimen); not averaged.',
      productForm: 'plate',
      orientation: '45 deg to longitudinal axis',
      temper: NE,
      temperatureK: 294.26,
      specificationStatus: 'nominal reported value (not a specification minimum)',
    }),
    directionalStrengthsPa: [],
    specificHeat: specificHeat('curve', [
      [298.15, 740], [323.15, 780], [373.15, 820], [473.15, 860],
      [573.15, 970], [673.15, 970], [773.15, 1140], [873.15, 1200],
    ], {
      condition: 'temperature samples converted from 25-600 C; no pressure/temper stated',
      evidence: 'direct',
      confidence: 'medium',
      sourceUrl: URL_SUN,
      sourceNote: 'Study/model thermophysical table for 2195 (Sun et al. 2026, Table 4); not a certified material specification. Samples only: do not interpolate beyond 298-873 K.',
    }),
    emissivityObservations: [
      proxyEmissivity('6061-T6 aluminum', 'polished', 294, 0.031),
      proxyEmissivity('6061-T6 aluminum', 'oxidized', 294, 0.106),
      proxyEmissivity('6061-T6 aluminum', 'nominal', 294, 0.068),
      proxyEmissivity('6061-T6 aluminum', 'polished', 422, 0.034),
      proxyEmissivity('6061-T6 aluminum', 'oxidized', 422, 0.110),
      proxyEmissivity('6061-T6 aluminum', 'nominal', 422, 0.072),
    ],
    thermalLimits: [
      limit({
        type: 'solidus', concept: 'melting', temperatureK: 920,
        meaning: 'Temperature at which melting begins',
        condition: 'literature process-model table; temper independence not claimed',
        evidence: 'direct', sourceUrl: URL_AL_LI_MELT,
        sourceNote: 'Alloy 2195 process-model table (De Gruyter, htmp-2021-0043): 920 K.',
      }),
      limit({
        type: 'liquidus', concept: 'melting', temperatureK: 960,
        meaning: 'Temperature at which melting is complete',
        condition: 'literature process-model table; temper independence not claimed',
        evidence: 'direct', sourceUrl: URL_AL_LI_MELT,
        sourceNote: 'Alloy 2195 process-model table (De Gruyter, htmp-2021-0043): 960 K.',
      }),
    ],
    notEstablished: [
      notEstablished('emissivity (2195-specific)', 'No direct 2195 surface measurement was found; only a 6061-T6 aluminum proxy is listed.'),
      DESIGN_ALLOWABLES_NE,
    ],
  },

  {
    id: 'carbon-epoxy-im7-8552',
    name: 'Hexcel IM7/8552 carbon/epoxy laminate',
    designation: 'HexTow IM7 fiber / HexPly 8552 epoxy matrix',
    category: 'composite',
    nominalFibreVolume: {
      valuePercent: 57.70,
      condition: 'nominal cured unidirectional IM7/8552 laminate, HexPly 8552/35%/134 product system',
      evidence: 'direct',
      confidence: 'high',
      sourceUrl: URL_HEXPLY,
      sourceNote: 'Hexcel HexPly 8552 UD Carbon Prepregs data sheet, IM7 column: nominal fibre volume 57.70%. This is product-system-specific, not a universal CFRP value.',
    },
    scopeNote: 'Orthotropic laminate; strengths are direction- and test-specific. No metal-style yield or melting point.',
    densityKgM3: scalar({
      value: 1570,
      valueBasis: '1.57 g/cm^3 nominal cured laminate',
      condition: 'nominal cured laminate',
      evidence: 'direct',
      confidence: 'medium',
      sourceUrl: URL_HEXPLY,
      sourceNote: 'HexPly 8552 IM7 product data sheet: nominal cured laminate density 1.57 g/cm^3.',
    }),
    yieldStrengthPa: yieldStrength({
      value: null,
      reason: 'Orthotropic brittle-elastic composite: no metal-style yield strength is defined; see directionalStrengthsPa.',
      evidence: 'not established',
      confidence: 'high',
      sourceUrl: URL_HEXPLY,
      sourceNote: 'Not a source claim: yield is not applicable to this laminate.',
      specificationStatus: 'not applicable',
    }),
    directionalStrengthsPa: [
      directional({
        mode: 'tensile', direction: '0 deg (fiber)', valuePa: 2724e6,
        basis: 'typical test value',
        condition: 'unidirectional IM7/8552, nominal fibre volume 57.70%, 25 C, dry',
        productForm: 'unidirectional laminate (HexPly 8552/35%/134)', temperatureK: 298.15,
        evidence: 'approximate', sourceUrl: URL_HEXPLY,
        sourceNote: 'Hexcel HexPly 8552 UD Carbon Prepregs data sheet, IM7 column: 2,724 MPa 0 deg tensile at 25 C, dry. Typical, not a design allowable.',
      }),
      directional({
        mode: 'tensile', direction: '90 deg (transverse)', valuePa: 64e6,
        basis: 'typical test value',
        condition: 'unidirectional IM7/8552, nominal fibre volume 57.70%, 25 C, dry',
        productForm: 'unidirectional laminate (HexPly 8552/35%/134)', temperatureK: 298.15,
        evidence: 'approximate', sourceUrl: URL_HEXPLY,
        sourceNote: 'Hexcel HexPly 8552 UD Carbon Prepregs data sheet, IM7 column: 64 MPa 90 deg tensile at 25 C, dry. Typical, not a design allowable.',
      }),
      directional({
        mode: 'compressive', direction: '0 deg (fiber)', valuePa: 1483e6,
        basis: 'typical test value',
        condition: 'unidirectional IM7/8552, nominal fibre volume 57.70%, 91 C, dry',
        productForm: 'unidirectional laminate (HexPly 8552/35%/134)', temperatureK: 364.15,
        evidence: 'approximate', sourceUrl: URL_HEXPLY,
        sourceNote: 'Hexcel HexPly 8552 UD Carbon Prepregs data sheet, IM7 column: 1,483 MPa 0 deg compression at 91 C, dry. Typical, not a design allowable.',
      }),
    ],
    specificHeat: specificHeat('curve', [
      [293.15, 869], [303.15, 912], [313.15, 946], [323.15, 981], [333.15, 1014],
      [343.15, 1047], [353.15, 1077], [363.15, 1108], [373.15, 1138],
    ], {
      condition: 'measured IM7-G/8552 laminate, square specimens; other specimen geometries vary slightly',
      evidence: 'direct',
      confidence: 'medium',
      sourceUrl: URL_ULU,
      sourceNote: 'Ulu (2015) NC A&T thesis, measured Cp tables 4.14-4.17 (PDF mirror: https://fileserver-az.core.ac.uk/download/pdf/327255815.pdf). A laminate curve, not a universal CFRP constant. Samples only: 293-373 K.',
    }),
    emissivityObservations: [
      emissivity({
        value: 0.85, surfaceCondition: 'cloth composite (S-glass overwrap feedline)', temperatureK: 294,
        analogOf: 'non-carbon cloth composite', evidence: 'proxy',
        sourceUrl: URL_NASA_EMIT,
        sourceNote: `${NOTE_NASA_EMIT}: cloth composite; low-confidence non-carbon surface proxy, not an IM7/8552 measurement.`,
      }),
      emissivity({
        value: 0.87, surfaceCondition: 'cloth composite (S-glass overwrap feedline)', temperatureK: 422,
        analogOf: 'non-carbon cloth composite', evidence: 'proxy',
        sourceUrl: URL_NASA_EMIT,
        sourceNote: `${NOTE_NASA_EMIT}: cloth composite; low-confidence non-carbon surface proxy, not an IM7/8552 measurement.`,
      }),
    ],
    thermalLimits: [
      limit({
        type: 'stated-operating-temperature', concept: 'service-limit', temperatureK: 394.15,
        meaning: 'HexPly 8552 epoxy matrix described for operation up to 121 C; a stated matrix limit, not a certified laminate allowable',
        condition: 'matrix statement; moisture state not established',
        evidence: 'direct', sourceUrl: URL_HEXPLY,
        sourceNote: 'HexPly 8552 data sheet: operation up to 121 C.',
      }),
      limit({
        type: 'glass-transition-dry', concept: 'glass-transition', temperatureK: 473.15,
        meaning: 'Resin Tg (dry); a softening transition, not a melting point and not a service limit',
        condition: 'dry; Tg measurement method not established',
        evidence: 'approximate', sourceUrl: URL_HEXPLY,
        sourceNote: 'Hexcel data: resin Tg around 200 C dry.',
      }),
      limit({
        type: 'glass-transition-wet', concept: 'glass-transition', temperatureK: 427.15,
        meaning: 'Resin Tg (wet); a softening transition, not a melting point and not a service limit',
        condition: 'wet/conditioned; conditioning and method not established',
        evidence: 'approximate', sourceUrl: URL_HEXPLY,
        sourceNote: 'Hexcel data: resin Tg around 154 C wet.',
      }),
    ],
    notEstablished: [
      notEstablished('melting point', 'Thermoset epoxy composite: no solidus/liquidus; see glass-transition entries.'),
      notEstablished('emissivity (IM7/8552-specific)', 'No direct measurement; only a non-carbon cloth-composite proxy.'),
      DESIGN_ALLOWABLES_NE,
    ],
  },

  {
    id: 'titanium-ti-6al-4v',
    name: 'Titanium Ti-6Al-4V (Grade 5)',
    designation: 'Ti-6Al-4V Grade 5',
    category: 'metal',
    nominalFibreVolume: null,
    scopeNote: 'Reference values from an additive-manufacturing thermophysical table and a NASA handbook; not a universal Grade 5 allowable.',
    densityKgM3: scalar({
      value: 4429,
      range: [4428, 4430],
      valueBasis: 'midpoint of two independently reported source values; not an experimental average; NIST AM-model temperature is unstated',
      condition: 'NIST additive-manufacturing model input (temperature not stated) and NASA room-temperature handbook reference; product form and heat treatment not established',
      evidence: 'approximate',
      confidence: 'medium',
      sourceUrl: URL_NIST_TI,
      corroboratingSourceUrls: [URL_NASA_SNP],
      sourceNote: 'NIST/Vanderbilt Table 1 reports 4,428 kg/m^3; NASA Space Nuclear Propulsion Material Property Handbook §1.2.1 reports room-temperature density 4,430 kg/m^3. The 4,428-4,430 span is a cross-source spread, not measurement uncertainty.',
    }),
    yieldStrengthPa: yieldStrength({
      value: 825e6,
      valueBasis: '825 MPa as tabulated',
      condition: 'NIST/Vanderbilt table value in an additive-manufacturing context',
      evidence: 'direct',
      confidence: 'low',
      sourceUrl: URL_NIST_TI,
      sourceNote: 'NIST/Vanderbilt Table 1. Additive-manufacturing application context; not a universal Grade 5 design allowable.',
      specificationStatus: 'reported table value (not a specification minimum)',
    }),
    directionalStrengthsPa: [],
    specificHeat: specificHeat('single-point', [{ temperatureNote: 'room temperature; no numeric temperature in the brief', valueJPerKgK: 538 }], {
      condition: 'room temperature (the brief gives no numeric reference temperature); a single point, not a curve',
      evidence: 'direct',
      confidence: 'medium',
      sourceUrl: URL_NASA_SNP,
      sourceNote: 'NASA Space Nuclear Propulsion Material Property Handbook, Ti-6Al-4V room-temperature properties: 538 J/(kg*K).',
    }),
    emissivityObservations: [
      proxyEmissivity('generic titanium', 'polished', 294, 0.16),
      proxyEmissivity('generic titanium', 'oxidized', 294, 0.66),
      proxyEmissivity('generic titanium', 'nominal', 294, 0.41),
    ],
    thermalLimits: [
      limit({
        type: 'solidus', concept: 'melting', temperatureK: 1878.15,
        meaning: 'Temperature at which melting begins',
        condition: 'NIST/Vanderbilt table (1,605 C)',
        evidence: 'direct', sourceUrl: URL_NIST_TI,
        sourceNote: 'NIST/Vanderbilt Table 1.',
      }),
      limit({
        type: 'liquidus', concept: 'melting', temperatureK: 1928.15,
        meaning: 'Temperature at which melting is complete',
        condition: 'NIST/Vanderbilt table (1,655 C)',
        evidence: 'direct', sourceUrl: URL_NIST_TI,
        sourceNote: 'NIST/Vanderbilt Table 1.',
      }),
    ],
    notEstablished: [
      notEstablished('emissivity (Ti-6Al-4V-specific)', 'No coupon dataset; only generic titanium surface proxies.'),
      DESIGN_ALLOWABLES_NE,
    ],
  },

  {
    id: 'stainless-304l',
    name: 'ATI 304L stainless steel (UNS S30403)',
    designation: 'UNS S30403',
    category: 'metal',
    nominalFibreVolume: null,
    scopeNote: 'ATI 304L product data; the yield value is a specification minimum for plate/sheet.',
    densityKgM3: scalar({
      value: 7900,
      valueBasis: 'as published',
      condition: 'ATI 304L, room-temperature reference',
      evidence: 'direct',
      confidence: 'medium',
      sourceUrl: URL_ATI_304L,
      sourceNote: 'ATI 304L product page (UNS S30403).',
    }),
    yieldStrengthPa: yieldStrength({
      value: 170e6,
      valueBasis: 'specification minimum',
      condition: 'plate/sheet per the cited ATI data; ASTM/ASME specification scope must stay attached',
      evidence: 'direct',
      confidence: 'high',
      sourceUrl: URL_ATI_304L,
      sourceNote: 'ATI 304L product data: 170 MPa minimum yield. A minimum, not a design allowable.',
      productForm: 'plate/sheet',
      temper: 'annealed condition not stated in brief',
      specificationStatus: 'specification minimum (ASTM/ASME scope as cited by ATI; not itemized in brief)',
    }),
    directionalStrengthsPa: [],
    specificHeat: specificHeat('single-point', [{ temperatureRangeK: [273.15, 373.15], valueJPerKgK: 500 }], {
      condition: 'stated as one value over 0-100 C (273.15-373.15 K); not a temperature curve',
      evidence: 'direct',
      confidence: 'medium',
      sourceUrl: URL_ATI_TDS,
      sourceNote: 'ATI combined 302/304/304L/305 technical data sheet, physical properties: 500 J/(kg*K) over 0-100 C.',
    }),
    emissivityObservations: [
      proxyEmissivity('generic stainless steel 304', 'polished', 294, 0.16, ' Treated as a 304-to-304L proxy; finish and oxidation dominate.'),
      proxyEmissivity('generic stainless steel 304', 'oxidized', 294, 0.60, ' Treated as a 304-to-304L proxy; finish and oxidation dominate.'),
      proxyEmissivity('generic stainless steel 304', 'nominal', 294, 0.38, ' Treated as a 304-to-304L proxy; finish and oxidation dominate.'),
    ],
    thermalLimits: [
      limit({
        type: 'solidus', concept: 'melting', temperatureK: 1672.15,
        meaning: 'Lower end of the stated melting range (1,399 C)',
        condition: 'ATI data lists a melting range, not labelled solidus/liquidus; ends are mapped here',
        evidence: 'approximate', sourceUrl: URL_ATI_TDS,
        sourceNote: 'ATI 302/304/304L/305 TDS: melting range 1,399-1,421 C (shared with sibling grades).',
        sourceAmbiguity: 'Source is a combined sheet for 302/304/304L/305; range is not stated as 304L-only.',
      }),
      limit({
        type: 'liquidus', concept: 'melting', temperatureK: 1694.15,
        meaning: 'Upper end of the stated melting range (1,421 C)',
        condition: 'ATI data lists a melting range, not labelled solidus/liquidus; ends are mapped here',
        evidence: 'approximate', sourceUrl: URL_ATI_TDS,
        sourceNote: 'ATI 302/304/304L/305 TDS: melting range 1,399-1,421 C (shared with sibling grades).',
        sourceAmbiguity: 'Source is a combined sheet for 302/304/304L/305; range is not stated as 304L-only.',
      }),
    ],
    notEstablished: [
      notEstablished('emissivity (304L-specific)', 'Only generic 304 surface proxies are available.'),
      DESIGN_ALLOWABLES_NE,
    ],
  },

  {
    id: 'inconel-718',
    name: 'INCONEL alloy 718 (UNS N07718)',
    designation: 'UNS N07718',
    category: 'metal',
    nominalFibreVolume: null,
    scopeNote: 'Alloy 718 only; not a universal Inconel-class value.',
    densityKgM3: scalar({
      value: 8220,
      valueBasis: '0.297 lb/in^3 converted at source precision',
      condition: 'annealed and aged',
      evidence: 'approximate',
      confidence: 'medium',
      sourceUrl: URL_SM_718,
      sourceNote: 'Special Metals INCONEL alloy 718 bulletin, physical constants.',
    }),
    yieldStrengthPa: yieldStrength({
      value: null,
      range: [1034e6, 1276e6],
      valueBasis: '150-185 ksi converted at source precision',
      reason: 'Source gives a nominal range only; no single nominal value is stated.',
      condition: 'nominal room-temperature range, age-hardened bar',
      evidence: 'approximate',
      confidence: 'medium',
      sourceUrl: URL_SM_FAB,
      sourceNote: 'Special Metals, Fabricating the Inco Alloys: nominal RT mechanical-property ranges. Not a universal minimum.',
      productForm: 'bar',
      temper: 'age-hardened',
      specificationStatus: 'nominal range (not a specification minimum)',
    }),
    directionalStrengthsPa: [],
    specificHeat: specificHeat('single-point', [[294.15, 435]], {
      condition: '21 C; a single point, not a curve',
      evidence: 'direct',
      confidence: 'medium',
      sourceUrl: URL_SM_718,
      sourceNote: 'Special Metals INCONEL alloy 718 bulletin: 435 J/(kg*K) at 21 C.',
    }),
    emissivityObservations: [
      emissivity({
        value: null, range: [0.24, 0.33], temperatureRangeK: [473.15, 1273.15],
        surfaceCondition: 'unoxidized, as-received',
        evidence: 'approximate', confidence: 'medium',
        sourceUrl: URL_GREEN,
        sourceNote: 'Green et al. (2000): unoxidized, as-received Inconel 718 had total hemispherical emissivity 0.24-0.33 over 200-1000 C.',
      }),
      proxyEmissivity('generic Inconel', 'polished', 294, 0.25, ' Older generic Inconel table, not 718-specific.'),
      proxyEmissivity('generic Inconel', 'oxidized', 294, 0.63, ' Older generic Inconel table, not 718-specific.'),
    ],
    thermalLimits: [
      limit({
        type: 'solidus', concept: 'melting', temperatureK: 1533.15,
        meaning: 'Lower end of the stated melting range (1,260 C)',
        condition: 'source lists a melting range, not labelled solidus/liquidus; ends are mapped here',
        evidence: 'approximate', sourceUrl: URL_SM_718,
        sourceNote: 'Special Metals INCONEL alloy 718 bulletin: melting range 1,260-1,336 C.',
      }),
      limit({
        type: 'liquidus', concept: 'melting', temperatureK: 1609.15,
        meaning: 'Upper end of the stated melting range (1,336 C)',
        condition: 'source lists a melting range, not labelled solidus/liquidus; ends are mapped here',
        evidence: 'approximate', sourceUrl: URL_SM_718,
        sourceNote: 'Special Metals INCONEL alloy 718 bulletin: melting range 1,260-1,336 C.',
      }),
    ],
    notEstablished: [
      notEstablished('room-temperature emissivity (718-specific)', 'Direct data covers elevated temperature only; the 294 K values are generic Inconel proxies.'),
      DESIGN_ALLOWABLES_NE,
    ],
  },

  {
    id: 'silica-tile-li-900',
    name: 'NASA LI-900 rigid silica tile',
    designation: 'Shuttle LI-900 (100% silica fibrous rigid tile)',
    category: 'thermal-protection-tile',
    nominalFibreVolume: null,
    scopeNote: 'Shuttle-era LI-900 only; not a Starship/PICA-X/modern reusable TPS and not a generic heat-shield tile.',
    densityKgM3: scalar({
      value: 144,
      uncertainty: 7.21,
      valueBasis: '144 +/- 7.21 kg/m^3',
      condition: 'NASA TPSX record',
      evidence: 'direct',
      confidence: 'high',
      sourceUrl: tpsx(1),
      sourceNote: 'NASA Ames TPSX LI-900 density entry.',
    }),
    yieldStrengthPa: yieldStrength({
      value: null,
      reason: 'Brittle fibrous ceramic tile: no metal-style yield strength is defined; see directionalStrengthsPa.',
      evidence: 'not established',
      confidence: 'high',
      sourceUrl: 'https://tpsx.arc.nasa.gov/Material?id=1',
      sourceNote: 'Not a source claim: yield is not applicable to this tile.',
      specificationStatus: 'not applicable',
    }),
    directionalStrengthsPa: [
      directional({
        mode: 'compressive', direction: 'through-thickness', valuePa: 193e3, uncertaintyPa: 9.65e3,
        basis: 'reported value with stated uncertainty',
        condition: 'NASA TPSX entry; test temperature not established',
        productForm: 'rigid tile', evidence: 'direct', confidence: 'high',
        sourceUrl: tpsx(60),
        sourceNote: 'NASA TPSX: 193 kPa +/- 9.65 kPa through-thickness compressive strength.',
      }),
      directional({
        mode: 'tensile', direction: 'through-thickness', valuePa: 165e3, uncertaintyPa: 34e3,
        basis: 'reported value with stated uncertainty',
        condition: 'NASA TPSX entry; test temperature not established',
        productForm: 'rigid tile', evidence: 'direct', confidence: 'high',
        sourceUrl: tpsx(30),
        sourceNote: 'NASA TPSX: 165 kPa +/- 34 kPa through-thickness tensile strength.',
      }),
      directional({
        mode: 'tensile', direction: 'in-plane', valuePa: 469e3, uncertaintyPa: 69e3,
        basis: 'reported value with stated uncertainty',
        condition: 'NASA TPSX entry; test temperature not established',
        productForm: 'rigid tile', evidence: 'direct', confidence: 'high',
        sourceUrl: tpsx(31),
        sourceNote: 'NASA TPSX: 469 kPa +/- 69 kPa in-plane tensile strength.',
      }),
    ],
    specificHeat: specificHeat('curve', [
      [394.261, 879, 158], [533.15, 1060, 190], [672.039, 1150, 207],
      [810.928, 1210, 217], [949.817, 1240, 223], [1088.71, 1260, 226],
      [1199.82, 1260, 228], [1366.48, 1270, 228], [1533.15, 1270, 228],
    ], {
      condition: 'NASA TPSX sample table with per-sample uncertainty; samples only',
      evidence: 'direct',
      confidence: 'high',
      sourceUrl: tpsx(9),
      sourceNote: 'NASA Ames TPSX LI-900 specific heat samples (394-1,533 K) with +/- uncertainty.',
    }),
    emissivityObservations: [
      emissivity({
        value: 0.88, uncertainty: 0.044, temperatureK: 300,
        surfaceCondition: 'tile surface; coating/finish not stated in brief',
        evidence: 'direct', confidence: 'medium',
        sourceUrl: tpsx(10),
        sourceNote: 'NASA Ames TPSX: 0.88 +/- 0.044 at 300 K.',
      }),
    ],
    thermalLimits: [
      limit({
        type: 'multiple-use-limit', concept: 'service-limit', temperatureK: 1589, uncertaintyK: 79,
        meaning: 'NASA-predicted multiple-use temperature limit (2,860 R); not a melting point',
        condition: 'predicted limit entry',
        evidence: 'direct', sourceUrl: tpsx(14),
        sourceNote: 'NASA TPSX: 2,860 R ~ 1,589 K +/- 79 K.',
      }),
      limit({
        type: 'single-use-limit', concept: 'service-limit', temperatureK: 1756, uncertaintyK: 88,
        meaning: 'NASA-predicted single-use temperature limit (3,160 R); not a melting point',
        condition: 'predicted limit entry',
        evidence: 'direct', sourceUrl: tpsx(15),
        sourceNote: 'NASA TPSX: 3,160 R ~ 1,756 K +/- 88 K.',
      }),
    ],
    notEstablished: [
      notEstablished('melting point', 'Not stated; the temperature limits are use limits, not melting points.'),
      DESIGN_ALLOWABLES_NE,
    ],
  },
];

// ---------------------------------------------------------------------------- freezing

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
  if (catalog.has(record.id)) throw new RangeError(`duplicate material id "${record.id}"`);
  catalog.set(record.id, deepFreeze(record, record.id));
}

// ---------------------------------------------------------------------------- public API

/** Deeply frozen map of material id -> record. Exactly six records. */
export const MATERIALS = Object.freeze(Object.fromEntries(catalog));

const LIST = Object.freeze([...catalog.values()]);

/** The material record for `id`, or undefined. */
export function getMaterial(id) {
  return typeof id === 'string' ? catalog.get(id) : undefined;
}

/** True when `id` names a catalog material. */
export function hasMaterial(id) {
  return typeof id === 'string' && catalog.has(id);
}

/** Frozen array of the frozen material RECORDS (not IDs), in catalog order. */
export function listMaterials() {
  return LIST;
}

/**
 * Adapter for registry.js's resolveRef(catalog, id) contract:
 * undefined = no such catalog; otherwise true/false for whether the id exists.
 */
export function resolveMaterialRef(catalogName, id) {
  if (catalogName !== 'material') return undefined;
  return hasMaterial(id);
}
