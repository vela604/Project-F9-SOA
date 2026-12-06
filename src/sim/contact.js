// Ground contact (S14a, Plan §4.7, §6, §8): one spring-damper per contact point.
//
// A body carries its own contact model (`body.contact`, set through attachContact). The core calls
// `model.forces(sim, body)` once per unconstrained body per tick and adds the returned force and
// moment (body axes, moment about the COM) to thrust and aerodynamics.
//
// ---- Geometry ------------------------------------------------------------------------------------
// Contact points come from the vehicle tree, never from hard-coded part ids:
//   * leg points: any part whose geometry type is `legSet` (data: legCount, legLength,
//     attachRadius, stowedTilt, deployedTilt). The foot direction blends from stowed (along the
//     body, +Z) to deployed (deployedTilt from the body axis, outward and down) by the deployment
//     fraction; `deploy = 0` means no leg point exists, so the hull is the only ground interface.
//   * hull points: the exit-plane origin of every resolved engine. They are the lowest structure
//     when the legs are up and are treated as a failed landing (CONTACT.hull*).
//
// ---- Force law -----------------------------------------------------------------------------------
// Penetration p of a point below the local surface (site ENU z = 0, a flat patch at the site's
// geodetic height: pad deck, landing zone or droneship deck) gives
//     N = k * p - c * v_z          (only while N > 0)
// with k = landingLoad / legStrokeM for a leg (the leg part's own rated load over its design
// stroke) and CONTACT.hullStiffnessNPerM for the hull, and c = 2 zeta sqrt(k m_eff) with
// m_eff = body mass / leg count (legs) or body mass (hull). Friction is Coulomb, opposite the
// point's ground-relative tangential velocity and capped at mu N.
// The surfaces are flat local patches; Earth curvature over the touchdown footprint (~10 m) is far
// below the spring stroke, and droneship motion (heave/pitch) is not modelled yet.
//
// ---- Detection -----------------------------------------------------------------------------------
// First contact emits `touchdown` with the ground-relative speeds and tilt; the model then emits
// exactly one `landed` (settled upright for CONTACT.settleTimeS) or one `crash` with the reasons
// (hull contact, too fast vertically/horizontally, too tilted, leg overload, tip-over). The run is
// not stopped by a crash: the state stays inspectable (`landingReport(body)`).

import { CONTACT, DT } from '../config/constants.js';
import { DEG } from '../config/units.js';
import * as quat from '../math/quat.js';
import { earthRotationAngle, eciToSite, eciToSiteVector, siteEciVelocity, siteToEciVector } from '../frames/frames.js';
import { emitSimEvent } from './core.js';

export const CONTACT_KINDS = Object.freeze(['leg', 'hull']);

const scratch = {
  upEci: new Float64Array(3),
  bodyZ: new Float64Array(3),
  dr: new Float64Array(3),
  pEci: new Float64Array(3),
  enu: new Float64Array(3),
  omegaEci: new Float64Array(3),
  vPoint: new Float64Array(3),
  relEci: new Float64Array(3),
  velEnu: new Float64Array(3),
  fEnu: new Float64Array(3),
  fEci: new Float64Array(3),
  fBody: new Float64Array(3),
  groundV: new Float64Array(3),
  forceBody: new Float64Array(3),
  momentBody: new Float64Array(3),
  unit: Float64Array.of(0, 0, 1),
};

const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/**
 * Foot pads of every leg set in `assembly`, in ROOT-part coordinates.
 * @param {object} assembly
 * @param {number} [deployFraction=1] 0 = stowed (no points), 1 = fully deployed
 * @returns {{id:string, kind:'leg', partId:string, position:Float64Array}[]}
 */
