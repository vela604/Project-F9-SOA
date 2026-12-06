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
import { DEG } from '../config/units.js';
import { earthRotationAngle, siteToEci, siteToEciVelocity, siteToEciVector } from '../frames/frames.js';
import * as mat3 from '../math/mat3.js';
import * as quat from '../math/quat.js';
import { createSitesRegistry } from '../world/sites.js';
import { buildVehicle } from '../vehicle/stack-builder.js';
import { wirePropellantFeed } from '../vehicle/feed-binding.js';
import { createAeroBinding } from './aero-binding.js';
import { attachContact, hullContactPoints, landingReport, legContactPoints } from './contact.js';
import { attachControls, controlsHook } from './controls.js';
import { createCommandBus } from './bus.js';
import { coreCommandHandlers, createSimulation, flightState, setPadHold, stepSimulation } from './core.js';
import { createEventLog } from './events.js';
import { createAscentScript, targetPitch } from './ascent-script.js';
import { createPropulsion } from './propulsion.js';
import { createRecorder, flightChannels } from './recorder.js';
import { createSelfChecks } from './selfchecks.js';
import { createSeparationController, planSeparation } from './separation.js';
import { applyScenario, listScenarios } from './scenarios.js';
import { addBody, createBody, createSimState, getBody, hashState } from './state.js';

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
    cheated: sim.cheated === true,
    massKg: props.mass,
    heightM: built.info.heightM,
    hash: hashState(state),
  };
}

/**
 * Scripted ascent (S12): build a vehicle, wire the feed, ignite under the open-loop ascent script
 * and run until the liftoff stage's propellant is (almost) gone. Returns a summary, the event log
 * and the command log so the run can be replayed.
 *
 * Pass `replay` (a previous run's command log) to fly the same commands without the script: the two
 * runs must produce the same state hash (the S12 replay test).
 */
