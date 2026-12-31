// Deterministic fixed-tick simulation core (S11).
//
// ---- Tick pipeline (Plan §4.7) -----------------------------------------------------------------------
// stepSimulation() advances `state.tick` by exactly one and runs, in this order:
//   1. commands   hooks.commands(sim)   S12 command bus (bus.js) drained and applied by the S12 session.
//   2. actuators  hooks.actuators(sim)  engine state machines and gimbal actuators (S12/S13).
//   3. feed       hooks.feed(sim)       S08b feed system (propellant draw, mass update) + delivery factors.
//   4. forces     assembleForces()      gravity, thrust, aerodynamics (wind-relative) -> force at the COM + torque about the COM.
//   5. integrate  integrateBody()       translation and rotation, or the kinematic pad-hold constraint.
//   6. events     hooks.events(sim)     S12 physics/engine events, S14+ (contact, separation, landing).
//   7. recorder   hooks.recorder(sim)   called with the state of the NEW tick (S12 channel registry).
// Steps 1-3 and 6-7 are injection points; hooks may be a function or an array of functions, run in order.
// `src/sim/session.js` wires the S12 bus/feed/events/recorder to these hooks.
//
// ---- Force assembly (everything below is evaluated ONCE per tick, at the start-of-tick state) -----------
// Gravity   a_g = gravityAcceleration(r) (central + J2, ECI; no centrifugal term). Acts at the COM: no torque.
//           Gravity-gradient torque is neglected (documented model limit).
// Thrust    For every part with capabilities.resolvedEngine (S10 engine parts; no id or role is inspected):
//           F = T * (engine +Z axis in the root frame), applied at the part origin (the engine exit-plane centre, the
//           S10 convention); torque about the COM = (p_engine - comRoot) x F. T = engineThrust(engine, ...) from S07
//           with the ambient pressure of the atmosphere model.
//
//           Gimbal (S12): config.gimbalInput(bodyId, partId, tick) -> { pitch, yaw } [rad] (default 0,0).
//           The engine +Z axis is rotated inside the engine part frame by the two angles and then mapped by
//           the part's body-frame rotation R_engine:
//               u_local = [ sin(yaw) cos(pitch), -sin(pitch), cos(pitch) cos(yaw) ]
//               u_root  = R_engine u_local
//           Sign convention: +pitch tips the thrust toward the engine's -Y axis; +yaw tips it toward +X.
//           Engines in a fixed slot (`engineSlot.capabilities.gimbal === false`) or without a gimbal record
//           ignore gimbalInput entirely. Because a sea-level engine sits AFT of the COM (z < 0), +yaw
//           (+Fx) produces a NEGATIVE pitch torque about the COM: tau_y = (z_engine - z_com) Fx < 0.
//           The command bus/actuator layer owns rate/accel limits; this layer only applies the angle.
//
//           Propellant delivery (S12, G7): sim.engineDelivery is an optional Map engineId -> deliveredFraction
//           in [0, 1] published by the feed hook. Thrust uses the product
//               massFlowFraction * deliveredFraction,
//           so a starved tick cannot produce phantom thrust while the state machine ramps down.
//           TEMPORARY THROTTLE INPUT: config.engineInput(bodyId, partId, tick) -> throttle fraction in [0, 1]
//           (the S07 massFlowFraction); the default is 0 for every engine. The S12 session supplies this from
//           its engine state machines.
// Aero      config.aero(context) -> { forceBody, momentBody }: force [N] and moment ABOUT THE COM [N m], both in body axes,
//           for the relative air velocity  v_rel = v_vehicle - v_air  expressed in body axes (never the reverse sign).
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
import { earthAngularVelocity, earthRotationAngle, eciToEcef, ecefToGeodetic, siteToEci, siteToEciVelocity, siteToEciVector } from '../frames/frames.js';
import { gravityAcceleration } from '../world/gravity.js';
import { atmosphere, createAtmosphereState } from '../world/atmosphere-us76.js';
import { airVelocityEci, createWind, windAt, windEnuToEcef } from '../world/wind.js';
import { engineThrust } from '../parts/engines.js';
import { SimStateError, createSimState, refreshMassProperties, validateBody } from './state.js';

