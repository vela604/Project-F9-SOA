/**
 * ZADS-6A: fixed-layout FrameSnapshot serializer and 10 Hz TelemetrySnapshot builder.
 *
 * Pure ESM, relative imports only. Frame packing writes into a caller-supplied Float64Array so
 * the worker and inline transport share one compact binary layout and a 4-buffer pool.
 */

import { G0, SECONDS } from '../config/constants.js';
import { ecefToGeodetic, earthRotationAngle, eciToEcef } from '../frames/frames.js';
import * as quat from '../math/quat.js';
import { atmosphere } from '../world/atmosphere-us76.js';
import { airVelocityEci, createWind, windAt, windEnuToEcef } from '../world/wind.js';
import { ignitionsRemaining } from '../parts/engines.js';
import { createTankState } from '../parts/tanks.js';
import { hashState } from '../sim/state.js';

export const FRAME_LAYOUT_VERSION = 1;
export const MAX_BODIES = 8;
export const BODY_STRIDE = 13; // r[3], v[3], q[4], w[3]
export const SCALAR_COUNT = 12; // alt, airspeed, mach, qbar, pAmb, rho, legFrac, contact, finAngle[4]
export const MAX_ENGINES = 28;
export const ENGINE_STRIDE = 3; // throttle, gimbalY, gimbalZ
export const HEADER_SIZE = 8;
export const FRAME_POOL_SIZE = 4;

export const OFFSETS = Object.freeze({
  LAYOUT_VERSION: 0,
  SEQ: 1,
  TICK: 2,
  EPOCH: 3,
  THETA: 4,
  WARP: 5,
  BODY_COUNT: 6,
  FOCUS_INDEX: 7,
  BODIES: 8,
  SCALARS: 8 + MAX_BODIES * BODY_STRIDE,
  ALT: 112,
  AIRSPEED: 113,
  MACH: 114,
  QBAR: 115,
  P_AMB: 116,
  RHO: 117,
  LEG_FRAC: 118,
  CONTACT: 119,
  FIN_0: 120,
  FIN_1: 121,
  FIN_2: 122,
  FIN_3: 123,
  ENGINES: 8 + MAX_BODIES * BODY_STRIDE + SCALAR_COUNT,
});

export const FRAME_FLOATS = OFFSETS.ENGINES + MAX_ENGINES * ENGINE_STRIDE; // 208
export const FRAME_BYTES = FRAME_FLOATS * Float64Array.BYTES_PER_ELEMENT; // 1664

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const finiteOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/* Pre-allocated scratch so frame packing performs no typed-array allocation. */
const _rEcef = new Float64Array(3);
const _lla = new Float64Array(3);
const _windEnu = new Float64Array(3);
const _windEcef = new Float64Array(3);
const _vAir = new Float64Array(3);
const _atmo = { T: 0, p: 0, rho: 0, a: 0, mu: 0 };
const _euler = new Float64Array(3);
const _bxEci = new Float64Array(3);
const _byEci = new Float64Array(3);
const _bzEci = new Float64Array(3);
const _unitX = Float64Array.of(1, 0, 0);
const _unitY = Float64Array.of(0, 1, 0);
const _unitZ = Float64Array.of(0, 0, 1);
const TWO_PI = Math.PI * 2;
const _defaultWind = createWind();
const _tankFullCache = new WeakMap();

function fullTankMasses(tankObj) {
  if (!tankObj || typeof tankObj !== 'object') return null;
  let cached = _tankFullCache.get(tankObj);
  if (!cached) {
    try {
      const full = createTankState(tankObj, { fillFraction: 1 });
      cached = { oxidizer: full.oxidizerMass ?? 0, fuel: full.fuelMass ?? 0 };
    } catch {
      cached = { oxidizer: 0, fuel: 0 };
    }
    _tankFullCache.set(tankObj, cached);
  }
  return cached;
}

