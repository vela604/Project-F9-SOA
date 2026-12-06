// Deterministic fixed-tick simulation core (S11).
//
// ---- Tick pipeline (Plan §4.7) -----------------------------------------------------------------------
// stepSimulation() advances `state.tick` by exactly one and runs, in this order:
//   1. commands   hooks.commands(sim)   S12 command bus (bus.dispatch) and the ascent script. Applies commands for THIS tick.
//   2. actuators  hooks.actuators(sim)  S12 engine transients and gimbal actuators (sim/propulsion.js).
//   3. feed       hooks.feed(sim)       S08b propellant feed (tank draw, starvation shutdown, mass invalidation).
//   4. forces     assembleForces()      gravity, thrust, aerodynamics (wind-relative) -> force at the COM + torque about the COM.
//   5. integrate  integrateBody()       translation and rotation, or the kinematic pad-hold constraint.
//   6. events     hooks.events(sim)     S14+ (contact, separation, landing). Not implemented in S11.
//   7. recorder   hooks.recorder(sim)   called with the state of the NEW tick.
// Steps 1-3 and 6-7 are injection points only; hooks may be a function or an array of functions, run in order.
//
// ---- Force assembly (everything below is evaluated ONCE per tick, at the start-of-tick state) -----------
// Gravity   a_g = gravityAcceleration(r) (central + J2, ECI; no centrifugal term). Acts at the COM: no torque.
//           Gravity-gradient torque is neglected (documented model limit).
// Thrust    For every part with capabilities.resolvedEngine (S10 engine parts; no id or role is inspected):
//           F = T * (gimballed engine +Z axis in the root frame), applied at the part origin (the engine exit-plane
//           centre, the S10 convention); torque about the COM = (p_engine - comRoot) x F. T = engineThrust(engine, ...)
//           from S07 with the ambient pressure of the atmosphere model.
//           config.engineInput(bodyId, partId, tick) -> mass-flow fraction in [0, 1]; the S12 propulsion controller
//           supplies the flow its engine state machine actually reached (default: 0, engine off).
//           config.engineGimbal(bodyId, partId, tick) -> { pitch, yaw } [rad] or null. The thrust axis is rotated by
//           Rx(yaw) * Ry(pitch): +pitch tilts thrust toward body +X, +yaw toward body +Y. No gimbal input = fixed axis.
// Aero      config.aero(context) -> { forceBody, momentBody }: force [N] and moment ABOUT THE COM [N m], both in body axes,
//           for the relative air velocity  v_rel = v_vehicle - v_air  expressed in body axes (never the reverse sign).
// Contact   body.contact.forces(sim, body) -> { forceBody, momentBody } (S14, sim/contact.js): ground spring-damper
//           and friction per foot/hull point. Bodies without a contact model are unaffected; pad-held bodies skip
//           force assembly entirely (they are kinematically pinned).
// Controls  body.controls.forces(sim, body) -> { forceBody, momentBody } (S14b, sim/controls.js): grid-fin normal
//           force from dynamic pressure and deflection, and the RCS wrench for the current duties.
//           The air velocity is Rz(theta) (wind_ecef + w_earth x r_ecef): the atmosphere co-rotates, wind is relative to
//           the ground. src/sim/aero-binding.js adapts vehicle/aero.js to this contract.
// Frozen    Thrust and aerodynamic force/torque are held constant over the tick (piecewise-constant inputs); gravity is
//           re-evaluated inside the step.
//
// ---- Integration (measured, see tools/measure-integrators.mjs and Plan §14 D-S11-1) --------------------------
// Translation  kick-drift-kick (velocity Verlet): gravity re-evaluated at the new position, non-gravitational
//              acceleration frozen at the start-of-tick state. Symplectic for gravity, second order.
// Rotation     classical RK4 on the joint state (q, w) with the torque frozen, full inertia tensor about the COM:
//                 I w' = tau - w x (I w),      q' = 1/2 q (0, w)
//              q is renormalised every tick (renormalizeQuats) and validated.
//
// ---- Pad hold (minimum constraint, NOT the S14 contact model) ------------------------------------------
// setPadHold() pins the COM at a fixed site-ENU offset and the attitude at a fixed rotation relative to the site ENU axes
// (identity: body +X east, +Y north, +Z up). Position, velocity (w_earth x r), attitude and body rates (the Earth rate)
// are overwritten each tick, so the body has exactly zero motion relative to the rotating ground. No forces act on it.
//
// Determinism: no Math.random, no Date, fixed iteration order (Map insertion order, assembly node order), all state
// is Float64Array. Headless: no DOM or Three.js.