export const TICK_ORDER = Object.freeze(['sense', 'guidance', 'commands', 'actuators', 'feed', 'forces', 'integrate', 'events', 'recorder']);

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
 * @param {Function} [config.engineInput] (bodyId, partId, tick) -> throttle fraction [0, 1]  (temporary, see header)
 * @param {Function} [config.gimbalInput] (bodyId, partId, tick) -> { pitch, yaw } [rad] (S12, see header)
 * @param {Function} [config.aero]        aerodynamic model (see header)
 * @param {Function} [config.rcs]         S14 RCS model: (context) -> { forceBody, torqueBody } [N, N m, body axes]
 * @param {Function} [config.contact]     S14 contact model: (context) -> { forceBody, torqueBody }
 * @param {object} [config.hooks]         { commands, actuators, feed, events, recorder }
 */
export function createSimulation(config = {}) {
  const sim = {
    state: config.state ?? createSimState(),
    config: {
      wind: config.wind ?? createWind(),
      windScale: config.windScale ?? 1,
      thrustScale: config.thrustScale ?? 1,
      j2: config.j2 !== false,
      deltaT: config.deltaT ?? 0,
      engineInput: config.engineInput ?? (() => 0),
      gimbalInput: config.gimbalInput ?? (() => null),
      aero: config.aero ?? null,
      rcs: config.rcs ?? null,
      contact: config.contact ?? null,
      slosh: config.slosh ?? null,
      chute: config.chute ?? null,
      hooks: { ...(config.hooks ?? {}) },
    },
    // S12 feed hook publishes delivered fractions here; absent means "fully delivered".
    engineDelivery: new Map(),
    lastAeroValidity: new Map(),
    lastThrustEci: new Map(),
    lastAeroEci: new Map(),
    lastImu: new Map(),
    scratch: createScratch(),
    rk: createWorkspace(STATE_LEN),
  };
  for (const body of sim.state.bodies.values()) ensureImu(sim, body.id);
  for (const name of Object.keys(sim.config.hooks)) {
    if (!TICK_ORDER.includes(name)) fail('bad_hook', `unknown hook "${name}"; allowed: ${TICK_ORDER.join(', ')}`);
  }
  return sim;
}

/** Pre-allocated integrated-IMU record for one body. */
function ensureImu(sim, bodyId) {
  let imu = sim.lastImu.get(bodyId);
  if (!imu) {
    imu = {
      dvBody: new Float64Array(3),
      dthetaBody: new Float64Array(3),
      specificForceBody: new Float64Array(3),
      gyroBody: new Float64Array(3),
      valid: false,
    };
    sim.lastImu.set(bodyId, imu);
  }
  return imu;
}

function createScratch() {
  const v3 = () => new Float64Array(3);
  return {
    env: { t: 0, theta: 0, rEcef: v3(), lla: v3(), alt: 0, atm: createAtmosphereState(), windEnu: v3(), windEcef: v3(), vAir: v3(), vRelEci: v3(), vRelBody: v3() },
    forces: { gravity: v3(), thrustBody: v3(), aeroBody: v3(), rcsBody: v3(), contactBody: v3(), thrustTorque: v3(), aeroMoment: v3(), rcsTorque: v3(), contactTorque: v3(), accelNonGravEci: v3(), torqueBody: v3() },
    tmp: { a: v3(), b: v3(), c: v3(), vh: v3(), g1: v3(), tauBody: v3(), wd: v3(), wL: v3(), qd: new Float64Array(QUAT_LEN), y: new Float64Array(STATE_LEN), comDelta: v3(), comShift: v3(), comVel: v3() },
    pad: { e1: Float64Array.of(1, 0, 0), e2: Float64Array.of(0, 1, 0), e3: Float64Array.of(0, 0, 1), c1: v3(), c2: v3(), c3: v3(), m: mat3.create(), zero: v3(), omega: v3(), root: v3() },
  };
}

// ---------------------------------------------------------------------------------------------- environment

