// Headless simulation runner (S11). Node only: it reads the shipped JSON data files.
//
// A vehicle is built from data/vehicles/f9-vehicles.json with the S10 stack builder, one body is
// created, and the fixed-tick S11 core is advanced. The default is a pad hold at a launch site
// (zero motion relative to the rotating ground). `--free` releases the body at the same site
// position with zero ground-relative velocity; `--altitude` lifts it first.
//
// Usage:
//   node src/sim/runner-node.js [--vehicle f9b5] [--site launch-f9-fl] [--ticks 80]
//                               [--altitude M] [--theta0 RAD] [--free] [--no-j2]
//   node src/sim/runner-node.js --help
//
// Output: one JSON object (stable field order) so tools and tests can parse it.
// The run is deterministic: the same arguments give the same state hash.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { SECONDS, TICKS } from '../config/constants.js';
import { earthRotationAngle, siteToEci, siteToEciVelocity } from '../frames/frames.js';
import { createSitesRegistry } from '../world/sites.js';
import { buildVehicle } from '../vehicle/stack-builder.js';
import { createAeroBinding } from './aero-binding.js';
import { runScriptedAscent } from './ascent.js';
import { createSimulation, setPadHold, stepSimulation } from './core.js';
import { addBody, createBody, createSimState, hashState } from './state.js';

const VEHICLES_FILE = fileURLToPath(new URL('../../data/vehicles/f9-vehicles.json', import.meta.url));
const STRUCTURES_FILE = fileURLToPath(new URL('../../data/parts/f9b5-structures.json', import.meta.url));
const SITES_FILE = fileURLToPath(new URL('../../data/sites.json', import.meta.url));

/** Parse data/vehicles/f9-vehicles.json (or `file`). */
export function loadVehicleFile(file = VEHICLES_FILE) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** Parse the shipped structure definitions data/parts/f9b5-structures.json (or `file`). */
export function loadStructureDefinitionsNode(file = STRUCTURES_FILE) {
  return JSON.parse(readFileSync(file, 'utf8')).parts;
}

/** Parse data/sites.json (or `file`) into the pure sites registry. */
export function loadSitesFile(file = SITES_FILE) {
  return createSitesRegistry(JSON.parse(readFileSync(file, 'utf8')));
}

/**
 * Build a vehicle and run `ticks` fixed steps.
 * @param {object} [options]
 * @param {string} [options.vehicleId='f9b5']
 * @param {string} [options.siteId='launch-f9-fl']  any id from data/sites.json
 * @param {number} [options.ticks]                  whole ticks, default TICKS(1)
 * @param {number} [options.altitude=0]             ENU altitude of the COM above the site [m]
 * @param {number} [options.theta0=0]               Earth rotation angle at tick 0 [rad]
 * @param {boolean} [options.j2=true]
 * @param {boolean} [options.free=false]            false = pad hold; true = free body
 * @param {boolean} [options.aero=true]             attach the S09 aero adapter
 * @param {string} [options.vehicleFile]            override the vehicle data path
 * @param {string} [options.structuresFile]         override the structure definitions path
 * @param {string} [options.sitesFile]              override the sites data path
 */
export function runHeadless(options = {}) {
  const {
    vehicleId = 'f9b5',
    siteId = 'launch-f9-fl',
    ticks = TICKS(1),
    altitude = 0,
    theta0 = 0,
    j2 = true,
    free = false,
    aero = true,
    vehicleFile = VEHICLES_FILE,
    structuresFile = STRUCTURES_FILE,
    sitesFile = SITES_FILE,
  } = options;
  if (!Number.isSafeInteger(ticks) || ticks < 0) {
    throw new RangeError(`runHeadless: ticks must be a non-negative integer, got ${ticks}`);
  }
  if (!Number.isFinite(altitude)) throw new RangeError(`runHeadless: altitude must be finite, got ${altitude}`);

  const data = loadVehicleFile(vehicleFile);
  const structureDefinitions = loadStructureDefinitionsNode(structuresFile);
  const built = buildVehicle(data, vehicleId, { structureDefinitions });
  const site = loadSitesFile(sitesFile).get(siteId).frame;

  const theta = earthRotationAngle(0, theta0);
  const enu = Float64Array.of(0, 0, altitude);
  const r = siteToEci(new Float64Array(3), site, enu, theta);
  const v = siteToEciVelocity(new Float64Array(3), site, new Float64Array(3), enu, theta);

  const state = createSimState({ theta0 });
  const body = createBody({ id: vehicleId, assembly: built.assembly, r, v });
  addBody(state, body);

  const sim = createSimulation({ state, j2, aero: aero ? createAeroBinding() : null });
  if (!free) setPadHold(sim, body, { site, enu });
  for (let i = 0; i < ticks; i += 1) stepSimulation(sim);

  const props = built.assembly.massProperties();
  return {
    vehicleId,
    siteId,
    free,
    altitudeM: altitude,
    tick: state.tick,
    seconds: SECONDS(state.tick),
    massKg: props.mass,
    heightM: built.info.heightM,
    hash: hashState(state),
  };
}

