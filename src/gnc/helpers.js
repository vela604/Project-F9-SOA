// Reusable GNC helper toolkit (pure, deterministic, strictly inside src/gnc/ boundaries).
// Imports ONLY config/ and math/ so main guidance files stay compact and never duplicate
// 1-tick prediction, online CoP estimation, torque-to-gimbal allocation, or frame math.

import { DEFAULTS, DT, EARTH, WIND } from '../config/constants.js';
import { DEG, RAD } from '../config/units.js';
import * as vec3 from '../math/vec3.js';
import * as mat3 from '../math/mat3.js';
import * as quat from '../math/quat.js';
import { createWorkspace, rk4, renormalizeQuats } from '../math/integrators.js';

const EPS = DEFAULTS.tolerance.absolute;
const HALF = 0.5;
const QUAT_LEN = 4;
const ROT_STATE_LEN = 7;
const J2_COEFF = 1.5 * EARTH.J2 * EARTH.a * EARTH.a;
const FULL_TURN_DEG = DEFAULTS.angles.fullTurnDeg;

const clamp = (x, lo, hi) => (x < lo ? lo : (x > hi ? hi : x));

/**
 * WGS84 central + J2 gravitational acceleration in ECI [m/s^2].
 * Self-contained inside GNC layer (matches src/world/gravity.js).
 */
export function gravityEci(out, rEci, { j2 = true } = {}) {
  const x = rEci[0], y = rEci[1], z = rEci[2];
  const r2 = x * x + y * y + z * z;
  const r = Math.sqrt(r2);
  if (!(r > EPS)) {
    out[0] = 0; out[1] = 0; out[2] = 0;
    return out;
  }
  const invR2 = 1 / r2;
  const invR3 = invR2 / r;
  const central = -EARTH.GM * invR3;
  let gx = central * x;
  let gy = central * y;
  let gz = central * z;
  if (j2) {
    const z2OverR2 = (z * z) * invR2;
    const k = -EARTH.GM * J2_COEFF * invR3 * invR2;
    const xyFactor = 1 - 5 * z2OverR2;
    const zFactor = 3 - 5 * z2OverR2;
    gx += k * x * xyFactor;
    gy += k * y * xyFactor;
    gz += k * z * zFactor;
  }
  out[0] = gx; out[1] = gy; out[2] = gz;
  return out;
}

/**
 * Local East-North-Up unit basis vectors expressed in ECI from obs.nav geodetic/Earth angle.
 * Returns { east, north, up } as Float64Array(3).
 */
export function localEnuBasisEci(obs) {
  const lat = obs?.nav?.latRad ?? 0;
  const lon = obs?.nav?.lonRad ?? 0;
  const theta = obs?.nav?.earthRotationRad ?? 0;
  const sLat = Math.sin(lat), cLat = Math.cos(lat);
  const sLon = Math.sin(lon), cLon = Math.cos(lon);
  const cT = Math.cos(theta), sT = Math.sin(theta);
  const rotZ = (ex, ey, ez) => Float64Array.of(cT * ex - sT * ey, sT * ex + cT * ey, ez);
  const east = rotZ(-sLon, cLon, 0);
  const north = rotZ(-sLat * cLon, -sLat * sLon, cLat);
  const up = rotZ(cLat * cLon, cLat * sLon, sLat);
  return { east, north, up };
}

/**
 * Compute engine thrust unit vector in body root frame using core.js exact gimbal convention:
 * u_local = [sin(yaw)*cos(pitch), -sin(pitch), cos(pitch)*cos(yaw)], u_root = R_engine * u_local.
 */
export function engineThrustAxisBody(out, engineDesc, pitchRad = 0, yawRad = 0) {
  const m = engineDesc.matrix;
  const cp = Math.cos(pitchRad), sp = Math.sin(pitchRad);
  const cy = Math.cos(yawRad), sy = Math.sin(yawRad);
  const lx = sy * cp;
  const ly = -sp;
  const lz = cp * cy;
  out[0] = m[0] * lx + m[1] * ly + m[2] * lz;
  out[1] = m[3] * lx + m[4] * ly + m[5] * lz;
  out[2] = m[6] * lx + m[7] * ly + m[8] * lz;
  return out;
}

/**
 * Compute total propulsion force [N] and torque about live COM [N*m] in body axes from
 * effectorDescriptor + obs.propulsion + obs.airData.pressurePa.
 * Optional overrides allow predicting the wrench for candidate gimbal/throttle commands.
 */
