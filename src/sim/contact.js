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
 *     leg:  legCount foot pads at R_foot and z from legFootStance() (config/hardware-specs.js),
 *           active only when legDeployFraction >= legDeployFraction (locked)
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
import { HARDWARE_DEFAULTS, legFootStance } from '../config/hardware-specs.js';
import * as quat from '../math/quat.js';
import * as mat3 from '../math/mat3.js';
import { ecefToGeodetic, earthAngularVelocity, earthRotationAngle, eciToEcef, eciToEcefVelocity, ecefToEciVector } from '../frames/frames.js';
import { gravityAcceleration } from '../world/gravity.js';
import { CONTACT_CHANNELS, MAX_SUPPORT_CONTACTS, createSupportQueryBuffer, querySupport } from '../world/surface-model.js';

const DEFAULT_LEG_PARAMS = Object.freeze({ attachRadius: 1.83, legLength: 7.5, deployedTilt: HARDWARE_DEFAULTS.LANDING_LEG_SPEC.visualDeployedTilt });

/** Contact defaults: mass-scaled spring-damper (stable at DT) and the status thresholds. */
export const CONTACT_DEFAULTS = Object.freeze({
  omegaN: 7.0,            // rad/s; omega*DT = 0.0875 << 2
  hullOmegaN: 26.0,       // rad/s; hull-rest stiffness above inverted-pendulum critical frequency
  zeta: 0.90,             // damping ratio
  supportPoints: 4,       // load share across N points
  legDeployFraction: 0.95,// feet active at/above this deploy fraction
  hullRadius: 1.83,       // skirt contact ring radius [m]
  footClearance: legFootStance(DEFAULT_LEG_PARAMS).drop, // deployed pad underside below the aft skirt (z = 0) [m]
  padRadius: 60,          // launchPad / landingZone capture radius [m]
  deckLength: 91,         // droneship deck length [m]
  deckWidth: 52,          // droneship deck width [m]
  deckHeight: 6,          // deck height above the waterline [m]
  muPad: 0.8,
  muDeck: 0.7,
  muGround: 0.7,
  muOcean: 0,
  crashNormalSpeed: 6.0,  // m/s
  crashLateralSpeed: 4.0, // m/s
  hullCrashNormalSpeed: 0.8, // m/s; gentle pad contact while engines spool up is not a crash
  tipOverTilt: (45 * Math.PI) / 180,
  touchdownTilt: (15 * Math.PI) / 180,
  settledTilt: (10 * Math.PI) / 180,
  settledSpeed: 0.05,     // m/s
  settledRate: 0.02,      // rad/s
  settledTicks: SIM_HZ,       // TICKS(1)
  legMaxLoadN: 980000,       // per-leg structural limit (700 kN * 1.4 SF)
  waterDragLinear: 0.8,   // 1/s
  waterDragQuad: 0.6,     // 1/m
  buoyancyFraction: 1.05, // fraction of weight supported when floating
  contactSlopM: 0.005,      // resting penetration deadband (eliminates Baumgarte upward drift)
});

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Broadphase altitude margin above the tallest site support plane + body height [m].
export const CONTACT_BROADPHASE_MARGIN_M = 100;

const IDENTITY_Q = Float64Array.of(1, 0, 0, 0);

// --------------------------------------------------------------------------- surface resolver

