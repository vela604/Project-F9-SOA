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
