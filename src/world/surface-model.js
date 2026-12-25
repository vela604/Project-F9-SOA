/**
 * ZADS-5E (B4): ECEF-native 3D support-surface query model.
 *
 * Zero-allocation hot path: the caller owns a pre-allocated support query buffer and landing
 * target buffer, and every query writes into them. Coordinates are transformed directly from ECEF
 * into each site's exact local ENU frame using the site frame matrix (no small-angle or flat-earth
 * approximation, so antimeridian and polar sites behave identically).
 *
 * Supported primitives:
 *   - droneship deck OBB (with groundState motion offset/tilt and swept CCD through the top face)
 *   - Mechazilla apron cylinder + twin solid arm boxes + inner catch-rail ledges (CATCH_PIN only)
 *   - Strongback / landing-zone cylinder slab (swept CCD)
 *   - ocean / global ground fallback
 */

import * as quat from '../math/quat.js';
import * as mat3 from '../math/mat3.js';
import { ecefToGeodetic } from '../frames/frames.js';

export const CONTACT_CHANNELS = Object.freeze({ HULL: 1, LEG: 2, CATCH_PIN: 4, ALL: 7 });
export const MAX_SUPPORT_CONTACTS = 16;

const BROADPHASE_RADIUS_M = 250;
const HALF_GAP_OPEN_M = 9.0;
const HALF_GAP_CLOSED_M = 4.6;
const ARM_WIDTH_M = 2.2;
const ARM_THICKNESS_M = 2.0;
const ARM_HALF_ALONG_M = 12;
const RAIL_WIDTH_M = 0.8;
const RAIL_OVERLAP_M = 0.2;
const RAIL_HALF_ALONG_M = 10;
const ZERO3 = Float64Array.of(0, 0, 0);
const ZERO_Q = Float64Array.of(1, 0, 0, 0);
const UP_ENU = Float64Array.of(0, 0, 1);

const _dx = new Float64Array(3);
const _enu = new Float64Array(3);
const _prevEnu = new Float64Array(3);
const _local = new Float64Array(3);
const _prevLocal = new Float64Array(3);
const _normalEnu = new Float64Array(3);
const _normalEcef = new Float64Array(3);
const _velEnu = new Float64Array(3);
const _velEcef = new Float64Array(3);
const _lla = new Float64Array(3);
const _upEcef = new Float64Array(3);
const _targetEnu = new Float64Array(3);
const _tmp = new Float64Array(3);

/** Pre-allocate a support query result buffer. */
export function createSupportQueryBuffer(capacity = MAX_SUPPORT_CONTACTS) {
  const n = Math.max(1, Math.floor(Number.isFinite(capacity) ? capacity : MAX_SUPPORT_CONTACTS));
  return {
    count: 0,
    contacts: Array.from({ length: n }, () => ({
      hit: false,
      kind: 'ground',
      siteId: null,
      primitive: 'ground',
      penetrationM: 0,
      normalEcef: new Float64Array(3),
      velocityEcef: new Float64Array(3),
      mu: 0.7,
    })),
  };
}

/** Pre-allocate a landing-target result buffer. */
export function createLandingTargetBuffer() {
  return {
    valid: false,
    siteId: null,
    kind: null,
    targetEcef: new Float64Array(3),
    targetVelEcef: new Float64Array(3),
    upEcef: new Float64Array(3),
    headingRad: 0,
    supportAltM: 0,
    catchAltM: null,
    halfExtents: new Float64Array(3),
  };
}

function defaultSiteState(site) {
  return {
    enuOffset: [0, 0, 0],
    velocityEnu: [0, 0, 0],
    omegaEnu: [0, 0, 0],
    qRel: [1, 0, 0, 0],
    catchArmHeightM: site?.catchAltM ?? 82,
    armsClosed: false,
  };
}

/** Create the mutable ground-state map for a sites registry. */
export function createGroundState(sitesRegistry) {
  const sites = {};
  for (const site of sitesRegistry?.sites ?? []) {
    sites[site.id] = defaultSiteState(site);
  }
  return { sites };
}

function copyVec3(out, src) {
  out[0] = src[0]; out[1] = src[1]; out[2] = src[2];
  return out;
}