import { DT, SECONDS } from '../config/constants.js';
import * as quat from '../math/quat.js';
import * as mat3 from '../math/mat3.js';
import { createWorkspace, rk4, renormalizeQuats } from '../math/integrators.js';
import { earthAngularVelocity, earthRotationAngle, eciToEcef, ecefToGeodetic, ecefToEciVector, enuFromEcefMatrix, siteToEci, siteToEciVelocity, siteToEciVector } from '../frames/frames.js';
import { gravityAcceleration } from '../world/gravity.js';
import { atmosphere, createAtmosphereState } from '../world/atmosphere-us76.js';
import { airVelocityEci, createWind, windAt, windEnuToEcef } from '../world/wind.js';
import { engineThrust } from '../parts/engines.js';
import { SimStateError, createSimState, getBody, refreshMassProperties, validateBody } from './state.js';
import { CommandError } from './bus.js';

export const TICK_ORDER = Object.freeze(['commands', 'actuators', 'feed', 'forces', 'integrate', 'events', 'recorder']);

const HALF = 0.5;
const QUAT_LEN = 4;
const STATE_LEN = 7; // q (4) + w (3)
const fail = (code, message) => {
  throw new SimStateError(code, message);
};
const finite3 = (v) => (Array.isArray(v) || ArrayBuffer.isView(v)) && v.length === 3 && Array.from(v).every((x) => typeof x === 'number' && Number.isFinite(x));

/**
 * @param {object} [config]
 * @param {object} [config.state]         existing state from createSimState (default: a new empty one)
 * @param {object} [config.wind]          createWind() model (default: none)
 * @param {boolean} [config.j2=true]      J2 gravity (false: point mass)
 * @param {number} [config.deltaT=0]      atmosphere temperature offset [K]
 * @param {Function} [config.engineInput] (bodyId, partId, tick) -> mass-flow fraction [0, 1] (see header)
 * @param {Function} [config.engineGimbal] (bodyId, partId, tick) -> { pitch, yaw } [rad] or null
 * @param {Function} [config.aero]        aerodynamic model (see header)
 * @param {object} [config.events]        event log (sim/events.js) that the core emits into
 * @param {object} [config.hooks]         { commands, actuators, feed, events, recorder }
 */
export function createSimulation(config = {}) {
  const sim = {
    state: config.state ?? createSimState(),
    config: {
      wind: config.wind ?? createWind(),
      j2: config.j2 !== false,
      deltaT: config.deltaT ?? 0,
      engineInput: config.engineInput ?? (() => 0),
      engineGimbal: config.engineGimbal ?? null,
      aero: config.aero ?? null,
      hooks: { ...(config.hooks ?? {}) },
    },
    events: config.events ?? null,
    cheated: false, // S15: a cheat edit sets this (see sim/cheat.js); summaries report it
    scratch: createScratch(),
    rk: createWorkspace(STATE_LEN),
  };
  for (const name of Object.keys(sim.config.hooks)) {
    if (!TICK_ORDER.includes(name)) fail('bad_hook', `unknown hook "${name}"; allowed: ${TICK_ORDER.join(', ')}`);
  }
  return sim;
}

function createScratch() {
  const v3 = () => new Float64Array(3);
  return {
    env: { t: 0, theta: 0, rEcef: v3(), lla: v3(), alt: 0, atm: createAtmosphereState(), windEnu: v3(), windEcef: v3(), vAir: v3(), vRelEci: v3(), vRelBody: v3() },
    forces: { gravity: v3(), thrustBody: v3(), aeroBody: v3(), contactBody: v3(), controlBody: v3(), thrustTorque: v3(), aeroMoment: v3(), contactMoment: v3(), controlMoment: v3(), accelNonGravEci: v3(), torqueBody: v3() },
    tmp: { a: v3(), b: v3(), c: v3(), vh: v3(), g1: v3(), tauBody: v3(), wd: v3(), wL: v3(), qd: new Float64Array(QUAT_LEN), y: new Float64Array(STATE_LEN) },
    pad: { e1: Float64Array.of(1, 0, 0), e2: Float64Array.of(0, 1, 0), e3: Float64Array.of(0, 0, 1), c1: v3(), c2: v3(), c3: v3(), m: mat3.create(), zero: v3(), omega: v3() },
  };
}