function computeLocalAttitude(out, q, lat, lonEci) {
  quat.rotate(_bxEci, q, _unitX);
  quat.rotate(_byEci, q, _unitY);
  quat.rotate(_bzEci, q, _unitZ);
  const cl = Math.cos(lat);
  const sl = Math.sin(lat);
  const cL = Math.cos(lonEci);
  const sL = Math.sin(lonEci);
  // ENU unit vectors in ECI:
  const eX = -sL, eY = cL, eZ = 0;
  const nX = -sl * cL, nY = -sl * sL, nZ = cl;
  const uX = cl * cL, uY = cl * sL, uZ = sl;
  // Nose (+Z body) in ENU:
  const zE = _bzEci[0] * eX + _bzEci[1] * eY + _bzEci[2] * eZ;
  const zN = _bzEci[0] * nX + _bzEci[1] * nY + _bzEci[2] * nZ;
  const zU = _bzEci[0] * uX + _bzEci[1] * uY + _bzEci[2] * uZ;
  const clampedZU = zU < -1 ? -1 : (zU > 1 ? 1 : zU);
  const pitchLocalRad = Math.asin(clampedZU);
  const horiz = Math.hypot(zE, zN);
  // Body +X and +Y in ENU:
  const xE = _bxEci[0] * eX + _bxEci[1] * eY + _bxEci[2] * eZ;
  const xN = _bxEci[0] * nX + _bxEci[1] * nY + _bxEci[2] * nZ;
  const xU = _bxEci[0] * uX + _bxEci[1] * uY + _bxEci[2] * uZ;
  const yE = _byEci[0] * eX + _byEci[1] * eY + _byEci[2] * eZ;
  const yN = _byEci[0] * nX + _byEci[1] * nY + _byEci[2] * nZ;
  let headingRad;
  let rollLocalRad;
  if (horiz > 1e-4) {
    headingRad = ((Math.atan2(zE, zN) % TWO_PI) + TWO_PI) % TWO_PI;
    // Horizon right = normalize(nose x U) = (zN, -zE, 0) / horiz
    const rE = zN / horiz;
    const rN = -zE / horiz;
    // Horizon up-perp = right x nose (points toward +U in the nose-U vertical plane)
    const upE = rN * zU;
    const upN = -rE * zU;
    const upU = rE * zN - rN * zE;
    const bxDotRight = xE * rE + xN * rN;
    const bxDotUp = xE * upE + xN * upN + xU * upU;
    // Right-wing-down positive roll about nose (+Z)
    rollLocalRad = Math.atan2(-bxDotUp, bxDotRight);
  } else {
    // Nearly vertical (pad!): azimuth from body +Y, zero roll
    headingRad = ((Math.atan2(yE, yN) % TWO_PI) + TWO_PI) % TWO_PI;
    rollLocalRad = 0;
  }
  out.headingRad = Number.isFinite(headingRad) ? headingRad : null;
  out.pitchLocalRad = Number.isFinite(pitchLocalRad) ? pitchLocalRad : null;
  out.rollLocalRad = Number.isFinite(rollLocalRad) ? rollLocalRad : null;
}
const _metrics = {
  alt: 0,
  airspeed: 0,
  mach: 0,
  qbar: 0,
  pAmb: 0,
  rho: 0,
  speedInertial: 0,
  vVert: 0,
  vHoriz: 0,
};

/** Fill the shared metrics scratch for one body (mirrors measureBody without allocating). */
function measureFocusMetrics(sim, body) {
  const tick = sim.state.tick;
  const theta = earthRotationAngle(tick, sim.state.theta0);
  eciToEcef(_rEcef, body.r, theta);
  ecefToGeodetic(_lla, _rEcef);
  const alt = _lla[2];
  atmosphere(_atmo, alt, sim.config?.deltaT ?? 0);
  const wind = sim.config?.wind ?? _defaultWind;
  windAt(_windEnu, wind, alt, SECONDS(tick));
  windEnuToEcef(_windEcef, _windEnu, _lla[0], _lla[1]);
  airVelocityEci(_vAir, _rEcef, _windEcef, theta);
  const rvx = body.v[0] - _vAir[0];
  const rvy = body.v[1] - _vAir[1];
  const rvz = body.v[2] - _vAir[2];
  const airspeed = Math.hypot(rvx, rvy, rvz);
  const speedInertial = Math.hypot(body.v[0], body.v[1], body.v[2]);
  const lat = _lla[0];
  const lonEci = _lla[1] + theta;
  const cl = Math.cos(lat);
  const upX = cl * Math.cos(lonEci);
  const upY = cl * Math.sin(lonEci);
  const upZ = Math.sin(lat);
  const vVert = body.v[0] * upX + body.v[1] * upY + body.v[2] * upZ;
  _metrics.alt = alt;
  _metrics.airspeed = airspeed;
  _metrics.mach = _atmo.a > 0 ? airspeed / _atmo.a : 0;
  _metrics.qbar = 0.5 * _atmo.rho * airspeed * airspeed;
  _metrics.pAmb = _atmo.p;
  _metrics.rho = _atmo.rho;
  _metrics.speedInertial = speedInertial;
  _metrics.vVert = vVert;
  _metrics.vHoriz = Math.sqrt(Math.max(0, speedInertial * speedInertial - vVert * vVert));
  return _metrics;
}

