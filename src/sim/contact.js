/**
 * S14 Contact physics: ground / pad / LZ / droneship / ocean contact, touchdown / crash / settle.
 *
 * Pure, deterministic, allocation-light and stable at 80 Hz (DT = 1/80 s). No id is inspected:
 * surfaces come from the sites registry, contact points from the body's geometry + leg state.
 *
 * ── Surfaces ─────────────────────────────────────────────────────────────────────────
 *   querySurface(registry, lat, lon, options) resolves one of
 *     'droneship'  deck-local (along, across) box around the site, deck top at frame.alt + deckHeight
 *     'launchPad' | 'landingZone'  ENU distance <= padRadius
 *     'ocean'      inside an ocean area (and not on a droneship deck): water
 *     'ground'     fallback terrain
 *   Each result carries the supporting altitude [m, WGS84 ellipsoid] and a Coulomb mu.
 *
 * ── Contact points ───────────────────────────────────────────────────────────────────
 *   contactPointsForBody(body, legDeployFraction, options) returns root-frame points (+Z = nose):
 *     hull: 4-point ring at the skirt plane z = 0, radius hullRadius; optional nose point at topZ
 *     leg:  legCount foot pads at R_foot = attachRadius + legLength*sin(deployedTilt),
 *           z = -footClearance, active only when legDeployFraction >= legDeployFraction (locked)
 *
 * ── Physics (mass-scaled spring-damper, stable at DT) ────────────────────────────────
 *   Per support point i with share m_i = mass / supportPoints:
 *     omega_n = 7 rad/s (omega*DT = 0.0875 << 2), zeta = 0.9
 *     k_i = m_i * omega_n^2,  c_i = 2 * zeta * m_i * omega_n
 *     F_n = max(0, k_i * d - c_i * v_n)          (unilateral: push only)
 *     F_t = -min(mu * F_n, m_i * v_t / (2 DT) * 0.5) * v_hat_t   (capped: no single-tick reversal)
 *   Ocean: buoyancy + linear/quadratic drag opposing the relative velocity (no Coulomb friction).
 *
 * ── Status (edge-triggered by the caller's tick loop) ────────────────────────────────
 *   touchdown: first leg-point contact with |v_n| <= crashNormalSpeed and tilt <= touchdownTilt
 *   crash:     hull-point penetration (legs_up_impact), |v_n| > crashNormalSpeed (hard_impact),
 *              or tilt > tipOverTilt while in contact (tip_over)
 *   splashdown: first ocean contact
 *   landed:    >= 3 leg points in contact, tilt <= settledTilt, |v_rel| < settledSpeed,
 *              |w_rel| < settledRate sustained for settledTicks
 */

import { DT, EARTH, G0, SIM_HZ } from '../config/constants.js';
import * as quat from '../math/quat.js';
import * as mat3 from '../math/mat3.js';
import { ecefToGeodetic, earthAngularVelocity, earthRotationAngle, eciToEcef } from '../frames/frames.js';

/** Contact defaults: mass-scaled spring-damper (stable at DT) and the status thresholds. */
export const CONTACT_DEFAULTS = Object.freeze({
  omegaN: 7.0,            // rad/s; omega*DT = 0.0875 << 2
  zeta: 0.90,             // damping ratio
  supportPoints: 4,       // load share across N points
  legDeployFraction: 0.95,// feet active at/above this deploy fraction
  hullRadius: 1.83,       // skirt contact ring radius [m]
  footClearance: 1.5,     // deployed foot plane below the aft skirt (z = 0) [m]
  padRadius: 60,          // launchPad / landingZone capture radius [m]
  deckLength: 91,         // droneship deck length [m]
  deckWidth: 52,          // droneship deck width [m]
  deckHeight: 12,         // deck height above the waterline [m]
  muPad: 0.8,
  muDeck: 0.7,
  muGround: 0.7,
  muOcean: 0,
  crashNormalSpeed: 6.0,  // m/s
  crashLateralSpeed: 4.0, // m/s
  tipOverTilt: (45 * Math.PI) / 180,
  touchdownTilt: (15 * Math.PI) / 180,
  settledTilt: (10 * Math.PI) / 180,
  settledSpeed: 0.05,     // m/s
  settledRate: 0.02,      // rad/s
  settledTicks: SIM_HZ,       // TICKS(1)
  waterDragLinear: 0.8,   // 1/s
  waterDragQuad: 0.6,     // 1/m
  buoyancyFraction: 1.05, // fraction of weight supported when floating
});

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// --------------------------------------------------------------------------- surface resolver