// ---------------------------------------------------------------------------------------------- environment

export function bodyEnvironment(sim, body) {
  const { env } = sim.scratch;
  const { state, config } = sim;
  env.t = SECONDS(state.tick);
  env.theta = earthRotationAngle(state.tick, state.theta0);
  eciToEcef(env.rEcef, body.r, env.theta);
  ecefToGeodetic(env.lla, env.rEcef);
  env.alt = env.lla[2];
  atmosphere(env.atm, env.alt, config.deltaT);
  windAt(env.windEnu, config.wind, env.alt, env.t);
  windEnuToEcef(env.windEcef, env.windEnu, env.lla[0], env.lla[1]);
  airVelocityEci(env.vAir, env.rEcef, env.windEcef, env.theta);
  for (let i = 0; i < 3; i += 1) env.vRelEci[i] = body.v[i] - env.vAir[i]; // v_rel = v_vehicle - v_air
  quat.rotateInverse(env.vRelBody, body.q, env.vRelEci);
  return env;
}

/** Engines of a body, cached per assembly revision: { id, engine, position (root frame), direction (root frame) }. */
export function listEngines(body) {
  const assembly = body.assembly;
  if (!assembly) return [];
  if (body.cache && body.cache.revision === assembly.revision) return body.cache.engines;
  const engines = [];
  for (const part of assembly.nodes.values()) {
    const engine = part.capabilities?.resolvedEngine;
    if (!engine) continue;
    const pose = assembly.transformOf(part.id);
    const m = pose.matrix; // row-major R; the engine +Z axis is the third column
    engines.push({ id: part.id, engine, position: Float64Array.from(pose.position), direction: Float64Array.of(m[2], m[5], m[8]) });
  }
  body.cache = { revision: assembly.revision, engines };
  return engines;
}

// ---------------------------------------------------------------------------------------------- forces

/**
 * Assemble all forces on one (unconstrained) body at the current tick. Returns the shared scratch `forces` object
 * (valid until the next call): gravity [m/s^2, ECI], thrustBody / aeroBody [N, body axes], thrustTorque / aeroMoment
 * [N m about the COM, body axes], accelNonGravEci [m/s^2], torqueBody [N m].
 */
