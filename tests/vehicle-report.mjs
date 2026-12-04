#!/usr/bin/env node
// S10 report: mass / COM / inertia / TWR / delta-v for every shipped vehicle.
// Usage: node tests/vehicle-report.mjs [vehicleId ...]   (exit code 1 if a target is out of tolerance)

import { loadVehicleData, buildAllVehicles } from './vehicle/vehicle-data.mjs';
import { formatSummary, summariseVehicle } from '../src/vehicle/vehicle-report.js';
import { isMain } from '../tools/lib/files.mjs';

function main() {
  const only = process.argv.slice(2);
  const data = loadVehicleData();
  let bad = 0;
  for (const built of buildAllVehicles(data)) {
    if (only.length && !only.includes(built.info.id)) continue;
    const summary = summariseVehicle(built);
    console.log(formatSummary(summary).join('\n') + '\n');
    bad += summary.targets.filter((t) => !t.ok).length;
  }
  if (bad > 0) {
    console.error(`${bad} target(s) out of tolerance`);
    process.exitCode = 1;
  }
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error('vehicle-report failed: ' + (error?.stack || String(error)));
    process.exitCode = 1;
  }
}
