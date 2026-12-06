// Open-loop ascent script (S12 verification aid, NOT guidance).
//
// This is a small, deliberately simple M1 autopilot used to fly a scripted ascent headless so the
// core, the command bus, the feed and the engine plant can be exercised end to end. Guidance (M2)
// replaces it; it must not be described as a guidance law.
//
// Behaviour, all time-based and deterministic:
//   1. at t = 0 ignite every engine of the liftoff stage(s) at the program throttle (commands);
//   2. hold the clamps until `holdDownS`, then release them (commands);
//   3. follow a smooth pitch-over schedule measured from vertical (0 until `verticalHoldS`, then a
//      smoothstep ramp to `targetPitchDeg` at `pitchEndS`), flying toward the site's east;
//   4. each control tick, convert the attitude error and body rate into a desired angular
//      acceleration, turn that into the lateral thrust the engines must produce, and send one
//      engine.gimbal command per gimballed engine.
// The controller reads the true state (it is a test pilot, not an estimator) and adds no physics:
// the gimbals move through the S07 actuator model and the torque comes from the core's thrust
// assembly.
//
// Stage selection uses the data-driven stage tags of the first vehicle burn, never a part id.

import { GUIDANCE_HZ, SECONDS, SIM_HZ } from '../config/constants.js';
import { DEG } from '../config/units.js';
import { earthRotationAngle, ecefToEciVector, ecefToGeodetic, eciToEcef, enuFromEcefMatrix } from '../frames/frames.js';
import { getBody } from './state.js';

/** Default pitch/throttle/control program. Tuning values, not physical constants. */
export const ASCENT_PROGRAM = Object.freeze({
  throttle: 1,
  holdDownS: 4,
  verticalHoldS: 12,
  pitchEndS: 150,
  targetPitchDeg: 72,
  initialPitchDeg: 0,
  controlHz: GUIDANCE_HZ,
  pitchGain: 1.8,
  rateGain: 3.2,
});

const smoothstep = (f) => f * f * (3 - 2 * f);
const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);

/** Target pitch from vertical [rad] at mission time t [s]. */
export function targetPitch(t, program) {
  const base = program.initialPitchDeg * DEG;
  if (t <= program.verticalHoldS) return base;
  const span = Math.max(program.pitchEndS - program.verticalHoldS, Number.EPSILON);
  return base + program.targetPitchDeg * DEG * smoothstep(clamp((t - program.verticalHoldS) / span, 0, 1));
}

const scratch = {
  rEcef: new Float64Array(3),
  lla: new Float64Array(3),
  m: new Float64Array(9),
  eastEcef: new Float64Array(3),
  upEcef: new Float64Array(3),
  eastEci: new Float64Array(3),
  upEci: new Float64Array(3),
  desired: new Float64Array(3),
  noseBody: new Float64Array(3),
  err: new Float64Array(3),
  alpha: new Float64Array(3),
  torque: new Float64Array(3),
};

/** Local east and up unit vectors in ECI at the body's current position. */
function localFrame(sim, body) {
  const theta = earthRotationAngle(sim.state.tick, sim.state.theta0);
  eciToEcef(scratch.rEcef, body.r, theta);
  ecefToGeodetic(scratch.lla, scratch.rEcef);
  enuFromEcefMatrix(scratch.m, scratch.lla[0], scratch.lla[1]);
  for (let i = 0; i < 3; i += 1) {
    scratch.eastEcef[i] = scratch.m[i];
    scratch.upEcef[i] = scratch.m[6 + i];
  }
  ecefToEciVector(scratch.eastEci, scratch.eastEcef, theta);
  ecefToEciVector(scratch.upEci, scratch.upEcef, theta);
  return { east: scratch.eastEci, up: scratch.upEci };
}

// Body +Z in body coordinates is (0, 0, 1); R(q) maps body -> ECI.
const BODY_Z = Float64Array.of(0, 0, 1);

/**
 * @param {object} options
 * @param {object} options.bus        command bus (already constructed, with handlers)
 * @param {object} options.assembly   built vehicle assembly
 * @param {string} options.bodyId
 * @param {string[]} options.stageTags stage tags that ignite at liftoff
 * @param {object} [options.program]  overrides for ASCENT_PROGRAM
 */