export function assembleForces(sim, body) {
  if (body.assembly && body.massRevision !== body.assembly.revision) refreshMassProperties(body);
  const env = bodyEnvironment(sim, body);
  const f = sim.scratch.forces;
  const { a, b } = sim.scratch.tmp;

  gravityAcceleration(f.gravity, body.r, { j2: sim.config.j2 });

  f.thrustBody.fill(0);
  f.thrustTorque.fill(0);
  for (const e of listEngines(body)) {
    const fraction = sim.config.engineInput(body.id, e.id, sim.state.tick);
    if (!(typeof fraction === 'number' && fraction >= 0 && fraction <= 1)) fail('bad_input', `engineInput(${body.id}, ${e.id}) must be a number in [0, 1], got ${fraction}`);
    if (fraction === 0) continue;
    const thrustN = engineThrust(e.engine, { massFlowFraction: fraction, ambientPressurePa: env.atm.p }).thrustN;
    const gimbal = readGimbal(sim, body, e.id);
    if (gimbal) gimbalDirection(a, e.direction, gimbal.pitch, gimbal.yaw);
    else a.set(e.direction);
    for (let i = 0; i < 3; i += 1) {
      a[i] *= thrustN; // F
      b[i] = e.position[i] - body.comRoot[i]; // lever arm from the COM
    }
    for (let i = 0; i < 3; i += 1) f.thrustBody[i] += a[i];
    f.thrustTorque[0] += b[1] * a[2] - b[2] * a[1];
    f.thrustTorque[1] += b[2] * a[0] - b[0] * a[2];
    f.thrustTorque[2] += b[0] * a[1] - b[1] * a[0];
  }

  // Air-relative dynamic pressure at this state: telemetry and the max-Q event, not a force.
  let vRelSq = 0;
  for (let i = 0; i < 3; i += 1) vRelSq += env.vRelBody[i] * env.vRelBody[i];
  body.flight ??= createFlightState();
  body.flight.dynamicPressure = HALF * env.atm.rho * vRelSq;

  f.aeroBody.fill(0);
  f.aeroMoment.fill(0);
  if (sim.config.aero) {
    const atm = env.atm;
    const result = sim.config.aero({
      body,
      assembly: body.assembly,
      velocityBody: env.vRelBody,
      omegaBody: body.w,
      comRoot: body.comRoot,
      density: atm.rho,
      pressure: atm.p,
      temperature: atm.T,
      speedOfSound: atm.a,
      viscosity: atm.mu,
      altitude: env.alt,
    });
    if (!result || !finite3(result.forceBody) || !finite3(result.momentBody)) fail('bad_aero', `aero model for body "${body.id}" must return finite { forceBody, momentBody }`);
    f.aeroBody.set(result.forceBody);
    f.aeroMoment.set(result.momentBody);
  }

  // Ground contact (S14): the body's own model, if any (see sim/contact.js). Same contract as aero.
  f.contactBody.fill(0);
  f.contactMoment.fill(0);
  if (body.contact) {
    const result = body.contact.forces(sim, body);
    if (!result || !finite3(result.forceBody) || !finite3(result.momentBody)) fail('bad_contact', `contact model for body "${body.id}" must return finite { forceBody, momentBody }`);
    f.contactBody.set(result.forceBody);
    f.contactMoment.set(result.momentBody);
  }

  // Control hardware (S14b): legs/fins/RCS model, same contract as contact.
  f.controlBody.fill(0);
  f.controlMoment.fill(0);
  if (body.controls) {
    const result = body.controls.forces(sim, body);
    if (!result || !finite3(result.forceBody) || !finite3(result.momentBody)) fail('bad_controls', `control model for body "${body.id}" must return finite { forceBody, momentBody }`);
    f.controlBody.set(result.forceBody);
    f.controlMoment.set(result.momentBody);
  }

  // Non-gravitational acceleration in ECI (frozen over the tick) and total torque about the COM in body axes.
  for (let i = 0; i < 3; i += 1) {
    a[i] = (f.thrustBody[i] + f.aeroBody[i] + f.contactBody[i] + f.controlBody[i]) / body.mass;
    f.torqueBody[i] = f.thrustTorque[i] + f.aeroMoment[i] + f.contactMoment[i] + f.controlMoment[i];
  }
  quat.rotate(f.accelNonGravEci, body.q, a);
  return f;
}

// ---------------------------------------------------------------------------------------------- integration

/** y' for y = [q, w] with the torque and tensor held in sim.scratch.tmp (rotation RK4). */
function attitudeDerivative(sim, body, tau) {
  const { qd, wd, wL, a } = sim.scratch.tmp;
  return (t, y, out) => {
    quat.derivative(qd, y, y.subarray(QUAT_LEN, STATE_LEN));
    const w = y.subarray(QUAT_LEN, STATE_LEN);
    mat3.mulVec(wL, body.inertia, w); // I w
    a[0] = tau[0] - (w[1] * wL[2] - w[2] * wL[1]);
    a[1] = tau[1] - (w[2] * wL[0] - w[0] * wL[2]);
    a[2] = tau[2] - (w[0] * wL[1] - w[1] * wL[0]);
    mat3.mulVec(wd, body.inertiaInv, a); // w' = I^-1 (tau - w x I w)
    out[0] = qd[0]; out[1] = qd[1]; out[2] = qd[2]; out[3] = qd[3];
    out[4] = wd[0]; out[5] = wd[1]; out[6] = wd[2];
    return out;
  };
}

function integrateFree(sim, body, f) {
  const { vh, g1, y, tauBody } = sim.scratch.tmp;
  // Translation: kick-drift-kick, gravity re-evaluated at the new position.
  for (let i = 0; i < 3; i += 1) {
    vh[i] = body.v[i] + HALF * DT * (f.gravity[i] + f.accelNonGravEci[i]);
    body.r[i] += DT * vh[i];
  }
  gravityAcceleration(g1, body.r, { j2: sim.config.j2 });
  for (let i = 0; i < 3; i += 1) body.v[i] = vh[i] + HALF * DT * (g1[i] + f.accelNonGravEci[i]);
  // Rotation: RK4 on (q, w) with the torque frozen.
  tauBody.set(f.torqueBody);
  y.set(body.q, 0);
  y.set(body.w, QUAT_LEN);
  rk4(attitudeDerivative(sim, body, tauBody), 0, y, DT, sim.rk);
  renormalizeQuats(y, [0]);
  body.q.set(y.subarray(0, QUAT_LEN));
  body.w.set(y.subarray(QUAT_LEN, STATE_LEN));
}

