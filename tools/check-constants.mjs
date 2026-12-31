#!/usr/bin/env node
// Fails when code outside src/config/constants.js repeats a value that belongs there
// (Plan §4.2).  Usage: node tools/check-constants.mjs [--root DIR]
//
// Scanned: src/**/*.{js,mjs,html (inline scripts)} and tools/**/*.mjs.
// Not scanned: tests/ (holds expected values) and src/data/*.json (part and vehicle data).
// Only numeric literals count; comments, strings and regexes are ignored.
//
// Two kinds of match:
//   physical  every number exported under G0, R_GAS, EARTH, SOLAR, AIR. A literal with at
//             least MIN_DIGITS significant digits matches if it equals the constant
//             rounded to that many digits (so 3.986e14 and 9.81 are caught).
//   time      exact value of SIM_HZ or DT, plus the rates listed in PLAN_TIME_LITERALS,
//             which stay suspicious after SIM_HZ changes. Applied to src/ only, except
//             units.js: tool code and unit factors hold unrelated numbers (HTTP 200,
//             1000 m) that a new SIM_HZ must not turn into failures.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as C from '../src/config/constants.js';
import { REPO_ROOT, argValue, isMain, listFiles, relPosix } from './lib/files.mjs';
import { tokenize } from './lib/js-lex.mjs';

const EXEMPT = new Set(['src/config/constants.js']);
const NO_TIME_CHECK = new Set(['src/config/units.js']);
const PHYSICAL_EXPORTS = ['G0', 'R_GAS', 'EARTH', 'SOLAR', 'AIR'];
// Written as strings so this file passes its own scan.
const PLAN_TIME_LITERALS = ['80', '0.0125'];
const MIN_DIGITS = 3;
const FLOAT_SLACK = 1e-12;
// Numeric literals that merely coincide with a simulation rate but are a local sampling
// resolution. Kept to an exact file + literal + line shape so an accidental SIM_HZ copy in the
// same file is still caught.
const CONTEXT_ALLOW = [
  {
    file: 'src/render/models/vehicle-mesh.js',
    literal: '80',
    line: /^\s*const samples = 80;\s*$/,
  },
];

function numericLeaves(name, value) {
  if (typeof value === 'number') return [{ name, value }];
  return Object.entries(value).flatMap(([key, child]) => numericLeaves(`${name}.${key}`, child));
}

const PHYSICAL = PHYSICAL_EXPORTS.flatMap((name) => numericLeaves(name, C[name]));
const TIME = [
  { name: 'SIM_HZ', value: C.SIM_HZ },
  { name: 'DT', value: C.DT },
  ...PLAN_TIME_LITERALS.map((text) => ({ name: 'a simulation rate or step', value: Number(text) })),
];

const same = (a, b) => Math.abs(a - b) <= FLOAT_SLACK * Math.abs(b);

/** Significant digits of a decimal literal as written. */
export function significantDigits(text) {
  const clean = text.replace(/_/g, '').replace(/n$/, '');
  const mantissa = clean.split(/[eE]/)[0].replace('.', '');
  return mantissa.replace(/^0+/, '').replace(/0+$/, '').length;
}

/**
 * Name of the constant that numeric literal `text` duplicates, or null.
 * Hex, binary and octal literals are bit patterns, not physical values: never matched.
 * `time: false` skips the simulation rate/step matches.
 */
export function matchLiteral(text, { time = true } = {}) {
  if (/^0[xXbBoO]/.test(text)) return null;
  const value = Number(text.replace(/_/g, '').replace(/n$/, ''));
  if (value === 0) return null;
  const rate = time ? TIME.find((c) => same(value, c.value)) : undefined;
  if (rate) return rate.name;
  const digits = significantDigits(text);
  if (digits < MIN_DIGITS) return null;
  const physical = PHYSICAL.find((c) => same(value, Number(c.value.toPrecision(digits))));
  return physical ? physical.name : null;
}

/** Code blocks of a file: the whole file for JS, each inline script for HTML. */
function codeBlocks(file, source) {
  if (path.extname(file) !== '.html') return [{ code: source, firstLine: 1 }];
  const blocks = [];
  for (const m of source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/type\s*=\s*["'](?:application\/json|importmap)["']/i.test(m[1])) continue;
    const start = m.index + m[0].indexOf('>') + 1;
    blocks.push({ code: m[2], firstLine: source.slice(0, start).split('\n').length });
  }
  return blocks;
}

/** Scan a repo. Returns { scanned, problems: [{ file, line, text }] }. */
export function checkConstants(root = REPO_ROOT) {
  const files = [
    ...listFiles(path.join(root, 'src'), ['.js', '.mjs', '.html']),
    ...listFiles(path.join(root, 'tools'), ['.mjs', '.js']),
  ].filter((file) => !EXEMPT.has(relPosix(root, file)));

  const problems = [];
  for (const file of files) {
    const rel = relPosix(root, file);
    const time = rel.startsWith('src/') && !NO_TIME_CHECK.has(rel);
    for (const { code, firstLine } of codeBlocks(file, readFileSync(file, 'utf8'))) {
      let tokens;
      try {
        tokens = tokenize(code);
      } catch (error) {
        problems.push({ file: rel, line: firstLine, text: `cannot scan: ${error.message}` });
        continue;
      }
      const lines = code.split('\n');
      for (const token of tokens) {
        if (token.type !== 'num') continue;
        const name = matchLiteral(token.value, { time });
        if (name === null) continue;
        const lineText = lines[token.line - 1] ?? '';
        const allowed = CONTEXT_ALLOW.some((entry) => (
          entry.file === rel && entry.literal === token.value && entry.line.test(lineText)
        ));
        if (allowed) continue;
        problems.push({
          file: rel,
          line: firstLine + token.line - 1,
          text: `literal ${token.value} duplicates ${name}; import it from src/config/constants.js`,
        });
      }
    }
  }
  return { scanned: files.length, problems };
}

if (isMain(import.meta.url)) {
  const root = path.resolve(argValue(process.argv, 'root', REPO_ROOT));
  const { scanned, problems } = checkConstants(root);
  for (const p of problems) console.error(`${p.file}:${p.line}  ${p.text}`);
  if (scanned === 0) console.error(`check-constants: no files found under ${root}`);
  const failed = problems.length > 0 || scanned === 0;
  console.log(`check-constants: ${failed ? 'FAIL' : 'OK'} (${scanned} files, ${problems.length} problems)`);
  process.exitCode = failed ? 1 : 0;
}