export function runAscent(options = {}) {
  const {
    vehicleId = 'f9b5',
    siteId = 'launch-f9-fl',
    theta0 = 0,
    maxTicks = TICKS(400),
    propellantEndFraction = 0.01,
    includeCommands = false,
    includeRecorder = false,
    withInternals = false,
    replay = null,
    program: programOverride = {},
    vehicleFile = VEHICLES_FILE,
    structuresFile = STRUCTURES_FILE,
    sitesFile = SITES_FILE,
  } = options;
  if (!Number.isSafeInteger(maxTicks) || maxTicks < 1) throw new RangeError(`runAscent: maxTicks must be a positive integer, got ${maxTicks}`);
  if (!(propellantEndFraction >= 0 && propellantEndFraction < 1)) throw new RangeError('runAscent: propellantEndFraction must be in [0, 1)');

  const data = loadVehicleFile(vehicleFile);
  const built = buildVehicle(data, vehicleId, { structureDefinitions: loadStructureDefinitionsNode(structuresFile) });
  const site = loadSitesFile(sitesFile).get(siteId).frame;
  const ignitionBurn = built.info.burns?.[0];
  if (!ignitionBurn || !Array.isArray(ignitionBurn.burning) || ignitionBurn.burning.length === 0) {
    throw new Error(`runAscent: vehicle "${vehicleId}" declares no liftoff burn`);
  }
  const stageTags = [...ignitionBurn.burning];

  const theta = earthRotationAngle(0, theta0);
  const r = siteToEci(new Float64Array(3), site, new Float64Array(3), theta);
  const v = siteToEciVelocity(new Float64Array(3), site, new Float64Array(3), new Float64Array(3), theta);
  const state = createSimState({ theta0 });
  const body = createBody({ id: vehicleId, assembly: built.assembly, r, v });
  addBody(state, body);

  const wiring = wirePropellantFeed(built.assembly);
  const plant = createPropulsion({ feed: wiring.feed });
  const events = createEventLog();
  const recorder = createRecorder({ channels: flightChannels() });
  const bus = createCommandBus({ handlers: { ...coreCommandHandlers(), ...plant.handlers } });
  const script = replay === null ? createAscentScript({ bus, assembly: built.assembly, bodyId: vehicleId, stageTags, program: programOverride }) : null;

  const sim = createSimulation({
    state,
    aero: createAeroBinding(),
    events,
    engineInput: plant.throttle,
    engineGimbal: plant.gimbal,
    hooks: {
      commands: script ? [script.hook, bus.dispatch] : [bus.dispatch],
      actuators: plant.actuators,
      feed: plant.feedTick,
      recorder: recorder.sample,
    },
  });
  setPadHold(sim, body, { site });
  if (replay !== null) bus.replay(replay);

  const propellantOf = () => wiring.feed.snapshot().tanks
    .filter((tank) => stageTags.includes(tank.domain))
    .reduce((sum, tank) => sum + tank.propellantMassKg, 0);
  const initialPropellantKg = propellantOf();
  const stopAtKg = initialPropellantKg * propellantEndFraction;

  let stagingReached = false;
  let ticks = 0;
  for (; ticks < maxTicks; ticks += 1) {
    stepSimulation(sim);
    if (ticks % 8 === 0 && propellantOf() <= stopAtKg) {
      stagingReached = true;
      break;
    }
  }

  const flight = flightState(sim, body);
  const remainingKg = propellantOf();
  const maxQ = events.first('max_q');
  const eventCounts = {};
  for (const entry of events.entries) eventCounts[entry.type] = (eventCounts[entry.type] ?? 0) + 1;
  return {
    vehicleId,
    siteId,
    stageTags,
    ticks: state.tick,
    seconds: SECONDS(state.tick),
    stagingReached,
    altitudeM: flight.altitudeM,
    speedMps: flight.speedMps,
    verticalSpeedMps: flight.verticalSpeedMps,
    massKg: body.mass,
    initialPropellantKg,
    propellantRemainingKg: remainingKg,
    propellantFraction: initialPropellantKg > 0 ? remainingKg / initialPropellantKg : 1,
    maxQPa: maxQ?.data.dynamicPressurePa ?? null,
    maxQSeconds: maxQ ? SECONDS(maxQ.tick) : null,
    engines: plant.snapshot(),
    eventCounts,
    cheated: sim.cheated === true,
    hash: hashState(state),
    commandCount: bus.log.length,
    commands: includeCommands ? bus.log : undefined,
    telemetry: includeRecorder ? recorder.toJSON() : undefined,
    events: events.toJSON(),
    recorderRows: recorder.rows.length,
    internals: withInternals ? { sim, body, plant, feed: wiring.feed, bus, script, recorder, events } : undefined,
  };
}

/**
 * Scripted booster drop onto a landing surface (S14a): empty the tanks, deploy (or leave stowed) the
 * legs, hold the body one `dropHeightM` above the deck and let contact physics take over.
 * Returns the landing report, the events and a termination reason (`landed` | `crashed` | `maxTicks`).
 */
