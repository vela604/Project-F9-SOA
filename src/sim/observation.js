/**
 * ZADS-5E (B7): deep-frozen plain GNC observations and effector descriptors.
 *
 * Sim-layer boundary module: it never imports sensors/ or gnc/. It converts live simulation and
 * session state into plain JSON-safe objects carrying zero live references, so GNC code can only
 * interact through the observation / command boundary.
 */

import { DT, SECONDS } from '../config/constants.js';
import * as quat from '../math/quat.js';
import { earthRotationAngle, eciToEcef, eciToEcefVelocity, ecefToGeodetic, ecefToSite, ecefToSiteVector } from '../frames/frames.js';
import { atmosphere, createAtmosphereState } from '../world/atmosphere-us76.js';
import { airVelocityEci, windAt, windEnuToEcef } from '../world/wind.js';
import { CONTACT_CHANNELS, createLandingTargetBuffer, createSupportQueryBuffer, getLandingTarget, querySupport } from '../world/surface-model.js';
import { resolveEngine } from '../parts/engines.js';
import { CONTACT_DEFAULTS, querySurface } from './contact.js';

export const OBSERVATION_SCHEMA_VERSION = 1;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function plain(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'bigint') return Number(value);
  if (ArrayBuffer.isView(value)) return Array.from(value, (x) => plain(x));
  if (Array.isArray(value)) return value.map(plain);
  if (value instanceof Map) {
    const out = {};
    for (const [k, v] of value) out[String(k)] = plain(v);
    return out;
  }
  if (value instanceof Set) return [...value].map(plain);
  if (typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = plain(value[key]);
    return out;
  }
  return String(value);
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) deepFreeze(value[i]);
    return Object.freeze(value);
  }
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function getBody(session, bodyId) {
  if (!session || !session.sim?.state?.bodies) throw new TypeError('observation: pass a flight session');
  const body = session.sim.state.bodies.get(bodyId);
  if (!body) {
    const error = new Error(`observation: unknown body "${String(bodyId)}"`);
    error.code = 'unknown_body';
    throw error;
  }
  return body;
}

/**
 * Deep-frozen plain description of a body's effectors (engines, fins, legs, RCS, stages).
 * @returns {object} frozen descriptor
 */