/**
 * Build the vehicle and run the open-loop scripted ascent (G9, S12). With `separations: true`
 * the S13 multi-body ascent continues through staging, side-booster and fairing separations.
 * Returns a plain JSON summary; the S11 runHeadless() output is unchanged.
 */
export function runAscentHeadless(options = {}) {
  const {
    vehicleId = 'f9b5',
    siteId = 'launch-f9-fl',
    theta0 = 0,
    separations = false,
    vehicleFile = VEHICLES_FILE,
    structuresFile = STRUCTURES_FILE,
    sitesFile = SITES_FILE,
  } = options;

  const data = loadVehicleFile(vehicleFile);
  const structureDefinitions = loadStructureDefinitionsNode(structuresFile);
  const built = buildVehicle(data, vehicleId, { structureDefinitions });
  const site = loadSitesFile(sitesFile).get(siteId).frame;

  const { summary } = runScriptedAscent({ built, site, theta0, options: { separations } });
  return {
    vehicleId,
    siteId,
    ascent: true,
    separations,
    tick: summary.tick,
    seconds: summary.seconds,
    altitudeM: summary.altitudeM,
    speedMps: summary.speedMps,
    verticalSpeedMps: summary.verticalSpeedMps,
    massKg: summary.massKg,
    bodyCount: summary.bodyCount,
    stagingTick: summary.stagingTick,
    mecoTick: summary.mecoTick,
    sideBoosterSeparationTick: summary.sideBoosterSeparationTick,
    fairingSplitTick: summary.fairingSplitTick,
    reachedStaging: summary.reachedStaging,
    separationOk: summary.separationOk,
    selfCheckOk: summary.selfCheck?.ok ?? null,
    eventTypes: summary.eventTypes,
    hash: summary.hash,
  };
}

function usage() {
  return [
    'Usage: node src/sim/runner-node.js [options]',
    '',
    '  --vehicle ID    vehicle from data/vehicles/f9-vehicles.json (default f9b5)',
    '  --site ID       site from data/sites.json (default launch-f9-fl)',
    '  --ticks N       fixed steps to run (default TICKS(1))',
    '  --altitude M    COM ENU altitude above the site [m] (default 0)',
    '  --theta0 RAD    Earth rotation angle at tick 0 (default 0)',
    '  --free          free body instead of pad hold',
    '  --ascent        run the S12 open-loop scripted ascent to staging conditions (G9)',
    '  --separations   with --ascent: continue through staging, side-booster and fairing separations (S13)',
    '  --no-j2         point-mass gravity instead of central + J2',
    '  --no-aero       do not attach the S09 aero adapter',
    '  --help          print this text',
  ].join('\n');
}

/** Parse CLI arguments into runHeadless options. Throws on an unknown flag. */
export function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--free') options.free = true;
    else if (arg === '--ascent') options.ascent = true;
    else if (arg === '--separations') options.separations = true;
    else if (arg === '--no-j2') options.j2 = false;
    else if (arg === '--no-aero') options.aero = false;
    else if (arg === '--vehicle') options.vehicleId = argv[(i += 1)];
    else if (arg === '--site') options.siteId = argv[(i += 1)];
    else if (arg === '--ticks') options.ticks = Number(argv[(i += 1)]);
    else if (arg === '--altitude') options.altitude = Number(argv[(i += 1)]);
    else if (arg === '--theta0') options.theta0 = Number(argv[(i += 1)]);
    else throw new Error(`unknown argument "${arg}" (try --help)`);
  }
  return options;
}

function isMain() {
  const entry = process.argv[1];
  return typeof entry === 'string' && path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
}

if (isMain()) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log(usage());
    } else {
      delete options.help;
      const ascent = options.ascent === true;
      delete options.ascent;
      console.log(JSON.stringify(ascent ? runAscentHeadless(options) : runHeadless(options)));
    }
  } catch (error) {
    console.error(`runner-node: ${error?.message ?? error}`);
    process.exitCode = 1;
  }
}

export { runBatch } from './batch-node.js';