/** Local ENU offset [m] of a geodetic point from a site frame (small-angle; member tests only). */
function enuOffset(frame, lat, lon) {
  const dLat = lat - frame.lat;
  const dLon = Math.atan2(Math.sin(lon - frame.lon), Math.cos(lon - frame.lon));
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
    const siteLength = options.deckLengthM ?? (Number.isFinite(site.deckLengthM) ? site.deckLengthM : deckLength);
    const siteWidth = options.deckWidthM ?? (Number.isFinite(site.deckWidthM) ? site.deckWidthM : deckWidth);
    const siteHeight = options.deckHeightM ?? (Number.isFinite(site.contactAltM) ? site.contactAltM : o.deckHeight);
    const local = enuOffset(site.frame, lat, lon);
    // Rotate by heading into deck-local (along = heading axis, across = 90 deg to starboard).
    // heading = 0 is North (local[1]), increasing clockwise toward East (local[0]).
    const sh = Math.sin(site.heading);
    const ch = Math.cos(site.heading);
    const along = local[0] * sh + local[1] * ch;
    const across = local[0] * ch - local[1] * sh;
    if (Math.abs(along) <= siteLength / 2 && Math.abs(across) <= siteWidth / 2) {
      return { kind: 'droneship', siteId: site.id, altitudeM: site.frame.alt + siteHeight, mu: o.muDeck };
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

/** Highest support surface altitude of any site in the registry [m]. */
export function maxSiteSupportAlt(registry) {
  let max = 0;
  for (const site of registry?.sites ?? []) {
    const alt = Number.isFinite(site.supportAltM)
      ? site.supportAltM
      : (Number.isFinite(site.contactAltM) ? site.contactAltM : 0);
    if (alt > max) max = alt;
  }
  return max;
}

function bodyTopZ(body, options = {}) {
  return options.topZ ?? body.contactTopZ ?? (body.comRoot[2] > 0 ? body.comRoot[2] * 2 : 0);
}

/**
 * ZADS-5E: capsule/disc contact primitives derived from the body geometry.
 * Returns the hull vertical capsule (z = 0 -> topZ, radius hullRadius) plus leg foot spheres
 * and optional catch pins when a part capability declares `catchPin`.
 * @returns {Array<object>} root-frame primitives
 */
export function contactCapsuleSegments(body, legDeployFraction, options = {}) {
  const o = { ...CONTACT_DEFAULTS, ...(options ?? {}) };
  const segments = [];
  const topZ = bodyTopZ(body, options);
  segments.push({
    kind: 'hull',
    channel: CONTACT_CHANNELS.HULL,
    a: [0, 0, 0],
    b: [0, 0, topZ],
    radius: o.hullRadius,
  });
  if (!options.crashed && legDeployFraction >= o.legDeployFraction) {
    const params = options.legParams ?? {};
    const legCount = params.legCount ?? 4;
    const attachRadius = params.attachRadius ?? o.hullRadius;
    const legLength = params.legLength ?? 7.5;
    const deployedTilt = params.deployedTilt ?? DEFAULT_LEG_PARAMS.deployedTilt;
    const stance = legFootStance({ attachRadius, legLength, deployedTilt });
    const rFoot = stance.radius;
    const zFoot = -(options.footClearance ?? stance.drop);
    for (let k = 0; k < legCount; k += 1) {
      const phi = (2 * Math.PI * k) / legCount;
      segments.push({
        kind: 'leg',
        channel: CONTACT_CHANNELS.LEG,
        point: [rFoot * Math.cos(phi), rFoot * Math.sin(phi), zFoot],
        radius: 0,
        azimuth: phi,
        legIndex: k,
      });
    }
  }
  const assembly = body?.assembly;
  if (assembly) {
    let pinIndex = 0;
    for (const part of assembly.nodes.values()) {
      const cap = part.capabilities?.catchPin;
      if (!cap) continue;
      const pose = assembly.transformOf(part.id);
      const points = Array.isArray(cap.points) && cap.points.length > 0 ? cap.points : [cap.offset ?? [0, 0, 0]];
      for (const offset of points) {
        if (!Array.isArray(offset) && !ArrayBuffer.isView(offset)) continue;
        segments.push({
          kind: 'catchPin',
          channel: CONTACT_CHANNELS.CATCH_PIN,
          point: [
            pose.position[0] + (offset[0] ?? 0),
            pose.position[1] + (offset[1] ?? 0),
            pose.position[2] + (offset[2] ?? 0),
          ],
          radius: cap.radius ?? 0,
          pinIndex,
        });
        pinIndex += 1;
      }
    }
  }
  return segments;
}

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
    const deployedTilt = params.deployedTilt ?? DEFAULT_LEG_PARAMS.deployedTilt;
    const stance = legFootStance({ attachRadius, legLength, deployedTilt });
    const rFoot = stance.radius;
    const zFoot = -(options.footClearance ?? stance.drop);
    for (let k = 0; k < legCount; k += 1) {
      const phi = (2 * Math.PI * k) / legCount;
      points.push({ kind: 'leg', point: [rFoot * Math.cos(phi), rFoot * Math.sin(phi), zFoot], azimuth: phi });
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
 * Coupled directional effective mass along body-frame unit direction `dirBody` at COM lever arm `a`:
 *   1 / m_eff = 1/m + (a x dir)^T * I^-1 * (a x dir)
 */
function directionalEffectiveMass(body, a, dirBody, fallbackMass) {
  if (!body.inertiaInv || body.inertiaInv.length < 9) return fallbackMass;
  const cx = a[1] * dirBody[2] - a[2] * dirBody[1];
  const cy = a[2] * dirBody[0] - a[0] * dirBody[2];
  const cz = a[0] * dirBody[1] - a[1] * dirBody[0];
  const inv = body.inertiaInv;
  // mat3 is row-major (and inertiaInv is symmetric, so either convention agrees).
  const ix = inv[0] * cx + inv[1] * cy + inv[2] * cz;
  const iy = inv[3] * cx + inv[4] * cy + inv[5] * cz;
  const iz = inv[6] * cx + inv[7] * cy + inv[8] * cz;
  const rotTerm = Math.max(0, cx * ix + cy * iy + cz * iz);
  const invMass = (1 / Math.max(body.mass, 1e-9)) + rotTerm;
  return invMass > 0 ? 1 / invMass : fallbackMass;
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
  const crashed = options.crashed === true;
  // Broken legs cannot hold the vehicle upright: a crashed body contacts on its hull only.
  const deploy = crashed ? 0 : (options.legDeployFraction ?? 0);
  // Overdamped inelastic crash contact: no elastic rebound into the air.
  const zetaEff = crashed ? 1.8 : o.zeta;
  const muEff = crashed ? 1.2 : null;

  const theta = earthRotationAngle(sim.state.tick, sim.state.theta0);
  const rEcef = new Float64Array(3);
  const arm = new Float64Array(3);
  const pointEci = new Float64Array(3);
  const pointVel = new Float64Array(3);
  const omegaCrossA = new Float64Array(3);
  const omegaEarth = new Float64Array(3);
  earthAngularVelocity(omegaEarth);
  const vSurf = new Float64Array(3);
  const fEci = new Float64Array(3);
  const fBody = new Float64Array(3);
  const tEci = new Float64Array(3);
  const tBody = new Float64Array(3);
  const scratch = { lla: new Float64Array(3) };
  const q = body.q;

  const points = contactPointsForBody(body, deploy, options);
  const mShare = body.mass / Math.max(1, o.supportPoints);
  let legsInContact = 0;
  let hullInContact = 0;
  let maxPenetration = 0;
  let maxLegForceN = 0;
  let oceanContact = false;
  let firstSurface = null;

  // ZADS-5E: dynamic high-altitude early-out — no contact model work when the COM is well above
  // every site's support surface plus the body height. No hard-coded altitude.
  const thetaCom = earthRotationAngle(sim.state.tick, sim.state.theta0);
  const rEcefCom = new Float64Array(3);
  eciToEcef(rEcefCom, body.r, thetaCom);
  const geoCom = geodeticUp(thetaCom, rEcefCom, scratch);
  const maxAlt = maxSiteSupportAlt(registry) + bodyTopZ(body, options) + CONTACT_BROADPHASE_MARGIN_M;
  if (geoCom.alt > maxAlt) {
    return { forceBody: new Float64Array(3), torqueBody: new Float64Array(3), contacts: [], tilt: 0, legsInContact: 0, hullInContact: 0, oceanContact: false, maxPenetration: 0, maxLegForceN: 0, surface: null };
  }

  // Pass 1: evaluate every candidate point, keep only penetrating hits.
  const hits = [];
  let solidCount = 0;
  let oceanCount = 0;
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
    const vRel = Float64Array.of(pointVel[0] - vSurf[0], pointVel[1] - vSurf[1], pointVel[2] - vSurf[2]);
    hits.push({ item, a, vRel, geo, surf, penetration });
    if (surf.kind !== 'ocean') solidCount += 1; else oceanCount += 1;
  }
  const nActiveSolid = Math.max(1, solidCount);
  const nActiveOcean = Math.max(1, oceanCount);

  // Pass 2: compute forces; solid friction uses the coupled directional effective mass.
  for (const hit of hits) {
    const { item, a, vRel, geo, surf, penetration } = hit;
    if (surf.kind === 'ocean') {
      oceanContact = true;
      // Buoyancy along Up + drag opposing the relative velocity.
      const speed = Math.hypot(vRel[0], vRel[1], vRel[2]);
      const buoyancy = Math.max(0, o.buoyancyFraction * mShare * G0) * Math.min(1, penetration);
      for (let i = 0; i < 3; i += 1) fEci[i] = buoyancy * geo.up[i];
      if (speed > 1e-9) {
        const dragMag = o.waterDragLinear * speed + o.waterDragQuad * speed * speed;
        tEci[0] = vRel[0] / speed;
        tEci[1] = vRel[1] / speed;
        tEci[2] = vRel[2] / speed;
        quat.rotateInverse(tBody, q, tEci);
        const mEff = directionalEffectiveMass(body, a, tBody, mShare);
        const drag = Math.min(
          dragMag * mShare / Math.max(DT, 1e-6),
          (0.5 * mEff * speed) / (nActiveOcean * DT),
        );
        for (let i = 0; i < 3; i += 1) fEci[i] -= drag * (vRel[i] / speed);
      }
    } else {
      // Solid surface: normal spring-damper + regularised Coulomb friction.
      // An intact hull resting on the pad uses the stiff hullOmegaN (above the inverted-pendulum
      // critical frequency); a crashed hull uses the compliant crush omegaN so a high-energy
      // impact cannot launch the wreck back into the air.
      const normalSpeed = vRel[0] * geo.up[0] + vRel[1] * geo.up[1] + vRel[2] * geo.up[2];
      const omegaEff = item.kind === 'hull' && !crashed ? o.hullOmegaN : o.omegaN;
      const kPt = mShare * omegaEff * omegaEff;
      const cPt = 2 * zetaEff * mShare * omegaEff;
      const springK = crashed ? 0.25 * kPt : kPt;
      const fn = Math.max(0, springK * penetration - cPt * normalSpeed);
      if (item.kind === 'leg' && !body.constraint) maxLegForceN = Math.max(maxLegForceN, fn);
      for (let i = 0; i < 3; i += 1) fEci[i] = fn * geo.up[i];
      const vtX = vRel[0] - normalSpeed * geo.up[0];
      const vtY = vRel[1] - normalSpeed * geo.up[1];
      const vtZ = vRel[2] - normalSpeed * geo.up[2];
      const vt = Math.hypot(vtX, vtY, vtZ);
      if (vt > 1e-9) {
        const invVt = 1 / vt;
        tEci[0] = vtX * invVt;
        tEci[1] = vtY * invVt;
        tEci[2] = vtZ * invVt;
        quat.rotateInverse(tBody, q, tEci);
        const mEff = directionalEffectiveMass(body, a, tBody, mShare);
        // Stability bound: sum over N_active contacts <= 0.5 / DT => decay factor <= 0.5 per tick
        // with zero sign-flip oscillation for any mass or inertia tensor (including low liquid Izz).
        const viscous = (0.5 * mEff / (nActiveSolid * DT)) * vt;
        const friction = Math.min((muEff ?? surf.mu) * fn, viscous);
        fEci[0] -= friction * tEci[0];
        fEci[1] -= friction * tEci[1];
        fEci[2] -= friction * tEci[2];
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

  return { forceBody, torqueBody, contacts, tilt, legsInContact, hullInContact, oceanContact, maxPenetration, maxLegForceN, surface: firstSurface, motion: { normalSpeedMps, lateralSpeedMps, speedMps, rateRadS } };
}

// ------------------------------------------------------------------------------- PGS solver

/** Cross product helper (allocates into `out`). */
function cross3(out, a, b) {
  const x = a[1] * b[2] - a[2] * b[1];
  const y = a[2] * b[0] - a[0] * b[2];
  const z = a[0] * b[1] - a[1] * b[0];
  out[0] = x; out[1] = y; out[2] = z;
  return out;
}

function newLegStrut() {
  return { strokeM: 0, plasticSetM: 0, peakLoadN: 0, absorbedEnergyJ: 0, failed: false };
}

/** Create the mutable per-body contact solver state (leg crush struts, stick anchors, swept CCD history). */
export function createContactSolverState() {
  const bodies = new Map();
  const state = {
    bodies,
    getBody(bodyId, legCount = 4) {
      let b = bodies.get(bodyId);
      if (!b) {
        b = { legStruts: [], stickAnchors: new Map(), prevPointsEcef: new Map() };
        bodies.set(bodyId, b);
      }
      while (b.legStruts.length < legCount) b.legStruts.push(newLegStrut());
      return b;
    },
    exportState() {
      const out = { bodies: {} };
      for (const [id, b] of bodies) {
        out.bodies[id] = {
          legStruts: b.legStruts.map((s) => ({
            strokeM: s.strokeM,
            plasticSetM: s.plasticSetM,
            peakLoadN: s.peakLoadN,
            absorbedEnergyJ: s.absorbedEnergyJ,
            failed: s.failed === true,
          })),
          stickAnchors: [...b.stickAnchors.entries()]
            .sort((a, c) => (a[0] < c[0] ? -1 : a[0] > c[0] ? 1 : 0))
            .map(([key, a]) => ({ key, siteId: a.siteId, localEnu: Array.from(a.localEnu), stuck: a.stuck === true })),
          prevPointsEcef: [...b.prevPointsEcef.entries()]
            .sort((a, c) => (a[0] < c[0] ? -1 : a[0] > c[0] ? 1 : 0))
            .map(([key, p]) => ({ key, ecef: Array.from(p) })),
        };
      }
      return out;
    },
    importState(snap) {
      if (!snap || typeof snap !== 'object' || !snap.bodies || typeof snap.bodies !== 'object') {
        throw new TypeError('createContactSolverState().importState: snapshot must be { bodies }');
      }
      bodies.clear();
      for (const [id, raw] of Object.entries(snap.bodies)) {
        const b = {
          legStruts: (raw?.legStruts ?? []).map((s) => ({
            strokeM: Number.isFinite(s?.strokeM) ? s.strokeM : 0,
            plasticSetM: Number.isFinite(s?.plasticSetM) ? s.plasticSetM : 0,
            peakLoadN: Number.isFinite(s?.peakLoadN) ? s.peakLoadN : 0,
            absorbedEnergyJ: Number.isFinite(s?.absorbedEnergyJ) ? s.absorbedEnergyJ : 0,
            failed: s?.failed === true,
          })),
          stickAnchors: new Map(),
          prevPointsEcef: new Map(),
        };
        for (const a of raw?.stickAnchors ?? []) {
          if (typeof a?.key !== 'string' || !a.localEnu || a.localEnu.length !== 3) continue;
          b.stickAnchors.set(a.key, { siteId: a.siteId ?? null, localEnu: Float64Array.from(a.localEnu), stuck: a.stuck === true });
        }
        for (const p of raw?.prevPointsEcef ?? []) {
          if (typeof p?.key !== 'string' || !p.ecef || p.ecef.length !== 3) continue;
          b.prevPointsEcef.set(p.key, Float64Array.from(p.ecef));
        }
        bodies.set(id, b);
      }
      return state;
    },
  };
  return state;
}

const _supportBuf = createSupportQueryBuffer(MAX_SUPPORT_CONTACTS);
const _pgsScratch = {
  theta: 0,
  rEcefCom: new Float64Array(3),
  pointEci: new Float64Array(3),
  pointEcef: new Float64Array(3),
  armEci: new Float64Array(3),
  comb: new Float64Array(3),
  vPointEci: new Float64Array(3),
  vPointEcef: new Float64Array(3),
  vRelEcef: new Float64Array(3),
  tmp: new Float64Array(3),
  tmp2: new Float64Array(3),
  gravEci: new Float64Array(3),
  gravBody: new Float64Array(3),
  normalBody: new Float64Array(3),
  vRelBody: new Float64Array(3),
  accel: new Float64Array(3),
  relVel: new Float64Array(3),
  dvBody: new Float64Array(3),
  dwBody: new Float64Array(3),
  torqueBody: new Float64Array(3),
  zBody: new Float64Array(3),
  lla: new Float64Array(3),
  anchorEcef: new Float64Array(3),
  anchorEnu: new Float64Array(3),
  anchorDelta: new Float64Array(3),
  anchorDx: new Float64Array(3),
  anchorEnuRel: new Float64Array(3),
  anchorDeckEnu: new Float64Array(3),
  anchorLocal: new Float64Array(3),
};

function invMassAndResponse(body, arm, dir, outCross, outAngular) {
  cross3(outCross, arm, dir);
  const inv = body.inertiaInv;
  const cx = outCross[0], cy = outCross[1], cz = outCross[2];
  const ax = inv[0] * cx + inv[1] * cy + inv[2] * cz;
  const ay = inv[3] * cx + inv[4] * cy + inv[5] * cz;
  const az = inv[6] * cx + inv[7] * cy + inv[8] * cz;
  outAngular[0] = ax; outAngular[1] = ay; outAngular[2] = az;
  const invM = 1 / body.mass + (cx * ax + cy * ay + cz * az);
  return invM > 0 ? invM : 1 / body.mass;
}

function tangentBasis(n, t1, t2) {
  const ax = Math.abs(n[0]);
  const ay = Math.abs(n[1]);
  const az = Math.abs(n[2]);
  if (ax <= ay && ax <= az) { _pgsScratch.tmp[0] = 1; _pgsScratch.tmp[1] = 0; _pgsScratch.tmp[2] = 0; }
  else if (ay <= az) { _pgsScratch.tmp[0] = 0; _pgsScratch.tmp[1] = 1; _pgsScratch.tmp[2] = 0; }
  else { _pgsScratch.tmp[0] = 0; _pgsScratch.tmp[1] = 0; _pgsScratch.tmp[2] = 1; }
  cross3(t1, n, _pgsScratch.tmp);
  const len = Math.hypot(t1[0], t1[1], t1[2]);
  if (len > 1e-12) { t1[0] /= len; t1[1] /= len; t1[2] /= len; }
  cross3(t2, n, t1);
}

/**
 * ZADS-5E: force-capped implicit-elastic projected Gauss-Seidel contact solver.
 * Uses ECEF-native querySupport with swept CCD, 4 substeps / 8 iterations on proximity only,
 * leg crush caps + permanent plastic set, Coulomb friction with static stick anchors.
 */
export function solveContactPgs(sim, body, registry, options = {}) {
  const o = { ...CONTACT_DEFAULTS, ...(options ?? {}) };
  const substeps = options.substeps ?? 4;
  const iterations = options.iterations ?? 8;
  const legCrushForceN = options.legCrushForceN ?? 650000;
  const legMaxStrokeM = options.legMaxStrokeM ?? 1.2;
  const legYieldStrokeM = options.legYieldStrokeM ?? legMaxStrokeM * 0.25;
  const legCount = options.legParams?.legCount ?? 4;
  const baseLegCount = Math.max(4, legCount);

  let solverState = options.solverState ?? sim?.contactSolverState ?? null;
  if (!solverState) {
    solverState = createContactSolverState();
    if (sim) sim.contactSolverState = solverState;
  }
  const bodyState = solverState.getBody(body.id, baseLegCount);
  const legStruts = bodyState.legStruts;

  const theta = earthRotationAngle(sim.state.tick, sim.state.theta0);
  const s = _pgsScratch;
  eciToEcef(s.rEcefCom, body.r, theta);
  const geoCom = geodeticUp(theta, s.rEcefCom, s);
  const topZ = bodyTopZ(body, options);
  const maxAlt = maxSiteSupportAlt(registry) + topZ + CONTACT_BROADPHASE_MARGIN_M;

  const zBodyEci = quat.rotate(s.zBody, body.q, [0, 0, 1]);
  const dotUp = Math.max(-1, Math.min(1, zBodyEci[0] * geoCom.up[0] + zBodyEci[1] * geoCom.up[1] + zBodyEci[2] * geoCom.up[2]));
  const tilt = Math.acos(dotUp);

  const omegaEarth = new Float64Array(3);
  earthAngularVelocity(omegaEarth);
  let motion = null;
  const computeMotion = () => {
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
    const wEarthBody = quat.rotateInverse(new Float64Array(3), body.q, omegaEarth);
    const rateRadS = Math.hypot(body.w[0] - wEarthBody[0], body.w[1] - wEarthBody[1], body.w[2] - wEarthBody[2]);
    return { normalSpeedMps, lateralSpeedMps, speedMps, rateRadS };
  };
  motion = computeMotion();

  const legStrutsCopy = () => legStruts.map((leg) => ({ ...leg }));
  if (geoCom.alt > maxAlt) {
    return {
      forceBody: new Float64Array(3),
      torqueBody: new Float64Array(3),
      dvBody: new Float64Array(3),
      contacts: [],
      legsInContact: 0,
      hullInContact: 0,
      maxLegForceN: 0,
      legStruts: legStrutsCopy(),
      tilt,
      motion,
      surface: null,
      oceanContact: false,
    };
  }

  const dtSub = DT / substeps;
  const erp = options.erp ?? (1 - Math.exp(-2 * o.zeta * o.omegaN * dtSub));
  const yieldPenetration = Math.max(0, legYieldStrokeM);
  const groundState = options.groundState ?? sim.state.groundState ?? null;
  const deploy = options.crashed ? 0 : (options.legDeployFraction ?? 0);
  const segments = contactCapsuleSegments(body, deploy, { ...options, crashed: options.crashed === true, topZ });

  // Build the query point list: hull ring (+ optional nose), leg foot spheres and catch pins.
  const queryPoints = [];
  const hullR = o.hullRadius;
  for (let k = 0; k < 4; k += 1) {
    const phi = (2 * Math.PI * k) / 4;
    queryPoints.push({
      key: `hull:${k}`,
      kind: 'hull',
      channel: CONTACT_CHANNELS.HULL,
      point: [hullR * Math.cos(phi), hullR * Math.sin(phi), 0],
    });
  }
  if (topZ > 0) queryPoints.push({ key: 'hull:nose', kind: 'hull', channel: CONTACT_CHANNELS.HULL, point: [0, 0, topZ] });
  let legIdx = 0;
  let pinIdx = 0;
  for (const seg of segments) {
    if (seg.kind === 'leg') {
      queryPoints.push({
        key: `leg:${seg.legIndex ?? legIdx}`,
        kind: 'leg',
        channel: CONTACT_CHANNELS.LEG,
        point: seg.point,
        legIndex: seg.legIndex ?? legIdx,
      });
      legIdx += 1;
    } else if (seg.kind === 'catchPin') {
      queryPoints.push({
        key: `pin:${seg.pinIndex ?? pinIdx}`,
        kind: 'catchPin',
        channel: CONTACT_CHANNELS.CATCH_PIN,
        point: seg.point,
        pinIndex: seg.pinIndex ?? pinIdx,
      });
      pinIdx += 1;
    }
  }

  const contacts = [];
  const oceanHits = [];
  const oceanForceBody = new Float64Array(3);
  const oceanTorqueBody = new Float64Array(3);
  const mShareOcean = body.mass / Math.max(1, o.supportPoints);
  let oceanContact = false;
  const newPrev = [];
  const activeAnchorKeys = new Set();
  const q = body.q;
  const comRoot = body.comRoot;

  for (const qp of queryPoints) {
    const arm = Float64Array.of(qp.point[0] - comRoot[0], qp.point[1] - comRoot[1], qp.point[2] - comRoot[2]);
    quat.rotate(s.armEci, q, arm);
    s.pointEci[0] = body.r[0] + s.armEci[0];
    s.pointEci[1] = body.r[1] + s.armEci[1];
    s.pointEci[2] = body.r[2] + s.armEci[2];
    eciToEcef(s.pointEcef, s.pointEci, theta);
    let prev = bodyState.prevPointsEcef.get(qp.key) ?? null;
    if (prev) {
      const d = Math.hypot(s.pointEcef[0] - prev[0], s.pointEcef[1] - prev[1], s.pointEcef[2] - prev[2]);
      if (d > 20) prev = null;
    }
    newPrev.push({ key: qp.key, ecef: Float64Array.from(s.pointEcef) });

    querySupport(_supportBuf, registry, groundState, s.pointEcef, qp.channel, prev);
    if (_supportBuf.count === 0) continue;

    // Point velocity: v_com + R(q)(w x arm)
    cross3(s.comb, body.w, arm);
    quat.rotate(s.comb, q, s.comb);
    s.vPointEci[0] = body.v[0] + s.comb[0];
    s.vPointEci[1] = body.v[1] + s.comb[1];
    s.vPointEci[2] = body.v[2] + s.comb[2];
    eciToEcefVelocity(s.vPointEcef, s.vPointEci, s.pointEci, theta);

    for (let hi = 0; hi < _supportBuf.count; hi += 1) {
      const hit = _supportBuf.contacts[hi];
      if (!hit.hit) continue;
      s.vRelEcef[0] = s.vPointEcef[0] - hit.velocityEcef[0];
      s.vRelEcef[1] = s.vPointEcef[1] - hit.velocityEcef[1];
      s.vRelEcef[2] = s.vPointEcef[2] - hit.velocityEcef[2];
      ecefToEciVector(s.tmp, s.vRelEcef, theta);
      quat.rotateInverse(s.vRelBody, q, s.tmp);
      ecefToEciVector(s.tmp, hit.normalEcef, theta);
      quat.rotateInverse(s.normalBody, q, s.tmp);
      const n = Float64Array.from(s.normalBody);
      const nlen = Math.hypot(n[0], n[1], n[2]);
      if (nlen > 0) { n[0] /= nlen; n[1] /= nlen; n[2] /= nlen; }
      if (hit.kind === 'ocean') {
        // ZADS-5H (F6): ocean hits are fluid support, not a solid PGS contact constraint.
        oceanContact = true;
        oceanHits.push({
          kind: qp.kind,
          pointKey: qp.key,
          siteId: hit.siteId ?? null,
          primitive: hit.primitive ?? 'ground',
          penetrationM: hit.penetrationM,
          arm: Float64Array.from(arm),
          normalBody: Float64Array.from(n),
          vRelBody: Float64Array.from(s.vRelBody),
          normalEcef: Float64Array.from(hit.normalEcef),
        });
        continue;
      }
      activeAnchorKeys.add(qp.key);
      const t1 = new Float64Array(3);
      const t2 = new Float64Array(3);
      tangentBasis(n, t1, t2);

      const crossN = new Float64Array(3);
      const angN = new Float64Array(3);
      const crossT1 = new Float64Array(3);
      const angT1 = new Float64Array(3);
      const crossT2 = new Float64Array(3);
      const angT2 = new Float64Array(3);
      const invMn = invMassAndResponse(body, arm, n, crossN, angN);
      const invMt1 = invMassAndResponse(body, arm, t1, crossT1, angT1);
      const invMt2 = invMassAndResponse(body, arm, t2, crossT2, angT2);

      const key = `${qp.key}:${hi}`;
      const c = {
        key,
        pointKey: qp.key,
        kind: qp.kind,
        hitIndex: hi,
        surface: hit.kind,
        siteId: hit.siteId,
        primitive: hit.primitive,
        mu: Number.isFinite(hit.mu) ? hit.mu : o.muGround,
        penetrationM: hit.penetrationM,
        arm,
        n,
        t1,
        t2,
        v0: Float64Array.from(s.vRelBody),
        invMn,
        invMt1,
        invMt2,
        wn: angN,
        wt1: angT1,
        wt2: angT2,
        crossN,
        crossT1,
        crossT2,
        cfmN: invMn * (o.omegaN * dtSub) * (o.omegaN * dtSub) / (2 * o.zeta),
        cfmT: invMt1 * (o.omegaN * dtSub) * (o.omegaN * dtSub) / (2 * o.zeta),
        leg: qp.kind === 'leg' ? legStruts[qp.legIndex ?? 0] ?? null : null,
        legIndex: qp.kind === 'leg' ? (qp.legIndex ?? 0) : -1,
        anchor: null,
        biasT1: 0,
        biasT2: 0,
        normalBias: 0,
        cap: Infinity,
        localN: 0,
        localT1: 0,
        localT2: 0,
        totalN: 0,
        totalT1: 0,
        totalT2: 0,
        pointEcef: Float64Array.from(s.pointEcef),
        normalEcef: Float64Array.from(hit.normalEcef),
        anaplerotic: null,
      };
      if (c.leg && c.legIndex < legStruts.length) {
        // Plastic crush integration: excess over the elastic yield stroke is permanent.
        if (hit.penetrationM > c.leg.strokeM) c.leg.strokeM = hit.penetrationM;
        if (hit.penetrationM > yieldPenetration) {
          const plastic = hit.penetrationM - yieldPenetration;
          if (plastic > c.leg.plasticSetM) c.leg.plasticSetM = plastic;
        }
        const bottomed = c.leg.strokeM >= legMaxStrokeM;
        if (bottomed) c.leg.failed = true;
        c.cap = bottomed ? Infinity : legCrushForceN * dtSub;
      }
      const yielded = c.leg ? c.leg.plasticSetM > 0 : false;
      const slop = options.contactSlopM ?? o.contactSlopM;
      c.normalBias = yielded ? 0 : erp * Math.max(0, hit.penetrationM - slop) / dtSub;
      // Static stick anchor in the site's moving/tilted local frame (ECEF for fallback surfaces).
      const anchorKey = qp.key;
      let anchor = bodyState.stickAnchors.get(anchorKey);
      let anchorEcef = null;
      if (!anchor || anchor.siteId !== hit.siteId) {
        let local;
        if (hit.siteId && registry?.has?.(hit.siteId)) {
          const site = registry.get(hit.siteId);
          s.anchorDx[0] = s.pointEcef[0] - site.frame.ecef[0];
          s.anchorDx[1] = s.pointEcef[1] - site.frame.ecef[1];
          s.anchorDx[2] = s.pointEcef[2] - site.frame.ecef[2];
          mat3.mulVec(s.anchorEnu, site.frame.enuFromEcef, s.anchorDx);
          const entry = groundState?.sites?.[hit.siteId] ?? null;
          const off = entry?.enuOffset ?? null;
          s.anchorEnuRel[0] = s.anchorEnu[0] - (Number.isFinite(off?.[0]) ? off[0] : 0);
          s.anchorEnuRel[1] = s.anchorEnu[1] - (Number.isFinite(off?.[1]) ? off[1] : 0);
          s.anchorEnuRel[2] = s.anchorEnu[2] - (Number.isFinite(off?.[2]) ? off[2] : 0);
          quat.rotateInverse(s.anchorLocal, entry?.qRel ?? IDENTITY_Q, s.anchorEnuRel);
          local = Float64Array.from(s.anchorLocal);
        } else {
          local = Float64Array.from(s.pointEcef);
        }
        anchor = { siteId: hit.siteId, localEnu: local, stuck: true };
        bodyState.stickAnchors.set(anchorKey, anchor);
        anchorEcef = null; // freshly anchored: zero error
      } else if (anchor.stuck) {
        if (anchor.siteId && registry?.has?.(anchor.siteId)) {
          const site = registry.get(anchor.siteId);
          const entry = groundState?.sites?.[anchor.siteId] ?? null;
          const off = entry?.enuOffset ?? null;
          quat.rotate(s.anchorDeckEnu, entry?.qRel ?? IDENTITY_Q, anchor.localEnu);
          s.anchorDeckEnu[0] += Number.isFinite(off?.[0]) ? off[0] : 0;
          s.anchorDeckEnu[1] += Number.isFinite(off?.[1]) ? off[1] : 0;
          s.anchorDeckEnu[2] += Number.isFinite(off?.[2]) ? off[2] : 0;
          mat3.mulVecTranspose(s.anchorEcef, site.frame.enuFromEcef, s.anchorDeckEnu);
          s.anchorEcef[0] += site.frame.ecef[0];
          s.anchorEcef[1] += site.frame.ecef[1];
          s.anchorEcef[2] += site.frame.ecef[2];
        } else {
          s.anchorEcef[0] = anchor.localEnu[0];
          s.anchorEcef[1] = anchor.localEnu[1];
          s.anchorEcef[2] = anchor.localEnu[2];
        }
        anchorEcef = s.anchorEcef;
      }
      c.anchor = anchor;
      if (anchorEcef && anchor.stuck) {
        s.anchorDelta[0] = s.pointEcef[0] - anchorEcef[0];
        s.anchorDelta[1] = s.pointEcef[1] - anchorEcef[1];
        s.anchorDelta[2] = s.pointEcef[2] - anchorEcef[2];
        ecefToEciVector(s.tmp, s.anchorDelta, theta);
        quat.rotateInverse(s.tmp2, q, s.tmp);
        const en = s.tmp2[0] * n[0] + s.tmp2[1] * n[1] + s.tmp2[2] * n[2];
        s.tmp2[0] -= en * n[0];
        s.tmp2[1] -= en * n[1];
        s.tmp2[2] -= en * n[2];
        const gain = Math.min(2, 0.2 / dtSub);
        const bx = -s.tmp2[0] * gain;
        const by = -s.tmp2[1] * gain;
        const bz = -s.tmp2[2] * gain;
        const bmag = Math.hypot(bx, by, bz);
        const scale = bmag > 2 ? 2 / bmag : 1;
        const bxv = bx * scale, byv = by * scale, bzv = bz * scale;
        c.biasT1 = bxv * t1[0] + byv * t1[1] + bzv * t1[2];
        c.biasT2 = bxv * t2[0] + byv * t2[1] + bzv * t2[2];
      }
      contacts.push(c);
    }
  }

  // ZADS-5H (F6): buoyancy + linear/quadratic water drag for ocean hits (mirrors contactWrench).
  const oceanOutContacts = [];
  if (oceanHits.length > 0) {
    const nActiveOcean = Math.max(1, oceanHits.length);
    for (const h of oceanHits) {
      const f = new Float64Array(3);
      const buoyancyN = Math.max(0, o.buoyancyFraction * mShareOcean * G0) * Math.min(1, h.penetrationM);
      for (let i = 0; i < 3; i += 1) f[i] += buoyancyN * h.normalBody[i];
      const speed = Math.hypot(h.vRelBody[0], h.vRelBody[1], h.vRelBody[2]);
      if (speed > 1e-9) {
        const ux = h.vRelBody[0] / speed;
        const uy = h.vRelBody[1] / speed;
        const uz = h.vRelBody[2] / speed;
        const tDir = Float64Array.of(ux, uy, uz);
        const dragMag = o.waterDragLinear * speed + o.waterDragQuad * speed * speed;
        const mEff = directionalEffectiveMass(body, h.arm, tDir, mShareOcean);
        const drag = Math.min(
          (dragMag * mShareOcean) / Math.max(DT, 1e-6),
          (0.5 * mEff * speed) / (nActiveOcean * DT),
        );
        f[0] -= drag * ux;
        f[1] -= drag * uy;
        f[2] -= drag * uz;
      }
      for (let i = 0; i < 3; i += 1) {
        oceanForceBody[i] += f[i];
        oceanTorqueBody[i] += h.arm[(i + 1) % 3] * f[(i + 2) % 3] - h.arm[(i + 2) % 3] * f[(i + 1) % 3];
      }
      oceanOutContacts.push({
        kind: h.kind === 'catchPin' ? 'catchPin' : h.kind,
        surface: 'ocean',
        siteId: h.siteId,
        primitive: h.primitive,
        penetrationM: h.penetrationM,
        mu: o.muOcean,
        pointKey: h.pointKey,
        normalEcef: h.normalEcef,
      });
    }
  }

  // Update swept CCD history and prune anchors for points no longer in contact.
  for (const item of newPrev) bodyState.prevPointsEcef.set(item.key, item.ecef);
  for (const key of [...bodyState.stickAnchors.keys()]) {
    if (!activeAnchorKeys.has(key)) bodyState.stickAnchors.delete(key);
  }

  const forceBody = new Float64Array(3);
  const torqueBody = new Float64Array(3);
  const dvBody = new Float64Array(3);
  let legsInContact = 0;
  let hullInContact = 0;
  let maxLegForceN = 0;
  let firstSurface = null;

  if (contacts.length > 0) {
    gravityAcceleration(s.gravEci, body.r, { j2: sim.config?.j2 !== false });
    quat.rotateInverse(s.gravBody, q, s.gravEci);
    const dvC = s.dvBody;
    const dwC = s.dwBody;
    dvC.fill(0);
    dwC.fill(0);

    const relVelAt = (c, tGrav, out) => {
      out[0] = c.v0[0] + dvC[0] + (dwC[1] * c.arm[2] - dwC[2] * c.arm[1]) + s.gravBody[0] * tGrav;
      out[1] = c.v0[1] + dvC[1] + (dwC[2] * c.arm[0] - dwC[0] * c.arm[2]) + s.gravBody[1] * tGrav;
      out[2] = c.v0[2] + dvC[2] + (dwC[0] * c.arm[1] - dwC[1] * c.arm[0]) + s.gravBody[2] * tGrav;
      return out;
    };
    const applyImpulse = (c, dir, ang, j) => {
      const invM = 1 / body.mass;
      dvC[0] += dir[0] * j * invM;
      dvC[1] += dir[1] * j * invM;
      dvC[2] += dir[2] * j * invM;
      dwC[0] += ang[0] * j;
      dwC[1] += ang[1] * j;
      dwC[2] += ang[2] * j;
    };

    for (let sub = 1; sub <= substeps; sub += 1) {
      const tGrav = sub * dtSub;
      for (const c of contacts) {
        c.localN = 0;
        c.localT1 = 0;
        c.localT2 = 0;
      }
      for (let iter = 0; iter < iterations; iter += 1) {
        for (const c of contacts) {
          // ---- normal constraint (implicit soft CFM + Baumgarte ERP)
          relVelAt(c, tGrav, s.relVel);
          const vn = s.relVel[0] * c.n[0] + s.relVel[1] * c.n[1] + s.relVel[2] * c.n[2];
          let deltaN = (c.normalBias - vn) / (c.invMn + c.cfmN);
          let nextN = c.localN + deltaN;
          if (nextN < 0) nextN = 0;
          if (c.cap < Infinity && nextN > c.cap) nextN = c.cap;
          const dN = nextN - c.localN;
          if (dN !== 0) {
            applyImpulse(c, c.n, c.wn, dN);
            c.localN = nextN;
          }

          // ---- friction (Coulomb cone + stick anchor bias)
          if (c.mu <= 0 || c.localN <= 0) continue;
          relVelAt(c, tGrav, s.relVel);
          const vt1 = s.relVel[0] * c.t1[0] + s.relVel[1] * c.t1[1] + s.relVel[2] * c.t1[2];
          const vt2 = s.relVel[0] * c.t2[0] + s.relVel[1] * c.t2[1] + s.relVel[2] * c.t2[2];
          const targetT1 = c.anchor?.stuck ? c.biasT1 : 0;
          const targetT2 = c.anchor?.stuck ? c.biasT2 : 0;
          const deltaT1 = (targetT1 - vt1) / (c.invMt1 + c.cfmT);
          const deltaT2 = (targetT2 - vt2) / (c.invMt2 + c.cfmT);
          let newT1 = c.localT1 + deltaT1;
          let newT2 = c.localT2 + deltaT2;
          const limit = c.mu * c.localN;
          const mag = Math.hypot(newT1, newT2);
          if (mag > limit) {
            const scale = limit / mag;
            newT1 *= scale;
            newT2 *= scale;
            if (c.anchor) c.anchor.stuck = false;
          }
          const dT1 = newT1 - c.localT1;
          const dT2 = newT2 - c.localT2;
          if (dT1 !== 0) applyImpulse(c, c.t1, c.wt1, dT1);
          if (dT2 !== 0) applyImpulse(c, c.t2, c.wt2, dT2);
          c.localT1 = newT1;
          c.localT2 = newT2;
        }
      }
      for (const c of contacts) {
        c.totalN += c.localN;
        c.totalT1 += c.localT1;
        c.totalT2 += c.localT2;
      }
    }

    for (let i = 0; i < 3; i += 1) {
      forceBody[i] = body.mass * dvC[i] / DT;
      dvBody[i] = dvC[i];
    }
    mat3.mulVec(s.torqueBody, body.inertia, dwC);
    for (let i = 0; i < 3; i += 1) torqueBody[i] = s.torqueBody[i] / DT;

    for (const c of contacts) {
      if (c.kind === 'leg') legsInContact += 1;
      else if (c.kind === 'hull') hullInContact += 1;
      if (c.leg) {
        const fN = c.totalN / DT;
        if (fN > maxLegForceN) maxLegForceN = fN;
        if (fN > c.leg.peakLoadN) c.leg.peakLoadN = fN;
        const vn0 = c.v0[0] * c.n[0] + c.v0[1] * c.n[1] + c.v0[2] * c.n[2];
        c.leg.absorbedEnergyJ += c.totalN * Math.max(0, -vn0);
      }
      if (!firstSurface) firstSurface = { kind: c.surface, siteId: c.siteId, mu: c.mu, primitive: c.primitive };
    }
  }

  // ZADS-5H (F6): ocean fluid wrench is summed outside the solid PGS constraint solve.
  if (oceanHits.length > 0) {
    for (let i = 0; i < 3; i += 1) {
      forceBody[i] += oceanForceBody[i];
      torqueBody[i] += oceanTorqueBody[i];
      dvBody[i] += (oceanForceBody[i] * DT) / body.mass;
    }
    if (!firstSurface) {
      firstSurface = { kind: 'ocean', siteId: oceanOutContacts[0].siteId, mu: o.muOcean, primitive: oceanOutContacts[0].primitive };
    }
  }

  const outContacts = contacts.map((c) => ({
    kind: c.kind === 'catchPin' ? 'catchPin' : c.kind,
    surface: c.surface,
    siteId: c.siteId,
    primitive: c.primitive,
    penetrationM: c.penetrationM,
    mu: c.mu,
    pointKey: c.pointKey,
    normalEcef: Float64Array.from(c.normalEcef),
  }));
  for (const oc of oceanOutContacts) outContacts.push(oc);

  return {
    forceBody,
    torqueBody,
    dvBody,
    contacts: outContacts,
    legsInContact,
    hullInContact,
    maxLegForceN,
    legStruts: legStrutsCopy(),
    tilt,
    motion,
    surface: firstSurface,
    oceanContact,
  };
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
      if (hullContact && !state.touchdownLogged && normalSpeed > o.hullCrashNormalSpeed) reason = 'legs_up_impact';
      // A tip-over is an attitude failure: report it before the speed-based hard_impact so a
      // tipped-over body is classified as tip_over even if the impact speed is high.
      else if (tilt > o.tipOverTilt) reason = 'tip_over';
      else if (normalSpeed > o.crashNormalSpeed || lateralSpeed > o.crashLateralSpeed) reason = 'hard_impact';
      else if (legContact && (summary.maxLegForceN ?? 0) > o.legMaxLoadN) reason = 'leg_overload';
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

    // Settle: sustained quiescence on >= 3 leg points. A crashed body never logs 'landed'.
    if (!state.landedLogged && !state.crashLogged && summary.legsInContact >= 3 && tilt <= o.settledTilt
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