/** Local ENU offset [m] of a geodetic point from a site frame (small-angle; member tests only). */
function enuOffset(frame, lat, lon) {
  const dLat = lat - frame.lat;
  const dLon = lon - frame.lon;
  return [dLon * EARTH.a * Math.cos(frame.lat), dLat * EARTH.a, 0];
}

/**
 * Resolve what surface lies under a geodetic point.
 * @param {object} registry  createSitesRegistry() result (null -> generic ground)
 * @param {number} lat  geodetic latitude [rad]
 * @param {number} lon  geodetic longitude [rad]
 * @param {{padRadiusM?:number, deckLengthM?:number, deckWidthM?:number, deckHeightM?:number}} [options]
 * @returns {{kind:'droneship'|'launchPad'|'landingZone'|'ocean'|'ground', siteId:string|null, altitudeM:number, mu:number}}
 */
export function querySurface(registry, lat, lon, options = {}) {
  const o = CONTACT_DEFAULTS;
  if (!registry) return { kind: 'ground', siteId: null, altitudeM: 0, mu: o.muGround };

  const deckLength = options.deckLengthM ?? o.deckLength;
  const deckWidth = options.deckWidthM ?? o.deckWidth;
  for (const site of registry.sites) {
    if (site.type !== 'droneship') continue;
    const local = enuOffset(site.frame, lat, lon);
    // Rotate by heading into deck-local (along = heading axis, across = 90 deg to starboard).
    // heading = 0 is North (local[1]), increasing clockwise toward East (local[0]).
    const sh = Math.sin(site.heading);
    const ch = Math.cos(site.heading);
    const along = local[0] * sh + local[1] * ch;
    const across = local[0] * ch - local[1] * sh;
    if (Math.abs(along) <= deckLength / 2 && Math.abs(across) <= deckWidth / 2) {
      return { kind: 'droneship', siteId: site.id, altitudeM: site.frame.alt + (options.deckHeightM ?? o.deckHeight), mu: o.muDeck };
    }
  }

  const padRadius = options.padRadiusM ?? o.padRadius;
  for (const site of registry.sites) {
    if (site.type !== 'launchPad' && site.type !== 'landingZone') continue;
    const local = enuOffset(site.frame, lat, lon);
    if (Math.hypot(local[0], local[1]) <= padRadius) {
      return { kind: site.type, siteId: site.id, altitudeM: site.frame.alt, mu: o.muPad };
    }
  }

  const ocean = registry.oceanAreaAt(lat, lon);
  if (ocean) return { kind: 'ocean', siteId: ocean.id, altitudeM: 0, mu: o.muOcean };

  return { kind: 'ground', siteId: null, altitudeM: 0, mu: o.muGround };
}

// ---------------------------------------------------------------------------- contact points

/**
 * Contact points on one body, in the body ROOT frame (+Z = nose, origin at the aft skirt plane).
 * @param {object} body  simulation body (assembly access is not required)
 * @param {number} legDeployFraction  [0, 1]
 * @param {{topZ?:number, legParams?:{legCount?:number, attachRadius?:number, legLength?:number,
 *         deployedTilt?:number}}} [options]
 * @returns {Array<{kind:'hull'|'leg', point:number[], azimuth:number}>} root-frame points
 */
