/**
 * S19 telemetry store: the single bridge between `session.recorder`, the event log, the live bodies
 * and the UI panels. Pure JavaScript (zero DOM) so every channel and summary is testable in Node.
 *
 * The recorder is the only telemetry source of truth. Panels read the recorder rows (or the
 * controller's latest-row helper); body cards are a read-only projection of `sim.state.bodies` +
 * `feed.snapshot()`.
 */

import { EARTH, G0, SECONDS } from '../config/constants.js';
import { ecefToGeodetic, earthRotationAngle, eciToEcef } from '../frames/frames.js';
import { engineThrust } from '../parts/engines.js';
import { measureBody } from '../sim/events.js';
import { rootPositionEci } from '../sim/state.js';
import { computeOsculatingOrbit } from '../render/orbit-math.js';
import { atmosphere, speedOfSoundAt } from '../world/atmosphere-us76.js';
import * as quat from '../math/quat.js';

export const STANDARD_TELEMETRY_IDS = Object.freeze([
  'altitudeM',
  'speedMps',
  'verticalSpeedMps',
  'dynamicPressurePa',
  'mach',
  'accelG',
  'thrustN',
  'throttleAvg',
  'massKg',
  'propellantKg',
  'apogeeM',
  'perigeeM',
]);

const finiteOrZero = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const clamp = (value, lo, hi) => (value < lo ? lo : (value > hi ? hi : value));
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function activeBodyOf(sim, session) {
  return session?.activeBody ?? sim.state.bodies.values().next().value ?? null;
}

function stagesOf(body) {
  const stages = new Set();
  if (!body?.assembly) return stages;
  for (const part of body.assembly.nodes.values()) {
    if (typeof part.capabilities?.stage === 'string') stages.add(part.capabilities.stage);
  }
  return stages;
}

function inferBodyRole(body) {
  const stages = stagesOf(body);
  const labels = [...stages];
  const hasCore = labels.some((stage) => stage === 's1' || stage === 'core');
  const hasUpper = labels.includes('s2');
  const hasBooster = labels.some((stage) => (
    stage === 'booster' || stage.endsWith('-b') || stage.startsWith('sl-') || stage.startsWith('sr-')
  ));
  if (hasCore && hasUpper) return 'VEHICLE';
  if (hasBooster) return 'BOOSTER';
  if (hasUpper) return 'STAGE 2';
  if (hasCore) return 'STAGE 1';
  if (labels.includes('fairing')) return 'FAIRING';
  if (labels.length > 0 && labels.every((stage) => stage === 'payload')) return 'PAYLOAD';
  if (labels.includes('payload')) return 'PAYLOAD';
  return 'VEHICLE';
}

function ownedTanks(body, feedSnapshot) {
  if (!feedSnapshot?.tanks) return [];
  const stages = stagesOf(body);
  return feedSnapshot.tanks.filter((tank) => stages.has(tank.domain));
}

/** Design full load per tank part. Tanks carry ~2 % designed ullage, so raw fill at pad is 0.98. */
function designFillMap(body) {
  const fills = new Map();
  if (!body?.assembly?.nodes || typeof body.assembly.nodes.values !== 'function') return fills;
  for (const part of body.assembly.nodes.values()) {
    const holder = part.capabilities?.propellantTank;
    const design = holder?.tank?.defaultFillFraction;
    if (Number.isFinite(design) && design > 0) {
      fills.set(part.id, design);
      if (typeof holder.tank.id === 'string') fills.set(holder.tank.id, design);
    }
  }
  return fills;
}

function tankTotals(tanks, designFills = null) {
  let propellantKg = 0;
  let weightedFill = 0;
  let weightedNormalizedFill = 0;
  let weight = 0;
  let fillSum = 0;
  let normalizedSum = 0;
  for (const tank of tanks) {
    propellantKg += finiteOrZero(tank.propellantMassKg);
    const mass = Math.max(0, finiteOrZero(tank.totalMassKg));
    const fill = clamp(finiteOrZero(tank.fillFraction), 0, 1);
    const design = finiteOrZero(designFills?.get(tank.id))
      || finiteOrZero(designFills?.get(tank.tankTypeId))
      || 1;
    let normalized = clamp(fill / design, 0, 1);
    if (normalized > 1 - 1e-4) normalized = 1;
    else if (normalized < 1e-6) normalized = 0;
    weightedFill += fill * mass;
    weightedNormalizedFill += normalized * mass;
    weight += mass;
    fillSum += fill;
    normalizedSum += normalized;
  }
  const propellantFraction = tanks.length === 0
    ? 0
    : clamp(weight > 0 ? weightedFill / weight : fillSum / tanks.length, 0, 1);
  let tankFillFraction = tanks.length === 0
    ? 0
    : clamp(weight > 0 ? weightedNormalizedFill / weight : normalizedSum / tanks.length, 0, 1);
  if (tankFillFraction > 1 - 1e-4) tankFillFraction = 1;
  else if (tankFillFraction < 1e-6) tankFillFraction = 0;
  return Object.freeze({ propellantKg, propellantFraction, tankFillFraction });
}

function orbitFor(body) {
  if (!body?.r || !body?.v) return null;
  try {
    return computeOsculatingOrbit(body.r, body.v);
  } catch {
    return null;
  }
}

function contactStateOf(body, session) {
  const status = session?.contactStatus?.(body.id);
  if (status?.splashdownLogged) return 'splashdown';
  if (status?.crashLogged) return 'crash';
  if (status?.landedLogged) return 'landed';
  if (status?.touchdownLogged) return 'touchdown';
  if (body.constraint) return 'pad';
  return 'airborne';
}

