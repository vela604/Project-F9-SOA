/**
 * S15 ready-made flight scenarios.
 *
 * A scenario is a complete, deterministic rig: built vehicle, body, feed, simulation and a flight
 * session with the S14 hardware/contact wiring. Scenarios are pure ECMAScript: the caller supplies
 * the parsed vehicle data and the sites registry (the Node entry point loads the JSON files), so
 * `src/` stays free of file I/O.
 *
 * Intended use: jump straight to an interesting flight phase instead of replaying the ascent, and
 * pair with `createSnapshot()` / `fastForward()` for tests, the UI and the later cheat panel.
 */

import { TICKS } from '../config/constants.js';
import { DEG } from '../config/units.js';
import * as quat from '../math/quat.js';
import * as mat3 from '../math/mat3.js';
import { earthRotationAngle, siteToEci, siteToEciVelocity, siteToEciVector } from '../frames/frames.js';
import { buildVehicle, createVehicleFeed } from '../vehicle/stack-builder.js';
import { createAeroBinding } from './aero-binding.js';
import { cheatSetOrbit } from './cheat.js';
import { createSimulation, setPadHold, stepSimulation } from './core.js';
import { createFlightSession } from './session.js';
import { addBody, createBody, createSimState, refreshMassProperties } from './state.js';

export const SCENARIO_IDS = Object.freeze([
  'pad-ready',
  'mid-ascent',
  'staging-gate',
  'apogee',
  'entry-interface',
  'orbit',
  'landing-approach',
]);

export class ScenarioError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ScenarioError';
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new ScenarioError(code, message);
};
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function quaternionFromEnu(site, theta, pitchRad) {
  const e1 = siteToEciVector(new Float64Array(3), site, Float64Array.of(1, 0, 0), theta);
  const e2 = siteToEciVector(new Float64Array(3), site, Float64Array.of(0, 1, 0), theta);
  const e3 = siteToEciVector(new Float64Array(3), site, Float64Array.of(0, 0, 1), theta);
  const qEnu = quat.fromMat3(new Float64Array(4), mat3.fromColumns(mat3.create(), e1, e2, e3));
  const qPitch = quat.fromAxisAngle(new Float64Array(4), Float64Array.of(0, 1, 0), pitchRad);
  const out = new Float64Array(4);
  quat.multiply(out, qEnu, qPitch);
  return quat.normalize(out, out);
}

function scenarioOptions(options) {
  if (!isObject(options)) fail('bad_option', 'createScenario: options must be an object');
  if (!isObject(options.data)) fail('missing_data', 'createScenario: pass parsed vehicle data in options.data ({ vehicles, structures })');
  if (!options.sites || typeof options.sites.get !== 'function') fail('missing_sites', 'createScenario: pass a sites registry in options.sites');
  return options;
}

function buildRig({ options, site, vehicleId, altitudeM, velocityEnu, pitchRad, padHold, loadFraction }) {
  const data = options.data;
  const vehicles = data.vehicles ?? data;
  const structures = data.structures ?? options.structureDefinitions ?? [];
  const built = buildVehicle(vehicles, vehicleId, { structureDefinitions: structures });
  const theta0 = options.theta0 ?? 0;
  const theta = earthRotationAngle(0, theta0);
  // `altitudeM` is the altitude of the structural root (aft skirt plane) above the site, so a
  // landing scenario starts with the feet clear of the ground regardless of the stack's COM height.
  const comZ = built.assembly.massProperties().centerOfMass[2];
  const enu = Float64Array.of(0, 0, padHold ? 0 : altitudeM + comZ);
  const r = siteToEci(new Float64Array(3), site, enu, theta);
  const v = siteToEciVelocity(new Float64Array(3), site, velocityEnu, enu, theta);
  const state = createSimState({ theta0 });
  const body = createBody({ id: built.info.id ?? vehicleId, assembly: built.assembly, r, v });
  body.q.set(quaternionFromEnu(site, theta, pitchRad));
  addBody(state, body);

  const feed = createVehicleFeed(built.assembly, built.info);
  const sim = createSimulation({ state, aero: createAeroBinding() });
  if (padHold) setPadHold(sim, body, { site, enu, anchor: 'root' });
  if (loadFraction !== null) {
    feed.loadMaster(loadFraction);
    refreshMassProperties(body);
  }
  const session = createFlightSession(sim, { bodyId: body.id, feed, sites: options.sites, hardware: true });
  // S16 carryover: grid-fin deflections commanded inside a scenario must feed the aero model.
  sim.config.aero = session.createAeroBinding();
  return { built, body, feed, sim, session, theta0 };
}

function stageEngineIds(built, stage) {
  const ids = [];
  for (const part of built.assembly.nodes.values()) {
    if (part.capabilities?.stage === stage && part.capabilities?.resolvedEngine) ids.push(part.id);
  }
  return ids.sort();
}