// ---------------------------------------------------------------------------------------------- pad hold

/**
 * Pin a body to a site (see header). `site` comes from createSiteFrame / the sites registry (`entry.frame`).
 * @param {object} body
 * @param {{site:object, enu?:ArrayLike<number>, qRel?:ArrayLike<number>}} hold  enu: COM offset in the site ENU frame [m];
 *        qRel: body -> site-ENU attitude (default identity: body +Z up).
 */
export function setPadHold(sim, body, { site, enu = [0, 0, 0], qRel = [1, 0, 0, 0] }) {
  if (!site || !site.ecef || !site.enuFromEcef) fail('bad_hold', 'setPadHold: site must be a site frame (createSiteFrame)');
  if (!finite3(enu)) fail('bad_hold', 'setPadHold: enu must be 3 finite numbers');
  body.constraint = { kind: 'padHold', site, enu: Float64Array.from(enu), qRel: quat.normalize(new Float64Array(QUAT_LEN), qRel) };
  applyPadHold(sim, body, sim.state.tick);
  validateBody(body);
}

export function clearConstraint(body) {
  body.constraint = null;
}

function applyPadHold(sim, body, tick) {
  const { site, enu, qRel } = body.constraint;
  const p = sim.scratch.pad;
  const theta = earthRotationAngle(tick, sim.state.theta0);
  siteToEci(body.r, site, enu, theta);
  siteToEciVelocity(body.v, site, p.zero, enu, theta);
  siteToEciVector(p.c1, site, p.e1, theta);
  siteToEciVector(p.c2, site, p.e2, theta);
  siteToEciVector(p.c3, site, p.e3, theta);
  mat3.fromColumns(p.m, p.c1, p.c2, p.c3); // ENU axes expressed in ECI
  const qEnu = quat.fromMat3(sim.scratch.tmp.qd, p.m);
  quat.multiply(body.q, qEnu, qRel);
  quat.renormalize(body.q, body.q);
  earthAngularVelocity(p.omega);
  quat.rotateInverse(body.w, body.q, p.omega); // the body turns with the Earth
}

// ---------------------------------------------------------------------------------------------- tick

function runHooks(sim, name) {
  const hook = sim.config.hooks[name];
  if (!hook) return;
  for (const fn of Array.isArray(hook) ? hook : [hook]) fn(sim);
}

/** Advance the simulation by exactly one tick (pipeline in the header). Returns `sim`. */
export function stepSimulation(sim) {
  runHooks(sim, 'commands');
  runHooks(sim, 'actuators');
  runHooks(sim, 'feed');
  const newTick = sim.state.tick + 1;
  for (const body of sim.state.bodies.values()) {
    if (body.constraint) {
      if (body.assembly && body.massRevision !== body.assembly.revision) refreshMassProperties(body);
      applyPadHold(sim, body, newTick);
    } else {
      const f = assembleForces(sim, body); // 4. forces
      integrateFree(sim, body, f); // 5. integrate
    }
    validateBody(body);
  }
  sim.state.tick = newTick;
  updateFlightEvents(sim, newTick);
  runHooks(sim, 'events');
  runHooks(sim, 'recorder');
  return sim;
}

// ---------------------------------------------------------------------------------------------- telemetry events

function createFlightState() {
  return { dynamicPressure: 0, qMax: 0, qRising: false, maxQEmitted: false, released: false, liftedOff: false };
}

/** Emit core flight events (max-Q, liftoff) for the tick just completed. */
function updateFlightEvents(sim, tick) {
  for (const body of sim.state.bodies.values()) {
    const flight = body.flight;
    if (!flight) continue;
    const q = flight.dynamicPressure;
    if (q > flight.qMax) {
      flight.qMax = q;
      flight.qRising = true;
    } else if (flight.qRising && !flight.maxQEmitted && q < flight.qMax) {
      flight.qRising = false;
      flight.maxQEmitted = true;
      emitSimEvent(sim, 'max_q', { bodyId: body.id, dynamicPressurePa: flight.qMax, altitudeM: flightState(sim, body).altitudeM }, 'sim', tick);
    }
    if (flight.released && !flight.liftedOff) {
      const state = flightState(sim, body);
      if (state.verticalSpeedMps > 0) {
        flight.liftedOff = true;
        emitSimEvent(sim, 'liftoff', { bodyId: body.id, altitudeM: state.altitudeM, verticalSpeedMps: state.verticalSpeedMps, speedMps: state.speedMps }, 'sim', tick);
      }
    }
  }
}