export function computePropulsionWrench(descriptor, obs, { gimbalOverrides = null, throttleOverrides = null } = {}) {
  const forceBody = new Float64Array(3);
  const torqueBody = new Float64Array(3);
  const com = obs?.vehicle?.comRoot ?? [0, 0, 0];
  const pa = Number.isFinite(obs?.airData?.pressurePa) ? obs.airData.pressurePa : 0;
  const states = new Map();
  for (const e of obs?.propulsion?.engines ?? []) states.set(e.id, e);

  const axis = new Float64Array(3);
  let totalThrustN = 0;
  let totalMassFlowKgS = 0;
  let activeEngines = 0;

  for (const desc of descriptor?.engines ?? []) {
    const st = states.get(desc.id);
    if (!st || st.failed) continue;
    const overrideFrac = throttleOverrides?.[desc.id];
    const flowFrac = Number.isFinite(overrideFrac)
      ? clamp(overrideFrac, 0, 1)
      : (st.massFlowFraction ?? 0) * (st.deliveredFraction ?? 1);
    if (!(flowFrac > 0)) continue;
    const veVac = desc.veVacMps ?? 0;
    const maxMdot = desc.maxMassFlowKgS ?? 0;
    const ae = desc.exitAreaM2 ?? 0;
    const mdot = maxMdot * flowFrac;
    const thrustN = Math.max(0, mdot * veVac - pa * ae);
    if (!(thrustN > 0)) continue;

    const gOv = gimbalOverrides?.[desc.id];
    const pitch = desc.gimbal ? (Number.isFinite(gOv?.pitch) ? gOv.pitch : (st.gimbalPitchRad ?? 0)) : 0;
    const yaw = desc.gimbal ? (Number.isFinite(gOv?.yaw) ? gOv.yaw : (st.gimbalYawRad ?? 0)) : 0;
    engineThrustAxisBody(axis, desc, pitch, yaw);

    const fx = axis[0] * thrustN;
    const fy = axis[1] * thrustN;
    const fz = axis[2] * thrustN;
    const rx = desc.position[0] - com[0];
    const ry = desc.position[1] - com[1];
    const rz = desc.position[2] - com[2];

    forceBody[0] += fx;
    forceBody[1] += fy;
    forceBody[2] += fz;
    torqueBody[0] += ry * fz - rz * fy;
    torqueBody[1] += rz * fx - rx * fz;
    torqueBody[2] += rx * fy - ry * fx;
    totalThrustN += thrustN;
    totalMassFlowKgS += mdot;
    activeEngines += 1;
  }

  return { forceBody, torqueBody, totalThrustN, totalMassFlowKgS, activeEngines };
}

/**
 * Reusable 1-tick-ahead (or dtS-ahead) 6-DOF state predictor.
 * Uses the exact same Velocity Verlet translation + RK4 rigid-body rotation as sim/core.js,
 * driven purely from obs + descriptor (plus optional predicted actuator/aero wrenches).
 */
const _predRk = createWorkspace(ROT_STATE_LEN);