/** Allocate a pool of transferable fixed-size frame buffers. */
export function createFramePool(count = FRAME_POOL_SIZE) {
  return Array.from({ length: count }, () => new ArrayBuffer(FRAME_BYTES));
}

/** Deterministic topology projection of the live session. */
export function collectTopology(session) {
  const sim = session.sim;
  const bodyIds = [...sim.state.bodies.keys()].slice(0, MAX_BODIES);
  const bodyRoles = bodyIds.map((id) => sim.state.bodies.get(id)?.role ?? 'booster');
  const controls = session.controls instanceof Map ? session.controls : new Map();
  const engineIds = [...controls.keys()].sort().slice(0, MAX_ENGINES);
  const engineBodyIndices = [];
  const engineStages = [];
  const engineThrottleMin = [];
  const engineThrottleMax = [];
  for (const engineId of engineIds) {
    let ownerIndex = -1;
    for (let i = 0; i < bodyIds.length; i += 1) {
      const body = sim.state.bodies.get(bodyIds[i]);
      if (body?.assembly?.nodes?.has?.(engineId)) { ownerIndex = i; break; }
    }
    engineBodyIndices.push(ownerIndex);
    const control = controls.get(engineId);
    engineStages.push(control?.stage ?? null);
    engineThrottleMin.push(control?.engine?.throttleMin ?? 0);
    engineThrottleMax.push(control?.engine?.throttleMax ?? 1);
  }
  const key = `${bodyIds.join(',')}|${engineIds.join(',')}|${engineBodyIndices.join(',')}`;
  return {
    bodyIds,
    bodyRoles,
    engineIds,
    engineBodyIndices,
    engineStages,
    engineThrottleMin,
    engineThrottleMax,
    key,
  };
}

/** Structured-cloneable topology message for the main thread. */
export function buildTopologyMessage(session, epoch, { epochReason = 'topology' } = {}) {
  const topo = collectTopology(session);
  return {
    type: 'topology',
    layoutVersion: FRAME_LAYOUT_VERSION,
    epoch,
    epochReason,
    bodyIds: topo.bodyIds,
    bodyRoles: topo.bodyRoles,
    engineIds: topo.engineIds,
    engineBodyIndices: topo.engineBodyIndices,
    engineStages: topo.engineStages,
    engineThrottleMin: topo.engineThrottleMin,
    engineThrottleMax: topo.engineThrottleMax,
  };
}

function resolveFocusBody(session, focusBodyId) {
  const sim = session.sim;
  if (focusBodyId && sim.state.bodies.has(focusBodyId)) return sim.state.bodies.get(focusBodyId);
  if (session.activeBody) return session.activeBody;
  return sim.state.bodies.values().next().value ?? null;
}

/**
 * Pack the current simulation state into a fixed-layout Float64Array.
 * Zero typed-array allocations when `topology` is supplied.
 */