function evaluateEnvironment(sim, body) {
  const { env } = sim.scratch;
  const { state, config } = sim;
  env.t = SECONDS(state.tick);
  env.theta = earthRotationAngle(state.tick, state.theta0);
  eciToEcef(env.rEcef, body.r, env.theta);
  ecefToGeodetic(env.lla, env.rEcef);
  env.alt = env.lla[2];
  atmosphere(env.atm, env.alt, config.deltaT);
  windAt(env.windEnu, config.wind, env.alt, env.t);
  const windScale = Number.isFinite(config.windScale) ? config.windScale : 1;
  if (windScale !== 1) {
    for (let i = 0; i < 3; i += 1) env.windEnu[i] *= windScale;
  }
  windEnuToEcef(env.windEcef, env.windEnu, env.lla[0], env.lla[1]);
  airVelocityEci(env.vAir, env.rEcef, env.windEcef, env.theta);
  for (let i = 0; i < 3; i += 1) env.vRelEci[i] = body.v[i] - env.vAir[i]; // v_rel = v_vehicle - v_air
  quat.rotateInverse(env.vRelBody, body.q, env.vRelEci);
  return env;
}

/** Engines of a body, cached per assembly revision: { id, engine, position, direction, matrix, gimbal }. */
function engineList(body) {
  const assembly = body.assembly;
  if (!assembly) return [];
  if (body.cache && body.cache.revision === assembly.revision) return body.cache.engines;
  const engines = [];
  for (const part of assembly.nodes.values()) {
    const engine = part.capabilities?.resolvedEngine;
    if (!engine) continue;
    const pose = assembly.transformOf(part.id);
    const m = pose.matrix; // row-major R; the engine +Z axis is the third column
    const slotGimbal = part.capabilities?.engineSlot?.capabilities?.gimbal;
    engines.push({
      id: part.id,
      engine,
      position: Float64Array.from(pose.position),
      direction: Float64Array.of(m[2], m[5], m[8]), // undeflected, kept for callers/tests
      matrix: Float64Array.from(m),
      gimbal: Boolean(engine.gimbalCapable && slotGimbal !== false),
    });
  }
  // Canonical id order keeps thrust summation bit-identical across snapshot rewind / reattach,
  // regardless of assembly node iteration order.
  engines.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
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
  const env = evaluateEnvironment(sim, body);
  const f = sim.scratch.forces;
  const { a, b } = sim.scratch.tmp;

  gravityAcceleration(f.gravity, body.r, { j2: sim.config.j2 });

  f.thrustBody.fill(0);
  f.thrustTorque.fill(0);
  for (const e of engineList(body)) {
    const fraction = sim.config.engineInput(body.id, e.id, sim.state.tick);
    if (!(typeof fraction === 'number' && fraction >= 0 && fraction <= 1)) fail('bad_input', `engineInput(${body.id}, ${e.id}) must be a number in [0, 1], got ${fraction}`);
    const delivered = sim.engineDelivery.get(e.id) ?? 1;
    if (!(typeof delivered === 'number' && delivered >= 0 && delivered <= 1)) fail('bad_input', `engineDelivery(${e.id}) must be a number in [0, 1], got ${delivered}`);
    const effective = fraction * delivered;
    if (effective === 0) continue;

    // Undeflected axis is the engine part's +Z column; a gimbal command rotates it in the part frame.
    let ux = e.direction[0];
    let uy = e.direction[1];
    let uz = e.direction[2];
    if (e.gimbal) {
      const gimbal = sim.config.gimbalInput(body.id, e.id, sim.state.tick);
      if (gimbal !== null && gimbal !== undefined) {
        const pitch = gimbal.pitch ?? 0;
        const yaw = gimbal.yaw ?? 0;
        if (!Number.isFinite(pitch) || !Number.isFinite(yaw)) fail('bad_input', `gimbalInput(${body.id}, ${e.id}) must be finite { pitch, yaw } [rad]`);
        const cp = Math.cos(pitch);
        const sp = Math.sin(pitch);
        const cy = Math.cos(yaw);
        const sy = Math.sin(yaw);
        const lx = sy * cp;
        const ly = -sp;
        const lz = cp * cy;
        const m = e.matrix; // row-major engine -> root rotation
        ux = m[0] * lx + m[1] * ly + m[2] * lz;
        uy = m[3] * lx + m[4] * ly + m[5] * lz;
        uz = m[6] * lx + m[7] * ly + m[8] * lz;
      }
    }

    const thrustScale = Number.isFinite(sim.config.thrustScale) ? sim.config.thrustScale : 1;
    const thrustN = engineThrust(e.engine, { massFlowFraction: effective, ambientPressurePa: env.atm.p }).thrustN * thrustScale;
    for (let i = 0; i < 3; i += 1) {
      a[i] = (i === 0 ? ux : i === 1 ? uy : uz) * thrustN; // F
      b[i] = e.position[i] - body.comRoot[i]; // lever arm from the COM
    }
    for (let i = 0; i < 3; i += 1) f.thrustBody[i] += a[i];
    f.thrustTorque[0] += b[1] * a[2] - b[2] * a[1];
    f.thrustTorque[1] += b[2] * a[0] - b[0] * a[2];
    f.thrustTorque[2] += b[0] * a[1] - b[1] * a[0];
  }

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
      thrustBody: f.thrustBody,
      thrustN: Math.hypot(f.thrustBody[0], f.thrustBody[1], f.thrustBody[2]),
    });
    if (!result || !finite3(result.forceBody) || !finite3(result.momentBody)) fail('bad_aero', `aero model for body "${body.id}" must return finite { forceBody, momentBody }`);
    if (result.validity) sim.lastAeroValidity.set(body.id, result.validity);
    f.aeroBody.set(result.forceBody);
    f.aeroMoment.set(result.momentBody);
  }

  // S14: optional RCS and contact wrenches. Both are no-ops when the callbacks are absent, so the
  // S11-S13 force assembly is bit-identical when S14 features are not wired in.
  f.rcsBody.fill(0);
  f.rcsTorque.fill(0);
  if (sim.config.rcs) {
    const result = sim.config.rcs({
      body,
      tick: sim.state.tick,
      theta: env.theta,
      time: env.t,
      comRoot: body.comRoot,
      assembly: body.assembly,
      ambientPressurePa: env.atm.p,
    });
    if (result) {
      if (!finite3(result.forceBody) || !finite3(result.torqueBody)) fail('bad_rcs', `rcs model for body "${body.id}" must return finite { forceBody, torqueBody }`);
      f.rcsBody.set(result.forceBody);
      f.rcsTorque.set(result.torqueBody);
    }
  }

  f.contactBody.fill(0);
  f.contactTorque.fill(0);
  if (sim.config.contact) {
    const result = sim.config.contact({
      body,
      tick: sim.state.tick,
      theta: env.theta,
      time: env.t,
      comRoot: body.comRoot,
      assembly: body.assembly,
      ambientPressurePa: env.atm.p,
    });
    if (result) {
      if (!finite3(result.forceBody) || !finite3(result.torqueBody)) fail('bad_contact', `contact model for body "${body.id}" must return finite { forceBody, torqueBody }`);
      f.contactBody.set(result.forceBody);
      f.contactTorque.set(result.torqueBody);
    }
  }

  // Fairing parachute: a wrench like RCS/contact, no-op when not wired in.
  const chute = sim.config.chute?.({ body, comRoot: body.comRoot, velocityBody: env.vRelBody, omegaBody: body.w, density: env.atm.rho });
  if (chute) {
    for (let i = 0; i < 3; i += 1) {
      f.rcsBody[i] += chute.forceBody[i];
      f.rcsTorque[i] += chute.torqueBody[i];
    }
  }

  // Propellant slosh reacts to the acceleration produced by every other force, so it is evaluated last.
  if (sim.config.slosh && body.assembly) {
    const { b: accelBody, c: alphaBody, wL, tauBody } = sim.scratch.tmp;
    mat3.mulVec(wL, body.inertia, body.w);
    const w = body.w;
    for (let i = 0; i < 3; i += 1) {
      accelBody[i] = (f.thrustBody[i] + f.aeroBody[i] + f.rcsBody[i] + f.contactBody[i]) / body.mass;
      tauBody[i] = f.thrustTorque[i] + f.aeroMoment[i] + f.rcsTorque[i] + f.contactTorque[i];
    }
    tauBody[0] -= w[1] * wL[2] - w[2] * wL[1];
    tauBody[1] -= w[2] * wL[0] - w[0] * wL[2];
    tauBody[2] -= w[0] * wL[1] - w[1] * wL[0];
    mat3.mulVec(alphaBody, body.inertiaInv, tauBody);
    const slosh = sim.config.slosh({ body, assembly: body.assembly, comRoot: body.comRoot, accelBody, alphaBody, omegaBody: w });
    if (slosh) {
      for (let i = 0; i < 3; i += 1) {
        f.rcsBody[i] += slosh.forceBody[i];
        f.rcsTorque[i] += slosh.torqueBody[i];
      }
    }
  }

  // Non-gravitational acceleration in ECI (frozen over the tick) and total torque about the COM in body axes.
  for (let i = 0; i < 3; i += 1) {
    a[i] = (f.thrustBody[i] + f.aeroBody[i] + f.rcsBody[i] + f.contactBody[i]) / body.mass;
    f.torqueBody[i] = f.thrustTorque[i] + f.aeroMoment[i] + f.rcsTorque[i] + f.contactTorque[i];
  }
  quat.rotate(f.accelNonGravEci, body.q, a);

  // ZADS-5E: integrated IMU specific force for the free-flying body (non-gravitational forces).
  const imu = ensureImu(sim, body.id);
  for (let i = 0; i < 3; i += 1) {
    imu.specificForceBody[i] = a[i];
    imu.dvBody[i] = a[i] * DT;
    imu.gyroBody[i] = body.w[i];
    imu.dthetaBody[i] = body.w[i] * DT;
  }
  imu.valid = true;

  // ZADS-5C: actual body-frame thrust/aero forces rotated into ECI for debug overlays.
  // Reuse one Float64Array(3) per body so per-tick rendering bookkeeping allocates nothing.
  let thrustEci = sim.lastThrustEci.get(body.id);
  if (!thrustEci) {
    thrustEci = new Float64Array(3);
    sim.lastThrustEci.set(body.id, thrustEci);
  }
  quat.rotate(thrustEci, body.q, f.thrustBody);
  let aeroEci = sim.lastAeroEci.get(body.id);
  if (!aeroEci) {
    aeroEci = new Float64Array(3);
    sim.lastAeroEci.set(body.id, aeroEci);
  }
  quat.rotate(aeroEci, body.q, f.aeroBody);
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
 * @param {{site:object, enu?:ArrayLike<number>, qRel?:ArrayLike<number>, anchor?:'com'|'root'}} hold
 *        enu: COM offset (anchor 'com') or structural root offset (anchor 'root') in the site ENU frame [m];
 *        qRel: body -> site-ENU attitude (default identity: body +Z up). 'root' keeps z = 0, the aft plane
 *        bolted to the launch clamps, fixed while propellant drains and the COM shifts.
 */