export function contactPointsForBody(body, legDeployFraction, options = {}) {
  const o = CONTACT_DEFAULTS;
  const points = [];
  const r = o.hullRadius;
  for (let k = 0; k < 4; k += 1) {
    const phi = (2 * Math.PI * k) / 4;
    points.push({ kind: 'hull', point: [r * Math.cos(phi), r * Math.sin(phi), 0], azimuth: phi });
  }
  const topZ = options.topZ ?? body.contactTopZ ?? (body.comRoot[2] > 0 ? body.comRoot[2] * 2 : 0);
  if (topZ > 0) points.push({ kind: 'hull', point: [0, 0, topZ], azimuth: 0 });

  if (legDeployFraction >= o.legDeployFraction) {
    const params = options.legParams ?? {};
    const legCount = params.legCount ?? 4;
    const attachRadius = params.attachRadius ?? o.hullRadius;
    const legLength = params.legLength ?? 7.5;
    const deployedTilt = params.deployedTilt ?? 0.9;
    const rFoot = attachRadius + legLength * Math.sin(deployedTilt);
    for (let k = 0; k < legCount; k += 1) {
      const phi = (2 * Math.PI * k) / legCount;
      points.push({ kind: 'leg', point: [rFoot * Math.cos(phi), rFoot * Math.sin(phi), -o.footClearance], azimuth: phi });
    }
  }
  return points;
}

// ------------------------------------------------------------------------------- wrench model

/** Geodetic altitude and the geodetic Up unit vector in ECI (same formula as the G10 vertical speed). */
function geodeticUp(theta, rEcef, scratch) {
  ecefToGeodetic(scratch.lla, rEcef);
  const lat = scratch.lla[0];
  const lonEci = scratch.lla[1] + theta;
  const cl = Math.cos(lat);
  return {
    lat,
    lon: scratch.lla[1],
    alt: scratch.lla[2],
    up: [cl * Math.cos(lonEci), cl * Math.sin(lonEci), Math.sin(lat)],
  };
}

/**
 * Contact force and torque about one body's COM, plus a per-tick summary.
 * Returns body-frame force [N] and torque [N m]; `contacts` lists the points in contact.
 * @param {object} sim  from createSimulation()
 * @param {object} body simulation body
 * @param {object} registry sites registry (or null for generic ground)
 * @param {object} [options] { topZ, legParams, legDeployFraction, ...CONTACT_DEFAULTS overrides }
 */