export function packFrameSnapshot(outF64, session, {
  seq = 0,
  epoch = 0,
  warp = 1,
  focusBodyId = null,
  topology = null,
} = {}) {
  if (!(outF64 instanceof Float64Array) || outF64.length < FRAME_FLOATS) {
    throw new RangeError(`packFrameSnapshot: outF64 must be a Float64Array of at least ${FRAME_FLOATS} floats`);
  }
  const sim = session.sim;
  const topo = topology ?? collectTopology(session);
  const bodyCount = Math.min(topo.bodyIds.length, MAX_BODIES);
  const focusBody = resolveFocusBody(session, focusBodyId);
  let focusIndex = focusBody ? topo.bodyIds.indexOf(focusBody.id) : -1;
  if (focusIndex < 0 && bodyCount > 0) focusIndex = 0;

  outF64[OFFSETS.LAYOUT_VERSION] = FRAME_LAYOUT_VERSION;
  outF64[OFFSETS.SEQ] = seq;
  outF64[OFFSETS.TICK] = sim.state.tick;
  outF64[OFFSETS.EPOCH] = epoch;
  outF64[OFFSETS.THETA] = earthRotationAngle(sim.state.tick, sim.state.theta0);
  outF64[OFFSETS.WARP] = warp;
  outF64[OFFSETS.BODY_COUNT] = bodyCount;
  outF64[OFFSETS.FOCUS_INDEX] = focusIndex;

  for (let i = 0; i < MAX_BODIES; i += 1) {
    const base = OFFSETS.BODIES + i * BODY_STRIDE;
    if (i < bodyCount) {
      const body = sim.state.bodies.get(topo.bodyIds[i]);
      if (body) {
        const r = body.r, v = body.v, q = body.q, w = body.w;
        outF64[base + 0] = r[0]; outF64[base + 1] = r[1]; outF64[base + 2] = r[2];
        outF64[base + 3] = v[0]; outF64[base + 4] = v[1]; outF64[base + 5] = v[2];
        outF64[base + 6] = q[0]; outF64[base + 7] = q[1]; outF64[base + 8] = q[2]; outF64[base + 9] = q[3];
        outF64[base + 10] = w[0]; outF64[base + 11] = w[1]; outF64[base + 12] = w[2];
        continue;
      }
    }
    for (let k = 0; k < BODY_STRIDE; k += 1) outF64[base + k] = 0;
  }

  for (let i = 0; i < SCALAR_COUNT; i += 1) outF64[OFFSETS.SCALARS + i] = 0;
  if (focusBody) {
    measureFocusMetrics(sim, focusBody);
    outF64[OFFSETS.ALT] = _metrics.alt;
    outF64[OFFSETS.AIRSPEED] = _metrics.airspeed;
    outF64[OFFSETS.MACH] = _metrics.mach;
    outF64[OFFSETS.QBAR] = _metrics.qbar;
    outF64[OFFSETS.P_AMB] = _metrics.pAmb;
    outF64[OFFSETS.RHO] = _metrics.rho;
    const ctrl = session.hardware?.get?.(focusBody.id) ?? null;
    const legFrac = ctrl && typeof ctrl.legDeployFraction === 'function'
      ? ctrl.legDeployFraction(focusBody)
      : 0;
    outF64[OFFSETS.LEG_FRAC] = Number.isFinite(legFrac) ? legFrac : 0;
    const summary = typeof session.contactSummary === 'function' ? session.contactSummary(focusBody.id) : null;
    const inContact = summary ? (summary.inContact ?? ((summary.contacts?.length ?? 0) > 0)) : false;
    outF64[OFFSETS.CONTACT] = inContact ? 1 : 0;
    const deflections = ctrl && typeof ctrl.finDeflections === 'function'
      ? ctrl.finDeflections(focusBody.assembly)
      : null;
    if (deflections) {
      const keys = Object.keys(deflections).sort();
      const count = Math.min(keys.length, 4);
      for (let i = 0; i < count; i += 1) {
        const value = deflections[keys[i]];
        outF64[OFFSETS.FIN_0 + i] = Number.isFinite(value) ? value : 0;
      }
    }
  }

  for (let i = 0; i < MAX_ENGINES; i += 1) {
    const base = OFFSETS.ENGINES + i * ENGINE_STRIDE;
    if (i < topo.engineIds.length && i < MAX_ENGINES) {
      const c = session.controls?.get?.(topo.engineIds[i]);
      outF64[base + 0] = c?.state?.massFlowFraction ?? 0;
      outF64[base + 1] = c?.pitch?.state?.position ?? 0;
      outF64[base + 2] = c?.yaw?.state?.position ?? 0;
    } else {
      outF64[base + 0] = 0;
      outF64[base + 1] = 0;
      outF64[base + 2] = 0;
    }
  }
  return outF64;
}

function bodyStages(body) {
  const stages = new Set();
  if (!body?.assembly?.nodes) return stages;
  for (const part of body.assembly.nodes.values()) {
    const stage = part?.capabilities?.stage;
    if (typeof stage === 'string') stages.add(stage);
  }
  return stages;
}

function primaryStageOf(session, body) {
  if (!body?.assembly?.nodes || !(session.controls instanceof Map)) return null;
  let first = null;
  for (const [partId, c] of session.controls) {
    if (!body.assembly.nodes.has(partId)) continue;
    const stage = c.stage ?? null;
    if (stage === 's1') return 's1';
    if (stage === 's2') first = first ?? 's2';
    else if (first === null && stage !== null) first = stage;
  }
  return first;
}