export function buildEffectorDescriptor(session, bodyId) {
  if (!session || !session.sim?.state?.bodies) throw new TypeError('buildEffectorDescriptor: pass a flight session');
  const body = getBody(session, bodyId);
  const assembly = body.assembly ?? null;
  const role = body.role ?? 'booster';

  const engines = [];
  const stages = new Set();
  if (assembly) {
    for (const part of assembly.nodes.values()) {
      const stage = part.capabilities?.stage;
      if (typeof stage === 'string') stages.add(stage);
    }
    if (session.controls instanceof Map) {
      for (const [partId, c] of session.controls) {
        if (!assembly.nodes.has(partId)) continue;
        const eng = c.engine ?? {};
        const pose = assembly.transformOf(partId);
        engines.push({
          id: partId,
          partId,
          engineTypeId: typeof eng.id === 'string' ? eng.id : null,
          stage: c.stage ?? c.part?.capabilities?.stage ?? null,
          position: Array.from(pose.position),
          matrix: Array.from(pose.matrix),
          gimbal: c.gimbal === true,
          gimbalRateRadS: Number.isFinite(eng.gimbalMaxRateRadS) ? eng.gimbalMaxRateRadS : 0,
          gimbalAccelRadS2: Number.isFinite(eng.gimbalMaxAccelRadS2) ? eng.gimbalMaxAccelRadS2 : 0,
          throttleMin: Number.isFinite(eng.throttleMin) ? eng.throttleMin : null,
          throttleMax: Number.isFinite(eng.throttleMax) ? eng.throttleMax : null,
          throttleRateUpPerS: Number.isFinite(eng.throttleRateUpPerS) ? eng.throttleRateUpPerS : null,
          throttleRateDownPerS: Number.isFinite(eng.throttleRateDownPerS) ? eng.throttleRateDownPerS : null,
          maxMassFlowKgS: Number.isFinite(eng.maxMassFlowKgS) ? eng.maxMassFlowKgS : null,
          veVacMps: Number.isFinite(eng.veVacMps) ? eng.veVacMps : null,
          exitAreaM2: Number.isFinite(eng.exitAreaM2) ? eng.exitAreaM2 : null,
          thrustVacN: Number.isFinite(eng.veVacMps) && Number.isFinite(eng.maxMassFlowKgS) ? eng.veVacMps * eng.maxMassFlowKgS : null,
          startupS: Number.isFinite(eng.startupS) ? eng.startupS : null,
          shutdownS: Number.isFinite(eng.shutdownS) ? eng.shutdownS : null,
          maxIgnitions: Number.isFinite(eng.ignitionLimit) ? eng.ignitionLimit : null,
          gimbalMaxAngleRad: Number.isFinite(eng.gimbalMaxAngleRad) ? eng.gimbalMaxAngleRad : 0,
          failed: c.failed === true,
        });
      }
    }
  }
  engines.sort((a, b) => (a.partId < b.partId ? -1 : a.partId > b.partId ? 1 : 0));

  const ctrl = session.hardware?.get?.(body.id) ?? null;
  const fins = [];
  if (ctrl?.finActuators) {
    for (const [key, rec] of ctrl.finActuators) {
      const spec = rec.spec ?? {};
      const partId = rec.partId ?? key.split('/')[0];
      const pose = assembly?.transformOf ? assembly.transformOf(partId) : null;
      fins.push({
        id: key,
        partId,
        surfaceId: rec.surfaceId ?? key.split('/')[1] ?? null,
        position: pose ? Array.from(pose.position) : [0, 0, 0],
        azimuthRad: pose ? Math.atan2(pose.position[1], pose.position[0]) : 0,
        minRad: Number.isFinite(spec.min) ? spec.min : null,
        maxRad: Number.isFinite(spec.max) ? spec.max : null,
        positionRad: Number.isFinite(rec.actuator?.state?.position) ? rec.actuator.state.position : 0,
      });
    }
  }
  fins.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  let legs = {
    count: 0,
    partIds: [],
    deployFraction: 0,
    locked: false,
    attachRadius: null,
    legLength: null,
    deployedTilt: null,
    footClearance: CONTACT_DEFAULTS.footClearance,
  };
  if (ctrl?.legActuators && ctrl.legActuators.size > 0) {
    const first = ctrl.legActuators.values().next().value;
    const params = first?.params ?? {};
    legs = {
      count: params.legCount ?? ctrl.legActuators.size,
      partIds: [...ctrl.legActuators.keys()].sort(),
      deployFraction: typeof ctrl.legDeployFraction === 'function' ? ctrl.legDeployFraction(body) : 0,
      locked: typeof ctrl.legsLocked === 'function' ? ctrl.legsLocked(body) : false,
      attachRadius: Number.isFinite(params.attachRadius) ? params.attachRadius : null,
      legLength: Number.isFinite(params.legLength) ? params.legLength : null,
      deployedTilt: Number.isFinite(params.deployedTilt) ? params.deployedTilt : null,
      footClearance: CONTACT_DEFAULTS.footClearance,
    };
  } else if (assembly) {
    const legParts = [];
    let params = null;
    for (const part of assembly.nodes.values()) {
      if (part.capabilities?.legParams) {
        legParts.push(part.id);
        if (!params) params = part.capabilities.legParams;
      }
    }
    legs = {
      count: Number.isFinite(params?.legCount) ? params.legCount : 4,
      partIds: legParts.sort(),
      deployFraction: 0,
      locked: false,
      attachRadius: Number.isFinite(params?.attachRadius) ? params.attachRadius : null,
      legLength: Number.isFinite(params?.legLength) ? params.legLength : null,
      deployedTilt: Number.isFinite(params?.deployedTilt) ? params.deployedTilt : null,
      footClearance: CONTACT_DEFAULTS.footClearance,
    };
  }

  let rcs = null;
  if (ctrl?.rcsLayout && typeof ctrl.rcsLayout === 'function') {
    const layout = ctrl.rcsLayout();
    if (layout) {
      const prop = typeof ctrl.rcsPropellant === 'function' ? ctrl.rcsPropellant() : null;
      const stationZ = typeof ctrl.rcsStationZ === 'function' ? ctrl.rcsStationZ() : 0;
      const overrides = typeof ctrl.rcsOverrides === 'function' ? (ctrl.rcsOverrides() ?? {}) : {};
      const thrusters = Array.isArray(layout.thrusters)
        ? layout.thrusters.map((t) => {
          let resolved = null;
          try { resolved = resolveEngine(t.engineId, { overrides }); } catch { resolved = null; }
          const veVacMps = Number.isFinite(resolved?.veVacMps) ? resolved.veVacMps : null;
          const maxMassFlowKgS = Number.isFinite(resolved?.maxMassFlowKgS) ? resolved.maxMassFlowKgS : null;
          const exitAreaM2 = Number.isFinite(resolved?.exitAreaM2) ? resolved.exitAreaM2 : null;
          return {
            id: t.id,
            position: [t.position.y, t.position.z, t.position.x + stationZ],
            direction: [t.direction.y, t.direction.z, t.direction.x],
            veVacMps,
            maxMassFlowKgS,
            exitAreaM2,
            thrustVacN: veVacMps !== null && maxMassFlowKgS !== null ? veVacMps * maxMassFlowKgS : null,
          };
        })
        : [];
      rcs = {
        layoutId: layout.id ?? null,
        stationZ,
        thrusterCount: thrusters.length,
        thrusters,
        capacityKg: Number.isFinite(prop?.capacityKg) ? prop.capacityKg : null,
        gasMassKg: Number.isFinite(prop?.massKg) ? prop.massKg : null,
      };
    }
  }

  return deepFreeze({
    schema: OBSERVATION_SCHEMA_VERSION,
    bodyId: body.id,
    role,
    engines,
    fins,
    legs,
    rcs,
    stages: [...stages].sort(),
  });
}

