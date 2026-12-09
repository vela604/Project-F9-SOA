/**
 * S15 auditable cheat / teleport helpers.
 *
 * These are deliberately small, pure-state helpers for tests, scenarios and the later cheat panel.
 * Every call appends one `cheat` event to the session log, so a cheated run is never silent and the
 * command/event trail explains how an impossible state was reached.
 *
 * Frame conventions are the same as core.js: body.r/v are COM state in ECI, body.q maps body axes
 * to ECI (+Z = nose), body.w is the body-axis rate relative to ECI.
 */

import { EARTH } from '../config/constants.js';
import * as quat from '../math/quat.js';
import * as mat3 from '../math/mat3.js';
import { earthAngularVelocity, earthRotationAngle, siteToEci, siteToEciVelocity, siteToEciVector } from '../frames/frames.js';
import { setPadHold } from './core.js';
import { refreshMassProperties } from './state.js';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const fail = (code, message) => {
  const error = new Error(message);
  error.code = code;
  throw error;
};
const finite3 = (v) => (Array.isArray(v) || ArrayBuffer.isView(v)) && v.length === 3 && Array.from(v).every((x) => typeof x === 'number' && Number.isFinite(x));

function logCheat(session, kind, data = {}) {
  session.events.log.record('cheat', {
    tick: session.sim.state.tick,
    severity: 'warning',
    message: `cheat: ${kind}`,
    data: { kind, ...data },
  });
}

function requireSession(session) {
  if (!session || !session.sim || !session.sim.state) fail('bad_session', 'cheat: pass a flight session');
  return session;
}

/**
 * Set propellant load.
 * @param {object} session
 * @param {number|Object<string,number>} target  master fraction [0,1] or { tankId: fraction }
 */
export function cheatSetFuel(session, target) {
  requireSession(session);
  if (!session.feed) fail('no_feed', 'cheatSetFuel: this session has no feed system');
  if (typeof target === 'number') {
    if (!Number.isFinite(target) || target < 0 || target > 1) fail('bad_fraction', `cheatSetFuel: fraction must be in [0, 1], got ${target}`);
    session.feed.loadMaster(target);
  } else if (isObject(target)) {
    for (const [tankId, fraction] of Object.entries(target)) {
      if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) fail('bad_fraction', `cheatSetFuel: "${tankId}" fraction must be in [0, 1], got ${String(fraction)}`);
      session.feed.loadTank(tankId, fraction);
    }
  } else {
    fail('bad_fraction', 'cheatSetFuel: target must be a fraction or { tankId: fraction }');
  }
  for (const body of session.sim.state.bodies.values()) refreshMassProperties(body);
  logCheat(session, 'set-fuel', { target: isObject(target) ? { ...target } : target });
  return session;
}

/**
 * Place a body at `site + enu` with an exact Earth-relative ENU velocity and attitude.
 * @param {object} session
 * @param {object} body
 * @param {object} site  site frame (createSiteFrame)
 * @param {{enu?:number[], velocityEnu?:number[], qRel?:number[], anchor?:'com'|'root', hold?:boolean}} [options]
 */
export function cheatTeleportToSite(session, body, site, options = {}) {
  requireSession(session);
  if (!body || !body.r || !body.q) fail('bad_body', 'cheatTeleportToSite: pass a simulation body');
  if (!site || !site.ecef || !site.enuFromEcef) fail('bad_site', 'cheatTeleportToSite: site must be a site frame');
  if (!isObject(options)) fail('bad_option', 'cheatTeleportToSite: options must be an object');
  const enu = options.enu ?? [0, 0, 0];
  const velocityEnu = options.velocityEnu ?? [0, 0, 0];
  const qRel = quat.normalize(new Float64Array(4), options.qRel ?? [1, 0, 0, 0]);
  if (!finite3(enu)) fail('bad_enu', 'cheatTeleportToSite: enu must be 3 finite numbers');
  if (!finite3(velocityEnu)) fail('bad_velocity', 'cheatTeleportToSite: velocityEnu must be 3 finite numbers');

  const theta = earthRotationAngle(session.sim.state.tick, session.sim.state.theta0);
  const e1 = siteToEciVector(new Float64Array(3), site, Float64Array.of(1, 0, 0), theta);
  const e2 = siteToEciVector(new Float64Array(3), site, Float64Array.of(0, 1, 0), theta);
  const e3 = siteToEciVector(new Float64Array(3), site, Float64Array.of(0, 0, 1), theta);
  const qEnu = quat.fromMat3(new Float64Array(4), mat3.fromColumns(mat3.create(), e1, e2, e3));
  quat.multiply(body.q, qEnu, qRel);
  quat.renormalize(body.q, body.q);

  siteToEci(body.r, site, enu, theta);
  siteToEciVelocity(body.v, site, velocityEnu, enu, theta);

  if (options.hold === true) {
    setPadHold(session.sim, body, { site, enu, qRel, anchor: options.anchor ?? 'com' });
  } else {
    body.constraint = null;
    if (options.anchor === 'root') {
      // S16 carryover: `enu` addresses the structural root origin, so the COM hangs off it by
      // R(q) comRoot even when the body is released instead of pad-held.
      const comOffset = new Float64Array(3);
      quat.rotate(comOffset, body.q, body.comRoot);
      for (let i = 0; i < 3; i += 1) body.r[i] += comOffset[i];
    }
    const omegaEarth = earthAngularVelocity(new Float64Array(3));
    quat.rotateInverse(body.w, body.q, omegaEarth);
  }
  logCheat(session, 'teleport-site', {
    bodyId: body.id,
    site: { lat: site.lat, lon: site.lon, alt: site.alt },
    enu: [...enu],
    velocityEnu: [...velocityEnu],
    hold: options.hold === true,
  });
  return body;
}