export function setPadHold(sim, body, { site, enu = [0, 0, 0], qRel = [1, 0, 0, 0], anchor = 'com' }) {
  if (!site || !site.ecef || !site.enuFromEcef) fail('bad_hold', 'setPadHold: site must be a site frame (createSiteFrame)');
  if (!finite3(enu)) fail('bad_hold', 'setPadHold: enu must be 3 finite numbers');
  if (anchor !== 'com' && anchor !== 'root') fail('bad_hold', `setPadHold: anchor must be 'com' or 'root', got ${String(anchor)}`);
  body.constraint = { kind: 'padHold', site, enu: Float64Array.from(enu), qRel: quat.normalize(new Float64Array(QUAT_LEN), qRel), anchor };
  applyPadHold(sim, body, sim.state.tick);
  validateBody(body);
}

export function clearConstraint(body) {
  body.constraint = null;
}

function applyPadHold(sim, body, tick) {
  if (body.assembly && body.massRevision !== body.assembly.revision) refreshMassProperties(body);
  const { site, enu, qRel, anchor = 'com' } = body.constraint;
  const p = sim.scratch.pad;
  const theta = earthRotationAngle(tick, sim.state.theta0);
  siteToEciVector(p.c1, site, p.e1, theta);
  siteToEciVector(p.c2, site, p.e2, theta);
  siteToEciVector(p.c3, site, p.e3, theta);
  mat3.fromColumns(p.m, p.c1, p.c2, p.c3); // ENU axes expressed in ECI
  const qEnu = quat.fromMat3(sim.scratch.tmp.qd, p.m);
  quat.multiply(body.q, qEnu, qRel);
  quat.renormalize(body.q, body.q);

  siteToEci(body.r, site, enu, theta);
  if (anchor === 'root') {
    // enu is the site position of the structural root origin (z = 0); the COM hangs off it.
    quat.rotate(p.root, body.q, body.comRoot);
    for (let i = 0; i < 3; i += 1) body.r[i] += p.root[i];
  }
  earthAngularVelocity(p.omega);
  // Exact co-rotating inertial velocity w_earth x r: the body has zero velocity relative to the ground.
  body.v[0] = -p.omega[2] * body.r[1];
  body.v[1] = p.omega[2] * body.r[0];
  body.v[2] = 0;
  quat.rotateInverse(body.w, body.q, p.omega); // the body turns with the Earth

  // ZADS-5E: pad-held accelerometer reads ~1 g along local Up (a_cent - g rotated into body axes).
  const imu = ensureImu(sim, body.id);
  const g = gravityAcceleration(sim.scratch.tmp.a, body.r, { j2: sim.config.j2 });
  const wz = p.omega[2];
  const aCent0 = -(wz * wz) * body.r[0];
  const aCent1 = -(wz * wz) * body.r[1];
  const fSpecEci = sim.scratch.tmp.b;
  fSpecEci[0] = aCent0 - g[0];
  fSpecEci[1] = aCent1 - g[1];
  fSpecEci[2] = -g[2];
  quat.rotateInverse(imu.specificForceBody, body.q, fSpecEci);
  for (let i = 0; i < 3; i += 1) {
    imu.dvBody[i] = imu.specificForceBody[i] * DT;
    imu.gyroBody[i] = body.w[i];
    imu.dthetaBody[i] = body.w[i] * DT;
  }
  imu.valid = true;
}