export function legContactPoints(assembly, deployFraction = 1) {
  if (!(typeof deployFraction === 'number' && Number.isFinite(deployFraction) && deployFraction >= 0 && deployFraction <= 1)) {
    throw new RangeError(`legContactPoints: deployFraction must be in [0, 1], got ${deployFraction}`);
  }
  const points = [];
  for (const part of assembly.nodes.values()) {
    if (part.geometry?.type !== 'legSet') continue;
    if (deployFraction === 0) continue;
    const { legCount, legLength, attachRadius, deployedTilt } = part.params;
    if (!(Number.isInteger(legCount) && legCount > 0 && legLength > 0 && attachRadius >= 0 && Number.isFinite(deployedTilt))) {
      throw new RangeError(`legContactPoints: part "${part.id}" has incomplete leg parameters`);
    }
    const pose = assembly.transformOf(part.id);
    const m = pose.matrix;
    const sinTilt = Math.sin(deployedTilt);
    const cosTilt = Math.cos(deployedTilt);
    for (let i = 0; i < legCount; i += 1) {
      const phi = (2 * Math.PI * i) / legCount;
      const outX = Math.cos(phi);
      const outY = Math.sin(phi);
      // Blend the stowed direction (straight up along the body) into the deployed strut direction.
      let dx = (1 - deployFraction) * 0 + deployFraction * sinTilt * outX;
      let dy = (1 - deployFraction) * 0 + deployFraction * sinTilt * outY;
      let dz = (1 - deployFraction) * 1 + deployFraction * -cosTilt;
      const norm = Math.hypot(dx, dy, dz) || 1;
      dx /= norm; dy /= norm; dz /= norm;
      const lx = attachRadius * outX + legLength * dx;
      const ly = attachRadius * outY + legLength * dy;
      const lz = legLength * dz;
      points.push({
        id: `${part.id}-foot-${i + 1}`,
        kind: 'leg',
        partId: part.id,
        position: Float64Array.of(
          pose.position[0] + m[0] * lx + m[1] * ly + m[2] * lz,
          pose.position[1] + m[3] * lx + m[4] * ly + m[5] * lz,
          pose.position[2] + m[6] * lx + m[7] * ly + m[8] * lz,
        ),
      });
    }
  }
  return points;
}

/** Exit-plane origins of every resolved engine, in ROOT-part coordinates (the hull points). */
export function hullContactPoints(assembly) {
  const points = [];
  for (const part of assembly.nodes.values()) {
    if (!part.capabilities?.resolvedEngine) continue;
    const pose = assembly.transformOf(part.id);
    points.push({ id: `${part.id}-exit`, kind: 'hull', partId: part.id, position: Float64Array.from(pose.position) });
  }
  return points;
}

/** Leg spring rate from the part's own rated landing load and the design stroke. */
export function legStiffness(legPart) {
  const load = legPart.params.landingLoad;
  if (!(load > 0)) throw new RangeError(`legStiffness: part "${legPart.id}" has no landingLoad`);
  return load / CONTACT.legStrokeM;
}

/**
 * A ground-contact model for one body.
 * @param {object} options
 * @param {object} options.site        site frame (frames.createSiteFrame / registry entry .frame)
 * @param {'pad'|'landingZone'|'ocean'|'droneship'} [options.surface='pad'] label used in events
 * @param {number} [options.deploy=1]  legs deployment fraction (0 = legs up)
 */