/**
 * Place a body in a Keplerian orbit about Earth and align +Z prograde.
 * @param {object} session
 * @param {object} body
 * @param {{altitudeM?:number, eccentricity?:number, inclinationRad?:number, raanRad?:number, argPeRad?:number, trueAnomalyRad?:number}} [options]
 */
export function cheatSetOrbit(session, body, options = {}) {
  requireSession(session);
  if (!body || !body.r || !body.q) fail('bad_body', 'cheatSetOrbit: pass a simulation body');
  if (!isObject(options)) fail('bad_option', 'cheatSetOrbit: options must be an object');
  const altitudeM = options.altitudeM ?? 250000;
  const e = options.eccentricity ?? 0;
  const inc = options.inclinationRad ?? 0;
  const raan = options.raanRad ?? 0;
  const argPe = options.argPeRad ?? 0;
  const nu = options.trueAnomalyRad ?? 0;
  if (!Number.isFinite(altitudeM) || altitudeM <= 0) fail('bad_orbit', 'cheatSetOrbit: altitudeM must be finite and > 0');
  if (!Number.isFinite(e) || e < 0 || e >= 1) fail('bad_orbit', 'cheatSetOrbit: eccentricity must be in [0, 1)');
  if (![inc, raan, argPe, nu].every(Number.isFinite)) fail('bad_orbit', 'cheatSetOrbit: angles must be finite');

  const rPerigee = EARTH.a + altitudeM;
  const semiMajor = rPerigee / (1 - e);
  const p = semiMajor * (1 - e * e);
  const r = p / (1 + e * Math.cos(nu));
  const rPqw = Float64Array.of(r * Math.cos(nu), r * Math.sin(nu), 0);
  const speedScale = Math.sqrt(EARTH.GM / p);
  const vPqw = Float64Array.of(-speedScale * Math.sin(nu), speedScale * (e + Math.cos(nu)), 0);

  const mz = mat3.rotationZ(mat3.create(), raan);
  const mx = mat3.rotationX(mat3.create(), inc);
  const mw = mat3.rotationZ(mat3.create(), argPe);
  const tmp = mat3.multiply(mat3.create(), mx, mw);
  const rot = mat3.multiply(mat3.create(), mz, tmp);

  mat3.mulVec(body.r, rot, rPqw);
  mat3.mulVec(body.v, rot, vPqw);
  body.constraint = null;
  body.w.fill(0);
  quat.fromTwoVectors(body.q, Float64Array.of(0, 0, 1), body.v);
  quat.renormalize(body.q, body.q);
  logCheat(session, 'set-orbit', { bodyId: body.id, altitudeM, eccentricity: e, inclinationRad: inc, raanRad: raan, argPeRad: argPe, trueAnomalyRad: nu });
  return body;
}

/** Set the body attitude directly (normalised); optionally zero the body rates. */
export function cheatSetAttitude(session, body, q, { zeroRates = true } = {}) {
  requireSession(session);
  if (!body || !body.q) fail('bad_body', 'cheatSetAttitude: pass a simulation body');
  if (!isObject(q) && !Array.isArray(q) && !ArrayBuffer.isView(q)) fail('bad_quaternion', 'cheatSetAttitude: q must be [w, x, y, z]');
  quat.normalize(body.q, q);
  quat.renormalize(body.q, body.q);
  if (zeroRates) body.w.fill(0);
  logCheat(session, 'set-attitude', { bodyId: body.id, q: Array.from(body.q), zeroRates });
  return body;
}