export function contactWrench(sim, body, registry, options = {}) {
  const o = { ...CONTACT_DEFAULTS, ...(options ?? {}) };
  const forceBody = new Float64Array(3);
  const torqueBody = new Float64Array(3);
  const contacts = [];
  const deploy = options.legDeployFraction ?? 0;

  const theta = earthRotationAngle(sim.state.tick, sim.state.theta0);
  const rEcef = new Float64Array(3);
  const arm = new Float64Array(3);
  const pointEci = new Float64Array(3);
  const pointVel = new Float64Array(3);
  const omegaCrossA = new Float64Array(3);
  const omegaEarth = new Float64Array(3);
  earthAngularVelocity(omegaEarth);
  const vSurf = new Float64Array(3);
  const vRel = new Float64Array(3);
  const fEci = new Float64Array(3);
  const fBody = new Float64Array(3);
  const scratch = { lla: new Float64Array(3) };
  const q = body.q;

  const points = contactPointsForBody(body, deploy, options);
  const mShare = body.mass / Math.max(1, o.supportPoints);
  const k = mShare * o.omegaN * o.omegaN;
  const c = 2 * o.zeta * mShare * o.omegaN;
  let legsInContact = 0;
  let hullInContact = 0;
  let maxPenetration = 0;
  let oceanContact = false;
  let firstSurface = null;

  // G17: high-altitude early-out — no contact model work when the COM is well above ground.
  const thetaCom = earthRotationAngle(sim.state.tick, sim.state.theta0);
  const rEcefCom = new Float64Array(3);
  eciToEcef(rEcefCom, body.r, thetaCom);
  const geoCom = geodeticUp(thetaCom, rEcefCom, scratch);
  if (geoCom.alt > 500) {
    return { forceBody: new Float64Array(3), torqueBody: new Float64Array(3), contacts: [], tilt: 0, legsInContact: 0, hullInContact: 0, oceanContact: false, maxPenetration: 0, surface: null };
  }

  for (const item of points) {
    // Lever arm from COM to the contact point, in the body ROOT frame.  item.point is root-frame
    // (origin at the aft skirt plane); body.comRoot is the COM in the same frame, so subtract.
    const a = Float64Array.of(
      item.point[0] - body.comRoot[0],
      item.point[1] - body.comRoot[1],
      item.point[2] - body.comRoot[2],
    );
    // ECI position of the contact point: r_com + R(q) a
    quat.rotate(arm, q, a);
    for (let i = 0; i < 3; i += 1) {
      pointEci[i] = body.r[i] + arm[i];
      // ECI velocity of the point: v_com + R(q) (omega x a)
      omegaCrossA[i] = body.w[(i + 1) % 3] * a[(i + 2) % 3] - body.w[(i + 2) % 3] * a[(i + 1) % 3];
    }
    quat.rotate(omegaCrossA, q, omegaCrossA);
    for (let i = 0; i < 3; i += 1) pointVel[i] = body.v[i] + omegaCrossA[i];

    eciToEcef(rEcef, pointEci, theta);
    const geo = geodeticUp(theta, rEcef, scratch);
    const surf = querySurface(registry, geo.lat, geo.lon, options);
    const penetration = surf.altitudeM - geo.alt;
    if (penetration <= 0) continue;
    if (firstSurface === null) firstSurface = surf;

    // Surface velocity: co-rotating Earth (w_earth x r)
    vSurf[0] = omegaEarth[1] * pointEci[2] - omegaEarth[2] * pointEci[1];
    vSurf[1] = omegaEarth[2] * pointEci[0] - omegaEarth[0] * pointEci[2];
    vSurf[2] = omegaEarth[0] * pointEci[1] - omegaEarth[1] * pointEci[0];
    for (let i = 0; i < 3; i += 1) vRel[i] = pointVel[i] - vSurf[i];

    if (surf.kind === 'ocean') {
      oceanContact = true;
      // Buoyancy along Up + drag opposing the relative velocity.
      const speed = Math.hypot(vRel[0], vRel[1], vRel[2]);
      const normalSpeed = vRel[0] * geo.up[0] + vRel[1] * geo.up[1] + vRel[2] * geo.up[2];
      const buoyancy = Math.max(0, o.buoyancyFraction * mShare * G0) * Math.min(1, penetration);
      for (let i = 0; i < 3; i += 1) fEci[i] = buoyancy * geo.up[i];
      if (speed > 1e-9) {
        const dragMag = o.waterDragLinear * speed + o.waterDragQuad * speed * speed;
        const drag = Math.min(dragMag * mShare / Math.max(DT, 1e-6), (speed * mShare) / (2 * DT));
        for (let i = 0; i < 3; i += 1) fEci[i] -= drag * (vRel[i] / speed);
      }

    } else {
      // Solid surface: normal spring-damper + regularised Coulomb friction.
      const normalSpeed = vRel[0] * geo.up[0] + vRel[1] * geo.up[1] + vRel[2] * geo.up[2];
      const fn = Math.max(0, k * penetration - c * normalSpeed);
      for (let i = 0; i < 3; i += 1) fEci[i] = fn * geo.up[i];
      const vtX = vRel[0] - normalSpeed * geo.up[0];
      const vtY = vRel[1] - normalSpeed * geo.up[1];
      const vtZ = vRel[2] - normalSpeed * geo.up[2];
      const vt = Math.hypot(vtX, vtY, vtZ);
      if (vt > 1e-9) {
        const viscous = (mShare / (2 * DT)) * 0.5 * vt;
        const friction = Math.min(surf.mu * fn, viscous);
        for (let i = 0; i < 3; i += 1) fEci[i] -= friction * (i === 0 ? vtX : i === 1 ? vtY : vtZ) / vt;
      }
      if (item.kind === 'leg') legsInContact += 1; else hullInContact += 1;
      maxPenetration = Math.max(maxPenetration, penetration);
    }

    quat.rotateInverse(fBody, q, fEci);
    for (let i = 0; i < 3; i += 1) {
      forceBody[i] += fBody[i];
      torqueBody[i] += item.point[(i + 1) % 3] * fBody[(i + 2) % 3] - item.point[(i + 2) % 3] * fBody[(i + 1) % 3]
        - body.comRoot[(i + 1) % 3] * fBody[(i + 2) % 3] + body.comRoot[(i + 2) % 3] * fBody[(i + 1) % 3];
    }
    contacts.push({ kind: item.kind, surface: surf.kind, penetrationM: penetration, surfaceId: surf.siteId });
  }

  const zBody = quat.rotate(new Float64Array(3), q, [0, 0, 1]);
  const dot = Math.max(-1, Math.min(1, zBody[0] * geoCom.up[0] + zBody[1] * geoCom.up[1] + zBody[2] * geoCom.up[2]));
  const tilt = Math.acos(dot);

  // G15: Earth-relative (ground-relative) motion of the COM, not inertial ECI speed.
  // |body.v| includes the ~409 m/s Earth-rotation velocity at Cape Canaveral; subtract it.
  const vSurfCom0 = omegaEarth[1] * body.r[2] - omegaEarth[2] * body.r[1];
  const vSurfCom1 = omegaEarth[2] * body.r[0] - omegaEarth[0] * body.r[2];
  const vSurfCom2 = omegaEarth[0] * body.r[1] - omegaEarth[1] * body.r[0];
  const vr0 = body.v[0] - vSurfCom0;
  const vr1 = body.v[1] - vSurfCom1;
  const vr2 = body.v[2] - vSurfCom2;
  const normalSpeedMps = vr0 * geoCom.up[0] + vr1 * geoCom.up[1] + vr2 * geoCom.up[2];
  const vt0 = vr0 - normalSpeedMps * geoCom.up[0];
  const vt1 = vr1 - normalSpeedMps * geoCom.up[1];
  const vt2 = vr2 - normalSpeedMps * geoCom.up[2];
  const lateralSpeedMps = Math.hypot(vt0, vt1, vt2);
  const speedMps = Math.hypot(vr0, vr1, vr2);

  const wEarthBody = quat.rotateInverse(new Float64Array(3), q, omegaEarth);
  const rateRadS = Math.hypot(body.w[0] - wEarthBody[0], body.w[1] - wEarthBody[1], body.w[2] - wEarthBody[2]);

  return { forceBody, torqueBody, contacts, tilt, legsInContact, hullInContact, oceanContact, maxPenetration, surface: firstSurface, motion: { normalSpeedMps, lateralSpeedMps, speedMps, rateRadS } };
}