function thrustOf(sim, session, body) {
  if (!body?.assembly) return { thrustN: 0, throttleAvg: 0, engines: 0 };
  let thrustN = 0;
  let throttleSum = 0;
  let engines = 0;
  for (const part of body.assembly.nodes.values()) {
    const engine = part.capabilities?.resolvedEngine;
    if (!engine) continue;
    engines += 1;
    const state = session.engineState(part.id);
    if (!state) continue;
    const flow = clamp(finiteOrZero(state.massFlowFraction), 0, 1);
    throttleSum += flow;
    if (!(flow > 0)) continue;
    const delivered = clamp(finiteOrZero(sim.engineDelivery?.get?.(part.id) ?? 1), 0, 1);
    const massFlowFraction = clamp(flow * delivered, 0, 1);
    if (!(massFlowFraction > 0)) continue;
    try {
      const ambient = session.ambientPressureFor(part.id);
      thrustN += finiteOrZero(engineThrust(engine, { massFlowFraction, ambientPressurePa: ambient }).thrustN);
    } catch {
      // A transient bad state must never break the telemetry row.
    }
  }
  return Object.freeze({ thrustN, throttleAvg: engines > 0 ? throttleSum / engines : 0, engines });
}

const ENSURED = new WeakSet();
const LIVE_READERS = new WeakMap();

/**
 * Read the live channel values without writing a recorder row. Used by the HUD before the first
 * scheduled sample and while the recorder grid is between samples.
 */
export function readLiveTelemetry(session) {
  const read = session?.recorder ? LIVE_READERS.get(session.recorder) : null;
  if (!read) return null;
  const measured = read();
  const tick = session.sim?.state?.tick ?? 0;
  return Object.freeze({ tick, timeS: SECONDS(tick), ...measured.values });
}


/**
 * Idempotently register the 12 standard mission-control channels on one recorder.
 * Existing auto-registered body channels are replaced with active-body-aware getters (a separated
 * upper stage becomes the active body), while later calls are a no-op.
 *
 * @param {object} session  flight session with `recorder`, `sim`, `activeBody`
 * @param {object|null} feed vehicle feed (tank mass telemetry)
 */
export function ensureTelemetryChannels(session, feed = null) {
  if (!session?.recorder || typeof session.recorder.addChannel !== 'function') {
    throw new TypeError('ensureTelemetryChannels: session.recorder is required');
  }
  const recorder = session.recorder;
  if (ENSURED.has(recorder)) return recorder;

  const sim = session.sim;
  const scratch = {
    rEcef: new Float64Array(3),
    lla: new Float64Array(3),
    windEnu: new Float64Array(3),
    windEcef: new Float64Array(3),
    vAir: new Float64Array(3),
    atm: { T: 0, p: 0, rho: 0, a: 0, mu: 0 },
  };
  let cacheTick = -1;
  let cache = null;
  let accelBodyId = null;
  let accelTick = null;
  let accelSpeed = 0;

  function measure(simNow) {
    const tick = simNow.state.tick;
    if (cacheTick === tick) return cache;
    const body = activeBodyOf(simNow, session);
    let measured = null;
    let orbit = null;
    let thrust = Object.freeze({ thrustN: 0, throttleAvg: 0 });
    let tanks = [];
    if (body?.r && body?.v) {
      measured = measureBody(simNow, body, scratch);
      orbit = orbitFor(body);
      thrust = thrustOf(simNow, session, body);
      if (feed && typeof feed.snapshot === 'function') tanks = ownedTanks(body, feed.snapshot());
    }

    let accelG = 0;
    if (body) {
      const speed = measured ? measured.speedMps : 0;
      if (accelBodyId === body.id && accelTick !== null && tick > accelTick) {
        const dt = SECONDS(tick - accelTick);
        if (dt > 0) accelG = Math.abs(speed - accelSpeed) / dt / G0;
      }
      accelBodyId = body.id;
      accelTick = tick;
      accelSpeed = speed;
    }

    const totals = tankTotals(tanks, designFillMap(body));
    const altitudeM = measured ? measured.altitudeM : 0;
    const speedMps = measured ? measured.speedMps : 0;
    let soundSpeed = 0;
    if (Number.isFinite(altitudeM)) {
      try {
        soundSpeed = speedOfSoundAt(altitudeM, simNow.config?.deltaT ?? 0);
      } catch {
        soundSpeed = 0;
      }
    }

    cache = Object.freeze({
      body,
      measured,
      orbit,
      thrust,
      totals,
      values: Object.freeze({
        altitudeM: finiteOrZero(altitudeM),
        speedMps: finiteOrZero(speedMps),
        verticalSpeedMps: finiteOrZero(measured?.verticalSpeedMps),
        dynamicPressurePa: finiteOrZero(measured?.dynamicPressurePa),
        mach: soundSpeed > 0 ? finiteOrZero(speedMps / soundSpeed) : 0,
        accelG: finiteOrZero(accelG),
        thrustN: finiteOrZero(thrust.thrustN),
        throttleAvg: clamp(finiteOrZero(thrust.throttleAvg), 0, 1),
        massKg: finiteOrZero(body?.mass),
        propellantKg: finiteOrZero(totals.propellantKg),
        apogeeM: finiteOrZero(orbit?.markers?.apoapsis?.altitudeM),
        perigeeM: finiteOrZero(orbit?.markers?.periapsis?.altitudeM),
      }),
    });
    cacheTick = tick;
    return cache;
  }

  const channel = (id, unit, label, read) => {
    if (recorder.hasChannel(id)) recorder.removeChannel(id);
    recorder.addChannel({ id, unit, label, getter: (ctx) => finiteOrZero(read(measure(ctx.sim))) });
  };

  channel('altitudeM', 'm', 'Altitude', (m) => m.values.altitudeM);
  channel('speedMps', 'm/s', 'Speed', (m) => m.values.speedMps);
  channel('verticalSpeedMps', 'm/s', 'Vertical Speed', (m) => m.values.verticalSpeedMps);
  channel('dynamicPressurePa', 'Pa', 'Dynamic Pressure (q)', (m) => m.values.dynamicPressurePa);
  channel('mach', '-', 'Mach', (m) => m.values.mach);
  channel('accelG', 'g', 'Acceleration', (m) => m.values.accelG);
  channel('thrustN', 'N', 'Thrust', (m) => m.values.thrustN);
  channel('throttleAvg', '-', 'Throttle', (m) => m.values.throttleAvg);
  channel('massKg', 'kg', 'Total Mass', (m) => m.values.massKg);
  channel('propellantKg', 'kg', 'Propellant', (m) => m.values.propellantKg);
  channel('apogeeM', 'm', 'Apogee', (m) => m.values.apogeeM);
  channel('perigeeM', 'm', 'Perigee', (m) => m.values.perigeeM);

  ENSURED.add(recorder);
  LIVE_READERS.set(recorder, () => measure(session.sim));
  return recorder;
}

