#!/usr/bin/env node
// S06 report for shipped F9B5 structures and explicitly mapped external references.
// This reports component masses; it does not assemble missing vehicle components.

import { readFileSync } from 'node:fs';
import { buildStructure, massReport } from '../src/parts/structures.js';
import { formatMassReport, sumMassReports } from '../src/parts/mass-layers.js';
import { isMain } from '../tools/lib/files.mjs';

const DATA_URL = new URL('../data/parts/f9b5-structures.json', import.meta.url);
const close = (a, b) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
const kg = (n) => Number.isFinite(n) ? n.toFixed(1) + ' kg' : 'n/a';
const signedKg = (n) => Number.isFinite(n) ? (n > 0 ? '+' : '') + n.toFixed(1) + ' kg' : 'n/a';
const percent = (model, expected) => expected > 0 ? (model - expected) / expected * 100 : null;
const fmtPercent = (n) => n === null ? 'n/a' : (n > 0 ? '+' : '') + n.toFixed(2) + '%';

function parseOptions(argv) {
  const options = { suggest: false, help: false };
  for (const arg of argv) {
    if (arg === '--suggest') options.suggest = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error('Unknown argument: ' + arg);
  }
  return options;
}

function loadData() {
  const data = JSON.parse(readFileSync(DATA_URL, 'utf8'));
  if (!data || !Array.isArray(data.parts) || !data.parts.length || !Array.isArray(data.references)) {
    throw new TypeError('Expected { parts: [...], references: [...] } in data/parts/f9b5-structures.json');
  }
  return data;
}

function buildReports(definitions) {
  const byId = new Map();
  const reports = [];
  for (const definition of definitions) {
    if (!definition || typeof definition.id !== 'string' || !definition.id.trim()) {
      throw new TypeError('Every shipped part must have a non-empty id');
    }
    if (byId.has(definition.id)) throw new Error('Duplicate shipped part id: ' + definition.id);
    let part;
    try {
      part = buildStructure(definition); // use declared schema defaults
    } catch (error) {
      throw new Error('Could not build "' + definition.id + '": ' + error.message);
    }
    const report = massReport(part);
    const l1 = report.layers.physical.totalKg;
    const l2 = report.layers.subsystems.totalKg;
    const l3 = report.layers.calibration?.residualKg ?? 0;
    if (![l1, l2, l3, report.modelKg, report.layeredKg, report.totalKg].every(Number.isFinite)) {
      throw new Error('Non-finite mass in report for ' + definition.id);
    }
    if (!close(report.modelKg, l1 + l2)) throw new Error('L1 + L2 invariant failed for ' + definition.id);
    if (!close(report.layeredKg, l1 + l2 + l3)) throw new Error('L1 + L2 + L3 invariant failed for ' + definition.id);
    if (!report.overridden && !close(report.totalKg, report.layeredKg)) {
      throw new Error('Un-overridden total does not equal layer sum for ' + definition.id);
    }
    byId.set(definition.id, report);
    reports.push(report);
  }
  return { byId, reports };
}

function mappedTotal(target, byId) {
  // Never infer vehicle membership from part names: require an explicit data mapping.
  if (target.components === undefined) return null;
  if (!Array.isArray(target.components) || !target.components.length) {
    throw new TypeError('Invalid empty components mapping for ' + target.id);
  }
  const reports = [];
  const multiplicity = Object.create(null);
  const seen = new Set();
  for (const item of target.components) {
    if (!item || typeof item.partId !== 'string' || !Number.isInteger(item.count) || item.count < 1) {
      throw new TypeError('Invalid component mapping in reference ' + target.id);
    }
    if (seen.has(item.partId)) throw new Error('Duplicate mapped component ' + item.partId + ' in ' + target.id);
    const report = byId.get(item.partId);
    if (!report) throw new Error('Unknown mapped component ' + item.partId + ' in ' + target.id);
    seen.add(item.partId);
    multiplicity[item.partId] = item.count;
    reports.push(report);
  }
  return sumMassReports(target.id, reports, { multiplicity });
}

function printPartReports(reports) {
  console.log('=== SHIPPED STRUCTURE PART REPORTS ===');
  console.log('Each part is built with its declared schema defaults.');
  for (const report of reports) {
    console.log('\n' + formatMassReport(report).join('\n'));
    const calibration = report.layers.calibration;
    if (calibration) {
      console.log('      source URL: ' + (calibration.sourceUrl || 'not recorded'));
      if (calibration.note) console.log('      note: ' + calibration.note);
    }
  }
}

