// S12 open-loop scripted ascent (G9).
//
// This is deliberately NOT guidance: it is a deterministic command script written entirely on the
// S12 command bus (source 'script'), so the exported bus log alone replays the run. The profile is
// the classic Falcon-9 shape:
//
//   T+0      ignite all nine first-stage engines at full throttle
//   T+3 s    release the hold-down clamps (startup ramp is complete)
//   T+10 s   begin a smooth pitch-over from local vertical
//   T+135 s  reach ~60 deg from vertical (30 deg above the horizon)
//   staging  once altitude >= 60 km AND inertial speed >= 2 km/s, shut the first stage down (MECO)
//
// Attitude is commanded with `attitude.set` on a fixed tick grid. The command zeroes the body rate
// and is expressed relative to the local geodetic ENU frame at the current position, so the pitch
// angle is always measured from the local vertical (see session.js).
//
// Everything here is pure simulation: no Node builtins, no clocks, no randomness. The Node entry
// point (runner-node.js) supplies the built vehicle and site frame.

import { SECONDS, TICKS } from '../config/constants.js';
import { DEG } from '../config/units.js';
import {
  ecefToEciVector,
  ecefToGeodetic,
  earthRotationAngle,
  eciToEcef,
  siteToEci,
  siteToEciVelocity,
} from '../frames/frames.js';
import * as mat3 from '../math/mat3.js';
import * as quat from '../math/quat.js';
import { createVehicleFeed } from '../vehicle/stack-builder.js';
import { createAeroBinding } from './aero-binding.js';
import { replayCommandBus } from './bus.js';
import { createSimulation, setPadHold, stepSimulation } from './core.js';
import { EVENT_DEFAULTS, measureBody } from './events.js';
import { createFlightSession } from './session.js';
import { runSelfChecks, checkState } from './selfchecks.js';
import { topmostPartsOfStage } from './separation.js';
import { addBody, createBody, createSimState, hashState } from './state.js';

const PITCH_AXIS = Float64Array.of(0, 1, 0);

/** Scripted-ascent defaults. All times are ticks; all angles are radians. */
export const ASCENT_DEFAULTS = Object.freeze({
  ignitionTick: 0,
  releaseTick: TICKS(3),
  pitchStartTick: TICKS(10),
  pitchEndTick: TICKS(135),
  pitchEndRad: 60 * DEG,
  pitchIntervalTicks: TICKS(0.25),
  stagingAltitudeM: EVENT_DEFAULTS.stagingAltitudeM,
  stagingSpeedMps: EVENT_DEFAULTS.stagingSpeedMps,
  maxTicks: TICKS(240),
  coastTicksAfterMeco: TICKS(0.5),
  // S13: run through staging, side-booster and fairing separations.
  separations: false,
  sideBoosterSeparationTick: TICKS(140),
  stageSeparationDelayTicks: TICKS(1),
  upperStageIgnitionDelayTicks: TICKS(1),
  fairingSplitDelayTicks: TICKS(1),
  postSeparationCoastTicks: TICKS(10),
  // G14: a burn whose stages were already lit at liftoff (the FH core after the boosters drop) ends
  // on its own propellant budget, not on the boost-phase staging gate. The reserve keeps the feed
  // from starving the engines on the cutoff tick; it is a simulation reserve, not a published value.
  burnReserveFraction: 0.02,
  selfCheck: null, // null: enabled exactly when `separations` is enabled
});

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

/**
 * Build a fresh simulation rig for an ascent: body, feed, flight session and (optionally) a bus.
 * Callers that want to replay a command log pass `bus: replayCommandBus(log)`.
 *
 * @param {object} input
 * @param {object} input.built        buildVehicle() result ({ assembly, info })
 * @param {object} input.site         site frame from createSiteFrame() / the sites registry
 * @param {number} [input.theta0=0]   Earth rotation angle at tick 0
 * @param {object} [input.bus]        existing CommandBus (replay)
 * @param {boolean} [input.j2=true]
 * @returns {{sim:object, body:object, feed:object, session:object, s1EngineIds:string[]}}
 */