export function runBoosterDrop(options = {}) {
  const {
    vehicleId = 'f9b5',
    siteId = 'lz-fl-1',
    deploy = 1,
    dropHeightM = 0.5,
    maxTicks = TICKS(120),
    siteFile = SITES_FILE,
    vehicleFile = VEHICLES_FILE,
    structuresFile = STRUCTURES_FILE,
  } = options;
  if (!(typeof dropHeightM === 'number' && Number.isFinite(dropHeightM) && dropHeightM >= 0)) throw new RangeError(`runBoosterDrop: dropHeightM must be >= 0, got ${dropHeightM}`);
  if (!(typeof deploy === 'number' && Number.isFinite(deploy) && deploy >= 0 && deploy <= 1)) throw new RangeError(`runBoosterDrop: deploy must be in [0, 1], got ${deploy}`);

  const data = loadVehicleFile(vehicleFile);
  const built = buildVehicle(data, vehicleId, { structureDefinitions: loadStructureDefinitionsNode(structuresFile) });
  const registry = loadSitesFile(siteFile);
  const siteEntry = registry.get(siteId);
  const site = Object.freeze({ ...siteEntry.frame, id: siteEntry.id });

  const wiring = wirePropellantFeed(built.assembly);
  for (const tankId of wiring.tankIds) wiring.feed.loadTank(tankId, 0);

  const feet = deploy > 0 ? legContactPoints(built.assembly, deploy) : [];
  const points = feet.length > 0 ? feet : hullContactPoints(built.assembly);
  if (points.length === 0) throw new Error(`runBoosterDrop: vehicle "${vehicleId}" has no contact points`);
  const lowestZ = Math.min(...points.map((point) => point.position[2]));
  const comRootZ = built.assembly.massProperties().centerOfMass[2];
  const comAboveDeckM = comRootZ - lowestZ + dropHeightM;

  const theta = earthRotationAngle(0, 0);
  const r = siteToEci(new Float64Array(3), site, Float64Array.of(0, 0, comAboveDeckM), theta);
  const v = siteToEciVelocity(new Float64Array(3), site, new Float64Array(3), Float64Array.of(0, 0, comAboveDeckM), theta);
  const c1 = siteToEciVector(new Float64Array(3), site, Float64Array.of(1, 0, 0), theta);
  const c2 = siteToEciVector(new Float64Array(3), site, Float64Array.of(0, 1, 0), theta);
  const c3 = siteToEciVector(new Float64Array(3), site, Float64Array.of(0, 0, 1), theta);
  const q = quat.fromMat3(new Float64Array(4), mat3.fromColumns(new Float64Array(9), c1, c2, c3));

  const state = createSimState();
  const body = createBody({ id: vehicleId, assembly: built.assembly, r, v, q });
  addBody(state, body);
  attachContact(body, { site, siteId, surface: siteEntry.type, deploy });

  const events = createEventLog();
  const sim = createSimulation({ state, events });
  let termination = 'maxTicks';
  for (let i = 0; i < maxTicks; i += 1) {
    stepSimulation(sim);
    const report = landingReport(body);
    if (report.landed) { termination = 'landed'; break; }
    if (report.crashed) { termination = 'crashed'; break; }
  }
  const report = landingReport(body);
  const eventCounts = {};
  for (const entry of events.entries) eventCounts[entry.type] = (eventCounts[entry.type] ?? 0) + 1;
  return {
    vehicleId, siteId, surface: siteEntry.type, deploy, dropHeightM,
    ticks: state.tick,
    seconds: SECONDS(state.tick),
    termination,
    landing: report,
    altitudeM: flightState(sim, body).altitudeM,
    eventCounts,
    cheated: sim.cheated === true,
    hash: hashState(state),
  };
}

/**
 * Staged, multi-body ascent (S13): fly the vehicle, separate every stage the vehicle data drops,
 * ignite the next stage, split the fairing, and run self-checks throughout.
 *
 * Separation timing comes from the vehicle data: when the current burn's stage propellant is
 * (almost) exhausted, the next burn's `dropBefore` tags separate. Tags other than the fairing are
 * detached through the command bus (`stage.separate`); the fairing splits `fairingDelayS` after the
 * upper stage ignites. Returns the event log, the body list, the last self-check report and the
 * command log for replay.
 */