export function predictNextTick(obs, descriptor = null, opts = {}) {
  const dtS = Number.isFinite(opts.dtS) && opts.dtS > 0 ? opts.dtS : DT;
  const j2 = opts.j2 !== false;
  const mass = obs?.vehicle?.massKg ?? obs?.nav?.massKg ?? 1;
  const r0 = Float64Array.from(obs.nav.positionEci);
  const v0 = Float64Array.from(obs.nav.velocityEci);
  const q0 = quat.normalize(new Float64Array(QUAT_LEN), Float64Array.from(obs.nav.attitude));
  const w0 = Float64Array.from(obs.nav.ratesBody);
  const inertia = Float64Array.from(obs?.vehicle?.inertia ?? [1, 0, 0, 0, 1, 0, 0, 0, 1]);
  const inertiaInv = mat3.create();
  try {
    mat3.invert(inertiaInv, inertia);
  } catch {
    mat3.identity(inertiaInv);
  }

  const accelBody = new Float64Array(3);
  const torqueBody = new Float64Array(3);

  const hasOverrides = Boolean(opts.gimbalOverrides || opts.throttleOverrides);
  const propNow = descriptor ? computePropulsionWrench(descriptor, obs) : null;
  const propNext = descriptor && hasOverrides
    ? computePropulsionWrench(descriptor, obs, { gimbalOverrides: opts.gimbalOverrides, throttleOverrides: opts.throttleOverrides })
    : propNow;

  if (opts.forceBody) {
    for (let i = 0; i < 3; i += 1) accelBody[i] = opts.forceBody[i] / mass;
  } else if (obs?.imu?.valid && opts.useImu !== false) {
    for (let i = 0; i < 3; i += 1) accelBody[i] = obs.imu.specificForceBody[i];
    if (hasOverrides && propNow && propNext) {
      for (let i = 0; i < 3; i += 1) accelBody[i] += (propNext.forceBody[i] - propNow.forceBody[i]) / mass;
    }
  } else if (propNext) {
    const aeroF = opts.aeroForceBody ?? [0, 0, 0];
    for (let i = 0; i < 3; i += 1) accelBody[i] = (propNext.forceBody[i] + aeroF[i]) / mass;
  }

  if (opts.torqueBody) {
    for (let i = 0; i < 3; i += 1) torqueBody[i] = opts.torqueBody[i];
  } else {
    const aeroT = opts.aeroTorqueBody ?? [0, 0, 0];
    const rcsT = opts.rcsTorqueBody ?? [0, 0, 0];
    for (let i = 0; i < 3; i += 1) {
      torqueBody[i] = (propNext ? propNext.torqueBody[i] : 0) + aeroT[i] + rcsT[i];
    }
  }

  // Translation: Velocity Verlet (kick-drift-kick)
  const g0 = gravityEci(new Float64Array(3), r0, { j2 });
  const accelNonGravEci = quat.rotate(new Float64Array(3), q0, accelBody);
  const vh = new Float64Array(3);
  const r1 = new Float64Array(3);
  for (let i = 0; i < 3; i += 1) {
    vh[i] = v0[i] + HALF * dtS * (g0[i] + accelNonGravEci[i]);
    r1[i] = r0[i] + dtS * vh[i];
  }
  const g1 = gravityEci(new Float64Array(3), r1, { j2 });
  const v1 = new Float64Array(3);
  for (let i = 0; i < 3; i += 1) {
    v1[i] = vh[i] + HALF * dtS * (g1[i] + accelNonGravEci[i]);
  }

  // Rotation: RK4 on [q, w]
  const y = new Float64Array(ROT_STATE_LEN);
  y.set(q0, 0);
  y.set(w0, QUAT_LEN);
  const qd = new Float64Array(QUAT_LEN);
  const wL = new Float64Array(3);
  const rhs = new Float64Array(3);
  const wd = new Float64Array(3);
  rk4((_t, state, out) => {
    const w = state.subarray(QUAT_LEN, ROT_STATE_LEN);
    quat.derivative(qd, state, w);
    mat3.mulVec(wL, inertia, w);
    rhs[0] = torqueBody[0] - (w[1] * wL[2] - w[2] * wL[1]);
    rhs[1] = torqueBody[1] - (w[2] * wL[0] - w[0] * wL[2]);
    rhs[2] = torqueBody[2] - (w[0] * wL[1] - w[1] * wL[0]);
    mat3.mulVec(wd, inertiaInv, rhs);
    out[0] = qd[0]; out[1] = qd[1]; out[2] = qd[2]; out[3] = qd[3];
    out[4] = wd[0]; out[5] = wd[1]; out[6] = wd[2];
    return out;
  }, 0, y, dtS, _predRk);
  renormalizeQuats(y, [0]);

  const q1 = Float64Array.from(y.subarray(0, QUAT_LEN));
  const w1 = Float64Array.from(y.subarray(QUAT_LEN, ROT_STATE_LEN));
  const rMag = vec3.length(r1);
  return {
    dtS,
    positionEci: r1,
    velocityEci: v1,
    attitude: q1,
    ratesBody: w1,
    gravityEci: g1,
    accelNonGravBody: accelBody,
    torqueBody,
    altitudeApproxM: rMag - EARTH.a,
    speedEciMps: vec3.length(v1),
  };
}