export function createAscentRig({ built, site, theta0 = 0, bus = null, j2 = true } = {}) {
  if (!isObject(built) || !built.assembly || !built.info) fail('bad_vehicle', 'createAscentRig: pass a buildVehicle() result');
  if (!site || !site.ecef || !site.enuFromEcef) fail('bad_site', 'createAscentRig: site must be a site frame');
  if (!Number.isFinite(theta0)) fail('bad_theta0', 'createAscentRig: theta0 must be finite');

  const feed = createVehicleFeed(built.assembly, built.info);
  const theta = earthRotationAngle(0, theta0);
  const enu = Float64Array.of(0, 0, 0);
  const r = siteToEci(new Float64Array(3), site, enu, theta);
  const v = siteToEciVelocity(new Float64Array(3), site, new Float64Array(3), enu, theta);

  const state = createSimState({ theta0 });
  const body = createBody({ id: built.info.id ?? 'f9b5', assembly: built.assembly, r, v });
  addBody(state, body);

  const sim = createSimulation({ state, j2, aero: createAeroBinding() });
  setPadHold(sim, body, { site, enu, anchor: 'root' });

  const session = createFlightSession(sim, { bodyId: body.id, feed, ...(bus ? { bus } : {}) });
  // Same binding as scenarios.js: stowed grid fins and legs are drag-scaled by the live actuators.
  sim.config.aero = session.createAeroBinding();

  const s1EngineIds = [];
  for (const part of built.assembly.nodes.values()) {
    if (part.capabilities?.stage === 's1' && part.capabilities?.resolvedEngine) s1EngineIds.push(part.id);
  }
  s1EngineIds.sort();

  return { sim, body, feed, session, s1EngineIds };
}

/**
 * Commanded attitude at the body's current position: local geodetic ENU rotated by `pitchRad`
 * about local North (positive pitch tips the nose toward East/downrange).
 * @returns {number[]} [w, x, y, z], body -> ECI
 */
function pitchAttitude(body, pitchRad, scratch) {
  // The caller sets scratch.theta to the Earth rotation angle at the current tick.
  const th = scratch.theta;
  eciToEcef(scratch.rEcef, body.r, th);
  ecefToGeodetic(scratch.lla, scratch.rEcef);
  const lat = scratch.lla[0];
  const lon = scratch.lla[1];
  const sl = Math.sin(lat);
  const cl = Math.cos(lat);
  const so = Math.sin(lon);
  const co = Math.cos(lon);

  scratch.east[0] = -so;
  scratch.east[1] = co;
  scratch.east[2] = 0;
  scratch.north[0] = -sl * co;
  scratch.north[1] = -sl * so;
  scratch.north[2] = cl;
  scratch.up[0] = cl * co;
  scratch.up[1] = cl * so;
  scratch.up[2] = sl;

  ecefToEciVector(scratch.east, scratch.east, th);
  ecefToEciVector(scratch.north, scratch.north, th);
  ecefToEciVector(scratch.up, scratch.up, th);

  mat3.fromColumns(scratch.m, scratch.east, scratch.north, scratch.up);
  quat.fromMat3(scratch.qEnu, scratch.m);
  quat.fromAxisAngle(scratch.qPitch, PITCH_AXIS, pitchRad);
  quat.multiply(scratch.q, scratch.qEnu, scratch.qPitch);
  return [scratch.q[0], scratch.q[1], scratch.q[2], scratch.q[3]];
}

/**
 * Run the scripted ascent to staging conditions (or `maxTicks`).
 *
 * @param {object} input
 * @param {object} input.built
 * @param {object} input.site
 * @param {number} [input.theta0=0]
 * @param {object} [input.options]   overrides for ASCENT_DEFAULTS
 * @param {object} [input.rig]       an existing createAscentRig() result (e.g. replay)
 * @returns {{sim:object, body:object, session:object, feed:object, summary:object}}
 */