export function runStagedAscent(options = {}) {
  const {
    vehicleId = 'f9b5',
    siteId = 'launch-f9-fl',
    theta0 = 0,
    maxTicks = TICKS(200),
    propellantEndFraction = 0.01,
    fairingDelayS = 8,
    includeCommands = false,
    includeRecorder = false,
    withInternals = false,
    replay = null,
    program: programOverride = {},
    vehicleFile = VEHICLES_FILE,
    structuresFile = STRUCTURES_FILE,
    sitesFile = SITES_FILE,
  } = options;
  if (!Number.isSafeInteger(maxTicks) || maxTicks < 1) throw new RangeError(`runStagedAscent: maxTicks must be a positive integer, got ${maxTicks}`);

  const data = loadVehicleFile(vehicleFile);
  const built = buildVehicle(data, vehicleId, { structureDefinitions: loadStructureDefinitionsNode(structuresFile) });
  const site = loadSitesFile(sitesFile).get(siteId).frame;
  const burns = built.info.burns;
  if (!burns || burns.length === 0) throw new Error(`runStagedAscent: vehicle "${vehicleId}" declares no burns`);
  const stageTags = [...burns[0].burning];

  const theta = earthRotationAngle(0, theta0);
  const r = siteToEci(new Float64Array(3), site, new Float64Array(3), theta);
  const v = siteToEciVelocity(new Float64Array(3), site, new Float64Array(3), new Float64Array(3), theta);
  const state = createSimState({ theta0 });
  const body = createBody({ id: vehicleId, assembly: built.assembly, r, v });
  addBody(state, body);

  const wiring = wirePropellantFeed(built.assembly);
  const plant = createPropulsion({ feed: wiring.feed });
  const separation = createSeparationController({ feed: wiring.feed, plant });
  const events = createEventLog();
  const recorder = createRecorder({ channels: flightChannels() });
  const bus = createCommandBus({ handlers: { ...coreCommandHandlers(), ...plant.handlers, ...separation.handlers } });
  const selfChecks = createSelfChecks({ feed: wiring.feed });

  const tankPropellant = (tags) => wiring.feed.snapshot().tanks
    .filter((tank) => tags.includes(tank.domain))
    .reduce((sum, tank) => sum + tank.propellantMassKg, 0);
  const initialPropellant = new Map();
  for (const burn of burns) for (const tag of burn.burning) if (!initialPropellant.has(tag)) initialPropellant.set(tag, tankPropellant([tag]));

  let phase = 0;
  let activeBodyId = vehicleId;
  let activeAssembly = built.assembly;
  const firstScript = createAscentScript({ bus, assembly: activeAssembly, bodyId: activeBodyId, stageTags, program: programOverride });
  let script = replay === null ? firstScript : null;
  let pendingSeparation = null;
  let fairingSent = false;
  let upperStageStartTick = null;

  const sim = createSimulation({
    state,
    aero: createAeroBinding(),
    events,
    engineInput: plant.throttle,
    engineGimbal: plant.gimbal,
    hooks: {
      commands: [() => { if (script) script.hook(sim); }, bus.dispatch],
      actuators: plant.actuators,
      feed: plant.feedTick,
      events: (s) => { if (s.state.tick % 8 === 0) selfChecks.hook(s); },
      recorder: recorder.sample,
    },
  });
  setPadHold(sim, body, { site });
  if (replay !== null) bus.replay(replay);

  const burnFinished = (burn) => {
    const remaining = tankPropellant(burn.burning);
    const initial = burn.burning.reduce((sum, tag) => sum + (initialPropellant.get(tag) ?? 0), 0);
    return initial > 0 && remaining <= propellantEndFraction * initial;
  };

  const driftTags = (next) => (next?.dropBefore ?? []).filter((tag) => tag !== 'fairing');

  for (let i = 0; i < maxTicks; i += 1) {
    stepSimulation(sim);
    const tick = sim.state.tick;
    if (pendingSeparation !== null) {
      // The separation commands were dispatched during this step: continue as the right body.
      if (pendingSeparation.mode === 'root-leaves') {
        activeBodyId = pendingSeparation.newBodyIds[0];
        activeAssembly = getBody(sim.state, activeBodyId).assembly;
        phase = pendingSeparation.nextPhase;
        const nextTags = burns[phase].burning;
        script?.stop();
        const pitchNow = script ? targetPitch(SECONDS(tick), script.program) / DEG : 0;
        script = replay === null
          ? createAscentScript({
            bus, assembly: activeAssembly, bodyId: activeBodyId, stageTags: nextTags,
            ignite: true, releaseClamps: false,
            program: { initialPitchDeg: pitchNow, targetPitchDeg: 0, verticalHoldS: 0, pitchEndS: 1, holdDownS: 0 },
          })
          : null;
        upperStageStartTick = tick;
      } else {
        phase = pendingSeparation.nextPhase;
      }
      pendingSeparation = null;
    }

    const nextBurn = burns[phase + 1];
    if (pendingSeparation === null && nextBurn && burnFinished(burns[phase])) {
      const tags = driftTags(nextBurn);
      if (tags.length > 0) {
        const plan = planSeparation(activeAssembly, tags);
        const newBodyIds = plan.partIds.map((partId) => `${vehicleId}-${plan.mode === 'root-leaves' ? 'upper' : partId}`);
        for (let k = 0; k < plan.partIds.length; k += 1) {
          bus.send('stage.separate', { bodyId: activeBodyId, partId: plan.partIds[k], newBodyId: newBodyIds[k] }, { tick, source: 'script' });
        }
        pendingSeparation = { mode: plan.mode, partIds: plan.partIds, newBodyIds, nextPhase: phase + 1, sentTick: tick };
      } else {
        phase += 1;
      }
    }

    if (!fairingSent && upperStageStartTick !== null && SECONDS(tick - upperStageStartTick) >= fairingDelayS) {
      const halves = [...activeAssembly.nodes.values()]
        .filter((part) => part.capabilities?.stage === 'fairing' && part.parent && part.parent.capabilities?.stage !== 'fairing')
        .map((part) => part.id);
      if (halves.length === 2) {
        bus.send('fairing.split', { bodyId: activeBodyId, partIds: halves, newBodyIds: halves.map((_, index) => `${vehicleId}-fairing-${index + 1}`) }, { tick, source: 'script' });
      }
      fairingSent = true;
    }

    if (pendingSeparation === null && !burns[phase + 1] && burnFinished(burns[phase])) break;
  }

  const eventCounts = {};
  for (const entry of events.entries) eventCounts[entry.type] = (eventCounts[entry.type] ?? 0) + 1;
  const separationEvents = events.list({ type: 'separation' });
  const bodies = [...sim.state.bodies.values()].map((each) => {
    const flight = flightState(sim, each);
    return { id: each.id, massKg: each.mass, parts: each.assembly?.size ?? 0, altitudeM: flight.altitudeM, speedMps: flight.speedMps };
  });
  const maxQ = events.first('max_q');
  return {
    vehicleId,
    siteId,
    phase,
    ticks: state.tick,
    seconds: SECONDS(state.tick),
    bodies,
    separations: separationEvents.map((entry) => ({ tick: entry.tick, ...entry.data })),
    separationCount: separationEvents.length,
    maxSeparationMomentumErrorRel: separationEvents.reduce((max, entry) => Math.max(max, entry.data.momentumErrorRel ?? 0), 0),
    maxSeparationMassErrorRel: separationEvents.reduce((max, entry) => Math.max(max, entry.data.massErrorRel ?? 0), 0),
    fairingSplit: fairingSent,
    massKg: body.mass,
    totalMassKg: bodies.reduce((sum, each) => sum + each.massKg, 0),
    altitudeM: flightState(sim, body).altitudeM,
    selfCheck: selfChecks.last,
    maxQPa: maxQ?.data.dynamicPressurePa ?? null,
    maxQSeconds: maxQ ? SECONDS(maxQ.tick) : null,
    eventCounts,
    cheated: sim.cheated === true,
    hash: hashState(state),
    commandCount: bus.log.length,
    commands: includeCommands ? bus.log : undefined,
    telemetry: includeRecorder ? recorder.toJSON() : undefined,
    internals: withInternals ? { sim, plant, feed: wiring.feed, bus, events, separation } : undefined,
  };
}

