// Three-layer mass model (Plan §5). Pure data in, frozen report out; no part knowledge.
//
//   Layer 1  physical      mass the physics explains (wall from load/pressure, stiffeners ...)
//   Layer 2  subsystems    named masses (separation hardware, harness, footpads ...), each
//                          with a model value and an optional `massOverrideKg` (published real value)
//   Layer 3  calibration   what physics does not explain, as ONE named correction per part
//                          type: { reference, expectedKg, residualKg, errorPct }
//
// A part-level `massOverrideKg` replaces the TOTAL (all layers are still reported so the
// disagreement stays visible). Every number says which layer and which source produced it.
//
// errorPct is (model - expected) / expected * 100, where expected is the published value:
// Layer 1 never includes the residual; layeredKg = physical + subsystems + residual exactly once.
//   errorPctBeforeResidual uses layers 1+2 only (how good the physics is),
//   errorPctAfterResidual uses layers 1+2+3 (how well the stored correction still fits).

const nonNegative = (value, name) => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name}: must be a finite number >= 0, got ${value}`);
  }
  return value;
};

const finite = (value, name) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`${name}: must be a finite number, got ${value}`);
  }
  return value;
};

const pct = (model, expected) => (expected > 0 ? ((model - expected) / expected) * 100 : null);

/** Residual that makes `modelKg` match a published `expectedKg` (may be negative). */
export function computeResidual(modelKg, expectedKg) {
  nonNegative(modelKg, 'computeResidual.modelKg');
  nonNegative(expectedKg, 'computeResidual.expectedKg');
  return expectedKg - modelKg;
}

/**
 * @param {object} input
 * @param {string} input.id
 * @param {{name:string, massKg:number, basis:string}[]} input.physical        layer 1
 * @param {{name:string, massKg:number, basis:string, massOverrideKg?:number}[]} [input.subsystems]  layer 2
 * @param {{reference:string, expectedKg:number|null, residualKg:number, sourceUrl?:string|null,
 *          evidence?:string, note?:string}|null} [input.calibration]                              layer 3
 * @param {number} [input.massOverrideKg]  part-level published value; replaces the total
 */
export function buildMassReport({ id, physical = [], subsystems = [], calibration = null, massOverrideKg } = {}) {
  if (typeof id !== 'string' || id.length === 0) throw new TypeError('buildMassReport.id: must be a non-empty string');
  if (!Array.isArray(physical) || !Array.isArray(subsystems)) throw new TypeError(`mass report "${id}": layers must be arrays`);

  const l1 = physical.map((item, i) => Object.freeze({
    name: String(item.name),
    massKg: nonNegative(item.massKg, `mass report "${id}".physical[${i}].massKg`),
    basis: String(item.basis ?? ''),
  }));
  const physicalKg = l1.reduce((sum, item) => sum + item.massKg, 0);

  const l2 = subsystems.map((item, i) => {
    const modelKg = nonNegative(item.massKg, `mass report "${id}".subsystems[${i}].massKg`);
    const overridden = item.massOverrideKg !== undefined;
    const effectiveKg = overridden ? nonNegative(item.massOverrideKg, `mass report "${id}".subsystems[${i}].massOverrideKg`) : modelKg;
    return Object.freeze({
      name: String(item.name),
      modelKg,
      massKg: effectiveKg,
      source: overridden ? 'override' : 'model',
      basis: String(item.basis ?? ''),
    });
  });
  const subsystemKg = l2.reduce((sum, item) => sum + item.massKg, 0);
  const modelKg = physicalKg + subsystemKg;

  let l3 = null;
  if (calibration) {
    const expectedKg = calibration.expectedKg === null || calibration.expectedKg === undefined
      ? null
      : nonNegative(calibration.expectedKg, `mass report "${id}".calibration.expectedKg`);
    const residualKg = finite(calibration.residualKg ?? 0, `mass report "${id}".calibration.residualKg`);
    if (modelKg + residualKg < 0) throw new RangeError(`mass report "${id}": residual ${residualKg} kg makes the total negative`);
    l3 = Object.freeze({
      reference: String(calibration.reference ?? ''),
      expectedKg,
      residualKg,
      suggestedResidualKg: expectedKg === null ? null : expectedKg - modelKg,
      errorPctBeforeResidual: expectedKg === null ? null : pct(modelKg, expectedKg),
      errorPctAfterResidual: expectedKg === null ? null : pct(modelKg + residualKg, expectedKg),
      sourceUrl: calibration.sourceUrl ?? null,
      evidence: String(calibration.evidence ?? 'not established'),
      note: String(calibration.note ?? ''),
      // how the part's mass properties spread this residual (set by the part builder)
      distribution: String(calibration.distribution ?? 'not stated'),
    });
  }

  const layeredKg = modelKg + (l3 ? l3.residualKg : 0);
  const overridden = massOverrideKg !== undefined;
  const totalKg = overridden ? nonNegative(massOverrideKg, `mass report "${id}".massOverrideKg`) : layeredKg;

  return Object.freeze({
    id,
    layers: Object.freeze({
      physical: Object.freeze({ items: Object.freeze(l1), totalKg: physicalKg }),
      subsystems: Object.freeze({ items: Object.freeze(l2), totalKg: subsystemKg }),
      calibration: l3,
    }),
    modelKg,
    layeredKg,
    totalKg,
    overridden,
    massOverrideKg: overridden ? totalKg : null,
  });
}

/** Sum several reports (e.g. stage = skirt + interstage + ...) keeping every part visible. */
export function sumMassReports(id, reports, { multiplicity = {} } = {}) {
  if (!Array.isArray(reports) || reports.length === 0) throw new TypeError('sumMassReports: reports must be a non-empty array');
  const rows = reports.map((report) => {
    const count = multiplicity[report.id] ?? 1;
    if (!Number.isInteger(count) || count < 1) throw new RangeError(`sumMassReports: multiplicity of "${report.id}" must be an integer >= 1`);
    return Object.freeze({
      id: report.id,
      count,
      physicalKg: report.layers.physical.totalKg * count,
      subsystemKg: report.layers.subsystems.totalKg * count,
      residualKg: (report.layers.calibration?.residualKg ?? 0) * count,
      totalKg: report.totalKg * count,
      overridden: report.overridden,
    });
  });
  const sum = (key) => rows.reduce((total, row) => total + row[key], 0);
  return Object.freeze({
    id,
    rows: Object.freeze(rows),
    physicalKg: sum('physicalKg'),
    subsystemKg: sum('subsystemKg'),
    residualKg: sum('residualKg'),
    totalKg: sum('totalKg'),
  });
}

const kg = (value) => `${value.toFixed(1)} kg`;

/** Human-readable lines for one report (used by tests/mass-report.mjs). */
export function formatMassReport(report) {
  const lines = [`${report.id}: total ${kg(report.totalKg)}${report.overridden ? ' (OVERRIDDEN)' : ''}`];
  lines.push(`  L1 physical   ${kg(report.layers.physical.totalKg)}`);
  for (const item of report.layers.physical.items) lines.push(`      ${item.name}: ${kg(item.massKg)}  [${item.basis}]`);
  lines.push(`  L2 subsystems ${kg(report.layers.subsystems.totalKg)}`);
  for (const item of report.layers.subsystems.items) lines.push(`      ${item.name}: ${kg(item.massKg)}  [${item.source}; ${item.basis}]`);
  const c = report.layers.calibration;
  if (c) {
    const fmt = (v) => (v === null ? 'n/a' : `${v.toFixed(1)} %`);
    lines.push(`  L3 residual   ${kg(c.residualKg)}  ref: ${c.reference}`);
    lines.push(`      expected ${c.expectedKg === null ? 'not established' : kg(c.expectedKg)}; error before residual ${fmt(c.errorPctBeforeResidual)}, after ${fmt(c.errorPctAfterResidual)}; evidence: ${c.evidence}`);
  } else {
    lines.push('  L3 residual   none');
  }
  return lines;
}