export function runScriptedAscent({ built, site, theta0 = 0, options = {}, rig = null } = {}) {
  const o = { ...ASCENT_DEFAULTS, ...(isObject(options) ? options : {}) };
  if (o.separations) return runSeparatedAscent({ built, site, theta0, options: o, rig });
  const r = rig ?? createAscentRig({ built, site, theta0 });
  const { sim, body, session, s1EngineIds } = r;
  const bodyId = body.id;

  const scratch = {
    theta: 0,
    rEcef: new Float64Array(3),
    lla: new Float64Array(3),
    east: new Float64Array(3),
    north: new Float64Array(3),
    up: new Float64Array(3),
    m: mat3.create(),
    qEnu: new Float64Array(4),
    qPitch: new Float64Array(4),
    q: new Float64Array(4),
  };

  const send = (command) => session.send({ source: 'script', bodyId, ...command });

  let nextPitchTick = o.pitchStartTick;
  let stagingTick = null;
  let mecoTick = null;

  for (let tick = 0; tick <= o.maxTicks; tick += 1) {
    if (tick === o.ignitionTick) {
      for (const engineId of s1EngineIds) send({ type: 'engine.ignite', engineId, throttle: 1, tick });
    }
    if (tick === o.releaseTick) send({ type: 'clamp.release', tick });

    if (mecoTick === null && tick >= o.pitchStartTick && tick <= o.pitchEndTick && tick === nextPitchTick) {
      const span = Math.max(1, o.pitchEndTick - o.pitchStartTick);
      const frac = Math.min(1, (tick - o.pitchStartTick) / span);
      scratch.theta = earthRotationAngle(sim.state.tick, theta0);
      const q = pitchAttitude(body, frac * o.pitchEndRad, scratch);
      send({ type: 'attitude.set', q, tick });
      nextPitchTick += o.pitchIntervalTicks;
    }

    stepSimulation(sim);
    const now = measureBody(sim, body);

    if (stagingTick === null && now.altitudeM >= o.stagingAltitudeM && now.speedMps >= o.stagingSpeedMps) {
      stagingTick = sim.state.tick;
    }
    if (mecoTick === null && stagingTick !== null) {
      mecoTick = sim.state.tick;
      for (const engineId of s1EngineIds) send({ type: 'engine.shutdown', engineId, tick: sim.state.tick });
    }
    if (mecoTick !== null && sim.state.tick >= mecoTick + o.coastTicksAfterMeco) break;
  }

  const last = measureBody(sim, body);
  const events = session.events.log.list();
  const summary = {
    vehicleId: built.info.id ?? 'f9b5',
    tick: sim.state.tick,
    seconds: SECONDS(sim.state.tick),
    altitudeM: last.altitudeM,
    speedMps: last.speedMps,
    verticalSpeedMps: last.verticalSpeedMps,
    massKg: body.mass,
    stagingTick,
    mecoTick,
    reachedStaging: stagingTick !== null,
    eventTypes: events.map((event) => event.type),
    hash: hashState(sim.state),
  };

  return { sim, body, session, feed: r.feed, summary };
}

/**
 * Propellant still in the tanks of `stageId` on `body` [kg] (G14).
 *
 * Every tank part carries its live state in `capabilities.propellantTank.state`, and the feed
 * writes that state on every tick, so this reads the running simulation, not the build report.
 * Returns 0 when the stage has no tank; a stage that is unknown on this body therefore reads as
 * "empty", which is the conservative choice for a cutoff.
 */
function stagePropellantKg(body, stageId) {
  const assembly = body?.assembly;
  if (!assembly) return 0;
  let mass = 0;
  for (const part of assembly.nodes.values()) {
    if (part.capabilities?.stage !== stageId) continue;
    const state = part.capabilities?.propellantTank?.state;
    if (!state) continue;
    mass += (state.fuelMass ?? 0) + (state.oxidizerMass ?? 0);
  }
  return mass;
}

/** Remaining propellant of a stage as a fraction of its load at `initialKg` (1 when unknown). */
function stagePropellantFraction(body, stageId, initialKg) {
  if (!(initialKg > 0)) return 1;
  return stagePropellantKg(body, stageId) / initialKg;
}

/** engine part ids grouped by their stage tag, from the static build report. */
function enginesByStage(built) {
  const map = new Map();
  for (const part of built.info.parts ?? []) {
    if (part.kind !== 'engine' || typeof part.stage !== 'string') continue;
    if (!map.has(part.stage)) map.set(part.stage, []);
    map.get(part.stage).push(part.id);
  }
  for (const list of map.values()) list.sort();
  return map;
}