/**
 * Online sensor-based Centre of Pressure (CoP) & aerodynamic wrench estimator.
 * Because guidance never receives the physics model CoP directly, this estimates:
 *   F_aero = m * a_imu - F_prop - F_rcs
 *   tau_aero = I * alpha + omega x (I * omega) - tau_prop - tau_rcs
 *   z_cp - z_com = (tau_aero_y * F_aero_x - tau_aero_x * F_aero_y) / (F_aero_x^2 + F_aero_y^2)
 * with observability gating (dynamic pressure & lateral force floor), clamping, and EMA smoothing.
 */
export function createCopEstimator({
  minQPa = 500,
  minLateralForceN = 1500,
  minZCopM = 0,
  maxZCopM = 75,
  copAlpha = 0.15,
  wrenchAlpha = 0.35,
  maxDtS = 0.25,
} = {}) {
  let prevTimeS = null;
  let prevW = null;
  let zCopRootM = null;
  let sampleCount = 0;
  let aeroForceBody = [0, 0, 0];
  let aeroTorqueBody = [0, 0, 0];

  const blend3 = (prev, next, alpha, initialized) => (
    initialized
      ? [prev[0] + alpha * (next[0] - prev[0]), prev[1] + alpha * (next[1] - prev[1]), prev[2] + alpha * (next[2] - prev[2])]
      : [next[0], next[1], next[2]]
  );

  function update(obs, descriptor, { rcsForceBody = null, rcsTorqueBody = null } = {}) {
    const timeS = obs?.timeS ?? 0;
    const wNow = obs?.nav?.ratesBody ?? obs?.imu?.gyroBody ?? [0, 0, 0];
    const comZ = obs?.vehicle?.comRoot?.[2] ?? 0;
    const qPa = obs?.airData?.dynamicPressurePa ?? 0;
    const onGround = Boolean(obs?.vehicle?.hasConstraint) || ((obs?.contact?.contacts?.length ?? 0) > 0);

    let observableNow = false;
    let rawZCopRootM = null;
    const prop = computePropulsionWrench(descriptor, obs);
    const rcsF = rcsForceBody ?? [0, 0, 0];
    const rcsT = rcsTorqueBody ?? [0, 0, 0];

    const dt = prevTimeS !== null ? timeS - prevTimeS : 0;
    if (obs?.imu?.valid && !onGround && prevW !== null && dt > EPS && dt <= maxDtS) {
      const mass = obs.vehicle.massKg;
      const I = obs.vehicle.inertia;
      const sf = obs.imu.specificForceBody;
      const fAeroRaw = [
        mass * sf[0] - prop.forceBody[0] - rcsF[0],
        mass * sf[1] - prop.forceBody[1] - rcsF[1],
        mass * sf[2] - prop.forceBody[2] - rcsF[2],
      ];
      const alphaVec = [
        (wNow[0] - prevW[0]) / dt,
        (wNow[1] - prevW[1]) / dt,
        (wNow[2] - prevW[2]) / dt,
      ];
      const wMid = [
        HALF * (wNow[0] + prevW[0]),
        HALF * (wNow[1] + prevW[1]),
        HALF * (wNow[2] + prevW[2]),
      ];
      const Ialpha = mat3.mulVec(new Float64Array(3), I, alphaVec);
      const Iw = mat3.mulVec(new Float64Array(3), I, wMid);
      const wCrossIw = vec3.cross(new Float64Array(3), wMid, Iw);
      const tAeroRaw = [
        Ialpha[0] + wCrossIw[0] - prop.torqueBody[0] - rcsT[0],
        Ialpha[1] + wCrossIw[1] - prop.torqueBody[1] - rcsT[1],
        Ialpha[2] + wCrossIw[2] - prop.torqueBody[2] - rcsT[2],
      ];

      const hadWrench = sampleCount > 0;
      aeroForceBody = blend3(aeroForceBody, fAeroRaw, wrenchAlpha, hadWrench);
      aeroTorqueBody = blend3(aeroTorqueBody, tAeroRaw, wrenchAlpha, hadWrench);

      const fLatSq = fAeroRaw[0] * fAeroRaw[0] + fAeroRaw[1] * fAeroRaw[1];
      const fLat = Math.sqrt(fLatSq);
      if (qPa >= minQPa && fLat >= minLateralForceN) {
        const dzCop = (tAeroRaw[1] * fAeroRaw[0] - tAeroRaw[0] * fAeroRaw[1]) / fLatSq;
        const candidateZ = comZ + dzCop;
        if (Number.isFinite(candidateZ) && candidateZ >= minZCopM && candidateZ <= maxZCopM) {
          rawZCopRootM = candidateZ;
          observableNow = true;
          zCopRootM = zCopRootM === null
            ? candidateZ
            : zCopRootM + copAlpha * (candidateZ - zCopRootM);
          sampleCount += 1;
        }
      }
    }

    prevTimeS = timeS;
    prevW = [wNow[0], wNow[1], wNow[2]];

    const valid = zCopRootM !== null;
    return {
      valid,
      observableNow,
      sampleCount,
      zCopRootM,
      rawZCopRootM,
      cpOffsetFromComM: valid ? zCopRootM - comZ : null,
      staticMarginM: valid ? comZ - zCopRootM : null,
      aeroForceBody: Float64Array.from(aeroForceBody),
      aeroTorqueBody: Float64Array.from(aeroTorqueBody),
    };
  }

  return {
    update,
    reset() {
      prevTimeS = null;
      prevW = null;
      zCopRootM = null;
      sampleCount = 0;
      aeroForceBody = [0, 0, 0];
      aeroTorqueBody = [0, 0, 0];
    },
    exportState() {
      return {
        prevTimeS,
        prevW: prevW ? [...prevW] : null,
        zCopRootM,
        sampleCount,
        aeroForceBody: [...aeroForceBody],
        aeroTorqueBody: [...aeroTorqueBody],
      };
    },
    importState(snap) {
      if (!snap || typeof snap !== 'object') return;
      prevTimeS = Number.isFinite(snap.prevTimeS) ? snap.prevTimeS : null;
      prevW = Array.isArray(snap.prevW) && snap.prevW.length === 3 ? [...snap.prevW] : null;
      zCopRootM = Number.isFinite(snap.zCopRootM) ? snap.zCopRootM : null;
      sampleCount = Number.isInteger(snap.sampleCount) ? snap.sampleCount : 0;
      aeroForceBody = Array.isArray(snap.aeroForceBody) && snap.aeroForceBody.length === 3 ? [...snap.aeroForceBody] : [0, 0, 0];
      aeroTorqueBody = Array.isArray(snap.aeroTorqueBody) && snap.aeroTorqueBody.length === 3 ? [...snap.aeroTorqueBody] : [0, 0, 0];
    },
  };
}