function finiteVec(v, n) {
  return (Array.isArray(v) || ArrayBuffer.isView(v))
    && v.length === n
    && Array.from(v).every((x) => typeof x === 'number' && Number.isFinite(x));
}

/** Patch one site's ground motion/tilt/catch-arm state. */
export function setSiteMotion(groundState, siteId, patch = {}) {
  if (!groundState || typeof groundState !== 'object') throw new TypeError('setSiteMotion: groundState must be an object');
  if (typeof siteId !== 'string' || siteId.length === 0) throw new TypeError('setSiteMotion: siteId must be a non-empty string');
  if (groundState.sites === undefined) groundState.sites = {};
  let entry = groundState.sites[siteId];
  if (!entry) {
    entry = defaultSiteState({ catchAltM: 82 });
    groundState.sites[siteId] = entry;
  }
  if (patch.enuOffset !== undefined) {
    if (!finiteVec(patch.enuOffset, 3)) throw new RangeError('setSiteMotion: enuOffset must be 3 finite numbers');
    entry.enuOffset = Array.from(patch.enuOffset);
  }
  if (patch.velocityEnu !== undefined) {
    if (!finiteVec(patch.velocityEnu, 3)) throw new RangeError('setSiteMotion: velocityEnu must be 3 finite numbers');
    entry.velocityEnu = Array.from(patch.velocityEnu);
  }
  if (patch.omegaEnu !== undefined) {
    if (!finiteVec(patch.omegaEnu, 3)) throw new RangeError('setSiteMotion: omegaEnu must be 3 finite numbers');
    entry.omegaEnu = Array.from(patch.omegaEnu);
  }
  if (patch.qRel !== undefined) {
    if (!finiteVec(patch.qRel, 4)) throw new RangeError('setSiteMotion: qRel must be 4 finite numbers');
    const q = quat.normalize(new Float64Array(4), patch.qRel);
    entry.qRel = Array.from(q);
  }
  if (patch.catchArmHeightM !== undefined) {
    if (!Number.isFinite(patch.catchArmHeightM)) throw new RangeError('setSiteMotion: catchArmHeightM must be finite');
    entry.catchArmHeightM = patch.catchArmHeightM;
  }
  if (patch.armsClosed !== undefined) entry.armsClosed = patch.armsClosed === true;
  return groundState;
}

/** Plain JSON-safe copy of the ground state. */
export function exportGroundState(groundState) {
  const sites = {};
  for (const [id, s] of Object.entries(groundState?.sites ?? {})) {
    sites[id] = {
      enuOffset: Array.from(s.enuOffset),
      velocityEnu: Array.from(s.velocityEnu),
      omegaEnu: Array.from(s.omegaEnu),
      qRel: Array.from(s.qRel),
      catchArmHeightM: s.catchArmHeightM,
      armsClosed: s.armsClosed === true,
    };
  }
  return { sites };
}

/** Restore/merge a ground-state snapshot produced by exportGroundState(). */
export function importGroundState(groundState, snap) {
  if (!groundState || typeof groundState !== 'object') throw new TypeError('importGroundState: groundState must be an object');
  if (!snap || typeof snap !== 'object' || !snap.sites || typeof snap.sites !== 'object') {
    throw new TypeError('importGroundState: snapshot must be { sites }');
  }
  if (groundState.sites === undefined) groundState.sites = {};
  for (const [id, raw] of Object.entries(snap.sites)) {
    const entry = groundState.sites[id] ?? defaultSiteState({ catchAltM: raw?.catchArmHeightM ?? 82 });
    if (raw?.enuOffset !== undefined) entry.enuOffset = finiteVec(raw.enuOffset, 3) ? Array.from(raw.enuOffset) : entry.enuOffset;
    if (raw?.velocityEnu !== undefined) entry.velocityEnu = finiteVec(raw.velocityEnu, 3) ? Array.from(raw.velocityEnu) : entry.velocityEnu;
    if (raw?.omegaEnu !== undefined) entry.omegaEnu = finiteVec(raw.omegaEnu, 3) ? Array.from(raw.omegaEnu) : entry.omegaEnu;
    if (raw?.qRel !== undefined && finiteVec(raw.qRel, 4)) {
      entry.qRel = Array.from(quat.normalize(new Float64Array(4), raw.qRel));
    }
    if (Number.isFinite(raw?.catchArmHeightM)) entry.catchArmHeightM = raw.catchArmHeightM;
    entry.armsClosed = raw?.armsClosed === true;
    groundState.sites[id] = entry;
  }
  return groundState;
}