const REFERENCE_KIND_LABELS = Object.freeze({
  'research-estimate': 'research estimate (not a SpaceX manufacturer specification)',
  'thesis-estimate': 'thesis engineering estimate (not a SpaceX manufacturer specification)',
  'not-established': 'not established',
});

function printReferences(references, byId) {
  console.log('\n=== EXTERNAL F9B5 REFERENCE COMPARISONS ===');
  console.log('Reference values are classified by evidence type. Only explicit component mappings are summed.');
  console.log('Unmapped vehicle totals are NOT COMPUTED, never zero.');
  for (const target of references) {
    if (!target || typeof target.id !== 'string') throw new TypeError('Reference entries require an id');
    if (target.massKg != null &&
        (typeof target.massKg !== 'number' || !Number.isFinite(target.massKg) || target.massKg < 0)) {
      throw new TypeError('Invalid reference mass for ' + target.id);
    }
    console.log('\n' + (target.name || target.id));
    const kind = REFERENCE_KIND_LABELS[target.referenceKind];
    if (!kind) throw new TypeError('Unknown referenceKind for ' + target.id + ': ' + target.referenceKind);
    if (target.referenceKind === 'not-established' && target.massKg != null) {
      throw new TypeError('not-established reference must not carry a massKg value: ' + target.id);
    }
    console.log('  Reference type: ' + kind);
    console.log('  Reference mass: ' + (target.massKg == null ? 'not established' : kg(target.massKg)));
    console.log('  Evidence: ' + (target.evidence || 'not established'));
    console.log('  Source: ' + (target.sourceUrl || 'not recorded'));
    if (target.coverage) console.log('  Coverage: ' + target.coverage);

    const total = mappedTotal(target, byId);
    if (!total) {
      console.log('  Model comparison: NOT COMPUTED — no explicit complete component mapping.');
      continue;
    }
    console.log('  Components: ' + total.rows.map((row) => row.id + ' x ' + row.count).join(', '));
    console.log('  L1 physical: ' + kg(total.physicalKg));
    console.log('  L2 subsystems: ' + kg(total.subsystemKg));
    console.log('  L3 residual: ' + signedKg(total.residualKg));
    const before = total.physicalKg + total.subsystemKg;
    const after = before + total.residualKg;
    console.log('  L1 + L2 model: ' + kg(before));
    console.log('  L1 + L2 + L3 model: ' + kg(after));
    if (typeof target.massKg === 'number' && target.massKg > 0) {
      console.log('  Difference before L3: ' + signedKg(before - target.massKg) +
        ' (' + fmtPercent(percent(before, target.massKg)) + ')');
      console.log('  Difference after L3: ' + signedKg(after - target.massKg) +
        ' (' + fmtPercent(percent(after, target.massKg)) + ')');
    } else {
      console.log('  Difference to reference: n/a');
    }
  }
}

function printSuggestions(reports) {
  console.log('=== SUGGESTED LAYER-3 RESIDUALS (READ-ONLY) ===');
  console.log('Suggested residual = expectedKg - (L1 + L2). Nothing is written to the data files.');
  let found = 0;
  for (const report of reports) {
    const c = report.layers.calibration;
    if (!c || c.expectedKg === null) continue;
    found += 1;
    console.log('\n' + report.id);
    console.log('  Expected: ' + kg(c.expectedKg));
    console.log('  Current L1 + L2: ' + kg(report.modelKg));
    console.log('  Stored L3 residual: ' + signedKg(c.residualKg));
    console.log('  Suggested L3 residual: ' + signedKg(c.suggestedResidualKg));
    console.log('  Evidence: ' + c.evidence);
    console.log('  Source: ' + (c.sourceUrl || 'not recorded'));
  }
  if (!found) console.log('No shipped part has an expectedKg calibration value.');
  console.log('\nVerify the reference mass and source before adopting a suggested residual.');
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseOptions(argv);
  if (opts.help) {
    console.log('Usage: node tests/mass-report.mjs [--suggest] [--help]');
    return;
  }
  const data = loadData();
  const { byId, reports } = buildReports(data.parts);
  if (opts.suggest) return printSuggestions(reports);
  console.log('F9B5 S06 MASS REPORT');
  console.log('Source: data/parts/f9b5-structures.json');
  console.log('Scope: shipped structures only; not a complete vehicle assembly.');
  printPartReports(reports);
  printReferences(data.references, byId);
  console.log('\nNOTE: Assumptions and unverified external references remain unverified. Missing tanks, engines and vehicle assembly are not synthesized.');
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error('mass-report failed: ' + (error?.stack || String(error)));
    process.exitCode = 1;
  }
}