/**
 * Build a deep-frozen plain observation for one body.
 * @param {object} session
 * @param {string} bodyId
 * @param {{accDv?:ArrayLike<number>, accDtheta?:ArrayLike<number>, accTicks?:number,
 *          targetSiteId?:string|null, groundState?:object|null, sites?:object|null,
 *          sensorModel?:Function|null}} [options]
 */
export function buildObservation(session, bodyId, options = {}) {
  if (!session || !session.sim) throw new TypeError('buildObservation: pass a flight session');
  const body = getBody(session, bodyId);
  const sim = session.sim;
  const tick = sim.state.tick;
  const timeS = SECONDS(tick);
  const theta = earthRotationAngle(tick, sim.state.theta0);
  const role = body.role ?? 'booster';

  const rEcef = eciToEcef(new Float64Array(3), body.r, theta);
  const vEcef = eciToEcefVelocity(new Float64Array(3), body.v, body.r, theta);

  // ---- IMU: accumulated tick stack when supplied, else last integrated IMU sample.
  const accTicks = Number.isFinite(options.accTicks) && options.accTicks > 0 ? Math.floor(options.accTicks) : 0;
  const lastImu = sim.lastImu?.get?.(bodyId) ?? null;
  let imu;
  if (accTicks > 0) {
    const accDv = options.accDv ?? [0, 0, 0];
    const accDtheta = options.accDtheta ?? [0, 0, 0];
    const sf = [
      accDv[0] / (accTicks * DT),
      accDv[1] / (accTicks * DT),
      accDv[2] / (accTicks * DT),
    ];
    imu = {
      dvBody: [accDv[0], accDv[1], accDv[2]],
      dthetaBody: [accDtheta[0], accDtheta[1], accDtheta[2]],
      specificForceBody: sf,
      gyroBody: lastImu ? Array.from(lastImu.gyroBody) : Array.from(body.w),
      valid: true,
      samples: accTicks,
    };
  } else if (lastImu) {
    imu = {
      dvBody: Array.from(lastImu.dvBody),
      dthetaBody: Array.from(lastImu.dthetaBody),
      specificForceBody: Array.from(lastImu.specificForceBody),
      gyroBody: Array.from(lastImu.gyroBody),
      valid: lastImu.valid === true,
      samples: 1,
    };
  } else {
    imu = {
      dvBody: [0, 0, 0],
      dthetaBody: [0, 0, 0],
      specificForceBody: [0, 0, 0],
      gyroBody: Array.from(body.w),
      valid: false,
      samples: 0,
    };
  }

  // ---- Navigation
  const llaCom = ecefToGeodetic(new Float64Array(3), rEcef);
  const nav = {
    source: 'ideal',
    positionEci: Array.from(body.r),
    velocityEci: Array.from(body.v),
    positionEcef: Array.from(rEcef),
    velocityEcef: Array.from(vEcef),
    earthRotationRad: theta,
    latRad: llaCom[0],
    lonRad: llaCom[1],
    altM: llaCom[2],
    attitude: Array.from(body.q),
    ratesBody: Array.from(body.w),
    massKg: body.mass,
  };

  // ---- Atmosphere / air data
  const atm = createAtmosphereState();
  atmosphere(atm, llaCom[2], sim.config?.deltaT ?? 0);
  const windEnu = new Float64Array(3);
  const windEcef = new Float64Array(3);
  const vAirEci = new Float64Array(3);
  windAt(windEnu, sim.config?.wind, llaCom[2], timeS);
  const windScale = Number.isFinite(sim.config?.windScale) ? sim.config.windScale : 1;
  if (windScale !== 1) {
    for (let i = 0; i < 3; i += 1) windEnu[i] *= windScale;
  }
  windEnuToEcef(windEcef, windEnu, llaCom[0], llaCom[1]);
  airVelocityEci(vAirEci, rEcef, windEcef, theta);
  const vRelEci = new Float64Array(3);
  for (let i = 0; i < 3; i += 1) vRelEci[i] = body.v[i] - vAirEci[i];
  const vRelBody = quat.rotateInverse(new Float64Array(3), body.q, vRelEci);
  const airspeed = Math.hypot(vRelBody[0], vRelBody[1], vRelBody[2]);
  const mach = atm.a > 0 ? airspeed / atm.a : 0;
  const alphaRad = airspeed > 1e-9 ? Math.acos(Math.max(-1, Math.min(1, vRelBody[2] / airspeed))) : 0;
  const betaRad = airspeed > 1e-9 ? Math.asin(Math.max(-1, Math.min(1, vRelBody[1] / airspeed))) : 0;
  const airData = {
    altitudeM: llaCom[2],
    airspeedMps: airspeed,
    mach,
    alphaRad,
    betaRad,
    dynamicPressurePa: 0.5 * atm.rho * airspeed * airspeed,
    densityKgM3: atm.rho,
    pressurePa: atm.p,
    temperatureK: atm.T,
    speedOfSoundMps: atm.a,
    velocityBody: Array.from(vRelBody),
  };

  // ---- Aero validity propagated from the last force evaluation
  const av = sim.lastAeroValidity?.get?.(bodyId) ?? null;
  const aero = av ? {
    allInDomain: av.allInDomain ?? true,
    allWithinEvidence: av.allWithinEvidence ?? true,
    outOfDomain: plain(av.outOfDomain ?? []),
    bridged: plain(av.bridged ?? []),
    outsideEvidence: plain(av.outsideEvidence ?? []),
    provenance: av.provenance ?? null,
  } : {
    allInDomain: true,
    allWithinEvidence: true,
    outOfDomain: [],
    bridged: [],
    outsideEvidence: [],
    provenance: null,
  };

  // ---- Radar altimeter from the LOWEST contact point (not COM)
  const ctrl = session.hardware?.get?.(bodyId) ?? null;
  const deployFraction = ctrl && typeof ctrl.legDeployFraction === 'function' ? ctrl.legDeployFraction(body) : 0;
  const legsDeployed = deployFraction >= CONTACT_DEFAULTS.legDeployFraction;
  const footClearance = CONTACT_DEFAULTS.footClearance;
  const zLow = legsDeployed ? -footClearance : 0;
  const pLocal = Float64Array.of(
    -body.comRoot[0],
    -body.comRoot[1],
    zLow - body.comRoot[2],
  );
  const pEciOffset = quat.rotate(new Float64Array(3), body.q, pLocal);
  const pLowEci = Float64Array.of(body.r[0] + pEciOffset[0], body.r[1] + pEciOffset[1], body.r[2] + pEciOffset[2]);
  const pLowEcef = eciToEcef(new Float64Array(3), pLowEci, theta);
  const lowLla = ecefToGeodetic(new Float64Array(3), pLowEcef);
  const sitesRegistry = options.sites ?? session.sites ?? null;
  const groundState = options.groundState ?? sim.state.groundState ?? null;
  const surf = querySurface(sitesRegistry, lowLla[0], lowLla[1]);
  let surfaceAlt = surf.altitudeM;
  if (surf.siteId && sitesRegistry?.has?.(surf.siteId)) {
    const site = sitesRegistry.get(surf.siteId);
    if (Number.isFinite(site.supportAltM)) surfaceAlt = site.frame.alt + site.supportAltM;
    const verticalOffset = groundState?.sites?.[surf.siteId]?.enuOffset?.[2];
    if (Number.isFinite(verticalOffset)) surfaceAlt += verticalOffset;
  }
  const radarAltM = Math.max(0, lowLla[2] - surfaceAlt);
  const supportBuf = createSupportQueryBuffer(8);
  querySupport(
    supportBuf,
    sitesRegistry,
    groundState,
    pLowEcef,
    CONTACT_CHANNELS.ALL,
    null,
  );
  const altimeter = {
    radarAltM,
    lowestPointEcef: Array.from(pLowEcef),
    legsDeployed,
    footClearanceM: legsDeployed ? footClearance : 0,
    surfaceKind: surf.kind,
    siteId: surf.siteId,
    supportHits: supportBuf.count,
  };

  // ---- Thermal (explicitly unmodelled)
  const thermal = { modelled: false };

  // ---- Target (site landing/catch target via unified surface model)
  let target = null;
  if (options.targetSiteId && sitesRegistry?.has?.(options.targetSiteId)) {
    const buf = createLandingTargetBuffer();
    getLandingTarget(buf, sitesRegistry, options.groundState ?? sim.state.groundState ?? null, options.targetSiteId);
    if (buf.valid) {
      const site = sitesRegistry.get(options.targetSiteId);
      const bodyEnu = ecefToSite(new Float64Array(3), site.frame, rEcef);
      const targetEnu = ecefToSite(new Float64Array(3), site.frame, buf.targetEcef);
      const vEnu = ecefToSiteVector(new Float64Array(3), site.frame, vEcef);
      const targetVelEnu = ecefToSiteVector(new Float64Array(3), site.frame, buf.targetVelEcef);
      target = {
        valid: true,
        siteId: buf.siteId,
        kind: buf.kind,
        headingRad: buf.headingRad,
        supportAltM: buf.supportAltM,
        catchAltM: buf.catchAltM,
        positionEnu: [targetEnu[0] - bodyEnu[0], targetEnu[1] - bodyEnu[1], targetEnu[2] - bodyEnu[2]],
        velocityEnu: [targetVelEnu[0] - vEnu[0], targetVelEnu[1] - vEnu[1], targetVelEnu[2] - vEnu[2]],
        distanceM: Math.hypot(targetEnu[0] - bodyEnu[0], targetEnu[1] - bodyEnu[1], targetEnu[2] - bodyEnu[2]),
        halfExtents: Array.from(buf.halfExtents),
        targetEcef: Array.from(buf.targetEcef),
        targetVelEcef: Array.from(buf.targetVelEcef),
        enuFromEcef: Array.from(site.frame.enuFromEcef),
      };
    } else {
      target = { valid: false, siteId: options.targetSiteId };
    }
  }

  // ---- Vehicle summary
  const vehicle = {
    bodyId: body.id,
    role,
    massKg: body.mass,
    comRoot: Array.from(body.comRoot),
    inertia: Array.from(body.inertia),
    bodyCount: sim.state.bodies.size,
    partCount: body.assembly ? body.assembly.size : 0,
    hasConstraint: body.constraint !== null,
  };

  // ---- Propulsion summary (read-only tanks, engines, RCS belonging to this body)
  const tanks = [];
  const stageTotals = new Map();
  if (session.feed && typeof session.feed.snapshot === 'function' && body.assembly) {
    for (const tank of session.feed.snapshot().tanks ?? []) {
      if (!body.assembly.nodes.has(tank.id)) continue;
      const part = body.assembly.nodes.get(tank.id);
      const stage = tank.domain ?? part?.capabilities?.stage ?? null;
      const propellantMassKg = Number.isFinite(tank.propellantMassKg) ? tank.propellantMassKg : 0;
      const fillFraction = Number.isFinite(tank.fillFraction) ? tank.fillFraction : 0;
      const capacityKg = Number.isFinite(tank.capacityKg)
        ? tank.capacityKg
        : (fillFraction > 1e-9 ? propellantMassKg / fillFraction : null);
      tanks.push({
        id: tank.id,
        stage,
        propellantId: tank.propellantId ?? null,
        propellantMassKg,
        capacityKg,
        fillFraction,
      });
      if (stage !== null) {
        let bucket = stageTotals.get(stage);
        if (!bucket) {
          bucket = { propellantMassKg: 0, capacityKg: 0, hasCapacity: true };
          stageTotals.set(stage, bucket);
        }
        bucket.propellantMassKg += propellantMassKg;
        if (Number.isFinite(capacityKg)) bucket.capacityKg += capacityKg;
        else bucket.hasCapacity = false;
      }
    }
  }
  tanks.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const totalPropellantKg = tanks.reduce((sum, t) => sum + t.propellantMassKg, 0);
  const byStage = {};
  for (const stage of [...stageTotals.keys()].sort()) {
    const b = stageTotals.get(stage);
    const cap = b.hasCapacity ? b.capacityKg : null;
    byStage[stage] = {
      propellantMassKg: b.propellantMassKg,
      capacityKg: cap,
      fillFraction: cap !== null && cap > 0 ? b.propellantMassKg / cap : 0,
    };
  }

  const engines = [];
  if (session.controls instanceof Map && body.assembly) {
    for (const [partId, c] of session.controls) {
      if (!body.assembly.nodes.has(partId)) continue;
      const part = body.assembly.nodes.get(partId);
      const ignitionsUsed = Number.isFinite(c.state?.ignitionsUsed) ? c.state.ignitionsUsed : 0;
      const maxIgnitions = Number.isFinite(c.engine?.ignitionLimit) ? c.engine.ignitionLimit : null;
      engines.push({
        id: partId,
        stage: c.stage ?? part?.capabilities?.stage ?? null,
        phase: c.state?.phase ?? 'off',
        massFlowFraction: Number.isFinite(c.state?.massFlowFraction) ? c.state.massFlowFraction : 0,
        deliveredFraction: Number.isFinite(sim.engineDelivery?.get?.(partId)) ? sim.engineDelivery.get(partId) : 1,
        run: Boolean(c.command?.run),
        throttleCmd: Number.isFinite(c.command?.throttle) ? c.command.throttle : 0,
        gimbalPitchRad: c.gimbal && c.pitch ? c.pitch.state.position : 0,
        gimbalYawRad: c.gimbal && c.yaw ? c.yaw.state.position : 0,
        ignitionsUsed,
        ignitionsRemaining: maxIgnitions !== null ? Math.max(0, maxIgnitions - ignitionsUsed) : null,
        failed: c.failed === true,
      });
    }
  }
  engines.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  let rcs = null;
  if (ctrl && typeof ctrl.rcsPropellant === 'function') {
    const prop = ctrl.rcsPropellant();
    if (prop) {
      const gasMassKg = Number.isFinite(prop.massKg) ? prop.massKg : 0;
      const capacityKg = Number.isFinite(prop.capacityKg) ? prop.capacityKg : null;
      rcs = {
        gasMassKg,
        capacityKg,
        fillFraction: capacityKg !== null && capacityKg > 0 ? gasMassKg / capacityKg : 0,
      };
    }
  }

  const propulsion = {
    totalPropellantKg,
    byStage,
    tanks,
    engines,
    rcs,
  };

  // ---- Contact summary (last tick contact model output, if any)
  const summary = session.contactSummary?.(bodyId) ?? null;
  const contact = summary ? plain({
    ...summary,
    forceBody: summary.forceBody ? Array.from(summary.forceBody) : null,
    torqueBody: summary.torqueBody ? Array.from(summary.torqueBody) : null,
    contacts: summary.contacts ? summary.contacts.map((c) => ({ ...c, normalEcef: c.normalEcef ? Array.from(c.normalEcef) : undefined })) : [],
  }) : null;

  // ---- Command acks filtered strictly to this body
  const acks = Array.isArray(options.commandAcks)
    ? options.commandAcks
    : (typeof session.commandAcks === 'function' ? session.commandAcks(bodyId) : []);
  const commandAcks = acks.map((ack) => plain(ack));

  let obs = {
    schema: OBSERVATION_SCHEMA_VERSION,
    tick,
    timeS,
    bodyId: body.id,
    role,
    imu,
    nav,
    altimeter,
    airData,
    aero,
    thermal,
    target,
    vehicle,
    propulsion,
    contact,
    commandAcks,
  };

  if (typeof options.sensorModel === 'function') {
    const returned = options.sensorModel(obs, bodyId);
    if (returned !== undefined) obs = returned;
  }
  return deepFreeze(plain(obs));
}