function siteEntry(groundState, site) {
  const entry = groundState?.sites?.[site.id];
  return entry ?? defaultSiteState(site);
}

/** Exact ECEF -> site ENU (point relative to site origin). */
function ecefToSiteEnu(out, site, pEcef) {
  _dx[0] = pEcef[0] - site.frame.ecef[0];
  _dx[1] = pEcef[1] - site.frame.ecef[1];
  _dx[2] = pEcef[2] - site.frame.ecef[2];
  return mat3.mulVec(out, site.frame.enuFromEcef, _dx);
}

/** ENU vector -> ECEF vector (transpose of the orthonormal enuFromEcef matrix). */
function enuVectorToEcef(out, site, vEnu) {
  return mat3.mulVecTranspose(out, site.frame.enuFromEcef, vEnu);
}

function siteMotionFrame(site, entry, enuPoint, outNormalEcef, outVelocityEcef) {
  const qRel = entry.qRel ?? ZERO_Q;
  // Deck/site normal in ENU = R(qRel) [0,0,1], then rotated to ECEF.
  quat.rotate(_normalEnu, qRel, UP_ENU);
  enuVectorToEcef(_normalEcef, site, _normalEnu);
  copyVec3(outNormalEcef, _normalEcef);

  // Surface velocity at the queried point: v_cm + omega x p_local (local relative to site origin).
  const r0 = enuPoint[0] - entry.enuOffset[0];
  const r1 = enuPoint[1] - entry.enuOffset[1];
  const r2 = enuPoint[2] - entry.enuOffset[2];
  const w = entry.omegaEnu;
  const v = entry.velocityEnu;
  _velEnu[0] = v[0] + (w[1] * r2 - w[2] * r1);
  _velEnu[1] = v[1] + (w[2] * r0 - w[0] * r2);
  _velEnu[2] = v[2] + (w[0] * r1 - w[1] * r0);
  enuVectorToEcef(_velEcef, site, _velEnu);
  copyVec3(outVelocityEcef, _velEcef);
}

function toLocal(entry, enu, outLocal) {
  _tmp[0] = enu[0] - entry.enuOffset[0];
  _tmp[1] = enu[1] - entry.enuOffset[1];
  _tmp[2] = enu[2] - entry.enuOffset[2];
  return quat.rotateInverse(outLocal, entry.qRel ?? ZERO_Q, _tmp);
}

function pushContact(out, fields) {
  if (out.count >= out.contacts.length) return false;
  const c = out.contacts[out.count];
  c.hit = true;
  c.kind = fields.kind;
  c.siteId = fields.siteId;
  c.primitive = fields.primitive;
  c.penetrationM = fields.penetrationM;
  c.normalEcef[0] = fields.normalEcef[0];
  c.normalEcef[1] = fields.normalEcef[1];
  c.normalEcef[2] = fields.normalEcef[2];
  c.velocityEcef[0] = fields.velocityEcef[0];
  c.velocityEcef[1] = fields.velocityEcef[1];
  c.velocityEcef[2] = fields.velocityEcef[2];
  c.mu = fields.mu;
  out.count += 1;
  return true;
}

function rotatedHorizontal(site, local, out) {
  const sh = Math.sin(site.heading);
  const ch = Math.cos(site.heading);
  out.along = local[0] * sh + local[1] * ch;
  out.across = local[0] * ch - local[1] * sh;
  return out;
}

function pushFallback(out, pointEcef, prevPointEcef, registry) {
  ecefToGeodetic(_lla, pointEcef);
  const alt = _lla[2];
  let swept = false;
  if (prevPointEcef) {
    ecefToGeodetic(_tmp, prevPointEcef);
    swept = _tmp[2] >= 0 && alt < 0;
  }
  if (!(alt <= 0 || swept)) return;
  const lat = _lla[0];
  const lon = _lla[1];
  const cl = Math.cos(lat);
  _upEcef[0] = cl * Math.cos(lon);
  _upEcef[1] = cl * Math.sin(lon);
  _upEcef[2] = Math.sin(lat);
  const area = registry?.oceanAreaAt ? registry.oceanAreaAt(lat, lon) : null;
  pushContact(out, {
    kind: area ? 'ocean' : 'ground',
    siteId: area ? area.id : null,
    primitive: 'ground',
    penetrationM: Math.max(0, -alt),
    normalEcef: _upEcef,
    velocityEcef: ZERO3,
    mu: area ? 0 : 0.7,
  });
}