/**
 * Build one scenario world (S15): a vehicle with its feed, propulsion plant, control hardware,
 * ground contact at the site and a command bus, then apply the scenario preset. Nothing is
 * stepped, so a caller can snapshot, cheat, or run it piecewise. `runScenario` is the one-shot
 * wrapper; tests use this to build two identical worlds for snapshot comparisons.
 */
export function createScenarioWorld(options = {}) {
  const {
    vehicleId = 'f9b5',
    siteId = 'launch-f9-fl',
    scenarioId = 'pad',
    theta0 = 0,
    fuelFraction = null,
    legs = null,
    vehicleFile = VEHICLES_FILE,
    structuresFile = STRUCTURES_FILE,
    sitesFile = SITES_FILE,
  } = options;

  const data = loadVehicleFile(vehicleFile);
  const built = buildVehicle(data, vehicleId, { structureDefinitions: loadStructureDefinitionsNode(structuresFile) });
  const registry = loadSitesFile(sitesFile);
  const siteEntry = registry.get(siteId);
  if (!siteEntry) throw new Error(`createScenarioWorld: no site "${siteId}" in the sites data`);
  const site = Object.freeze({ ...siteEntry.frame, id: siteEntry.id });

  const theta = earthRotationAngle(0, theta0);
  const r = siteToEci(new Float64Array(3), site, new Float64Array(3), theta);
  const v = siteToEciVelocity(new Float64Array(3), site, new Float64Array(3), new Float64Array(3), theta);
  const state = createSimState({ theta0 });
  const body = createBody({ id: vehicleId, assembly: built.assembly, r, v });
  addBody(state, body);

  const wiring = wirePropellantFeed(built.assembly);
  const plant = createPropulsion({ feed: wiring.feed });
  const controls = attachControls(body, { legsInitial: 0 });
  const contact = attachContact(body, { site, siteId, surface: siteEntry.type, deploy: () => body.legsDeploy });
  const events = createEventLog();
  const bus = createCommandBus({ handlers: { ...coreCommandHandlers(), ...plant.handlers, ...controls.handlers } });
  const sim = createSimulation({
    state,
    aero: createAeroBinding(),
    events,
    engineInput: plant.throttle,
    engineGimbal: plant.gimbal,
    hooks: {
      commands: bus.dispatch,
      actuators: [(each) => plant.actuators(each), controlsHook],
    },
  });
  const scenario = applyScenario(sim, scenarioId, { bodyId: vehicleId, site, feed: wiring.feed, fuelFraction, legs });
  return { sim, body, built, site, siteEntry, siteId, vehicleId, feed: wiring.feed, plant, controls, contact, bus, events, scenario };
}