export function createContactModel({ site, siteId = null, surface = 'pad', deploy = 1 } = {}) {
  if (!site || !site.ecef || !site.enuFromEcef) throw new TypeError('createContactModel: site must be a site frame');
  if (typeof deploy !== 'function' && !(typeof deploy === 'number' && Number.isFinite(deploy) && deploy >= 0 && deploy <= 1)) {
    throw new RangeError('createContactModel: deploy must be a number in [0, 1] or a function returning one');
  }
  // A function keeps the contact geometry in step with a deployment actuator (S14b).
  const deployNow = () => {
    const value = typeof deploy === 'function' ? deploy() : deploy;
    if (!(typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1)) {
      throw new RangeError(`contact model deploy() returned ${String(value)}; expected a number in [0, 1]`);
    }
    return value;
  };
  const state = {
    touching: false,
    contacts: 0,
    legContacts: 0,
    hullContacts: 0,
    normalForceN: 0,
    peakForceN: 0,
    peakLegForceN: 0,
    touchdownTick: null,
    touchdownVerticalSpeedMps: null,
    touchdownHorizontalSpeedMps: null,
    touchdownTiltDeg: null,
    settleTicks: 0,
    landed: false,
    crashed: false,
    reasons: [],
    bounced: false,
  };
  const label = siteId ?? site.id ?? null;
  const model = Object.freeze({
    site,
    siteId: label,
    surface,
    deploy,
    state,
    forces,
    /** Plain copy of the detection/landing state (S15 snapshot). */
    capture() {
      return { ...state, reasons: [...state.reasons] };
    },
    /** Restore `capture()`; only the mutable detection state is replaced. */
    restore(data) {
      if (data === null || typeof data !== 'object' || !Array.isArray(data.reasons)) {
        throw new TypeError('contact.restore: snapshot must be a contact state with reasons[]');
      }
      for (const key of Object.keys(state)) {
        if (key === 'reasons') continue;
        if (typeof data[key] !== 'boolean' && !Number.isFinite(data[key]) && data[key] !== null) {
          throw new RangeError(`contact.restore: bad value for ${key}`);
        }
      }
      Object.assign(state, data, { reasons: [...data.reasons] });
      return data;
    },
  });

  function forces(sim, body) {
    if (!body.assembly) throw new Error(`contact model of body "${body.id}" needs an assembly`);
    const tick = sim.state.tick + 1; // the tick this force acts on
    const theta = earthRotationAngle(sim.state.tick, sim.state.theta0);
    siteToEciVector(scratch.upEci, site, scratch.unit, theta);
    quat.rotate(scratch.bodyZ, body.q, scratch.unit);

    const cosTilt = clamp(dot(scratch.bodyZ, scratch.upEci), -1, 1);
    const tiltRad = Math.acos(cosTilt);

    siteEciVelocity(scratch.groundV, site, theta);
    scratch.relEci[0] = body.v[0] - scratch.groundV[0];
    scratch.relEci[1] = body.v[1] - scratch.groundV[1];
    scratch.relEci[2] = body.v[2] - scratch.groundV[2];
    const verticalSpeed = dot(scratch.relEci, scratch.upEci);
    const horizontalSpeed = Math.hypot(
      scratch.relEci[0] - verticalSpeed * scratch.upEci[0],
      scratch.relEci[1] - verticalSpeed * scratch.upEci[1],
      scratch.relEci[2] - verticalSpeed * scratch.upEci[2],
    );

    const deployment = deployNow();
    const legs = deployment > 0 ? legContactPoints(body.assembly, deployment) : [];
    const hull = hullContactPoints(body.assembly);
    const legMassEach = legs.length > 0 ? body.mass / legs.length : body.mass;
    const omegaEci = quat.rotate(scratch.omegaEci, body.q, body.w);
    const forceBody = scratch.forceBody.fill(0);
    const momentBody = scratch.momentBody.fill(0);

    let normalSum = 0;
    let touching = 0;
    let legContacts = 0;
    let hullContacts = 0;
    let peakForce = 0;
    let peakLegForce = 0;
    let overload = false;

    for (const point of legs.concat(hull)) {
      for (let i = 0; i < 3; i += 1) scratch.dr[i] = point.position[i] - body.comRoot[i];
      const dr = scratch.dr;
      quat.rotate(scratch.pEci, body.q, dr);
      for (let i = 0; i < 3; i += 1) scratch.pEci[i] += body.r[i];
      eciToSite(scratch.enu, site, scratch.pEci, theta);
      const penetration = -scratch.enu[2];
      if (!(penetration > 0)) continue;

      // Point velocity relative to the rotating ground: v + w x dr - v_ground.
      for (let i = 0; i < 3; i += 1) {
        scratch.vPoint[i] = body.v[i] + (omegaEci[(i + 1) % 3] * dr[(i + 2) % 3] - omegaEci[(i + 2) % 3] * dr[(i + 1) % 3]);
      }
      for (let i = 0; i < 3; i += 1) scratch.vPoint[i] -= scratch.groundV[i];
      eciToSiteVector(scratch.velEnu, site, scratch.vPoint, theta);

      let stiffness;
      let damping;
      if (point.kind === 'leg') {
        const part = body.assembly.get(point.partId);
        stiffness = legStiffness(part);
        damping = 2 * CONTACT.dampingRatio * Math.sqrt(stiffness * legMassEach);
      } else {
        stiffness = CONTACT.hullStiffnessNPerM;
        damping = 2 * CONTACT.hullDampingRatio * Math.sqrt(stiffness * body.mass);
      }
      const normal = stiffness * penetration - damping * scratch.velEnu[2];
      if (!(normal > 0)) continue;

      // Regularised Coulomb friction: proportional to slip below CONTACT.frictionSpeedMps, capped
      // at mu*N above it. A body standing still therefore sees no spurious sideways force.
      const tangential = Math.hypot(scratch.velEnu[0], scratch.velEnu[1]);
      const slip = Math.max(tangential, CONTACT.frictionSpeedMps);
      scratch.fEnu[0] = -(CONTACT.frictionCoefficient * normal * scratch.velEnu[0]) / slip;
      scratch.fEnu[1] = -(CONTACT.frictionCoefficient * normal * scratch.velEnu[1]) / slip;
      scratch.fEnu[2] = normal;
      siteToEciVector(scratch.fEci, site, scratch.fEnu, theta);
      quat.rotateInverse(scratch.fBody, body.q, scratch.fEci);
      for (let i = 0; i < 3; i += 1) forceBody[i] += scratch.fBody[i];
      // Moment about the COM: dr x F, both in body axes.
      momentBody[0] += dr[1] * scratch.fBody[2] - dr[2] * scratch.fBody[1];
      momentBody[1] += dr[2] * scratch.fBody[0] - dr[0] * scratch.fBody[2];
      momentBody[2] += dr[0] * scratch.fBody[1] - dr[1] * scratch.fBody[0];

      normalSum += normal;
      touching += 1;
      peakForce = Math.max(peakForce, normal);
      if (point.kind === 'leg') {
        legContacts += 1;
        peakLegForce = Math.max(peakLegForce, normal);
        const part = body.assembly.get(point.partId);
        if (normal > part.params.landingLoad * part.params.safetyFactor) overload = true;
      } else {
        hullContacts += 1;
      }
    }

    state.touching = touching > 0;
    state.contacts = touching;
    state.legContacts = legContacts;
    state.hullContacts = hullContacts;
    state.normalForceN = normalSum;
    state.peakForceN = Math.max(state.peakForceN, peakForce);
    state.peakLegForceN = Math.max(state.peakLegForceN, peakLegForce);

    if (state.touching && state.touchdownTick === null) {
      state.touchdownTick = tick;
      state.touchdownVerticalSpeedMps = verticalSpeed;
      state.touchdownHorizontalSpeedMps = horizontalSpeed;
      state.touchdownTiltDeg = tiltRad / DEG;
      emitSimEvent(sim, 'touchdown', {
        bodyId: body.id,
        surface,
        siteId: label,
        verticalSpeedMps: verticalSpeed,
        horizontalSpeedMps: horizontalSpeed,
        tiltDeg: tiltRad / DEG,
        legs: legContacts,
      }, 'sim', tick);
      if (hullContacts > 0) addReason(sim, body, 'hull_contact', tick);
      if (verticalSpeed < -CONTACT.maxTouchdownVerticalSpeedMps) addReason(sim, body, 'vertical_speed', tick);
      if (horizontalSpeed > CONTACT.maxTouchdownHorizontalSpeedMps) addReason(sim, body, 'horizontal_speed', tick);
      if (tiltRad / DEG > CONTACT.maxTiltDeg) addReason(sim, body, 'tilt', tick);
    } else if (!state.touching && state.touchdownTick !== null) {
      state.bounced = true;
    }
    if (state.touchdownTick !== null && state.touching && tiltRad / DEG > CONTACT.maxTiltDeg) addReason(sim, body, 'tip_over', tick);
    if (overload) addReason(sim, body, 'overload', tick);

    if (state.touchdownTick !== null && state.touching && !state.crashed && !state.landed
      && Math.hypot(...scratch.relEci) < CONTACT.settleSpeedMps && tiltRad / DEG < CONTACT.settleTiltDeg) {
      state.settleTicks += 1;
      if (state.settleTicks >= Math.ceil(CONTACT.settleTimeS / DT)) {
        state.landed = true;
        emitSimEvent(sim, 'landed', {
          bodyId: body.id, surface, siteId: label,
          tiltDeg: tiltRad / DEG, normalForceN: normalSum,
        }, 'sim', tick);
      }
    } else {
      state.settleTicks = 0;
    }

    return { forceBody, momentBody };
  }

  function addReason(sim, body, reason, tick) {
    if (state.reasons.includes(reason)) return;
    state.reasons.push(reason);
    if (state.crashed) return;
    state.crashed = true;
    emitSimEvent(sim, 'crash', { bodyId: body.id, surface, siteId: label, reason, reasons: [...state.reasons] }, 'sim', tick);
  }

  return model;
}

/** Attach a contact model to a body; the core reads `body.contact` when assembling forces. */
export function attachContact(body, options) {
  const model = createContactModel(options);
  body.contact = model;
  return model;
}

/** Plain copy of a body's contact state (or null when the body has no contact model). */
export function landingReport(body) {
  return body.contact ? { ...body.contact.state, reasons: [...body.contact.state.reasons] } : null;
}