/**
 * Query all support surfaces under/around a point in ECEF.
 * @param {object} out  createSupportQueryBuffer() result
 * @param {object} sitesRegistry
 * @param {object|null} groundState
 * @param {ArrayLike<number>} pointEcef
 * @param {number} [channelMask]
 * @param {ArrayLike<number>|null} [prevPointEcef]  previous point for swept CCD
 * @returns {object} out
 */
export function querySupport(out, sitesRegistry, groundState, pointEcef, channelMask = CONTACT_CHANNELS.ALL, prevPointEcef = null) {
  out.count = 0;
  if (!pointEcef || !Number.isFinite(pointEcef[0] + pointEcef[1] + pointEcef[2])) return out;
  const hullOrLeg = (channelMask & (CONTACT_CHANNELS.HULL | CONTACT_CHANNELS.LEG)) !== 0;
  const catchPin = (channelMask & CONTACT_CHANNELS.CATCH_PIN) !== 0;
  let anySiteHit = false;

  for (const site of sitesRegistry?.sites ?? []) {
    const entry = siteEntry(groundState, site);
    ecefToSiteEnu(_enu, site, pointEcef);
    if (Math.hypot(_enu[0] - entry.enuOffset[0], _enu[1] - entry.enuOffset[1]) > BROADPHASE_RADIUS_M) continue;
    if (prevPointEcef) ecefToSiteEnu(_prevEnu, site, prevPointEcef);
    const local = toLocal(entry, _enu, _local);
    const prevLocal = prevPointEcef ? toLocal(entry, _prevEnu, _prevLocal) : null;

    if (site.type === 'droneship') {
      if (!hullOrLeg) continue;
      const axes = rotatedHorizontal(site, local, { along: 0, across: 0 });
      const halfL = (Number.isFinite(site.deckLengthM) ? site.deckLengthM : 91) / 2;
      const halfW = (Number.isFinite(site.deckWidthM) ? site.deckWidthM : 52) / 2;
      const zTop = site.supportAltM;
      const z = local[2];
      const inside = Math.abs(axes.along) <= halfL && Math.abs(axes.across) <= halfW;
      let hit = false;
      let penetration = 0;
      if (inside && z < zTop) {
        hit = true;
        penetration = zTop - z;
      } else if (prevLocal && prevLocal[2] >= zTop - 1e-6 && z < zTop) {
        const prevAxes = rotatedHorizontal(site, prevLocal, { along: 0, across: 0 });
        if (inside || (Math.abs(prevAxes.along) <= halfL && Math.abs(prevAxes.across) <= halfW)) {
          hit = true;
          penetration = zTop - z;
        } else {
          const dz = prevLocal[2] - z;
          const t = dz > 0 ? (prevLocal[2] - zTop) / dz : 0;
          const aA = prevAxes.along + (axes.along - prevAxes.along) * t;
          const aC = prevAxes.across + (axes.across - prevAxes.across) * t;
          if (Math.abs(aA) <= halfL && Math.abs(aC) <= halfW) {
            hit = true;
            penetration = zTop - z;
          }
        }
      }
      if (hit) {
        siteMotionFrame(site, entry, _enu, _normalEcef, _velEcef);
        anySiteHit = true;
        pushContact(out, {
          kind: 'droneship',
          siteId: site.id,
          primitive: 'deck-obb',
          penetrationM: penetration,
          normalEcef: _normalEcef,
          velocityEcef: _velEcef,
          mu: 0.7,
        });
      }
      continue;
    }

    if (site.type === 'launchPad' && site.padStyle === 'mechazilla') {
      const sh = Math.sin(site.heading);
      const ch = Math.cos(site.heading);
      const along = local[0] * sh + local[1] * ch;
      const across = local[0] * ch - local[1] * sh;
      const radius = Math.hypot(local[0], local[1]);
      const z = local[2];
      const prevAlong = prevLocal ? prevLocal[0] * sh + prevLocal[1] * ch : 0;
      const prevAcross = prevLocal ? prevLocal[0] * ch - prevLocal[1] * sh : 0;
      const prevRadius = prevLocal ? Math.hypot(prevLocal[0], prevLocal[1]) : 0;
      const prevZ = prevLocal ? prevLocal[2] : 0;

      // Apron / OLM ground cylinder.
      if (hullOrLeg) {
        let hit = false;
        let penetration = 0;
        if (radius <= 60 && z <= site.supportAltM) {
          hit = true;
          penetration = site.supportAltM - z;
        } else if (prevLocal && prevRadius <= 60 && prevZ >= site.supportAltM - 1e-6 && z < site.supportAltM) {
          hit = true;
          penetration = site.supportAltM - z;
        }
        if (hit) {
          siteMotionFrame(site, entry, _enu, _normalEcef, _velEcef);
          anySiteHit = true;
          pushContact(out, {
            kind: 'launchPad',
            siteId: site.id,
            primitive: 'pad-cylinder',
            penetrationM: penetration,
            normalEcef: _normalEcef,
            velocityEcef: _velEcef,
            mu: 0.8,
          });
        }
      }

      const zArm = Number.isFinite(entry.catchArmHeightM) ? entry.catchArmHeightM : (site.catchAltM ?? 82);
      const halfGap = entry.armsClosed ? HALF_GAP_CLOSED_M : HALF_GAP_OPEN_M;

      // Solid chopstick arm boxes (HULL | LEG), with swept top CCD.
      if (hullOrLeg) {
        const absAcross = Math.abs(across);
        const absAlong = Math.abs(along);
        const inBox = absAcross >= halfGap && absAcross <= halfGap + ARM_WIDTH_M
          && absAlong <= ARM_HALF_ALONG_M
          && z >= zArm - ARM_THICKNESS_M && z <= zArm;
        let hit = inBox;
        let penetration = 0;
        if (inBox) {
          const dTop = zArm - z;
          const dBottom = z - (zArm - ARM_THICKNESS_M);
          const dInner = absAcross - halfGap;
          const dOuter = (halfGap + ARM_WIDTH_M) - absAcross;
          const dEnd = ARM_HALF_ALONG_M - absAlong;
          const depth = Math.min(dTop, dBottom, dInner, dOuter, dEnd);
          penetration = Math.max(depth, 1e-6);
        } else if (prevLocal && prevZ >= zArm - 1e-6 && z < zArm) {
          const dz = prevZ - z;
          const t = dz > 0 ? (prevZ - zArm) / dz : 0;
          const aA = prevAcross + (across - prevAcross) * t;
          const aL = prevAlong + (along - prevAlong) * t;
          if (Math.abs(aA) >= halfGap && Math.abs(aA) <= halfGap + ARM_WIDTH_M
            && Math.abs(aL) <= ARM_HALF_ALONG_M) {
            hit = true;
            penetration = zArm - z;
          }
        }
        if (hit) {
          siteMotionFrame(site, entry, _enu, _normalEcef, _velEcef);
          anySiteHit = true;
          pushContact(out, {
            kind: 'launchPad',
            siteId: site.id,
            primitive: 'arm-box',
            penetrationM: penetration,
            normalEcef: _normalEcef,
            velocityEcef: _velEcef,
            mu: 0.8,
          });
        }
      }

      // Inner catch-rail ledges (CATCH_PIN only).
      if (catchPin) {
        const absAcross = Math.abs(across);
        const absAlong = Math.abs(along);
        const inRail = absAcross >= halfGap - RAIL_WIDTH_M && absAcross <= halfGap + RAIL_OVERLAP_M
          && absAlong <= RAIL_HALF_ALONG_M
          && z >= zArm - ARM_THICKNESS_M && z <= zArm;
        if (inRail) {
          siteMotionFrame(site, entry, _enu, _normalEcef, _velEcef);
          anySiteHit = true;
          pushContact(out, {
            kind: 'launchPad',
            siteId: site.id,
            primitive: 'catch-rail',
            penetrationM: Math.max(zArm - z, 1e-6),
            normalEcef: _normalEcef,
            velocityEcef: _velEcef,
            mu: 0.8,
          });
        }
      }
      continue;
    }

    if (site.type === 'launchPad' || site.type === 'landingZone') {
      if (!hullOrLeg) continue;
      const radius = Math.hypot(local[0], local[1]);
      const z = local[2];
      const zTop = site.supportAltM;
      const prevRadius = prevLocal ? Math.hypot(prevLocal[0], prevLocal[1]) : 0;
      const prevZ = prevLocal ? prevLocal[2] : 0;
      let hit = false;
      let penetration = 0;
      if (radius <= 60 && z < zTop) {
        hit = true;
        penetration = zTop - z;
      } else if (prevLocal && prevRadius <= 60 && prevZ >= zTop - 1e-6 && z < zTop) {
        hit = true;
        penetration = zTop - z;
      }
      if (hit) {
        siteMotionFrame(site, entry, _enu, _normalEcef, _velEcef);
        anySiteHit = true;
        pushContact(out, {
          kind: site.type,
          siteId: site.id,
          primitive: 'pad-cylinder',
          penetrationM: penetration,
          normalEcef: _normalEcef,
          velocityEcef: _velEcef,
          mu: 0.8,
        });
      }
      continue;
    }
  }

  if (!anySiteHit) pushFallback(out, pointEcef, prevPointEcef, sitesRegistry);
  return out;
}