export function createAscentScript({ bus, assembly, bodyId, stageTags, program: override = {}, ignite = true, releaseClamps = true } = {}) {
  if (!bus || typeof bus.send !== 'function') throw new TypeError('createAscentScript: needs a command bus');
  if (!assembly || typeof assembly.nodes?.values !== 'function') throw new TypeError('createAscentScript: needs an assembly');
  if (typeof bodyId !== 'string' || bodyId.length === 0) throw new TypeError('createAscentScript: bodyId must be a non-empty string');
  if (!Array.isArray(stageTags) || stageTags.length === 0) throw new TypeError('createAscentScript: stageTags must be a non-empty array');
  const program = Object.freeze({ ...ASCENT_PROGRAM, ...override });
  for (const key of ['throttle', 'holdDownS', 'verticalHoldS', 'pitchEndS', 'targetPitchDeg', 'initialPitchDeg', 'controlHz', 'pitchGain', 'rateGain']) {
    if (typeof program[key] !== 'number' || !Number.isFinite(program[key])) throw new TypeError(`createAscentScript: program.${key} must be a finite number`);
  }
  if (!(program.pitchEndS > program.verticalHoldS)) throw new RangeError('createAscentScript: pitchEndS must be greater than verticalHoldS');
  if (!(program.controlHz > 0)) throw new RangeError('createAscentScript: controlHz must be > 0');

  const engines = [];
  for (const part of assembly.nodes.values()) {
    if (!part.capabilities?.resolvedEngine) continue;
    if (!stageTags.includes(part.capabilities.stage)) continue;
    const engine = part.capabilities.resolvedEngine;
    engines.push({ id: part.id, engine, gimballed: engine.gimbalCapable && engine.gimbalMaxAngleRad !== null });
  }
  if (engines.length === 0) throw new RangeError(`createAscentScript: no liquid engines on stages [${stageTags.join(', ')}]`);

  // Thrust scale and moment arm for the controller (once, from the built vehicle).
  let thrustRef = 0;
  for (const { engine } of engines) thrustRef += engine.maxMassFlowKgS * engine.veVacMps;
  const props = assembly.massProperties();
  let enginePlaneZ = 0;
  for (const { id } of engines) enginePlaneZ += assembly.transformOf(id).position[2];
  enginePlaneZ /= engines.length;
  const leverZ = enginePlaneZ - props.centerOfMass[2];
  if (!(leverZ < 0)) throw new RangeError(`createAscentScript: engines are not below the centre of mass (lever ${leverZ.toFixed(3)} m); attitude authority is undefined`);
  if (!(thrustRef > 0)) throw new RangeError('createAscentScript: the selected engines have no established thrust');

  const everyTicks = Math.max(1, Math.round(SIM_HZ / program.controlHz));
  let started = false;
  let stopped = false;
  let released = !releaseClamps;
  let lastGimbal = null;

  function sendGimbal(sim, pitch, yaw) {
    if (lastGimbal && Math.abs(pitch - lastGimbal.pitch) < 1e-4 && Math.abs(yaw - lastGimbal.yaw) < 1e-4) return;
    lastGimbal = { pitch, yaw };
    for (const { id, gimballed } of engines) {
      if (!gimballed) continue;
      bus.send('engine.gimbal', { bodyId, engineId: id, pitch, yaw }, { tick: sim.state.tick, source: 'script' });
    }
  }

  /** Controller: attitude error -> desired angular acceleration -> gimbal angles (and its terms). */
  function computeControl(sim, body, pitchTarget) {
    const { east, up } = localFrame(sim, body);
    for (let i = 0; i < 3; i += 1) {
      scratch.desired[i] = up[i] * Math.cos(pitchTarget) + east[i] * Math.sin(pitchTarget);
    }
    // Desired nose direction in BODY axes.
    const q = body.q;
    const w = q[0];
    const x = q[1];
    const y = q[2];
    const z = q[3];
    // R^T d
    scratch.noseBody[0] = (1 - 2 * (y * y + z * z)) * scratch.desired[0] + 2 * (x * y + w * z) * scratch.desired[1] + 2 * (x * z - w * y) * scratch.desired[2];
    scratch.noseBody[1] = 2 * (x * y - w * z) * scratch.desired[0] + (1 - 2 * (x * x + z * z)) * scratch.desired[1] + 2 * (y * z + w * x) * scratch.desired[2];
    scratch.noseBody[2] = 2 * (x * z + w * y) * scratch.desired[0] + 2 * (y * z - w * x) * scratch.desired[1] + (1 - 2 * (x * x + y * y)) * scratch.desired[2];
    // Rotation vector taking body +Z onto the desired direction: Z x d = (-d_y, d_x, 0).
    scratch.err[0] = -scratch.noseBody[1];
    scratch.err[1] = scratch.noseBody[0];
    scratch.err[2] = 0;
    for (let i = 0; i < 3; i += 1) {
      scratch.alpha[i] = program.pitchGain * scratch.err[i] - program.rateGain * body.w[i];
    }
    // tau = I alpha. With the engine plane at leverZ < 0 below the COM:
    //   tau_y = leverZ * Fx  and  tau_x = -leverZ * Fy   =>  Fx = tau_y / leverZ, Fy = -tau_x / leverZ.
    const inertia = body.inertia;
    const tX = inertia[0] * scratch.alpha[0] + inertia[1] * scratch.alpha[1] + inertia[2] * scratch.alpha[2];
    const tY = inertia[3] * scratch.alpha[0] + inertia[4] * scratch.alpha[1] + inertia[5] * scratch.alpha[2];
    const fX = tY / leverZ;
    const fY = -tX / leverZ;
    // Small-angle gimbal: +pitch tilts thrust toward +X, +yaw toward +Y (core.js convention).
    return {
      pitch: Math.atan2(fX, thrustRef), yaw: Math.atan2(fY, thrustRef),
      error: [scratch.err[0], scratch.err[1], scratch.err[2]],
      desired: [scratch.desired[0], scratch.desired[1], scratch.desired[2]],
      noseBody: [scratch.noseBody[0], scratch.noseBody[1], scratch.noseBody[2]],
      alpha: [scratch.alpha[0], scratch.alpha[1], scratch.alpha[2]],
      forces: [fX, fY],
    };
  }

  /** Command hook: runs before bus.dispatch, so commands for this tick apply now. */
  function hook(sim) {
    if (stopped) return;
    const body = getBody(sim.state, bodyId);
    const tick = sim.state.tick;
    const t = SECONDS(tick);
    if (!started) {
      started = true;
      if (ignite) {
        for (const { id } of engines) {
          bus.send('engine.run', { bodyId, engineId: id, run: true, throttle: program.throttle }, { tick, source: 'script' });
        }
      }
    }
    if (releaseClamps && !released && t >= program.holdDownS) {
      released = true;
      bus.send('clamps.release', { bodyId }, { tick, source: 'script' });
    }
    if (!released) return;
    if (tick % everyTicks !== 0) return;
    const control = computeControl(sim, body, targetPitch(t, program));
    sendGimbal(sim, control.pitch, control.yaw);
  }

  /** Read-only diagnostics of the controller at the current state (tests and debugging). */
  function diagnostics(sim) {
    const body = getBody(sim.state, bodyId);
    const t = SECONDS(sim.state.tick);
    const pitchTarget = targetPitch(t, program);
    return Object.freeze({ t, pitchTarget, ...computeControl(sim, body, pitchTarget), released, started });
  }

  /** Internal state for an S15 snapshot (commands already sent stay in the bus log). */
  function snapshot() {
    return { started, stopped, released, lastGimbal: lastGimbal ? { ...lastGimbal } : null };
  }

  /** Restore `snapshot()` so a quickloaded run does not re-ignite or re-release. */
  function restore(data) {
    if (data === null || typeof data !== 'object') throw new TypeError('ascentScript.restore: snapshot must be an object');
    started = data.started === true;
    stopped = data.stopped === true;
    released = data.released === true;
    lastGimbal = data.lastGimbal ? { pitch: data.lastGimbal.pitch, yaw: data.lastGimbal.yaw } : null;
    return data;
  }

  return Object.freeze({
    hook,
    diagnostics,
    snapshot,
    restore,
    stop() { stopped = true; },
    get stopped() { return stopped; },
    program,
    engines: Object.freeze(engines.map((e) => Object.freeze({ id: e.id, gimballed: e.gimballed }))),
    get released() { return released; },
  });
}