function resolveControlledBody(session, controlledBodyId, focusBody) {
  const sim = session.sim;
  if (controlledBodyId && sim.state.bodies.has(controlledBodyId)) return sim.state.bodies.get(controlledBodyId);
  return focusBody;
}

function finAngles(ctrl, body) {
  if (!ctrl || typeof ctrl.finDeflections !== 'function' || !body?.assembly) return [];
  const deflections = ctrl.finDeflections(body.assembly);
  if (!isObject(deflections)) return [];
  return Object.keys(deflections).sort().map((key) => {
    const value = deflections[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  });
}

function crashReasonFor(session, bodyId) {
  const log = session.events?.log;
  if (!log || typeof log.slice !== 'function') return null;
  const events = log.slice(0);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev?.type === 'crash' && (!ev.data?.bodyId || ev.data.bodyId === bodyId)) {
      return ev.data?.reason ?? ev.message ?? 'crash';
    }
  }
  return null;
}

function isBodyControllable(session, body) {
  if (!body) return false;
  if (body.role === 'fairing') return false;
  const nodes = body.assembly?.nodes;
  if (!nodes) return false;
  if (session.controls instanceof Map) {
    for (const engineId of session.controls.keys()) {
      if (nodes.has(engineId)) return true;
    }
  }
  for (const part of nodes.values()) {
    const caps = part?.capabilities;
    if (!caps) continue;
    if (caps.resolvedEngine || caps.thruster) return true;
    if (caps.rcsSystem || caps.rcsLayout || caps.rcs) return true;
    if (caps.aeroSurface?.kind === 'grid-fin') return true;
  }
  return false;
}

function inferFlightPhase({ crashed, clampsEngaged, contactStatus, alt, vVert, mach, qPa, enginesRunning, tick }) {
  if (crashed) return 'crashed';
  if (contactStatus?.landedLogged || contactStatus?.splashdownLogged) return 'landed';
  if (clampsEngaged || (tick === 0 && alt < 50 && Math.abs(vVert) < 0.5 && !enginesRunning)) return 'pad';
  if (vVert < -0.5 && alt < 15000) return 'landing';
  if (vVert < -5 && alt >= 15000 && alt < 85000 && (qPa > 50 || mach > 1.2)) return 'reentry';
  if (enginesRunning > 0 && vVert >= -5) return 'ascent';
  return 'coast';
}

/**
 * Build the 10 Hz plain-object TelemetrySnapshot consumed by the UI.
 */