/** Populate the landing-target buffer for one site. */
export function getLandingTarget(out, sitesRegistry, groundState, siteId) {
  out.valid = false;
  out.siteId = null;
  out.kind = null;
  out.targetEcef.fill(0);
  out.targetVelEcef.fill(0);
  out.upEcef.fill(0);
  out.headingRad = 0;
  out.supportAltM = 0;
  out.catchAltM = null;
  out.halfExtents.fill(0);
  if (!sitesRegistry || !siteId || typeof sitesRegistry.get !== 'function' || !sitesRegistry.has?.(siteId)) return out;
  const site = sitesRegistry.get(siteId);
  const entry = siteEntry(groundState, site);
  const targetZ = site.catchAltM !== null && site.catchAltM !== undefined
    ? entry.catchArmHeightM
    : site.supportAltM;
  _targetEnu[0] = entry.enuOffset[0];
  _targetEnu[1] = entry.enuOffset[1];
  _targetEnu[2] = entry.enuOffset[2] + targetZ;
  enuVectorToEcef(_tmp, site, _targetEnu);
  out.targetEcef[0] = site.frame.ecef[0] + _tmp[0];
  out.targetEcef[1] = site.frame.ecef[1] + _tmp[1];
  out.targetEcef[2] = site.frame.ecef[2] + _tmp[2];

  quat.rotate(_normalEnu, entry.qRel ?? ZERO_Q, UP_ENU);
  enuVectorToEcef(out.upEcef, site, _normalEnu);

  const w = entry.omegaEnu;
  const v = entry.velocityEnu;
  const rx = _targetEnu[0] - entry.enuOffset[0];
  const ry = _targetEnu[1] - entry.enuOffset[1];
  const rz = _targetEnu[2] - entry.enuOffset[2];
  _velEnu[0] = v[0] + (w[1] * rz - w[2] * ry);
  _velEnu[1] = v[1] + (w[2] * rx - w[0] * rz);
  _velEnu[2] = v[2] + (w[0] * ry - w[1] * rx);
  enuVectorToEcef(out.targetVelEcef, site, _velEnu);

  out.valid = true;
  out.siteId = site.id;
  out.kind = site.type;
  out.headingRad = site.heading;
  out.supportAltM = site.supportAltM;
  out.catchAltM = site.catchAltM;
  if (site.type === 'droneship') {
    out.halfExtents[0] = (Number.isFinite(site.deckLengthM) ? site.deckLengthM : 91) / 2;
    out.halfExtents[1] = (Number.isFinite(site.deckWidthM) ? site.deckWidthM : 52) / 2;
    out.halfExtents[2] = 0;
  } else {
    out.halfExtents[0] = 60;
    out.halfExtents[1] = 60;
    out.halfExtents[2] = 0;
  }
  return out;
}
