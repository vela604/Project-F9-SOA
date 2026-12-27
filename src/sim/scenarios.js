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
import { createRunManifest, hashVehicleSummary } from './manifest.js';
import { createFlightSession } from './session.js';
import { DEFAULT_BOOSTER_RCS_OVERRIDES } from './hardware.js';
import { addBody, createBody, createSimState, refreshMassProperties } from './state.js';
import { createEphemeris } from '../world/ephemeris.js';
import { createWind } from '../world/wind.js';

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

function buildRig({ options, scenarioId, site, vehicleId, altitudeM, velocityEnu, pitchRad, padHold, loadFraction, boosterOnly = false }) {
  const data = options.data;
  const vehicles = data.vehicles ?? data;
  const structures = data.structures ?? options.structureDefinitions ?? [];
  const built = buildVehicle(vehicles, vehicleId, { structureDefinitions: structures });
  if (boosterOnly) {
    // Drop the upper stage (and everything attached above the interstage) before building the
    // simulation body, feed and session: landing-approach is a booster-only flight.
    let upperRoot = built.assembly.nodes.has('s2-skirt') ? 's2-skirt' : null;
    if (upperRoot === null) {
      const interstage = built.assembly.nodes.get('interstage');
      if (interstage) {
        for (const child of interstage.children.values()) {
          if (child.capabilities?.stage !== 's1') { upperRoot = child.id; break; }
        }
      }
    }
    if (upperRoot) built.assembly.detach(upperRoot);
    built.info.parts = built.info.parts.filter((part) => built.assembly.nodes.has(part.id));
  }
  const ephemeris = options.ephemeris
    ?? (options.jd0 !== undefined ? createEphemeris({ jd0: options.jd0 }) : null);
  const theta0 = options.theta0 ?? ephemeris?.theta0 ?? 0;
  const manifest = createRunManifest({
    scenarioId,
    vehicleId,
    epochJd: options.jd0,
    theta0,
    sites: options.sites,
    wind: options.wind,
    windSeed: options.windSeed,
    deltaT: options.deltaT,
    dispersions: options.dispersions,
    hardwareOverrides: options.hardwareOverrides,
    j2: options.j2,
    faults: options.faults,
    assumptions: options.assumptions,
    vehicleHash: hashVehicleSummary(built),
  });
  const theta = earthRotationAngle(0, theta0);
  // `altitudeM` is the altitude of the structural root (aft skirt plane) above the site, so a
  // landing scenario starts with the feet clear of the ground regardless of the stack's COM height.
  const comZ = built.assembly.massProperties().centerOfMass[2];
  const enu = Float64Array.of(0, 0, padHold ? 0 : altitudeM + comZ);
  const r = siteToEci(new Float64Array(3), site, enu, theta);
  const dv = manifest.dispersions.initialVelocityMps;
  const velocityEnuEffective = dv
    ? [velocityEnu[0] + dv[0], velocityEnu[1] + dv[1], velocityEnu[2] + dv[2]]
    : velocityEnu;
  const v = siteToEciVelocity(new Float64Array(3), site, velocityEnuEffective, enu, theta);
  const state = createSimState({ theta0 });
  const body = createBody({ id: built.info.id ?? vehicleId, assembly: built.assembly, r, v });
  const initialAttitude = manifest.dispersions.initialAttitudeRad;
  let qDisp = null;
  if (initialAttitude) {
    const qx = quat.fromAxisAngle(new Float64Array(4), Float64Array.of(1, 0, 0), initialAttitude[0]);
    const qy = quat.fromAxisAngle(new Float64Array(4), Float64Array.of(0, 1, 0), initialAttitude[1]);
    const qz = quat.fromAxisAngle(new Float64Array(4), Float64Array.of(0, 0, 1), initialAttitude[2]);
    qDisp = new Float64Array(4);
    quat.multiply(qDisp, qx, qy);
    quat.multiply(qDisp, qDisp, qz);
    quat.renormalize(qDisp, qDisp);
  }
  body.q.set(quaternionFromEnu(site, theta, pitchRad));
  if (qDisp) {
    quat.multiply(body.q, body.q, qDisp);
    quat.renormalize(body.q, body.q);
  }
  body.massScale = manifest.dispersions.massScale ?? 1;
  refreshMassProperties(body);
  addBody(state, body);

  const feed = createVehicleFeed(built.assembly, built.info);
  const wind = simulationWind(manifest, options.wind);
  const sim = createSimulation({
    state,
    aero: createAeroBinding(),
    wind,
    deltaT: manifest.deltaT,
    j2: manifest.j2,
    thrustScale: manifest.dispersions.thrustScale ?? 1,
    windScale: manifest.dispersions.windScale ?? 1,
  });
  sim.manifest = manifest;
  if (padHold) {
    let qRel;
    if (qDisp) {
      const qPitch = quat.fromAxisAngle(new Float64Array(4), Float64Array.of(0, 1, 0), pitchRad);
      qRel = new Float64Array(4);
      quat.multiply(qRel, qPitch, qDisp);
      quat.renormalize(qRel, qRel);
    }
    setPadHold(sim, body, { site, enu, anchor: 'root', ...(qRel ? { qRel } : {}) });
  }
  if (loadFraction !== null) {
    feed.loadMaster(loadFraction);
    refreshMassProperties(body);
  }
  const session = createFlightSession(sim, {
    bodyId: body.id,
    feed,
    sites: options.sites,
    hardware: true,
    ...(options.recorder ? { recorder: options.recorder } : {}),
    ...(options.contact ? { contact: options.contact } : {}),
  });
  // S16 carryover: grid-fin deflections commanded inside a scenario must feed the aero model.
  sim.config.aero = session.createAeroBinding();
  return { built, body, feed, sim, session, theta0, ephemeris, manifest };
}