/** Human-readable telemetry formatting. Non-finite input renders as an em dash. */
export function formatMetric(value, unit = '-') {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  switch (unit) {
    case 'm':
      return abs >= 10000 ? `${(value / 1000).toFixed(2)} km` : `${value.toFixed(1)} m`;
    case 'Pa':
      return abs >= 1000 ? `${(value / 1000).toFixed(2)} kPa` : `${value.toFixed(0)} Pa`;
    case 'N':
      return abs >= 1000 ? `${(value / 1000).toFixed(1)} kN` : `${value.toFixed(0)} N`;
    case 'kg':
      return `${Math.round(value).toLocaleString('en-US')} kg`;
    case 'm/s':
      return `${value.toFixed(1)} m/s`;
    case 'g':
      return `${value.toFixed(2)} g`;
    case '-':
    default:
      return `${value.toFixed(2)}`;
  }
}

/**
 * Frozen per-body cards for every live body. Reads only; never mutates `sim.state` or the feed.
 */
export function getBodiesSummary(sim, session, feed = null) {
  const feedSnapshot = feed && typeof feed.snapshot === 'function' ? feed.snapshot() : null;
  const activeId = session?.activeBody?.id ?? null;
  const cards = [];
  for (const body of sim.state.bodies.values()) {
    const measured = measureBody(sim, body);
    const elements = orbitFor(body);
    const totals = tankTotals(ownedTanks(body, feedSnapshot), designFillMap(body));
    cards.push(Object.freeze({
      id: body.id,
      role: inferBodyRole(body),
      isActive: body.id === activeId,
      altitudeM: finiteOrZero(measured.altitudeM),
      speedMps: finiteOrZero(measured.speedMps),
      verticalSpeedMps: finiteOrZero(measured.verticalSpeedMps),
      massKg: finiteOrZero(body.mass),
      propellantKg: finiteOrZero(totals.propellantKg),
      propellantFraction: totals.propellantFraction,
      tankFillFraction: totals.tankFillFraction,
      contactState: contactStateOf(body, session),
      orbitKind: elements?.valid ? elements.kind : (elements?.kind ?? 'unknown'),
      apogeeM: finiteOrZero(elements?.markers?.apoapsis?.altitudeM),
      perigeeM: finiteOrZero(elements?.markers?.periapsis?.altitudeM),
    }));
  }
  return Object.freeze(cards);
}

/* ───────────────────────────────────────────────────────────────── extended 2D/3D telemetry ── */

const DEG_PER_RAD = 180 / Math.PI;
const TWO_PI = Math.PI * 2;

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function length3(a) {
  return Math.hypot(a[0], a[1], a[2]);
}

function unit3(a) {
  const len = length3(a);
  return len > 0 ? [a[0] / len, a[1] / len, a[2] / len] : [0, 0, 0];
}

