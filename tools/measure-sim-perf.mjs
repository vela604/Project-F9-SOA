#!/usr/bin/env node
// S22 performance pass (Plan §10, §15): whole-simulation throughput, headless.
//
// Runs each reference rig several times and reports wall time, simulated ticks and ticks per
// second. There is no GPU work here; render cost is measured separately in the browser HUD.
//
// Usage: node tools/measure-sim-perf.mjs [runs] [--csv]

import { performance } from 'node:perf_hooks';
import { TICKS } from '../src/config/constants.js';
import { runAscent, runBoosterDrop, runStagedAscent } from '../src/sim/runner-node.js';

const args = process.argv.slice(2);
const runs = Number(args.find((arg) => !arg.startsWith('--')) ?? 3);
const csv = args.includes('--csv');
if (!Number.isSafeInteger(runs) || runs < 1) throw new RangeError(`runs must be a positive integer, got ${args[0]}`);

const CASES = Object.freeze([
  { name: 'ascent f9b5 (400 s)', run: () => runAscent({ vehicleId: 'f9b5', maxTicks: TICKS(400) }) },
  { name: 'staged ascent f9b5 (240 s)', run: () => runStagedAscent({ vehicleId: 'f9b5', maxTicks: TICKS(240) }) },
  { name: 'staged ascent fh (240 s)', run: () => runStagedAscent({ vehicleId: 'fh', maxTicks: TICKS(240) }) },
  { name: 'booster drop f9b5', run: () => runBoosterDrop({ vehicleId: 'f9b5' }) },
]);

const rows = [];
for (const entry of CASES) {
  const samples = [];
  let ticks = 0;
  for (let index = 0; index < runs; index += 1) {
    const started = performance.now();
    const result = entry.run();
    samples.push(performance.now() - started);
    ticks = result.ticks;
  }
  samples.sort((a, b) => a - b);
  const median = samples[Math.floor(samples.length / 2)];
  rows.push({ name: entry.name, ticks, runs, medianMs: median, bestMs: samples[0], ticksPerS: (ticks * 1000) / median });
}

const memory = process.memoryUsage();
if (csv) {
  console.log('case,ticks,runs,median_ms,best_ms,ticks_per_s');
  for (const row of rows) console.log(`${row.name},${row.ticks},${row.runs},${row.medianMs.toFixed(1)},${row.bestMs.toFixed(1)},${row.ticksPerS.toFixed(0)}`);
} else {
  console.log(`node ${process.version} · ${runs} run(s) per case · headless (no render)`);
  for (const row of rows) {
    console.log(`${row.name}: ${row.ticks} ticks · median ${row.medianMs.toFixed(1)} ms · best ${row.bestMs.toFixed(1)} ms · ${(row.ticksPerS / 1000).toFixed(1)}k ticks/s`);
  }
  console.log(`rss ${(memory.rss / 1048576).toFixed(0)} MiB · heap used ${(memory.heapUsed / 1048576).toFixed(0)} MiB`);
}