// ---------------------------------------------------------------------------------------------- tick

function runHooks(sim, name) {
  const hook = sim.config.hooks[name];
  if (!hook) return;
  for (const fn of Array.isArray(hook) ? hook : [hook]) fn(sim);
}

/** Advance the simulation by exactly one tick (pipeline in the header). Returns `sim`. */
export function stepSimulation(sim) {
  runHooks(sim, 'sense');
  runHooks(sim, 'guidance');
  runHooks(sim, 'commands');
  runHooks(sim, 'actuators');
  runHooks(sim, 'feed');
  const newTick = sim.state.tick + 1;
  for (const body of sim.state.bodies.values()) {
    // G5: the feed hook may have drained propellant this tick; refresh BEFORE the constraint branch so
    // a pre-release pad-hold burn never carries stale mass / COM / inertia (or hashes them). Also keep
    // the structural root r - R(q) comRoot and its velocity continuous as the COM moves.
    if (body.assembly && body.massRevision !== body.assembly.revision) {
      const hasPrev = body.massRevision >= 0 && !body.constraint;
      const oldX = body.comRoot[0];
      const oldY = body.comRoot[1];
      const oldZ = body.comRoot[2];
      refreshMassProperties(body);
      if (hasPrev) {
        const { comDelta, comShift, comVel } = sim.scratch.tmp;
        comDelta[0] = body.comRoot[0] - oldX;
        comDelta[1] = body.comRoot[1] - oldY;
        comDelta[2] = body.comRoot[2] - oldZ;
        if (comDelta[0] !== 0 || comDelta[1] !== 0 || comDelta[2] !== 0) {
          // Keep structural root r - R(q) comRoot and its velocity continuous as propellant drains.
          quat.rotate(comShift, body.q, comDelta);
          comVel[0] = body.w[1] * comDelta[2] - body.w[2] * comDelta[1];
          comVel[1] = body.w[2] * comDelta[0] - body.w[0] * comDelta[2];
          comVel[2] = body.w[0] * comDelta[1] - body.w[1] * comDelta[0];
          quat.rotate(comVel, body.q, comVel);
          for (let i = 0; i < 3; i += 1) {
            body.r[i] += comShift[i];
            body.v[i] += comVel[i];
          }
        }
      }
    }
    if (body.constraint) {
      applyPadHold(sim, body, newTick);
    } else {
      const f = assembleForces(sim, body); // 4. forces
      integrateFree(sim, body, f); // 5. integrate
    }
    validateBody(body);
  }
  sim.state.tick = newTick;
  runHooks(sim, 'events');
  runHooks(sim, 'recorder');
  return sim;
}

export function runTicks(sim, count) {
  if (!Number.isSafeInteger(count) || count < 0) fail('bad_count', `runTicks: count must be a non-negative integer, got ${count}`);
  for (let i = 0; i < count; i += 1) stepSimulation(sim);
  return sim;
}