// ------------------------------------------------------------------------------- status tracker

/**
 * Edge-triggered contact status per body. The session feeds every tick's `contactWrench` summary
 * into `update()` and reads back the events to log.
 *
 * Rules (from the S14 blueprint):
 *   crash       hull-point penetration (legs_up_impact), |v_n| > crashNormalSpeed (hard_impact),
 *               or tilt > tipOverTilt while in contact (tip_over)
 *   touchdown   first leg-point contact within the speed/tilt gates
 *   splashdown  first ocean contact
 *   landed      >= 3 leg points, tilt <= settledTilt, |v| and |w| below the gates for settledTicks
 */
export class ContactTracker {
  #state = new Map();
  #options;

  constructor(options = {}) {
    this.#options = { ...CONTACT_DEFAULTS, ...(options ?? {}) };
  }

  get options() { return this.#options; }

  #bodyState(bodyId) {
    let state = this.#state.get(bodyId);
    if (!state) {
      state = {
        touchdownLogged: false,
        crashLogged: false,
        splashdownLogged: false,
        landedLogged: false,
        settledTicks: 0,
        settled: false,
      };
      this.#state.set(bodyId, state);
    }
    return state;
  }

  /**
   * Feed one tick's contact summary.
   * @param {object} body  simulation body (needs id, mass)
   * @param {object} summary  contactWrench() result
   * @param {{speedMps?:number, rateRadS?:number}} [motion] COM speed and body-rate magnitude
   * @returns {Array<{type:'touchdown'|'crash'|'tip-over'|'splashdown'|'landed', reason?:string, data:object}>}
   */
  update(body, summary, motion = {}) {
    const o = this.#options;
    const state = this.#bodyState(body.id);
    const events = [];
    const tick = body.tick ?? 0;
    const inContact = summary.contacts.length > 0;
    const solidContact = summary.contacts.some((c) => c.surface !== 'ocean');
    const oceanContact = summary.contacts.some((c) => c.surface === 'ocean');
    const legContact = summary.contacts.some((c) => c.kind === 'leg' && c.surface !== 'ocean');
    const hullContact = summary.contacts.some((c) => c.kind === 'hull' && c.surface !== 'ocean');
    const normalSpeed = Math.abs(motion.normalSpeedMps ?? motion.speedMps ?? 0);
    const lateralSpeed = motion.lateralSpeedMps ?? 0;
    const tilt = summary.tilt ?? 0;

    if (oceanContact && !state.splashdownLogged) {
      state.splashdownLogged = true;
      events.push({ type: 'splashdown', data: { bodyId: body.id, tick } });
    }

    if (solidContact) {
      // Crash paths are checked before the clean touchdown so a bad landing never logs both.
      let reason = null;
      if (hullContact && !state.touchdownLogged) reason = 'legs_up_impact';
      // A tip-over is an attitude failure: report it before the speed-based hard_impact so a
      // tipped-over body is classified as tip_over even if the impact speed is high.
      else if (tilt > o.tipOverTilt) reason = 'tip_over';
      else if (normalSpeed > o.crashNormalSpeed || lateralSpeed > o.crashLateralSpeed) reason = 'hard_impact';
      if (reason && !state.crashLogged) {
        state.crashLogged = true;
        state.touchdownLogged = true; // a crashed body never records a clean touchdown afterwards
        events.push({ type: 'crash', reason, data: { bodyId: body.id, tick, normalSpeedMps: normalSpeed, lateralSpeedMps: lateralSpeed, tiltRad: tilt } });
        if (reason === 'tip_over') events.push({ type: 'tip-over', data: { bodyId: body.id, tick, tiltRad: tilt } });
      } else if (!reason && !state.touchdownLogged && !state.crashLogged && legContact) {
        if (normalSpeed <= o.crashNormalSpeed && tilt <= o.touchdownTilt) {
          state.touchdownLogged = true;
          events.push({ type: 'touchdown', data: { bodyId: body.id, tick, normalSpeedMps: normalSpeed, tiltRad: tilt } });
        }
      }
    }

    // Settle: sustained quiescence on >= 3 leg points.
    if (!state.landedLogged && summary.legsInContact >= 3 && tilt <= o.settledTilt
        && (motion.speedMps ?? Infinity) < o.settledSpeed && (motion.rateRadS ?? Infinity) < o.settledRate) {
      state.settledTicks += 1;
      if (state.settledTicks >= o.settledTicks) {
        state.landedLogged = true;
        state.settled = true;
        events.push({ type: 'landed', data: { bodyId: body.id, tick, tiltRad: tilt, legsInContact: summary.legsInContact } });
      }
    } else {
      state.settledTicks = 0;
    }

    return events;
  }

