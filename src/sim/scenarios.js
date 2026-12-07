// Scenario starts (S15, Plan §4.9): pad, mid-ascent, apogee, entry interface, orbit and landing
// approach.
//
// A scenario is a coarse, deterministic starting state, not a flown trajectory: it places a body
// at a site-relative altitude and speed, with an attitude pitch measured from vertical toward the
// site's east, an optional propellant load fraction and optional deployed legs. The presets are
// documentation-grade estimates for reaching a regime quickly (debugging, camera and UI work);
// they are not guidance products and carry no accuracy claim. Use the ascent/staged runs when the
// history matters.
//
// Everything is expressed through the site ENU frame, so a scenario works at any site in
// data/sites.json without new coordinates.

import { EARTH } from '../config/constants.js';
import { DEG } from '../config/units.js';
import { earthRotationAngle, siteToEci, siteToEciVector, siteToEciVelocity } from '../frames/frames.js';
import * as quat from '../math/quat.js';
import { clearConstraint, setPadHold } from './core.js';
import { getBody, refreshMassProperties, validateBody } from './state.js';

/**
 * Preset table. `climbMps` is the vertical (up) ground-relative speed, `horizontalMps` the speed
 * toward the site's east; `pitchDeg` is the nose angle from local up toward east.
 * `orbit` derives its speed from the circular velocity at the preset altitude.
 */
export const SCENARIOS = Object.freeze({
  pad: Object.freeze({
    id: 'pad', title: 'Pad', description: 'Held on the pad at the launch site, tanks full',
    altitudeM: 0, horizontalMps: 0, climbMps: 0, pitchDeg: 0, fuelFraction: 1, hold: true, legs: 0,
  }),
  'mid-ascent': Object.freeze({
    id: 'mid-ascent', title: 'Mid-ascent', description: '8 km, 250 m/s, pitched over 45 deg, 75% propellant',
    altitudeM: 8000, horizontalMps: 180, climbMps: 173, pitchDeg: 45, fuelFraction: 0.75, hold: false, legs: 0,
  }),
  apogee: Object.freeze({
    id: 'apogee', title: 'Apogee', description: '110 km, 1500 m/s horizontal, no vertical speed',
    altitudeM: 110000, horizontalMps: 1500, climbMps: 0, pitchDeg: 90, fuelFraction: 0.45, hold: false, legs: 0,
  }),
  'entry-interface': Object.freeze({
    id: 'entry-interface', title: 'Entry interface', description: '100 km, 2000 m/s downrange, 1500 m/s down',
    altitudeM: 100000, horizontalMps: 2000, climbMps: -1500, pitchDeg: 135, fuelFraction: 0.3, hold: false, legs: 0,
  }),
  orbit: Object.freeze({
    id: 'orbit', title: 'Orbit', description: '200 km circular speed about a spherical Earth, 20% propellant',
    altitudeM: 200000, horizontalMps: null, climbMps: 0, pitchDeg: 90, fuelFraction: 0.2, hold: false, legs: 0,
  }),
  'landing-approach': Object.freeze({
    id: 'landing-approach', title: 'Landing approach', description: '2 km above the landing zone, 90 m/s descent, legs down',
    altitudeM: 2000, horizontalMps: 0, climbMps: -90, pitchDeg: 0, fuelFraction: 0.08, hold: false, legs: 1,
  }),
});

export const SCENARIO_IDS = Object.freeze(Object.keys(SCENARIOS));

/** Plain list for menus: id, title and description only. */
export function listScenarios() {
  return SCENARIO_IDS.map((id) => Object.freeze({ id, title: SCENARIOS[id].title, description: SCENARIOS[id].description }));
}

function requireScenario(id) {
  if (typeof id !== 'string' || !Object.hasOwn(SCENARIOS, id)) {
    throw new RangeError(`scenario "${String(id)}" is unknown; known: ${SCENARIO_IDS.join(', ')}`);
  }
  return SCENARIOS[id];
}

function siteFrom(options) {
  if (options.site) return options.site;
  const registry = options.sites;
  if (!registry || typeof registry.get !== 'function') {
    throw new TypeError('applyScenario: give site or sites (a sites registry)');
  }
  const entry = registry.get(options.siteId);
  if (!entry) throw new RangeError(`applyScenario: no site "${String(options.siteId)}"`);
  return entry.frame ?? entry;
}

const scratch = {
  r: new Float64Array(3),
  v: new Float64Array(3),
  enu: new Float64Array(3),
  east: Float64Array.of(1, 0, 0),
  north: Float64Array.of(0, 1, 0),
  up: Float64Array.of(0, 0, 1),
  c1: new Float64Array(3),
  c2: new Float64Array(3),
  c3: new Float64Array(3),
  m: new Float64Array(9),
  vEnu: new Float64Array(3),
  qEnu: new Float64Array(4),
  qPitch: new Float64Array(4),
};

/**
 * Apply a scenario to an existing simulation.
 * @param {object} sim
 * @param {string} scenarioId  one of SCENARIO_IDS
 * @param {object} [options]
 * @param {string} [options.bodyId]      default: the first body
 * @param {object} [options.site]        site frame
 * @param {object} [options.sites]       sites registry (used with siteId)
 * @param {string} [options.siteId]
 * @param {object} [options.feed]        S08b feed; loads every tank to the scenario fuel fraction
 * @param {number} [options.fuelFraction] override the preset
 * @param {number} [options.legs]        0..1 override the preset leg deployment (needs body.controls)
 * @param {number} [options.padHeightM]  deck the vehicle stands on for a held scenario [m]
 * @returns {object} frozen descriptor of what was applied
 */
