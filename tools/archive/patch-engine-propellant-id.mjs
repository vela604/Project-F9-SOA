#!/usr/bin/env node
// S08b: add machine-readable `propellantId` to liquid bipropellant engine records in
// src/parts/engine-data.js. Data-driven, idempotent, exact-match only. Run from the repo root:
//   node tools/patch-engine-propellant-id.mjs [--dry]
// It inserts `propellantId: '<id>',` on the line after each `propellant: 'LOX/RP-1',` (rp1-lox)
// or `propellant: 'LOX/CH4',` (ch4-lox) line. Cold gas ('N2 (cold gas)') is left untouched.
import fs from 'node:fs';

const FILE = 'src/parts/engine-data.js';
const MAP = [["propellant: 'LOX/RP-1',", 'rp1-lox'], ["propellant: 'LOX/CH4',", 'ch4-lox']];
const dry = process.argv.includes('--dry');
const lines = fs.readFileSync(FILE, 'utf8').split('\n');
const out = [];
const counts = {};
for (let i = 0; i < lines.length; i += 1) {
  out.push(lines[i]);
  const hit = MAP.find(([needle]) => lines[i].trim() === needle);
  if (!hit) continue;
  if (/propellantId\s*:/.test(lines[i + 1] ?? '')) continue; // already patched
  const indent = lines[i].match(/^\s*/)[0];
  out.push(`${indent}propellantId: '${hit[1]}',`);
  counts[hit[1]] = (counts[hit[1]] ?? 0) + 1;
}
console.log('inserted:', JSON.stringify(counts));
if (!dry) fs.writeFileSync(FILE, out.join('\n'));