/**
 * S13 scripted ascent: the S12 profile plus every separation described by the vehicle's `burns`
 * data.  At the boost-phase staging gate the current burn shuts down, its dropBefore stages are
 * detached and the next burn lights; fairing halves are split after the active body has moved to
 * the continuation stack.  Side boosters that are not part of the next burn (Falcon Heavy) drop at
 * `sideBoosterSeparationTick` while the core keeps burning.
 *
 * G14 makes three of those rules data-driven: `burns[].consumeFraction` sets a stage's throttle for
 * the boost phase (FH core throttles down, then returns to full throttle after the booster drop),
 * side boosters also drop as soon as their propellant reserve is reached, and a burn whose stages
 * were already lit at liftoff ends on its own propellant budget instead of the boost-phase gate.
 */
export function runSeparatedAscent({ built, site, theta0 = 0, options = {}, rig = null } = {}) {
  if (!isObject(built) || !built.assembly || !built.info) fail('bad_vehicle', 'runSeparatedAscent: pass a buildVehicle() result');
  const o = { ...ASCENT_DEFAULTS, ...(isObject(options) ? options : {}) };
  const r = rig ?? createAscentRig({ built, site, theta0 });
  const { sim, session } = r;
  const initialBody = session.activeBody;
  const initialBodyId = initialBody.id;
  const selfCheckEnabled = o.selfCheck === null ? Boolean(o.separations) : Boolean(o.selfCheck);

  const burns = Array.isArray(built.info.burns) && built.info.burns.length > 0
    ? built.info.burns
    : [{ id: 'stage1', burning: ['s1'], liftoff: true }];
  const byStage = enginesByStage(built);
  const liftoffBurn = burns.find((burn) => burn.liftoff) ?? burns[0];
  let burnIndex = Math.max(0, burns.indexOf(liftoffBurn));
  let litStages = new Set(liftoffBurn.burning);
  const initialEngines = [...litStages].flatMap((stage) => byStage.get(stage) ?? []).sort();
  // G14: the propellant ledger is taken once, at liftoff, so every later reading is a fraction of
  // the load the stage actually started with.
  const liftoffStages = new Set(litStages);
  const liftoffPropKg = new Map([...liftoffStages].map((stage) => [stage, stagePropellantKg(initialBody, stage)]));
  // G14: partial throttle during the boost phase is DATA (`burns[].consumeFraction`), not a constant.
  const liftoffThrottle = isObject(liftoffBurn.consumeFraction) ? liftoffBurn.consumeFraction : {};

  // Stages that are dropped early because the NEXT burn keeps part of the current stack.
  const nextBurn = burns[burnIndex + 1];
  let sideStages = [];
  if (nextBurn) {
    const nextBurning = new Set(nextBurn.burning);
    const continuing = [...litStages].filter((stage) => nextBurning.has(stage));
    if (continuing.length > 0) sideStages = [...litStages].filter((stage) => !nextBurning.has(stage));
  }
  let sideSeparated = sideStages.length === 0;
  let sideSeparationTick = null;
  // G14: booster drop is driven by the booster propellant reserve (data physics), not only by a
  // scripted tick; `sideBoosterSeparationTick` stays as the latest tick the script will wait.
  const sideInitialKg = new Map(sideStages.map((stage) => [stage, stagePropellantKg(initialBody, stage)]));

  const scratch = {
    theta: 0,
    rEcef: new Float64Array(3),
    lla: new Float64Array(3),
    east: new Float64Array(3),
    north: new Float64Array(3),
    up: new Float64Array(3),
    m: mat3.create(),
    qEnu: new Float64Array(4),
    qPitch: new Float64Array(4),
    q: new Float64Array(4),
  };

  const send = (command) => session.send({ source: 'script', ...command });
  const sendEngines = (type, stages, tick, extra = null) => {
    for (const stage of stages) {
      for (const engineId of byStage.get(stage) ?? []) {
        send({ type, engineId, tick, bodyId: session.activeBodyId, ...(extra ?? {}) });
      }
    }
  };

  let nextPitchTick = o.pitchStartTick;
  let stagingTick = null;
  let mecoTick = null;
  let fairingPending = false;
  let fairingDueTick = null;
  let fairingSent = false;
  let fairingSplitTick = null;
  const selfCheckErrors = [];

  for (let tick = 0; tick <= o.maxTicks; tick += 1) {
    const activeId = session.activeBodyId;
    if (tick === o.ignitionTick) {
      for (const engineId of initialEngines) send({ type: 'engine.ignite', engineId, throttle: 1, tick, bodyId: activeId });
    }
    if (tick === o.releaseTick) send({ type: 'clamp.release', tick, bodyId: activeId });

    // G14: honor the data-driven partial throttle of the boost phase (FH: `burns[0].consumeFraction
    // .core = 0.55`). The command is a level command, so the engine keeps it until it is changed.
    // The engine model clamps to the published `throttle.min`; a datum below that minimum therefore
    // runs at the minimum flow the engine actually supports instead of being silently ignored.
    if (tick === o.pitchStartTick) {
      for (const stage of Object.keys(liftoffThrottle)) {
        const fraction = liftoffThrottle[stage];
        if (!(typeof fraction === 'number' && Number.isFinite(fraction) && fraction > 0)) continue;
        if (!litStages.has(stage)) continue;
        sendEngines('engine.throttle', [stage], tick, { fraction });
      }
    }

    if (tick >= o.pitchStartTick && tick <= o.pitchEndTick && tick === nextPitchTick) {
      const span = Math.max(1, o.pitchEndTick - o.pitchStartTick);
      const frac = Math.min(1, (tick - o.pitchStartTick) / span);
      scratch.theta = earthRotationAngle(sim.state.tick, theta0);
      const q = pitchAttitude(session.activeBody, frac * o.pitchEndRad, scratch);
      send({ type: 'attitude.set', q, tick, bodyId: activeId });
      nextPitchTick += o.pitchIntervalTicks;
    }

    // Falcon Heavy: the boosters drop while the core keeps burning. G14: the drop is driven by the
    // booster propellant reserve (so a booster that runs dry earlier separates earlier), with
    // `sideBoosterSeparationTick` as the latest tick the script will wait for it.
    const sideReserveReached = sideStages.length > 0 && sideStages.every((stage) =>
      stagePropellantFraction(session.activeBody, stage, sideInitialKg.get(stage)) <= o.burnReserveFraction);
    if (!sideSeparated && (sideReserveReached || tick >= o.sideBoosterSeparationTick)) {
      const sepTick = Math.max(tick, sim.state.tick) + o.stageSeparationDelayTicks;
      for (const stage of sideStages) {
        sendEngines('engine.shutdown', [stage], tick);
        send({ type: 'stage.separate', tick: sepTick, stageId: stage, bodyId: activeId });
      }
      sideSeparated = true;
      sideSeparationTick = tick;
      burnIndex += 1;
      const nextBurning = new Set(burns[burnIndex]?.burning ?? litStages);
      // G14: a stage that carried over into the next burn goes back to full throttle once the
      // boosters are gone — the throttle-down belonged to the boost phase only.
      const carried = [...litStages].filter((stage) => nextBurning.has(stage));
      if (carried.length > 0) sendEngines('engine.throttle', carried, tick, { fraction: 1 });
      litStages = nextBurning;
    }

    stepSimulation(sim);

    if (selfCheckEnabled) {
      const report = checkState(sim);
      if (!report.ok) {
        selfCheckErrors.push(...report.errors);
        break;
      }
    }

    const now = measureBody(sim, session.activeBody);
    if (stagingTick === null && now.altitudeM >= o.stagingAltitudeM && now.speedMps >= o.stagingSpeedMps) {
      stagingTick = sim.state.tick;
    }

    // G14: a burn whose stages were already burning at liftoff (the FH core after the boosters drop)
    // does not end on the boost-phase staging gate — that gate is met while all three cores are still
    // lit. It ends when its own propellant reserve is reached, so the stage performs a real solo burn.
    // Every other burn keeps the S12 staging gate.
    const currentBurn = burns[burnIndex];
    const carriedBurn = burnIndex > 0
      && (currentBurn?.burning ?? []).length > 0
      && currentBurn.burning.every((stage) => liftoffStages.has(stage));
    const burnFinished = carriedBurn
      ? currentBurn.burning.every((stage) => stagePropellantFraction(session.activeBody, stage, liftoffPropKg.get(stage)) <= o.burnReserveFraction)
      : stagingTick !== null;

    if (burnFinished && sideSeparated && mecoTick === null && burnIndex < burns.length - 1) {
      const transition = burns[burnIndex + 1];
      mecoTick = sim.state.tick;
      sendEngines('engine.shutdown', litStages, mecoTick);

      for (const stage of transition.dropBefore ?? []) {
        if (stage === 'fairing') {
          fairingPending = true;
          fairingDueTick = mecoTick + o.fairingSplitDelayTicks;
          continue;
        }
        if (litStages.has(stage)) {
          send({
            type: 'stage.separate',
            tick: mecoTick + o.stageSeparationDelayTicks,
            stageId: stage,
            bodyId: session.activeBodyId,
          });
        }
      }
      sendEngines('engine.ignite', transition.burning ?? [], mecoTick + o.upperStageIgnitionDelayTicks);
      litStages = new Set(transition.burning ?? []);
      burnIndex += 1;
    }

    // The fairing lives on the continuation stack, so its command is issued only after the
    // lower-stage separation has moved the active body.
    if (fairingPending && !fairingSent && sim.state.tick >= fairingDueTick && session.activeBodyId !== initialBodyId) {
      send({ type: 'fairing.split', tick: sim.state.tick, bodyId: session.activeBodyId });
      fairingSent = true;
      fairingSplitTick = sim.state.tick;
    }

    if (mecoTick !== null) {
      const end = fairingPending
        ? (fairingSent ? fairingSplitTick + o.postSeparationCoastTicks : Infinity)
        : mecoTick + o.postSeparationCoastTicks;
      if (sim.state.tick >= end) break;
    }
  }

  const finalBody = session.activeBody;
  const last = measureBody(sim, finalBody);
  const events = session.events.log.list();
  const separations = session.separationChecks.map((check) => ({
    tick: check.tick,
    stage: check.stage,
    partId: check.partId,
    childBodyId: check.childBodyId,
    massKg: check.massKg,
    ok: check.ok,
    mass: check.mass,
    momentum: check.momentum,
    angularMomentum: check.angularMomentum,
  }));
  const selfCheck = runSelfChecks(sim, { separationChecks: session.separationChecks });
  const summary = {
    vehicleId: built.info.id ?? 'f9b5',
    tick: sim.state.tick,
    seconds: SECONDS(sim.state.tick),
    altitudeM: last.altitudeM,
    speedMps: last.speedMps,
    verticalSpeedMps: last.verticalSpeedMps,
    massKg: finalBody.mass,
    bodyId: finalBody.id,
    bodyCount: sim.state.bodies.size,
    bodyIds: [...sim.state.bodies.keys()].sort(),
    stagingTick,
    mecoTick,
    sideBoosterSeparationTick: sideSeparationTick,
    fairingSplitTick,
    reachedStaging: stagingTick !== null,
    separations,
    separationOk: separations.every((check) => check.ok),
    selfCheck: {
      ok: selfCheck.ok && selfCheckErrors.length === 0,
      errors: [...selfCheckErrors, ...selfCheck.errors],
      bodyCount: selfCheck.state.bodyCount,
      massKg: selfCheck.state.massKg,
      separationCount: separations.length,
    },
    eventTypes: events.map((event) => event.type),
    hash: hashState(sim.state),
  };
  return { sim, body: finalBody, session, feed: r.feed, summary };
}

/**
 * Replay a recorded command log against a fresh rig and advance to `untilTick`.
 * Returns the same objects the ascent returns, so callers can compare hashes and recorder rows.
 */
export function replayScriptedAscent({ built, site, theta0 = 0, commands, untilTick, options = {} }) {
  const bus = replayCommandBus(commands, { tick: 0 });
  const rig = createAscentRig({ built, site, theta0, bus });
  const o = { ...ASCENT_DEFAULTS, ...(isObject(options) ? options : {}) };
  const limit = Number.isSafeInteger(untilTick) ? untilTick : o.maxTicks;
  // The ascent starts at tick 0 and ends with state.tick === untilTick, i.e. exactly `limit` steps.
  for (let i = 0; i < limit; i += 1) stepSimulation(rig.sim);
  const last = measureBody(rig.sim, rig.body);
  const summary = {
    tick: rig.sim.state.tick,
    seconds: SECONDS(rig.sim.state.tick),
    altitudeM: last.altitudeM,
    speedMps: last.speedMps,
    verticalSpeedMps: last.verticalSpeedMps,
    massKg: rig.body.mass,
    hash: hashState(rig.sim.state),
  };
  return { ...rig, summary };
}