/**
 * Estimate live wind vector purely from sensor obs (nav ground velocity vs airData airspeed).
 * Zero cheating: uses only obs.nav + obs.airData.
 * Returns { east, north, up, speedMps, fromDeg } in local ENU.
 */
export function estimateWindEnu(obs) {
  const q = obs.nav.attitude;
  const vRelEci = quat.rotate(new Float64Array(3), q, obs.airData.velocityBody);
  const r = obs.nav.positionEci;
  const v = obs.nav.velocityEci;
  const vAirX = v[0] - vRelEci[0];
  const vAirY = v[1] - vRelEci[1];
  const vAirZ = v[2] - vRelEci[2];
  const vGndX = -EARTH.omega * r[1];
  const vGndY = EARTH.omega * r[0];
  const windEci = Float64Array.of(vAirX - vGndX, vAirY - vGndY, vAirZ);
  const { east, north, up } = localEnuBasisEci(obs);
  const e = vec3.dot(windEci, east);
  const n = vec3.dot(windEci, north);
  const u = vec3.dot(windEci, up);
  const speedMps = Math.hypot(e, n);
  const fromDeg = speedMps > EPS ? (((Math.atan2(-e, -n) * RAD) % FULL_TURN_DEG) + FULL_TURN_DEG) % FULL_TURN_DEG : 0;
  return { east: e, north: n, up: u, speedMps, fromDeg };
}

/**
 * Statistical altitude wind speed range from WIND constants alone.
 * Purely public forecast parameters — never reads any random seed or realization.
 */