/**
 * Translate the normalized manifest wind record into a `createWind()` config. The manifest keeps
 * only the run-defining summary; raw profile/gust/shear blocks are passed through when supplied.
 */
function simulationWind(manifest, rawWind) {
  const wind = manifest.wind;
  if (wind.mode === 'calm' || wind.mode === 'none') return createWind({ mode: 'none' });
  if (wind.mode === 'steady') {
    const source = isObject(rawWind) ? rawWind : {};
    return createWind({
      ...source,
      mode: 'steady',
      seed: wind.seed,
      steady: { speed: wind.baseSpeedMps, from: wind.directionRad },
    });
  }
  const source = isObject(rawWind) ? rawWind : {};
  return createWind({
    ...source,
    mode: wind.mode,
    seed: wind.seed,
    ...(wind.profile ? { profile: wind.profile } : {}),
    ...(wind.gust ? { gust: wind.gust } : {}),
    ...(wind.shear ? { shear: wind.shear } : {}),
  });
}

function stageEngineIds(built, stage) {
  const ids = [];
  for (const part of built.assembly.nodes.values()) {
    if (part.capabilities?.stage === stage && part.capabilities?.resolvedEngine) ids.push(part.id);
  }
  return ids.sort();
}

function attachLandingRcs(session, body, options, stationZ) {
  // Keep explicit overrides working, but never clobber an RCS system already provisioned from
  // vehicle data (`capabilities.rcsSystem`) with its live GN2 tank mass binding.
  if (options.rcsLayoutId === undefined && options.rcsOverrides === undefined && options.rcsStationZ === undefined) return;
  const ctrl = session.hardware?.get(body.id);
  const z = options.rcsStationZ ?? stationZ;
  const overrides = isObject(options.rcsOverrides) ? options.rcsOverrides : DEFAULT_BOOSTER_RCS_OVERRIDES;
  const layoutId = options.rcsLayoutId ?? ctrl?.rcsLayout?.()?.id ?? 'generic-gn2-acs-reference';
  session.attachRcs(body.id, layoutId, z, overrides);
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
  let boosterOnly = false;
  let orbit = null;
  let meta = {};

  switch (id) {
    case 'pad-ready':
      siteId = opts.siteId ?? 'launch-f9-fl';
      if (String(vehicleId).startsWith('fh') && siteId === 'launch-f9-fl'
        && (!sites?.has || sites.has('launch-fh-fl'))) siteId = 'launch-fh-fl';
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
      break;
    case 'entry-interface':
      siteId = opts.siteId ?? 'launch-f9-fl';
      altitudeM = opts.altitudeM ?? 100000;
      velocityEnu = [1600, 0, -1200];
      pitchRad = Math.atan2(1600, -1200);
      loadFraction = 0.08;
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
      boosterOnly = true;
      break;
    default:
      fail('unknown_scenario', `createScenario: unhandled scenario "${id}"`);
  }

  const site = sites.get(siteId).frame;
  const rig = buildRig({ options: opts, scenarioId: id, site, vehicleId, altitudeM, velocityEnu, pitchRad, padHold, loadFraction, boosterOnly });

  if (orbit) cheatSetOrbit(rig.session, rig.body, orbit);
  const rcsStationZ = boosterOnly ? 38 : Math.max(10, Math.min(42, rig.built.info.heightM - 3));
  attachLandingRcs(rig.session, rig.body, opts, rcsStationZ);
  if (igniteStage) {
    for (const engineId of stageEngineIds(rig.built, igniteStage)) {
      rig.session.send({ type: 'engine.ignite', source: 'script', bodyId: rig.body.id, engineId, throttle: 1 });
    }
  }
  for (let i = 0; i < preRollTicks; i += 1) stepSimulation(rig.sim);

  meta = { scenario: id, siteId, altitudeM, vehicleId };
  return {
    id,
    vehicleId,
    body: rig.body,
    sim: rig.sim,
    session: rig.session,
    feed: rig.feed,
    sites,
    data: opts.data,
    built: rig.built,
    meta,
    theta0: rig.theta0,
    ephemeris: rig.ephemeris,
    manifest: rig.manifest,
  };
}