export function buildTelemetrySnapshot(session, {
  epoch = 0,
  epochReason = 'topology',
  warp = 1,
  paused = false,
  focusBodyId = null,
  controlledBodyId = null,
  lastEventSeq = -1,
  lastAckSeq = -1,
  pendingAcks = null,
  includeHashes = false,
} = {}) {
  const sim = session.sim;
  const tick = sim.state.tick;
  const focusBody = resolveFocusBody(session, focusBodyId);
  const controlledBody = resolveControlledBody(session, controlledBodyId, focusBody);
  const topo = collectTopology(session);
  const ctrl = controlledBody ? (session.hardware?.get?.(controlledBody.id) ?? null) : null;

  const flight = {
    alt: null,
    vVert: null,
    vHoriz: null,
    speedInertial: null,
    mach: null,
    qPa: null,
    gLoad: null,
    pitch: null,
    yaw: null,
    roll: null,
    headingRad: null,
    pitchLocalRad: null,
    rollLocalRad: null,
    phase: null,
    rates: [null, null, null],
  };
  if (controlledBody?.r && controlledBody?.v) {
    measureFocusMetrics(sim, controlledBody);
    flight.alt = finiteOrNull(_metrics.alt);
    flight.vVert = finiteOrNull(_metrics.vVert);
    flight.vHoriz = finiteOrNull(_metrics.vHoriz);
    flight.speedInertial = finiteOrNull(_metrics.speedInertial);
    flight.mach = finiteOrNull(_metrics.mach);
    flight.qPa = finiteOrNull(_metrics.qbar);
    const imu = sim.lastImu?.get?.(controlledBody.id) ?? null;
    if (imu && imu.valid && imu.specificForceBody) {
      const sf = imu.specificForceBody;
      flight.gLoad = finiteOrNull(Math.hypot(sf[0], sf[1], sf[2]) / G0);
    }
    if (controlledBody.q && controlledBody.q.length >= 4) {
      quat.toEulerZYX(_euler, controlledBody.q);
      flight.yaw = finiteOrNull(_euler[0]);
      flight.pitch = finiteOrNull(_euler[1]);
      flight.roll = finiteOrNull(_euler[2]);
      const theta = earthRotationAngle(tick, sim.state.theta0);
      computeLocalAttitude(flight, controlledBody.q, _lla[0], _lla[1] + theta);
    }
    const w = controlledBody.w ?? imu?.gyroBody ?? null;
    if (w && w.length >= 3) {
      flight.rates = [finiteOrNull(w[0]), finiteOrNull(w[1]), finiteOrNull(w[2])];
    }
  }

  const feedSnap = session.feed?.snapshot?.() ?? null;
  const controlledStages = bodyStages(controlledBody);
  let loxKg = 0;
  let rp1Kg = 0;
  let loxCapKg = 0;
  let rp1CapKg = 0;
  const countedTankIds = new Set();
  if (controlledBody?.assembly?.nodes) {
    for (const [partId, part] of controlledBody.assembly.nodes) {
      const tankObj = part?.capabilities?.propellantTank?.tank ?? part?.capabilities?.tank ?? null;
      if (!tankObj) continue;
      const full = fullTankMasses(tankObj);
      if (full) {
        if (Number.isFinite(full.oxidizer)) loxCapKg += full.oxidizer;
        if (Number.isFinite(full.fuel)) rp1CapKg += full.fuel;
      }
      countedTankIds.add(tankObj.id ?? partId);
    }
  }
  if (feedSnap && Array.isArray(feedSnap.tanks)) {
    for (const tank of feedSnap.tanks) {
      if (!controlledStages.has(tank.domain)) continue;
      if (typeof tank.oxidizerMassKg === 'number' && Number.isFinite(tank.oxidizerMassKg)) loxKg += tank.oxidizerMassKg;
      if (typeof tank.fuelMassKg === 'number' && Number.isFinite(tank.fuelMassKg)) rp1Kg += tank.fuelMassKg;
      if (countedTankIds.has(tank.id)) continue;
      const fill = typeof tank.fillFraction === 'number' && tank.fillFraction > 0 ? tank.fillFraction : 0;
      if (fill > 0) {
        if (typeof tank.oxidizerMassKg === 'number' && Number.isFinite(tank.oxidizerMassKg)) loxCapKg += tank.oxidizerMassKg / fill;
        if (typeof tank.fuelMassKg === 'number' && Number.isFinite(tank.fuelMassKg)) rp1CapKg += tank.fuelMassKg / fill;
      }
    }
  }
  let gn2Kg = null;
  if (ctrl) {
    if (typeof ctrl.rcsTankMassKg === 'function') {
      gn2Kg = finiteOrNull(ctrl.rcsTankMassKg());
    } else if (typeof ctrl.rcsPropellant === 'function') {
      const prop = ctrl.rcsPropellant();
      gn2Kg = finiteOrNull(prop?.massKg);
    }
  }

  const engines = [];
  for (let i = 0; i < topo.engineIds.length; i += 1) {
    const id = topo.engineIds[i];
    const c = session.controls?.get?.(id);
    if (!c) continue;
    const ownerIndex = topo.engineBodyIndices[i];
    let ignitionsLeft = null;
    try {
      ignitionsLeft = ignitionsRemaining(c.engine, c.state);
      if (ignitionsLeft !== null) ignitionsLeft = finiteOrNull(ignitionsLeft);
    } catch {
      ignitionsLeft = null;
    }
    engines.push({
      id,
      bodyId: ownerIndex >= 0 ? topo.bodyIds[ownerIndex] : null,
      stage: c.stage ?? null,
      state: c.state?.phase ?? null,
      throttle: finiteOrNull(c.state?.massFlowFraction),
      commandedThrottle: finiteOrNull(c.command?.throttle),
      throttleMin: finiteOrNull(c.engine?.throttleMin ?? 0),
      throttleMax: finiteOrNull(c.engine?.throttleMax ?? 1),
      run: Boolean(c.command?.run),
      gimbal: [
        finiteOrNull(c.pitch?.state?.position) ?? 0,
        finiteOrNull(c.yaw?.state?.position) ?? 0,
      ],
      ignitionsLeft,
    });
  }

  const duties = ctrl?.getRcsPendingDuties?.() ?? {};
  let rcsActive = false;
  if (isObject(duties)) {
    for (const value of Object.values(duties)) {
      if (typeof value === 'number' && value > 0) { rcsActive = true; break; }
    }
  }
  const legFracRaw = ctrl && typeof ctrl.legDeployFraction === 'function' && controlledBody
    ? ctrl.legDeployFraction(controlledBody)
    : 0;
  const finDeployRaw = ctrl && typeof ctrl.finDeployFraction === 'function' ? ctrl.finDeployFraction() : 0;
  const finsDeployed = Boolean(session.finsDeployed || (typeof finDeployRaw === 'number' && finDeployRaw > 0));

  const contactStatus = controlledBody && typeof session.contactStatus === 'function'
    ? session.contactStatus(controlledBody.id)
    : null;
  const crashed = Boolean(contactStatus?.crashLogged);
  const status = {
    clampsEngaged: Boolean(controlledBody?.constraint),
    crashed,
    crashReason: crashed ? crashReasonFor(session, controlledBody.id) : null,
  };
  let enginesRunning = 0;
  for (const engine of engines) {
    if (!controlledBody || engine.bodyId !== controlledBody.id) continue;
    if (engine.state === 'starting' || engine.state === 'running') enginesRunning += 1;
  }
  flight.phase = inferFlightPhase({
    crashed,
    clampsEngaged: status.clampsEngaged,
    contactStatus,
    alt: flight.alt,
    vVert: flight.vVert,
    mach: flight.mach,
    qPa: flight.qPa,
    enginesRunning,
    tick,
  });

  const bodies = [];
  for (let i = 0; i < topo.bodyIds.length && i < MAX_BODIES; i += 1) {
    const body = sim.state.bodies.get(topo.bodyIds[i]);
    if (!body) continue;
    const m = measureFocusMetrics(sim, body);
    const alt = m.alt;
    const vVert = m.vVert;
    const speed = m.speedInertial;
    const cStat = typeof session.contactStatus === 'function' ? session.contactStatus(body.id) : null;
    bodies.push({
      id: body.id,
      role: body.role ?? 'booster',
      controllable: isBodyControllable(session, body),
      alt: finiteOrNull(alt),
      vVert: finiteOrNull(vVert),
      speed: finiteOrNull(speed),
      crashed: Boolean(cStat?.crashLogged),
      clampsEngaged: Boolean(body.constraint),
    });
  }

  const acks = Array.isArray(pendingAcks)
    ? pendingAcks
    : (Array.isArray(session.lastCommandAcks) ? session.lastCommandAcks : []);
  let maxAckSeq = Number.isSafeInteger(lastAckSeq) ? lastAckSeq : -1;
  const commandAcks = [];
  for (const ack of acks) {
    if (!isObject(ack)) continue;
    const seq = Number.isSafeInteger(ack.seq) ? ack.seq : null;
    if (seq !== null && seq > maxAckSeq) maxAckSeq = seq;
    if (seq === null ? ack.tick === tick : seq > lastAckSeq) commandAcks.push({ ...ack });
  }

  const eventLog = session.events?.log;
  const eventLen = eventLog?.length ?? 0;
  const startEvent = Math.max(0, lastEventSeq + 1);
  const events = eventLog ? eventLog.slice(startEvent) : [];
  const newLastEventSeq = eventLen - 1;

  const hashes = includeHashes === true
    ? { stateHash: hashState(sim.state), fullStateHash: session.fullStateHash() }
    : null;

  return {
    time: {
      tick,
      epoch,
      epochReason: epochReason ?? 'topology',
      met: SECONDS(tick),
      focusBodyId: focusBody?.id ?? null,
      controlledBodyId: controlledBody?.id ?? null,
      stage: primaryStageOf(session, controlledBody),
      warp,
      paused,
    },
    flight,
    bodies,
    resources: { loxKg, rp1Kg, loxCapKg, rp1CapKg, gn2Kg },
    hardware: {
      engines,
      rcs: { active: rcsActive, gn2Kg },
      legs: { deployFrac: Number.isFinite(legFracRaw) ? legFracRaw : 0 },
      fins: { deployed: finsDeployed, angles: finAngles(ctrl, controlledBody) },
    },
    status,
    logs: {
      commandAcks,
      events,
      lastEventSeq: newLastEventSeq,
      lastAckSeq: maxAckSeq,
    },
    hashes,
  };
}