export function forecastWindRangeAt(altitudeM, windScale = 1) {
  const p = WIND.defaultProfile;
  const alts = p.altitudes;
  let meanSpeed = p.speeds[0];
  let fromDeg = p.fromDeg[0];
  if (altitudeM >= alts[alts.length - 1]) {
    meanSpeed = p.speeds[alts.length - 1];
    fromDeg = p.fromDeg[alts.length - 1];
  } else if (altitudeM > alts[0]) {
    for (let i = 0; i < alts.length - 1; i += 1) {
      if (altitudeM >= alts[i] && altitudeM <= alts[i + 1]) {
        const t = (altitudeM - alts[i]) / (alts[i + 1] - alts[i]);
        const e0 = -p.speeds[i] * Math.sin(p.fromDeg[i] * DEG);
        const n0 = -p.speeds[i] * Math.cos(p.fromDeg[i] * DEG);
        const e1 = -p.speeds[i + 1] * Math.sin(p.fromDeg[i + 1] * DEG);
        const n1 = -p.speeds[i + 1] * Math.cos(p.fromDeg[i + 1] * DEG);
        const e = e0 + t * (e1 - e0);
        const n = n0 + t * (n1 - n0);
        meanSpeed = Math.hypot(e, n);
        fromDeg = meanSpeed > EPS ? (((Math.atan2(-e, -n) * RAD) % FULL_TURN_DEG) + FULL_TURN_DEG) % FULL_TURN_DEG : p.fromDeg[i];
        break;
      }
    }
  }
  const gustSigma = WIND.gust.sigmaFloor + WIND.gust.sigmaFraction * meanSpeed;
  const shearSpan = Math.max(1, WIND.shear.altitudeMax - WIND.shear.altitudeMin);
  const activeLayers = WIND.shear.layers * clamp((altitudeM - WIND.shear.altitudeMin) / shearSpan, 0, 1);
  const shearSigma = WIND.shear.sigma * Math.sqrt(activeLayers);
  const sigma = Math.hypot(gustSigma, shearSigma);
  const scale = Number.isFinite(windScale) && windScale >= 0 ? windScale : 1;
  return {
    altitudeM,
    meanSpeedMps: meanSpeed * scale,
    meanFromDeg: fromDeg,
    minSpeedMps: Math.max(0, (meanSpeed - 2 * sigma) * scale),
    maxSpeedMps: (meanSpeed + 2 * sigma) * scale,
    sigmaMps: sigma * scale,
  };
}

/**
 * Shortest-arc 3-axis attitude error vector in body frame [ex, ey, ez] rad:
 * rotates current body frame toward target attitude qTarget.
 */
export function attitudeErrorBody(qCurrent, qTarget) {
  const qInv = quat.conjugate(new Float64Array(QUAT_LEN), qCurrent);
  const qErr = quat.multiply(new Float64Array(QUAT_LEN), qInv, qTarget);
  quat.normalize(qErr, qErr);
  const rv = quat.toRotationVector(new Float64Array(3), qErr);
  return { errorBody: rv, angleRad: vec3.length(rv) };
}

/**
 * Build a twist-minimal target quaternion that points body +Z (nose) along desiredAxisEci.
 */
export function directionToTargetQuat(desiredAxisEci, qCurrent) {
  const curNose = quat.rotate(new Float64Array(3), qCurrent, Float64Array.of(0, 0, 1));
  const qDelta = quat.fromTwoVectors(new Float64Array(QUAT_LEN), curNose, desiredAxisEci);
  const out = quat.multiply(new Float64Array(QUAT_LEN), qDelta, qCurrent);
  return quat.normalize(out, out);
}

/**
 * Solve per-engine gimbal commands { type: "engine.gimbal", engineId, pitch, yaw } to produce
 * a desired body torque [tauX, tauY, tauZ] [N*m], matching core.js exact gimbal sign convention.
 */