/**
 * Run one scenario for `ticks` fixed steps and summarise it (S15). `--scenario` uses this.
 */
export function runScenario(options = {}) {
  const { ticks = TICKS(1), withInternals = false, ...worldOptions } = options;
  if (!Number.isSafeInteger(ticks) || ticks < 0) throw new RangeError(`runScenario: ticks must be a non-negative integer, got ${ticks}`);
  const world = createScenarioWorld(worldOptions);
  for (let i = 0; i < ticks; i += 1) stepSimulation(world.sim);
  const flight = flightState(world.sim, world.body);
  const eventCounts = {};
  for (const entry of world.events.entries) eventCounts[entry.type] = (eventCounts[entry.type] ?? 0) + 1;
  return {
    vehicleId: world.vehicleId,
    siteId: world.siteId,
    scenario: world.scenario.id,
    title: world.scenario.title,
    ticks: world.sim.state.tick,
    seconds: SECONDS(world.sim.state.tick),
    altitudeM: flight.altitudeM,
    speedMps: flight.speedMps,
    verticalSpeedMps: flight.verticalSpeedMps,
    massKg: world.body.mass,
    held: Boolean(world.body.constraint),
    legsDeploy: world.body.legsDeploy,
    fuelFraction: world.scenario.fuelFraction,
    landing: landingReport(world.body),
    eventCounts,
    cheated: world.sim.cheated === true,
    hash: hashState(world.sim.state),
    internals: withInternals ? world : undefined,
  };
}