  /** Summary snapshot for one body (settled / logged flags). */
  status(bodyId) {
    const state = this.#state.get(bodyId);
    if (!state) return { settled: false, touchdownLogged: false, crashLogged: false, splashdownLogged: false, landedLogged: false };
    return { settled: state.settled, touchdownLogged: state.touchdownLogged, crashLogged: state.crashLogged, splashdownLogged: state.splashdownLogged, landedLogged: state.landedLogged };
  }

  /** S15: plain per-body latch/counter state. */
  exportState() {
    const bodies = {};
    for (const [id, state] of this.#state) bodies[id] = { ...state };
    return { bodies };
  }

  /** S15: restore per-body latch/counter state from `exportState()`. */
  importState(snap) {
    if (!snap || typeof snap !== 'object' || !snap.bodies || typeof snap.bodies !== 'object') {
      throw new TypeError('ContactTracker.importState: snapshot must be { bodies }');
    }
    this.#state.clear();
    for (const [id, state] of Object.entries(snap.bodies)) {
      this.#state.set(id, {
        touchdownLogged: state.touchdownLogged === true,
        crashLogged: state.crashLogged === true,
        splashdownLogged: state.splashdownLogged === true,
        landedLogged: state.landedLogged === true,
        settledTicks: Number.isFinite(state.settledTicks) ? state.settledTicks : 0,
        settled: state.settled === true,
      });
    }
    return this;
  }

  clear() { this.#state.clear(); return this; }
}

export function createContactTracker(options = {}) { return new ContactTracker(options); }