export function applyScenario(sim, scenarioId, options = {}) {
  if (!sim?.state || !(sim.state.bodies instanceof Map)) throw new TypeError('applyScenario: needs a simulation');
  const preset = requireScenario(scenarioId);
  const site = siteFrom(options);
  const bodyId = options.bodyId ?? sim.state.bodies.keys().next().value;
  if (bodyId === undefined) throw new RangeError('applyScenario: the simulation has no bodies');
  const body = getBody(sim.state, bodyId);

  const fuelFraction = options.fuelFraction ?? preset.fuelFraction;
  if (typeof fuelFraction !== 'number' || !Number.isFinite(fuelFraction) || fuelFraction < 0 || fuelFraction > 1) {
    throw new RangeError(`applyScenario: fuelFraction must be in [0, 1], got ${String(fuelFraction)}`);
  }
  const legs = options.legs ?? preset.legs;
  if (typeof legs !== 'number' || !Number.isFinite(legs) || legs < 0 || legs > 1) {
    throw new RangeError(`applyScenario: legs must be in [0, 1], got ${String(legs)}`);
  }
  const padHeightM = options.padHeightM ?? 0;
  if (typeof padHeightM !== 'number' || !Number.isFinite(padHeightM) || padHeightM < 0) {
    throw new RangeError(`applyScenario: padHeightM must be a finite number >= 0, got ${String(padHeightM)}`);
  }

  // Propellant first: the mass refresh below then uses the scenario load.
  if (options.feed && fuelFraction < 1) {
    for (const tank of options.feed.snapshot().tanks) options.feed.loadTank(tank.id, fuelFraction);
  }

  // Landing legs through the S07 actuator (they then move to the commanded position normally).
  if (body.controls) {
    body.controls.legsCommand(legs);
    body.legsDeploy = body.controls.legsDeploy;
  }

  // Mass properties first: the pad hold below needs the COM offset from the loaded assembly.
  if (body.assembly) refreshMassProperties(body);

  const theta = earthRotationAngle(sim.state.tick, sim.state.theta0);
  const altitude = preset.altitudeM;
  scratch.enu[0] = 0;
  scratch.enu[1] = 0;
  scratch.enu[2] = altitude;

  const horizontal = preset.horizontalMps ?? Math.sqrt(EARTH.GM / (EARTH.a + altitude)); // circular speed
  const pitch = preset.pitchDeg * DEG;

  if (preset.hold) {
    // body.r is the COM, and the root (aft/engine) plane sits `comRoot[2]` below it along body +Z,
    // which the identity hold puts along site up. Lift the COM so the root stands on the deck
    // instead of sinking half the vehicle into the ground.
    scratch.enu[2] = altitude + padHeightM + (body.comRoot?.[2] ?? 0);
    // Nose tilted by `pitch` toward east when held, so a pitched-over scenario still looks right.
    scratch.qPitch[0] = Math.cos(pitch / 2);
    scratch.qPitch[1] = 0;
    scratch.qPitch[2] = Math.sin(pitch / 2);
    scratch.qPitch[3] = 0;
    setPadHold(sim, body, { site, enu: scratch.enu, qRel: scratch.qPitch });
  } else {
    clearConstraint(body);
    siteToEci(scratch.r, site, scratch.enu, theta);
    scratch.vEnu[0] = horizontal;
    scratch.vEnu[1] = 0;
    scratch.vEnu[2] = preset.climbMps;
    siteToEciVelocity(scratch.v, site, scratch.vEnu, scratch.enu, theta);
    body.r.set(scratch.r);
    body.v.set(scratch.v);
    // Attitude: site ENU basis, then a rotation about local north tilting body +Z toward east.
    siteToEciVector(scratch.c1, site, scratch.east, theta);
    siteToEciVector(scratch.c2, site, scratch.north, theta);
    siteToEciVector(scratch.c3, site, scratch.up, theta);
    scratch.m[0] = scratch.c1[0]; scratch.m[1] = scratch.c2[0]; scratch.m[2] = scratch.c3[0];
    scratch.m[3] = scratch.c1[1]; scratch.m[4] = scratch.c2[1]; scratch.m[5] = scratch.c3[1];
    scratch.m[6] = scratch.c1[2]; scratch.m[7] = scratch.c2[2]; scratch.m[8] = scratch.c3[2];
    quat.fromMat3(scratch.qEnu, scratch.m);
    scratch.qPitch[0] = Math.cos(pitch / 2);
    scratch.qPitch[1] = 0;
    scratch.qPitch[2] = Math.sin(pitch / 2);
    scratch.qPitch[3] = 0;
    quat.multiply(body.q, scratch.qEnu, scratch.qPitch);
    quat.renormalize(body.q, body.q);
    body.w.fill(0);
  }

  validateBody(body);

  return Object.freeze({
    id: preset.id,
    title: preset.title,
    bodyId: body.id,
    altitudeM: altitude,
    horizontalSpeedMps: horizontal,
    climbSpeedMps: preset.climbMps,
    pitchDeg: preset.pitchDeg,
    fuelFraction,
    legs,
    held: preset.hold,
  });
}