function finiteOr(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

function enginePartsOf(body) {
  const out = [];
  if (!body?.assembly?.nodes || typeof body.assembly.nodes.values !== 'function') return out;
  for (const part of body.assembly.nodes.values()) {
    if (part.capabilities?.resolvedEngine) out.push(part);
  }
  return out;
}

function siteFrameOf(candidate) {
  if (!candidate) return null;
  if (Number.isFinite(candidate.lat) && Number.isFinite(candidate.lon)) return candidate;
  const frame = candidate.frame;
  if (Number.isFinite(frame?.lat) && Number.isFinite(frame?.lon)) return frame;
  return null;
}

function launchPadFrame(body, sites) {
  const constraintFrame = siteFrameOf(body?.constraint?.site);
  if (constraintFrame) return constraintFrame;
  try {
    if (sites?.has?.('launch-f9-fl')) {
      const frame = siteFrameOf(sites.get('launch-f9-fl'));
      if (frame) return frame;
    }
  } catch {
    // Fall through to the first launch pad in the registry.
  }
  const list = Array.isArray(sites?.sites) ? sites.sites : [];
  const pad = list.find((site) => site.type === 'launchPad') ?? list[0];
  return siteFrameOf(pad);
}

function greatCircleAngle(lat0, lon0, lat1, lon1) {
  const dLat = lat1 - lat0;
  const dLon = lon1 - lon0;
  const sinLat = Math.sin(dLat / 2);
  const sinLon = Math.sin(dLon / 2);
  const h = clamp(sinLat * sinLat + Math.cos(lat0) * Math.cos(lat1) * sinLon * sinLon, 0, 1);
  return 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

function apsisCountdown(elements, mu) {
  if (!elements || !elements.valid || !(elements.e < 1) || !(elements.energy < 0) || !(elements.a > 0)) {
    return Object.freeze({ timeToNextApsisS: 0, nextApsisLabel: '—' });
  }
  const e = clamp(elements.e, 0, 1);
  const nu = finiteOr(elements.trueAnomalyRad, 0);
  const eccentricAnomaly = 2 * Math.atan2(
    Math.sqrt(1 - e) * Math.sin(nu / 2),
    Math.sqrt(1 + e) * Math.cos(nu / 2),
  );
  const E = ((eccentricAnomaly % TWO_PI) + TWO_PI) % TWO_PI;
  const M = ((E - e * Math.sin(E)) % TWO_PI + TWO_PI) % TWO_PI;
  const n = Math.sqrt(mu / (elements.a * elements.a * elements.a));
  if (!(n > 0)) return Object.freeze({ timeToNextApsisS: 0, nextApsisLabel: '—' });
  const timeToApogee = (((Math.PI - M) % TWO_PI) + TWO_PI) % TWO_PI / n;
  const timeToPerigee = (((TWO_PI - M) % TWO_PI) + TWO_PI) % TWO_PI / n;
  if (timeToApogee <= timeToPerigee) {
    return Object.freeze({ timeToNextApsisS: timeToApogee, nextApsisLabel: 'TO APOGEE' });
  }
  return Object.freeze({ timeToNextApsisS: timeToPerigee, nextApsisLabel: 'TO PERIGEE' });
}

/**
 * Pure read-only extended telemetry strictly for `targetBody` (the controlled body).
 * Covers Earth-relative + inertial kinematics, osculating Kepler countdown, 3D Earth-local
 * attitude axes, mass/inertia, propulsion, delta-v, aero loads and hardware flags.
 */
export function readExtendedTelemetry(sim, session, feed = null, sites = null, targetBody = null) {
  const body = targetBody ?? activeBodyOf(sim, session);
  const tick = sim?.state?.tick ?? 0;
  if (!body) {
    return Object.freeze({
      bodyId: null, role: 'NONE', tick, timeS: SECONDS(tick),
      altitudeM: 0, baseAltitudeM: 0, aglM: 0, groundAltitudeM: 0,
      downrangeM: 0, downrangeDeg: 0,
      vRadialMps: 0, vRadialRelativeMps: 0, speedInertialMps: 0, speedRelativeMps: 0,
      vTangentialInertialMps: 0, vTangentialRelativeMps: 0, vEastRelMps: 0, vNorthRelMps: 0,
      apogeeM: 0, perigeeM: 0, orbitKind: 'unknown', eccentricity: 0, inclinationDeg: 0,
      periodS: 0, specificEnergyJkg: 0, velAtApogeeMps: 0, timeToNextApsisS: 0, nextApsisLabel: '—',
      localAxes: Object.freeze({ nose: Object.freeze([0, 1, 0]), xAxis: Object.freeze([1, 0, 0]), yAxis: Object.freeze([0, 0, 1]) }),
      noseEci: Object.freeze([0, 0, 1]), rightEci: Object.freeze([1, 0, 0]), fwdEci: Object.freeze([0, 1, 0]),
      tiltFromVerticalDeg: 0, pitchDeg: 0, headingDeg: 0, rollDeg: 0,
      omegaInertialDegS: 0, omegaRelativeDegS: 0, aoaDeg: 0,
      velLocalUnit: Object.freeze([0, 0, 0]),
      massKg: 0, propellantKg: 0, dryMassKg: 0, propellantFraction: 0, tankFillFraction: 0, comHeightM: 0,
      inertiaKgM2: 0, thrustN: 0, maxThrustN: 0, throttleAvg: 0, twrLive: 0, twrMax: 0, accelG: 0,
      gimbalPitchDeg: 0, gimbalYawDeg: 0, deltaVRemainingMps: 0,
      mach: 0, dynamicPressurePa: 0, densityKgM3: 0, gravityMps2: 0,
      clampsEngaged: false, totalBodies: 0, otherBodies: 0, enginesRunning: 0,
      hasEngines: false, hasFins: false, hasLegs: false, legsDeploy: 0, finsDeployed: false,
    });
  }

  const theta = earthRotationAngle(tick, sim?.state?.theta0 ?? 0);
  const r = body.r ?? [0, 0, 0];
  const v = body.v ?? [0, 0, 0];
  const rVec = [r[0], r[1], r[2]];
  const vVec = [v[0], v[1], v[2]];
  const rMag = Math.max(1e-9, length3(rVec));

  let lat = 0;
  let lon = 0;
  let altitudeM = 0;
  try {
    const rEcef = new Float64Array(3);
    const lla = new Float64Array(3);
    eciToEcef(rEcef, rVec, theta);
    ecefToGeodetic(lla, rEcef);
    lat = finiteOr(lla[0], 0);
    lon = finiteOr(lla[1], 0);
    altitudeM = finiteOr(lla[2], 0);
  } catch {
    altitudeM = 0;
  }

  // Structural root (aft-skirt plane, z = 0) in ECI → ECEF → geodetic height. CoM altitude moves
  // with propellant drain and shifts on pad; the base-root altitude is the honest ground height.
  let baseAltitudeM = altitudeM;
  try {
    const rRootEci = rootPositionEci(new Float64Array(3), body);
    const rRootEcef = new Float64Array(3);
    const rootLla = new Float64Array(3);
    eciToEcef(rRootEcef, rRootEci, theta);
    ecefToGeodetic(rootLla, rRootEcef);
    baseAltitudeM = finiteOr(rootLla[2], altitudeM);
  } catch {
    baseAltitudeM = altitudeM;
  }

  const padFrame = launchPadFrame(body, sites);
  const groundFrame = siteFrameOf(body?.constraint?.site) ?? padFrame;
  const groundAltitudeM = finiteOr(groundFrame?.alt, 0);
  let aglM = baseAltitudeM - groundAltitudeM;
  if (!Number.isFinite(aglM) || aglM < 0) aglM = 0;
  if (aglM < 1e-6) aglM = 0;
  let downrangeM = 0;
  let downrangeDeg = 0;
  if (padFrame && Number.isFinite(padFrame.lat) && Number.isFinite(padFrame.lon)) {
    const angle = greatCircleAngle(padFrame.lat, padFrame.lon, lat, lon);
    downrangeDeg = angle * DEG_PER_RAD;
    downrangeM = angle * EARTH.a;
  }

  // Local ENU orthonormal basis at body.r (geocentric vertical U).
  const U = unit3(rVec);
  let E = unit3([-U[1], U[0], 0]);
  if (length3(E) < 1e-6) E = [1, 0, 0];
  const N = unit3(cross3(U, E));

  const vRadialMps = dot3(vVec, U);
  const vSurf = [-EARTH.omega * rVec[1], EARTH.omega * rVec[0], 0];
  const vRel = [vVec[0] - vSurf[0], vVec[1] - vSurf[1], vVec[2] - vSurf[2]];
  const vRadialRelativeMps = dot3(vRel, U);
  const speedInertialMps = length3(vVec);
  const speedRelativeMps = length3(vRel);
  const vTangentialInertialMps = Math.sqrt(Math.max(0, speedInertialMps * speedInertialMps - vRadialMps * vRadialMps));
  const vTangentialRelativeMps = Math.sqrt(Math.max(0, speedRelativeMps * speedRelativeMps - vRadialRelativeMps * vRadialRelativeMps));
  const vEastRelMps = dot3(vRel, E);
  const vNorthRelMps = dot3(vRel, N);

  let elements = null;
  try {
    if (sim?.state) elements = computeOsculatingOrbit(rVec, vVec);
  } catch {
    elements = null;
  }
  const bound = Boolean(elements?.valid && elements.e < 1 && elements.energy < 0);
  const orbitKind = elements?.valid ? elements.kind : 'unknown';
  const apogeeM = finiteOr(elements?.markers?.apoapsis?.altitudeM, 0);
  const perigeeM = finiteOr(elements?.markers?.periapsis?.altitudeM, 0);
  const eccentricity = finiteOr(elements?.e, 0);
  const inclinationDeg = finiteOr(elements?.inclinationRad, 0) * DEG_PER_RAD;
  const periodS = finiteOr(elements?.periodS, 0);
  const specificEnergyJkg = 0.5 * speedInertialMps * speedInertialMps - EARTH.GM / rMag;
  const angularMomentum = length3(cross3(rVec, vVec));
  const apoRadius = finiteOr(elements?.ra, 0);
  const velAtApogeeMps = (bound && apoRadius > 0) ? angularMomentum / apoRadius : 0;
  const { timeToNextApsisS, nextApsisLabel } = apsisCountdown(elements, EARTH.GM);

  // 3D attitude: body axes (+Z nose, +X roll reference, +Y lateral) rotated into ECI then ENU.
  const q = body.q ?? [1, 0, 0, 0];
  const noseEciV = quat.rotate(new Float64Array(3), q, Float64Array.of(0, 0, 1));
  const xEciV = quat.rotate(new Float64Array(3), q, Float64Array.of(1, 0, 0));
  const yEciV = quat.rotate(new Float64Array(3), q, Float64Array.of(0, 1, 0));
  const noseEci = [noseEciV[0], noseEciV[1], noseEciV[2]];
  const rightEci = [xEciV[0], xEciV[1], xEciV[2]];
  const fwdEci = [yEciV[0], yEciV[1], yEciV[2]];

  const projectLocal = (vec) => [dot3(vec, E), dot3(vec, U), dot3(vec, N)];
  const noseLocal = projectLocal(noseEci);
  const xLocal = projectLocal(rightEci);
  const yLocal = projectLocal(fwdEci);
  const tiltFromVerticalDeg = Math.acos(clamp(noseLocal[1], -1, 1)) * DEG_PER_RAD;
  const pitchDeg = Math.asin(clamp(noseLocal[1], -1, 1)) * DEG_PER_RAD;
  const headingDeg = ((Math.atan2(noseLocal[0], noseLocal[2]) * DEG_PER_RAD) + 360) % 360;
  const rollSin = xLocal[1];
  const rollCos = yLocal[1];
  const rollDeg = Math.hypot(rollSin, rollCos) < 1e-6
    ? 0
    : Math.atan2(rollSin, rollCos) * DEG_PER_RAD;

  const w = body.w ?? [0, 0, 0];
  const omegaInertialDegS = length3(w) * DEG_PER_RAD;
  const omegaRelativeDegS = length3([w[0], w[1], w[2] - EARTH.omega]) * DEG_PER_RAD;
  let aoaDeg = 0;
  if (speedRelativeMps >= 2) {
    const cosAoa = clamp(dot3(noseEci, vRel) / (length3(noseEci) * speedRelativeMps), -1, 1);
    aoaDeg = Math.acos(cosAoa) * DEG_PER_RAD;
  }
  const relLocal = [dot3(vRel, E), dot3(vRel, U), dot3(vRel, N)];
  const velLocalUnit = speedRelativeMps > 0
    ? relLocal.map((c) => c / speedRelativeMps)
    : [0, 0, 0];

  // Mass, CoM, inertia.
  const feedSnapshot = feed && typeof feed.snapshot === 'function' ? feed.snapshot() : null;
  const totals = tankTotals(ownedTanks(body, feedSnapshot), designFillMap(body));
  const massKg = finiteOr(body.mass, 0);
  const propellantKg = finiteOr(totals.propellantKg, 0);
  const dryMassKg = Math.max(0, massKg - propellantKg);
  const propellantFraction = massKg > 0 ? clamp(propellantKg / massKg, 0, 1) : 0;
  let zMin = 0;
  if (body.assembly?.nodes && typeof body.assembly.transformOf === 'function') {
    let minZ = Infinity;
    for (const part of body.assembly.nodes.values()) {
      try {
        const pose = body.assembly.transformOf(part.id);
        if (Number.isFinite(pose.position[2])) minZ = Math.min(minZ, pose.position[2]);
      } catch {
        // Skip an unplaceable part; the rest still gives a sensible base height.
      }
    }
    zMin = Number.isFinite(minZ) ? minZ : 0;
  }
  const comHeightM = finiteOr((body.comRoot?.[2] ?? 0) - zMin, 0);
  const inertiaTensor = body.I ?? body.inertia;
  let inertiaKgM2 = 0;
  if (inertiaTensor && inertiaTensor.length >= 9) {
    inertiaKgM2 = (finiteOr(inertiaTensor[0], 0) + finiteOr(inertiaTensor[4], 0)) / 2;
  } else if (inertiaTensor && inertiaTensor.length > 0) {
    inertiaKgM2 = finiteOr(inertiaTensor[0], 0);
  }

  // Propulsion.
  const thrustInfo = thrustOf(sim, session, body);
  const engineParts = enginePartsOf(body);
  let maxThrustN = 0;
  let veSum = 0;
  let veCount = 0;
  let gimbalPitchSum = 0;
  let gimbalYawSum = 0;
  let gimbalCount = 0;
  let enginesRunning = 0;
  for (const part of engineParts) {
    const engine = part.capabilities.resolvedEngine;
    let ambient = 0;
    try { ambient = finiteOr(session?.ambientPressureFor?.(part.id), 0); } catch { ambient = 0; }
    try {
      maxThrustN += finiteOr(engineThrust(engine, { massFlowFraction: 1, ambientPressurePa: ambient }).thrustN, 0);
    } catch {
      try {
        maxThrustN += finiteOr(engineThrust(engine, { massFlowFraction: 1, ambientPressurePa: 0 }).thrustN, 0);
      } catch { /* an engine with incomplete data contributes zero */ }
    }
    const ve = finiteOr(engine.veVacMps, 0);
    if (ve > 0) {
      veSum += ve;
      veCount += 1;
    }
    let state = null;
    try { state = session?.engineState?.(part.id) ?? null; } catch { state = null; }
    if (state && state.phase && state.phase !== 'off') enginesRunning += 1;
    let gimbal = null;
    try { gimbal = session?.gimbal?.(part.id) ?? null; } catch { gimbal = null; }
    if (gimbal && Number.isFinite(gimbal.pitch) && Number.isFinite(gimbal.yaw)) {
      gimbalPitchSum += gimbal.pitch;
      gimbalYawSum += gimbal.yaw;
      gimbalCount += 1;
    }
  }
  const hasEngines = engineParts.length > 0;
  const veAvg = veCount > 0 ? veSum / veCount : 0;
  const thrustN = finiteOr(thrustInfo.thrustN, 0);
  const throttleAvg = clamp(finiteOr(thrustInfo.throttleAvg, 0), 0, 1);
  const deltaVRemainingMps = hasEngines && propellantKg > 0 && dryMassKg > 0 && veAvg > 0
    ? veAvg * Math.log(massKg / dryMassKg)
    : 0;
  const gimbalPitchDeg = gimbalCount > 0 ? (gimbalPitchSum / gimbalCount) * DEG_PER_RAD : 0;
  const gimbalYawDeg = gimbalCount > 0 ? (gimbalYawSum / gimbalCount) * DEG_PER_RAD : 0;
  const twrLive = massKg > 0 ? thrustN / (massKg * G0) : 0;
  const twrMax = massKg > 0 ? maxThrustN / (massKg * G0) : 0;
  const accelG = massKg > 0 ? thrustN / (massKg * G0) : 0;

  // Aero + gravity.
  const deltaT = finiteOr(sim?.config?.deltaT, 0);
  const atm = { T: 0, p: 0, rho: 0, a: 0, mu: 0 };
  let densityKgM3 = 0;
  let soundSpeedMps = 0;
  try {
    atmosphere(atm, altitudeM, deltaT);
    densityKgM3 = finiteOr(atm.rho, 0);
    soundSpeedMps = finiteOr(atm.a, 0);
  } catch {
    densityKgM3 = 0;
    soundSpeedMps = 0;
  }
  let dynamicPressurePa = 0;
  try {
    const measured = measureBody(sim, body);
    dynamicPressurePa = finiteOr(measured.dynamicPressurePa, 0);
    if (!(densityKgM3 > 0)) densityKgM3 = finiteOr(measured.densityKgM3, 0);
  } catch {
    dynamicPressurePa = 0.5 * densityKgM3 * speedRelativeMps * speedRelativeMps;
  }
  const mach = soundSpeedMps > 0 ? speedRelativeMps / soundSpeedMps : 0;
  const gravityMps2 = EARTH.GM / (rMag * rMag);

  // Hardware features on this body.
  let hasFins = false;
  let hasLegs = false;
  if (body.assembly?.nodes && typeof body.assembly.nodes.values === 'function') {
    for (const part of body.assembly.nodes.values()) {
      const aero = part.capabilities?.aeroSurface;
      const list = Array.isArray(aero) ? aero : (aero ? [aero] : []);
      if (list.some((surface) => typeof surface?.kind === 'string' && surface.kind.toLowerCase().includes('fin'))) {
        hasFins = true;
      }
      if (part.capabilities?.legParams || /leg/i.test(String(part.id))) hasLegs = true;
    }
  }
  let legsDeploy = 0;
  try {
    const hardware = session?.hardware?.get?.(body.id);
    if (hardware && typeof hardware.legDeployFraction === 'function') {
      legsDeploy = finiteOr(hardware.legDeployFraction(body), 0);
    }
  } catch {
    legsDeploy = 0;
  }
  const totalBodies = sim?.state?.bodies?.size ?? 1;

  return Object.freeze({
    bodyId: body.id,
    role: inferBodyRole(body),
    tick,
    timeS: SECONDS(tick),
    altitudeM,
    baseAltitudeM,
    aglM,
    groundAltitudeM,
    downrangeM,
    downrangeDeg,
    vRadialMps,
    vRadialRelativeMps,
    speedInertialMps,
    speedRelativeMps,
    vTangentialInertialMps,
    vTangentialRelativeMps,
    vEastRelMps,
    vNorthRelMps,
    apogeeM,
    perigeeM,
    orbitKind,
    eccentricity,
    inclinationDeg,
    periodS,
    specificEnergyJkg,
    velAtApogeeMps,
    timeToNextApsisS,
    nextApsisLabel,
    localAxes: Object.freeze({
      nose: Object.freeze(noseLocal),
      xAxis: Object.freeze(xLocal),
      yAxis: Object.freeze(yLocal),
    }),
    noseEci: Object.freeze(noseEci),
    rightEci: Object.freeze(rightEci),
    fwdEci: Object.freeze(fwdEci),
    tiltFromVerticalDeg,
    pitchDeg,
    headingDeg,
    rollDeg,
    omegaInertialDegS,
    omegaRelativeDegS,
    aoaDeg,
    velLocalUnit: Object.freeze(velLocalUnit),
    massKg,
    propellantKg,
    dryMassKg,
    propellantFraction,
    tankFillFraction: totals.tankFillFraction,
    comHeightM,
    inertiaKgM2,
    thrustN,
    maxThrustN,
    throttleAvg,
    twrLive,
    twrMax,
    accelG,
    gimbalPitchDeg,
    gimbalYawDeg,
    deltaVRemainingMps,
    mach,
    dynamicPressurePa,
    densityKgM3,
    gravityMps2,
    clampsEngaged: Boolean(body.constraint),
    totalBodies,
    otherBodies: Math.max(0, totalBodies - 1),
    enginesRunning,
    hasEngines,
    hasFins,
    hasLegs,
    legsDeploy,
    finsDeployed: Boolean(session?.finsDeployed),
  });
}

/**
 * Frozen engine-layout snapshot for the controlled body only, with normalized cross-section
 * positions and the exact per-engine thrust brightness + ignited outer-arc ratio.
 */
export function readEngineBasalSnapshot(sim, session, targetBody = null) {
  const body = targetBody ?? activeBodyOf(sim, session);
  const role = body ? inferBodyRole(body) : 'NONE';
  if (!body || !body.assembly?.nodes) {
    return Object.freeze({
      bodyId: body?.id ?? null, role, engines: Object.freeze([]), totalCount: 0,
      ignitedCount: 0, ignitedActualThrustN: 0, ignitedMaxThrustN: 0, outerArcRatio: 0,
    });
  }

  // A full stack carries all stages' engines on one body before separation. The basal view
  // shows all non-S2 (first-stage/booster) engines — 9 on F9, all 27 on tri-core Falcon Heavy —
  // and falls back to the S2 engine when only the upper stage remains.
  const allEngineParts = [];
  for (const part of body.assembly.nodes.values()) {
    if (!part.capabilities?.resolvedEngine) continue;
    allEngineParts.push(part);
  }
  const hasLowerStageEngines = allEngineParts.some((part) => {
    const st = String(part.capabilities?.stage ?? '');
    return st !== '' && st !== 's2' && !st.startsWith('s2');
  });
  const selectedEngineParts = hasLowerStageEngines
    ? allEngineParts.filter((part) => {
        const st = String(part.capabilities?.stage ?? '');
        return st !== 's2' && !st.startsWith('s2');
      })
    : allEngineParts;
  const raw = [];
  for (const part of selectedEngineParts) {
    const engine = part.capabilities.resolvedEngine;
    let state = null;
    try { state = session?.engineState?.(part.id) ?? null; } catch { state = null; }
    const flow = clamp(finiteOr(state?.massFlowFraction, 0), 0, 1);
    let delivered = 1;
    try { delivered = clamp(finiteOr(sim?.engineDelivery?.get?.(part.id) ?? 1, 1), 0, 1); } catch { delivered = 1; }
    let ambient = 0;
    try { ambient = finiteOr(session?.ambientPressureFor?.(part.id), 0); } catch { ambient = 0; }
    const effectiveFlow = clamp(flow * delivered, 0, 1);
    let maxThrustN = 0;
    try {
      maxThrustN = finiteOr(engineThrust(engine, { massFlowFraction: 1, ambientPressurePa: ambient }).thrustN, 0);
    } catch {
      try {
        maxThrustN = finiteOr(engineThrust(engine, { massFlowFraction: 1, ambientPressurePa: 0 }).thrustN, 0);
      } catch {
        maxThrustN = 0;
      }
    }
    const actualThrustN = maxThrustN * effectiveFlow;
    const ignited = Boolean(state && state.phase && state.phase !== 'off' && flow > 0.001) || actualThrustN > 1;
    const brightness = maxThrustN > 0 ? clamp(actualThrustN / maxThrustN, 0, 1) : 0;
    let px = 0;
    let py = 0;
    try {
      const pose = body.assembly.transformOf(part.id);
      px = finiteOr(pose.position[0], 0);
      py = finiteOr(pose.position[1], 0);
    } catch {
      const p = part.position ?? part.localPosition;
      if (p && p.length >= 2) {
        px = finiteOr(p[0], 0);
        py = finiteOr(p[1], 0);
      }
    }
    raw.push({
      id: part.id,
      engineId: engine.id ?? null,
      stage: part.capabilities?.stage ?? null,
      phase: state?.phase ?? 'off',
      flow,
      px,
      py,
      actualThrustN,
      maxThrustN,
      brightness,
      ignited,
    });
  }

  // Normalise cross-section coordinates into [-0.82, +0.82] preserving aspect ratio.
  let maxAbs = 0;
  for (const row of raw) maxAbs = Math.max(maxAbs, Math.abs(row.px), Math.abs(row.py));
  const needsRing = raw.length > 1 && maxAbs < 1e-6;
  const BOUND = 0.82;
  const engines = raw.map((row, index) => {
    let nx;
    let ny;
    if (needsRing) {
      const angle = (index / raw.length) * TWO_PI - Math.PI / 2;
      const radius = raw.length > 4 ? 0.55 : 0.4;
      nx = Math.cos(angle) * radius;
      ny = Math.sin(angle) * radius;
    } else if (maxAbs > 0) {
      nx = row.px / maxAbs * BOUND;
      ny = row.py / maxAbs * BOUND;
    } else {
      nx = 0;
      ny = 0;
    }
    return Object.freeze({
      id: row.id,
      engineId: row.engineId,
      stage: row.stage,
      phase: row.phase,
      flow: row.flow,
      px: row.px,
      py: row.py,
      nx: clamp(nx, -BOUND, BOUND),
      ny: clamp(ny, -BOUND, BOUND),
      actualThrustN: row.actualThrustN,
      maxThrustN: row.maxThrustN,
      brightness: row.brightness,
      ignited: row.ignited,
    });
  });

  const ignitedEngines = engines.filter((engine) => engine.ignited);
  const ignitedActualThrustN = ignitedEngines.reduce((sum, engine) => sum + engine.actualThrustN, 0);
  const ignitedMaxThrustN = ignitedEngines.reduce((sum, engine) => sum + engine.maxThrustN, 0);
  const outerArcRatio = ignitedMaxThrustN > 0
    ? clamp(ignitedActualThrustN / ignitedMaxThrustN, 0, 1)
    : 0;

  return Object.freeze({
    bodyId: body.id,
    role,
    engines: Object.freeze(engines),
    totalCount: engines.length,
    ignitedCount: ignitedEngines.length,
    ignitedActualThrustN,
    ignitedMaxThrustN,
    outerArcRatio,
  });
}

/**
 * Watches the live body set. The first sync seeds silently; any later new body (stage separation,
 * fairing split) auto-opens the `bodies` panel if it is registered.
 */
export function createBodyWatcher(layoutManager) {
  let seenIds = new Set();

  function sync(sim) {
    const ids = [...sim.state.bodies.keys()];
    if (seenIds.size === 0) {
      seenIds = new Set(ids);
      return Object.freeze({ spawned: Object.freeze([]), total: ids.length });
    }
    const spawned = ids.filter((id) => !seenIds.has(id));
    for (const id of spawned) seenIds.add(id);
    if (spawned.length > 0 && layoutManager?.get?.('bodies')) {
      layoutManager.setVisible('bodies', true);
      layoutManager.setCollapsed('bodies', false);
    }
    return Object.freeze({ spawned: Object.freeze([...spawned]), total: ids.length });
  }

  function reset(sim = null) {
    seenIds = new Set();
    return sim ? sync(sim) : null;
  }

  return Object.freeze({ sync, reset, get seenIds() { return Object.freeze([...seenIds]); } });
}

export const TIMELINE_CATEGORIES = Object.freeze(['all', 'flight', 'separation', 'landing', 'cheat']);

const EVENT_CATEGORY = Object.freeze({
  flight: new Set(['ignition', 'shutdown', 'liftoff', 'max-q', 'meco', 'apogee', 'entry', 'entry-interface', 'staging-conditions']),
  separation: new Set(['separation', 'stage-separate', 'fairing-split', 'clamp-release']),
  landing: new Set(['legs-deploy', 'touchdown', 'landed', 'crash', 'tip-over', 'splashdown']),
  cheat: new Set(['cheat', 'anomaly']),
});

function matchesCategory(event, category) {
  if (category === 'all') return true;
  return EVENT_CATEGORY[category]?.has(event.type) === true;
}

/**
 * Category + case-insensitive text filter for the timeline panel.
 * @param {ReadonlyArray<object>} events  `session.events.log.list()` result
 * @param {{category?:string,search?:string}} [filter]
 */
export function filterTimelineEvents(events, { category = 'all', search = '' } = {}) {
  if (!Array.isArray(events) && !ArrayBuffer.isView(events)) {
    // EventLog.list() returns a frozen Array.
    if (!isObject(events) || typeof events.length !== 'number') return Object.freeze([]);
  }
  if (!TIMELINE_CATEGORIES.includes(category)) {
    throw new RangeError(`filterTimelineEvents: category must be one of ${TIMELINE_CATEGORIES.join(', ')}`);
  }
  const needle = String(search ?? '').trim().toLowerCase();
  const out = [];
  for (const event of events) {
    if (!matchesCategory(event, category)) continue;
    if (needle.length > 0) {
      const haystack = `${event.type} ${event.message} ${event.severity}`.toLowerCase();
      if (!haystack.includes(needle)) continue;
    }
    out.push(event);
  }
  return Object.freeze(out);
}