function attachLandingRcs(session, body, options) {
  const stationZ = options.rcsStationZ ?? 42;
  const overrides = isObject(options.rcsOverrides) ? options.rcsOverrides : {};
  session.attachRcs(body.id, options.rcsLayoutId ?? 'generic-gn2-acs-reference', stationZ, overrides);
}

/**
 * Create one scenario.
 * @param {string} id  one of SCENARIO_IDS
 * @param {object} options
 * @param {object} options.data      parsed vehicles data ({ vehicles, structures }) — required
 * @param {object} options.sites     createSitesRegistry() result — required
 * @param {string} [options.vehicleId='f9b5']
 * @param {string} [options.siteId]  scenario-specific default
 * @param {number} [options.theta0=0]
 * @param {number} [options.altitudeM]  override the scenario altitude
 * @returns {{id:string, vehicleId:string, sim:object, session:object, feed:object, sites:object, built:object, meta:object}}
 */
export function createScenario(id, options = {}) {
  if (!SCENARIO_IDS.includes(id)) fail('unknown_scenario', `createScenario: unknown scenario "${String(id)}"; expected ${SCENARIO_IDS.join(', ')}`);
  const opts = scenarioOptions(options);
  const vehicleId = opts.vehicleId ?? 'f9b5';
  const sites = opts.sites;

  let siteId = opts.siteId ?? 'launch-f9-fl';
  let altitudeM = 0;
  let velocityEnu = [0, 0, 0];
  let pitchRad = 0;
  let padHold = false;
  let loadFraction = null;
  let preRollTicks = 0;
  let igniteStage = null;
  let attachRcs = false;
  let orbit = null;
  let meta = {};

  switch (id) {
    case 'pad-ready':
      siteId = opts.siteId ?? 'launch-f9-fl';
      padHold = true;
      break;
    case 'mid-ascent':
      siteId = opts.siteId ?? 'launch-f9-fl';
      altitudeM = opts.altitudeM ?? 25000;
      velocityEnu = [650, 0, 600];
      pitchRad = Math.atan2(650, 600);
      loadFraction = 0.45;
      preRollTicks = TICKS(2);
      igniteStage = 's1';
      break;
    case 'staging-gate':
      siteId = opts.siteId ?? 'launch-f9-fl';
      altitudeM = opts.altitudeM ?? 62000;
      velocityEnu = [1950, 0, 650];
      pitchRad = Math.atan2(1950, 650);
      loadFraction = 0.12;
      break;
    case 'apogee':
      siteId = opts.siteId ?? 'launch-f9-fl';
      altitudeM = opts.altitudeM ?? 100000;
      velocityEnu = [1400, 0, 0];
      pitchRad = Math.PI / 2;
      loadFraction = 0.10;
      attachRcs = true;
      break;
    case 'entry-interface':
      siteId = opts.siteId ?? 'launch-f9-fl';
      altitudeM = opts.altitudeM ?? 100000;
      velocityEnu = [1600, 0, -1200];
      pitchRad = Math.atan2(1600, -1200);
      loadFraction = 0.08;
      attachRcs = true;
      break;
    case 'orbit':
      siteId = opts.siteId ?? 'launch-f9-fl';
      altitudeM = opts.altitudeM ?? 250000;
      loadFraction = 0.50;
      orbit = {
        altitudeM,
        inclinationRad: opts.inclinationRad ?? 28.5 * DEG,
        eccentricity: opts.eccentricity ?? 0,
      };
      break;
    case 'landing-approach':
      siteId = opts.siteId ?? 'lz-fl-1';
      altitudeM = opts.altitudeM ?? 120;
      velocityEnu = [0, 0, opts.descentSpeedMps ?? -25];
      pitchRad = 0;
      loadFraction = 0.05;
      attachRcs = true;
      break;
    default:
      fail('unknown_scenario', `createScenario: unhandled scenario "${id}"`);
  }

  const site = sites.get(siteId).frame;
  const rig = buildRig({ options: opts, site, vehicleId, altitudeM, velocityEnu, pitchRad, padHold, loadFraction });

  if (orbit) cheatSetOrbit(rig.session, rig.body, orbit);
  if (attachRcs) attachLandingRcs(rig.session, rig.body, opts);
  if (igniteStage) {
    for (const engineId of stageEngineIds(rig.built, igniteStage)) {
      rig.session.send({ type: 'engine.ignite', source: 'script', bodyId: rig.body.id, engineId, throttle: 1 });
    }
  }
  for (let i = 0; i < preRollTicks; i += 1) stepSimulation(rig.sim);

  meta = { scenario: id, siteId, altitudeM, vehicleId };
  return { id, vehicleId, body: rig.body, sim: rig.sim, session: rig.session, feed: rig.feed, sites, data: opts.data, built: rig.built, meta };
}