const flightScratch = { rEcef: new Float64Array(3), lla: new Float64Array(3), m: new Float64Array(9), upEcef: new Float64Array(3), upEci: new Float64Array(3) };

/** Ground-relative altitude, speed and vertical speed of a body at the current tick. */
export function flightState(sim, body) {
  const theta = earthRotationAngle(sim.state.tick, sim.state.theta0);
  eciToEcef(flightScratch.rEcef, body.r, theta);
  ecefToGeodetic(flightScratch.lla, flightScratch.rEcef);
  enuFromEcefMatrix(flightScratch.m, flightScratch.lla[0], flightScratch.lla[1]);
  for (let i = 0; i < 3; i += 1) flightScratch.upEcef[i] = flightScratch.m[6 + i];
  ecefToEciVector(flightScratch.upEci, flightScratch.upEcef, theta);
  const omega = earthAngularVelocity(new Float64Array(3));
  const up = flightScratch.upEci;
  const vx = body.v[0] - (omega[1] * body.r[2] - omega[2] * body.r[1]);
  const vy = body.v[1] - (omega[2] * body.r[0] - omega[0] * body.r[2]);
  const vz = body.v[2] - (omega[0] * body.r[1] - omega[1] * body.r[0]);
  return {
    altitudeM: flightScratch.lla[2],
    speedMps: Math.hypot(vx, vy, vz),
    verticalSpeedMps: vx * up[0] + vy * up[1] + vz * up[2],
  };
}

/** Emit into the simulation's event log (a no-op when no log is attached). */
export function emitSimEvent(sim, type, data = {}, source = 'sim', tick = sim.state.tick) {
  sim.events?.emit(type, data, { tick, source });
}

// ---------------------------------------------------------------------------------------------- gimbal helpers

function readGimbal(sim, body, engineId) {
  if (!sim.config.engineGimbal) return null;
  const gimbal = sim.config.engineGimbal(body.id, engineId, sim.state.tick);
  if (gimbal === null || gimbal === undefined) return null;
  if (typeof gimbal.pitch !== 'number' || !Number.isFinite(gimbal.pitch) || typeof gimbal.yaw !== 'number' || !Number.isFinite(gimbal.yaw)) {
    fail('bad_gimbal', `engineGimbal(${body.id}, ${engineId}) must return finite { pitch, yaw } or null`);
  }
  return gimbal;
}

/** Rotate a unit thrust direction by Rx(yaw) * Ry(pitch); see the header convention. */
export function gimbalDirection(out, direction, pitch, yaw) {
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const x = direction[0] * cp + direction[2] * sp;
  const y0 = direction[1];
  const z0 = -direction[0] * sp + direction[2] * cp;
  out[0] = x;
  out[1] = y0 * cy + z0 * sy;
  out[2] = -y0 * sy + z0 * cy;
  return out;
}

// ---------------------------------------------------------------------------------------------- commands

/** Handlers for core-owned commands; merge with the propulsion handlers when creating a bus. */
export function coreCommandHandlers() {
  return Object.freeze({
    'clamps.release': (command, sim) => {
      let body;
      try {
        body = getBody(sim.state, command.payload.bodyId);
      } catch {
        throw new CommandError('unknown_body', 'clamps.release', `no body "${String(command.payload.bodyId)}"`);
      }
      if (!body.constraint) throw new CommandError('not_held', 'clamps.release', `body "${body.id}" is not held by clamps`);
      clearConstraint(body);
      body.flight ??= createFlightState();
      body.flight.released = true;
      emitSimEvent(sim, 'clamps_released', { bodyId: body.id }, command.source);
    },
  });
}

export function runTicks(sim, count) {
  if (!Number.isSafeInteger(count) || count < 0) fail('bad_count', `runTicks: count must be a non-negative integer, got ${count}`);
  for (let i = 0; i < count; i += 1) stepSimulation(sim);
  return sim;
}