/** Scenario ids and titles for menus and `--list-scenarios`. */
export { listScenarios };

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
    '  --no-j2         point-mass gravity instead of central + J2',
    '  --no-aero       do not attach the S09 aero adapter',
    '  --ascent        scripted ascent (see runAscent) instead of a short headless run',
    '  --staged-ascent staged, multi-body ascent with separations and self-checks (see runStagedAscent)',
    '  --drop-test     scripted booster drop onto a landing surface (see runBoosterDrop)',
    '  --deploy F      legs deployment fraction for the drop test, 0 = legs up (default 1)',
    '  --scenario ID   start from a scenario preset (see --list-scenarios)',
    '  --list-scenarios print the scenario presets',
    '  --fuel F        scenario: propellant load fraction override [0, 1]',
    '  --drop-height M drop height above the deck for the drop test (default 0.5)',
    '  --max-ticks N   ascent: give up after N ticks (default TICKS(400))',
    '  --hold-down S   ascent: seconds to hold the clamps after ignition',
    '  --pitch-deg D   ascent: pitch-over target from vertical [deg]',
    '  --pitch-end S   ascent: time at which the pitch target is reached [s]',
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
    else if (arg === '--no-j2') options.j2 = false;
    else if (arg === '--no-aero') options.aero = false;
    else if (arg === '--ascent') options.ascent = true;
    else if (arg === '--staged-ascent') options.stagedAscent = true;
    else if (arg === '--drop-test') options.dropTest = true;
    else if (arg === '--list-scenarios') options.listScenarios = true;
    else if (arg === '--scenario') options.scenarioId = argv[(i += 1)];
    else if (arg === '--fuel') options.fuelFraction = Number(argv[(i += 1)]);
    else if (arg === '--vehicle') options.vehicleId = argv[(i += 1)];
    else if (arg === '--site') options.siteId = argv[(i += 1)];
    else if (arg === '--ticks') options.ticks = Number(argv[(i += 1)]);
    else if (arg === '--altitude') options.altitude = Number(argv[(i += 1)]);
    else if (arg === '--theta0') options.theta0 = Number(argv[(i += 1)]);
    else if (arg === '--max-ticks') options.maxTicks = Number(argv[(i += 1)]);
    else if (arg === '--hold-down') options.program = { ...(options.program ?? {}), holdDownS: Number(argv[(i += 1)]) };
    else if (arg === '--pitch-deg') options.program = { ...(options.program ?? {}), targetPitchDeg: Number(argv[(i += 1)]) };
    else if (arg === '--pitch-end') options.program = { ...(options.program ?? {}), pitchEndS: Number(argv[(i += 1)]) };
    else if (arg === '--deploy') options.deploy = Number(argv[(i += 1)]);
    else if (arg === '--drop-height') options.dropHeightM = Number(argv[(i += 1)])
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
    } else if (options.listScenarios) {
      console.log(JSON.stringify(listScenarios()));
    } else if (options.scenarioId !== undefined) {
      const { scenarioId, listScenarios: list, help, ...scenarioOptions } = options;
      void list;
      void help;
      console.log(JSON.stringify(runScenario({ scenarioId, ...scenarioOptions })));
    } else if (options.ascent) {
      const { ascent, help, ...ascentOptions } = options;
      void ascent;
      void help;
      const summary = runAscent(ascentOptions);
      delete summary.events;
      console.log(JSON.stringify(summary));
    } else if (options.dropTest) {
      const { dropTest, help, ...dropOptions } = options;
      void dropTest;
      void help;
      console.log(JSON.stringify(runBoosterDrop(dropOptions)));
    } else if (options.stagedAscent) {
      const { stagedAscent, help, ...stagedOptions } = options;
      void stagedAscent;
      void help;
      const summary = runStagedAscent(stagedOptions);
      console.log(JSON.stringify(summary));
    } else {
      delete options.help;
      console.log(JSON.stringify(runHeadless(options)));
    }
  } catch (error) {
    console.error(`runner-node: ${error?.message ?? error}`);
    process.exitCode = 1;
  }
}