export function solveGimbalForTorque(desiredTorqueBody, descriptor, obs, { stage = null, engineIds = null } = {}) {
  const com = obs?.vehicle?.comRoot ?? [0, 0, 0];
  const pa = Number.isFinite(obs?.airData?.pressurePa) ? obs.airData.pressurePa : 0;
  const states = new Map();
  for (const e of obs?.propulsion?.engines ?? []) states.set(e.id, e);
  const allowedIds = Array.isArray(engineIds) ? new Set(engineIds) : null;

  const active = [];
  let sumPitchGainX = 0;
  let sumYawGainY = 0;
  let sumRollGainSq = 0;

  for (const desc of descriptor?.engines ?? []) {
    if (!desc.gimbal || !(desc.gimbalMaxAngleRad > 0)) continue;
    if (stage !== null && desc.stage !== stage) continue;
    if (allowedIds && !allowedIds.has(desc.id)) continue;
    const st = states.get(desc.id);
    if (!st || st.failed) continue;
    const eff = (st.massFlowFraction ?? 0) * (st.deliveredFraction ?? 1);
    if (!(eff > 0)) continue;
    const thrustN = Math.max(0, eff * (desc.maxMassFlowKgS ?? 0) * (desc.veVacMps ?? 0) - pa * (desc.exitAreaM2 ?? 0));
    if (!(thrustN > 0)) continue;

    const m = desc.matrix;
    const dpFx = -m[1] * thrustN, dpFy = -m[4] * thrustN, dpFz = -m[7] * thrustN;
    const dyFx = m[0] * thrustN, dyFy = m[3] * thrustN, dyFz = m[6] * thrustN;
    const rx = desc.position[0] - com[0];
    const ry = desc.position[1] - com[1];
    const rz = desc.position[2] - com[2];

    const dpTx = ry * dpFz - rz * dpFy;
    const dyTy = rz * dyFx - rx * dyFz;
    const dpTz = rx * dpFy - ry * dpFx;
    const dyTz = rx * dyFy - ry * dyFx;

    sumPitchGainX += dpTx;
    sumYawGainY += dyTy;
    sumRollGainSq += dpTz * dpTz + dyTz * dyTz;
    active.push({ desc, dpTx, dyTy, dpTz, dyTz });
  }

  const tx = desiredTorqueBody[0] ?? 0;
  const ty = desiredTorqueBody[1] ?? 0;
  const tz = desiredTorqueBody[2] ?? 0;
  const sinPitch = Math.abs(sumPitchGainX) > EPS ? clamp(tx / sumPitchGainX, -0.999, 0.999) : 0;
  const sinYaw = Math.abs(sumYawGainY) > EPS ? clamp(ty / sumYawGainY, -0.999, 0.999) : 0;
  const commonPitch = Math.asin(sinPitch);
  const commonYaw = Math.asin(sinYaw);
  const rollScale = sumRollGainSq > EPS ? tz / sumRollGainSq : 0;

  const commands = [];
  for (const item of active) {
    const maxA = item.desc.gimbalMaxAngleRad;
    let pitch = commonPitch + rollScale * item.dpTz;
    let yaw = commonYaw + rollScale * item.dyTz;
    const mag = Math.hypot(pitch, yaw);
    if (mag > maxA && mag > EPS) {
      const s = maxA / mag;
      pitch *= s;
      yaw *= s;
    }
    commands.push({ type: 'engine.gimbal', engineId: item.desc.id, pitch, yaw });
  }
  return commands;
}

/**
 * Lightweight two-body orbital elements from ECI position & velocity.
 * Gives apogee/perigee altitude, inclination, and orbital plane normal without importing render/.
 */
export function orbitalElementsEci(rEci, vEci) {
  const r = vec3.length(rEci);
  const v2 = vec3.lengthSq(vEci);
  const h = vec3.cross(new Float64Array(3), rEci, vEci);
  const hMag = vec3.length(h);
  const radialSpeedMps = r > EPS ? vec3.dot(rEci, vEci) / r : 0;
  const horizontalSpeedMps = r > EPS ? hMag / r : 0;
  const energy = 0.5 * v2 - EARTH.GM / Math.max(r, 1);
  const semiMajorAxisM = Math.abs(energy) > EPS ? -EARTH.GM / (2 * energy) : Infinity;
  const eTerm = Math.max(0, 1 + (2 * energy * hMag * hMag) / (EARTH.GM * EARTH.GM));
  const eccentricity = Math.sqrt(eTerm);
  const perigeeRadiusM = energy < 0 ? semiMajorAxisM * (1 - eccentricity) : (hMag * hMag) / (EARTH.GM * (1 + eccentricity));
  const apogeeRadiusM = energy < 0 ? semiMajorAxisM * (1 + eccentricity) : Infinity;
  const planeNormalEci = hMag > EPS ? vec3.scale(new Float64Array(3), h, 1 / hMag) : Float64Array.of(0, 0, 1);
  const inclinationRad = Math.acos(clamp(planeNormalEci[2], -1, 1));
  return {
    apogeeM: Number.isFinite(apogeeRadiusM) ? apogeeRadiusM - EARTH.a : Infinity,
    perigeeM: perigeeRadiusM - EARTH.a,
    semiMajorAxisM,
    eccentricity,
    inclinationRad,
    inclinationDeg: inclinationRad * RAD,
    radialSpeedMps,
    horizontalSpeedMps,
    orbitalPlaneNormalEci: planeNormalEci,
  };
}
