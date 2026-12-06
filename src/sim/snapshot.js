// Snapshots and quicksave/quickload (S15, Plan §4.9).
//
// A snapshot is a plain, JSON-safe copy of everything the fixed-tick simulation needs to continue
// bit-identically: tick, Earth rotation angle, every body's rigid-body state and mass properties,
// flight-event bookkeeping, pad-hold constraint, ground-contact detection state, and the state of
// every subsystem that was registered as a contributor (propulsion plant, control actuators, feed
// tanks, command bus, event log, ascent script).
//
// ---- What a snapshot does NOT contain ------------------------------------------------------------
// The vehicle assemblies themselves (part trees, geometry, engine records) and the world (site
// frames, wind, ephemeris). They are rebuilt from the shipped data by the caller; a snapshot is
// restored INTO an existing simulation that already contains the same bodies with the same ids.
// This keeps snapshots small, keeps tuning data in one place, and makes a stale snapshot fail
// loudly (a body or engine that no longer exists is refused) instead of silently flying a
// different vehicle.
//
// Recorder rows and CSV exports are output logs, not state: a restored run re-samples from the
// restored tick onward.
//
// ---- Restore guarantees --------------------------------------------------------------------------
// Numeric state is assigned into the existing Float64Arrays, the pad-hold constraint is rebuilt
// from its site id and ENU offset, and mass properties are checked against what the restored
// assemblies now report (tolerance below). The captured mass/com/inertia are then written back and
// the assembly revision marked as applied, so continuing from the snapshot uses exactly the saved
// numbers while a drifting assembly is reported as an error rather than hidden.
//
// Contributors are objects: { name, capture(sim), restore(sim, data) }. Built-in factories:
//   propulsionContributor(plant), feedContributor(feed), busContributor(bus),
//   eventsContributor(events), scriptContributor(script), controlsContributor().
// `body.contact` is handled by the core part of the snapshot; no contributor is needed.

import * as quat from '../math/quat.js';
import { refreshMassProperties, validateBody, getBody } from './state.js';
import { setPadHold } from './core.js';

export const SNAPSHOT_FORMAT = 'project-f9-soa/sim-snapshot';
export const SNAPSHOT_VERSION = 1;

// Relative tolerance for the assembly-vs-snapshot mass cross-check (round-off only: the feed
// restore rebuilds tank states from the same masses, so the two computations must agree).
const MASS_TOLERANCE = 1e-9;

export class SnapshotError extends Error {
  constructor(code, path, message) {
    super(`${path}: ${message}`);
    this.name = 'SnapshotError';
    this.code = code;
    this.path = path;
  }
}
const fail = (code, path, message) => {
  throw new SnapshotError(code, path, message);
};

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const copy = (value) => JSON.parse(JSON.stringify(value));

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function finiteArray(value, length, path) {
  if ((!Array.isArray(value) && !ArrayBuffer.isView(value)) || value.length !== length) {
    fail('bad_snapshot', path, `must be ${length} numbers`);
  }
  const out = Array.from(value);
  for (const x of out) if (typeof x !== 'number' || !Number.isFinite(x)) fail('bad_snapshot', path, 'contains a non-finite number');
  return out;
}

function normalizeContributors(contributors) {
  if (!Array.isArray(contributors)) fail('bad_contributors', 'contributors', 'must be an array');
  const seen = new Set();
  return contributors.map((contributor) => {
    if (!contributor || typeof contributor.name !== 'string' || contributor.name.length === 0) {
      fail('bad_contributor', 'contributors', 'every contributor needs a non-empty name');
    }
    if (typeof contributor.capture !== 'function' || typeof contributor.restore !== 'function') {
      fail('bad_contributor', contributor.name, 'capture(sim) and restore(sim, data) must be functions');
    }
    if (seen.has(contributor.name)) fail('duplicate_contributor', contributor.name, 'registered twice');
    seen.add(contributor.name);
    return contributor;
  });
}

function siteIdOf(constraint) {
  return constraint.site?.id ?? constraint.siteId ?? null;
}

// ----------------------------------------------------------------------------------------- capture

function captureBody(body) {
  return {
    id: body.id,
    r: Array.from(body.r),
    v: Array.from(body.v),
    q: Array.from(body.q),
    w: Array.from(body.w),
    mass: body.mass,
    comRoot: Array.from(body.comRoot),
    inertia: Array.from(body.inertia),
    inertiaInv: Array.from(body.inertiaInv),
    legsDeploy: typeof body.legsDeploy === 'number' && Number.isFinite(body.legsDeploy) ? body.legsDeploy : 0,
    flight: body.flight ? { ...body.flight } : null,
    constraint: body.constraint
      ? { kind: body.constraint.kind, siteId: siteIdOf(body.constraint), enu: Array.from(body.constraint.enu), qRel: Array.from(body.constraint.qRel) }
      : null,
    contact: body.contact ? body.contact.capture() : null,
  };
}

/**
 * Capture the full state of `sim`.
 * @param {object} sim
 * @param {{contributors?: object[], meta?: object|null}} [options]
 * @returns {object} frozen, JSON-safe snapshot
 */
export function captureSnapshot(sim, { contributors = [], meta = null } = {}) {
  const state = sim?.state;
  if (!state || !(state.bodies instanceof Map) || !Number.isSafeInteger(state.tick)) {
    fail('bad_sim', 'sim', 'captureSnapshot needs a simulation with state.tick and state.bodies');
  }
  if (!Number.isFinite(state.theta0)) fail('bad_sim', 'sim.theta0', 'must be finite');
  const list = normalizeContributors(contributors);
  const bodies = [];
  for (const body of state.bodies.values()) bodies.push(captureBody(body));
  const extras = {};
  for (const contributor of list) extras[contributor.name] = contributor.capture(sim);
  return deepFreeze({
    format: SNAPSHOT_FORMAT,
    version: SNAPSHOT_VERSION,
    tick: state.tick,
    theta0: state.theta0,
    cheated: sim.cheated === true,
    bodies,
    extras,
    meta: meta === null ? null : copy(meta),
  });
}

// ----------------------------------------------------------------------------------------- restore

function resolveSiteResolver(resolveSite) {
  if (resolveSite === null || resolveSite === undefined) return null;
  if (typeof resolveSite === 'function') return resolveSite;
  // A single site frame is accepted when the run only touches one site.
  if (resolveSite.ecef && resolveSite.enuFromEcef) return () => resolveSite;
  if (typeof resolveSite.get === 'function') {
    return (siteId) => {
      const entry = resolveSite.get(siteId);
      if (!entry) return null;
      return entry.frame ?? entry;
    };
  }
  fail('bad_resolver', 'resolveSite', 'must be a function(siteId) or a sites registry with get(id)');
}

function restoreConstraint(sim, body, saved, resolveSite) {
  if (saved === null) {
    body.constraint = null;
    return;
  }
  if (saved.kind !== 'padHold') fail('bad_snapshot', `body "${body.id}".constraint`, `unknown constraint kind ${String(saved.kind)}`);
  if (saved.siteId === null) {
    fail('unknown_site', `body "${body.id}".constraint`, 'the snapshot does not identify the pad site; hold with a site that has an id');
  }
  const site = resolveSite ? resolveSite(saved.siteId) : null;
  if (!site) fail('unknown_site', `body "${body.id}".constraint`, `cannot resolve site "${saved.siteId}" (pass resolveSite or a sites registry)`);
  setPadHold(sim, body, { site, enu: finiteArray(saved.enu, 3, `body "${body.id}".constraint.enu`), qRel: finiteArray(saved.qRel, 4, `body "${body.id}".constraint.qRel`) });
}

function sameIds(a, b) {
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

function closeEnough(a, b) {
  return Math.abs(a - b) <= MASS_TOLERANCE * Math.max(1, Math.abs(a), Math.abs(b));
}

function verifyMass(body, saved) {
  if (!body.assembly) return;
  const props = body.assembly.massProperties();
  if (props.status !== 'ok') fail('bad_mass', `body "${body.id}"`, `assembly mass status is ${props.status}`);
  const fields = [['mass', [saved.mass], [props.mass]], ['comRoot', saved.comRoot, props.centerOfMass], ['inertia', saved.inertia, props.inertia]];
  for (const [name, expected, actual] of fields) {
    for (let i = 0; i < expected.length; i += 1) {
      if (!closeEnough(expected[i], Number(actual[i]))) {
        fail('mass_mismatch', `body "${body.id}".${name}`, `snapshot ${expected[i]} vs restored assembly ${actual[i]} (the assemblies are not the ones the snapshot was taken from)`);
      }
    }
  }
  // Continue with exactly the saved numbers; the assembly revision is marked applied.
  body.mass = saved.mass;
  body.comRoot.set(saved.comRoot);
  body.inertia.set(saved.inertia);
  body.inertiaInv.set(saved.inertiaInv);
  body.massRevision = body.assembly.revision;
}

/**
 * Restore a snapshot into an existing simulation. The simulation must already contain assemblies
 * with the same body ids (build the vehicle from the same data first). Every restored body is
 * validated; any mismatch throws and leaves the target partially restored (restore into a fresh
 * simulation, not into a run you want to keep).
 * @param {object} sim
 * @param {object} snapshot   from captureSnapshot
 * @param {{contributors?: object[], resolveSite?: Function|object|null}} [options]
 */
export function restoreSnapshot(sim, snapshot, { contributors = [], resolveSite = null } = {}) {
  const state = sim?.state;
  if (!state || !(state.bodies instanceof Map)) fail('bad_sim', 'sim', 'restoreSnapshot needs a simulation');
  if (!isObject(snapshot)) fail('bad_snapshot', 'snapshot', 'must be an object');
  if (snapshot.format !== SNAPSHOT_FORMAT) fail('bad_format', 'snapshot.format', `expected "${SNAPSHOT_FORMAT}", got ${String(snapshot.format)}`);
  if (snapshot.version !== SNAPSHOT_VERSION) fail('bad_version', 'snapshot.version', `expected ${SNAPSHOT_VERSION}, got ${String(snapshot.version)}`);
  if (!Number.isSafeInteger(snapshot.tick) || snapshot.tick < 0) fail('bad_snapshot', 'snapshot.tick', 'must be a non-negative safe integer');
  if (typeof snapshot.theta0 !== 'number' || !Number.isFinite(snapshot.theta0)) fail('bad_snapshot', 'snapshot.theta0', 'must be finite');
  if (!Array.isArray(snapshot.bodies)) fail('bad_snapshot', 'snapshot.bodies', 'must be an array');
  if (!isObject(snapshot.extras)) fail('bad_snapshot', 'snapshot.extras', 'must be an object');
  const list = normalizeContributors(contributors);
  const contributorNames = new Set(list.map((c) => c.name));
  for (const name of Object.keys(snapshot.extras)) {
    if (!contributorNames.has(name)) fail('missing_contributor', `extras.${name}`, 'the snapshot has state for a contributor that was not supplied');
  }
  for (const name of contributorNames) {
    if (!Object.hasOwn(snapshot.extras, name)) fail('missing_contributor', `extras.${name}`, 'the contributor has no saved state');
  }

  const targetIds = new Set(state.bodies.keys());
  const savedIds = new Set(snapshot.bodies.map((entry) => entry?.id));
  if (!sameIds(targetIds, savedIds)) {
    fail('body_set_mismatch', 'snapshot.bodies', `snapshot bodies [${[...savedIds].sort().join(', ')}] do not match the simulation [${[...targetIds].sort().join(', ')}]`);
  }

  const resolver = resolveSiteResolver(resolveSite);
  state.tick = snapshot.tick;
  state.theta0 = snapshot.theta0;
  sim.cheated = snapshot.cheated === true;
  for (const saved of snapshot.bodies) {
    const body = getBody(state, saved.id);
    body.r.set(finiteArray(saved.r, 3, `body "${body.id}".r`));
    body.v.set(finiteArray(saved.v, 3, `body "${body.id}".v`));
    // A saved attitude is already unit: copy it exactly (normalising again would move the last
    // bits and break bit-identical continuation). Only a damaged snapshot gets normalised.
    const savedQ = finiteArray(saved.q, 4, `body "${body.id}".q`);
    if (quat.isUnit(Float64Array.from(savedQ))) body.q.set(savedQ);
    else body.q.set(quat.normalize(new Float64Array(4), savedQ));
    body.w.set(finiteArray(saved.w, 3, `body "${body.id}".w`));
    if (typeof saved.legsDeploy !== 'number' || !Number.isFinite(saved.legsDeploy)) fail('bad_snapshot', `body "${body.id}".legsDeploy`, 'must be finite');
    body.legsDeploy = saved.legsDeploy;
    body.flight = saved.flight === null ? null : { ...saved.flight };
    if (saved.contact !== null && !body.contact) fail('target_mismatch', `body "${body.id}".contact`, 'the snapshot has a contact model but the body does not');
    if (saved.contact === null && body.contact) fail('target_mismatch', `body "${body.id}".contact`, 'the body has a contact model but the snapshot does not');
    if (body.contact && saved.contact !== null) body.contact.restore(saved.contact);
    restoreConstraint(sim, body, saved.constraint, resolver);
    body.cache = null; // engine list is rebuilt from the restored assembly revision
    validateBody(body);
  }

  // Contributors first: restoring the feed changes the tank masses, and only then can the
  // assembly mass properties be compared with the captured values.
  for (const contributor of list) {
    contributor.restore(sim, snapshot.extras[contributor.name]);
  }
  for (const saved of snapshot.bodies) {
    const body = getBody(state, saved.id);
    if (body.assembly) refreshMassProperties(body);
    verifyMass(body, saved);
    validateBody(body);
  }
  return sim;
}

// ----------------------------------------------------------------------------------------- quicksave

/**
 * A named in-memory quicksave store bound to one simulation (plan: quicksave/quickload).
 * `save()` captures; `load()` restores into the same simulation. Snapshots are frozen and
 * independent of live state, so saving twice gives two distinct checkpoints.
 */
export function createQuicksave(sim, { contributors = [], resolveSite = null, meta = null } = {}) {
  normalizeContributors(contributors);
  const store = new Map();
  return Object.freeze({
    save(label = 'quick') {
      if (typeof label !== 'string' || label.length === 0) throw new TypeError('quicksave.save: label must be a non-empty string');
      const snapshot = captureSnapshot(sim, { contributors, meta });
      store.set(label, snapshot);
      return snapshot;
    },
    load(label = 'quick') {
      const snapshot = store.get(label);
      if (!snapshot) fail('missing_checkpoint', label, 'no quicksave with that label');
      restoreSnapshot(sim, snapshot, { contributors, resolveSite });
      return snapshot;
    },
    peek(label = 'quick') { return store.get(label) ?? null; },
    has(label = 'quick') { return store.has(label); },
    labels() { return [...store.keys()]; },
    clear() { store.clear(); },
  });
}

// ------------------------------------------------------------------ built-in snapshot contributors

/** Propulsion plant: engine state machines, run/throttle flags and gimbal actuators. */
export function propulsionContributor(plant) {
  if (!plant || typeof plant.capture !== 'function' || typeof plant.restore !== 'function') {
    throw new TypeError('propulsionContributor: needs a propulsion plant with capture()/restore()');
  }
  return { name: 'propulsion', capture: () => plant.capture(), restore: (sim, data) => plant.restore(sim, data) };
}

/** Propellant feed: exact per-tank state (layers, ullage, fractions), not a mass round-trip. */
export function feedContributor(feed) {
  if (!feed || typeof feed.captureTanks !== 'function' || typeof feed.restoreTanks !== 'function') {
    throw new TypeError('feedContributor: needs an S08b feed with captureTanks()/restoreTanks()');
  }
  return {
    name: 'feed',
    capture: () => feed.captureTanks(),
    restore: (sim, data) => {
      void sim;
      feed.restoreTanks(data);
    },
  };
}

/** Command bus: applied log, waiting queue and tick bookkeeping (replay stays consistent). */
export function busContributor(bus) {
  if (!bus || typeof bus.snapshot !== 'function' || typeof bus.restore !== 'function') {
    throw new TypeError('busContributor: needs a command bus with snapshot()/restore()');
  }
  return { name: 'bus', capture: () => bus.snapshot(), restore: (sim, data) => { void sim; bus.restore(data); } };
}

/** Event log: entries, order and the next sequence number. */
export function eventsContributor(events) {
  if (!events || typeof events.snapshot !== 'function' || typeof events.restore !== 'function') {
    throw new TypeError('eventsContributor: needs an event log with snapshot()/restore()');
  }
  return { name: 'events', capture: () => events.snapshot(), restore: (sim, data) => { void sim; events.restore(data); } };
}

/** Open-loop ascent script: started/stopped/released/last-gimbal, so a quickload does not re-ignite. */
export function scriptContributor(script) {
  if (!script || typeof script.snapshot !== 'function' || typeof script.restore !== 'function') {
    throw new TypeError('scriptContributor: needs an ascent script with snapshot()/restore()');
  }
  return { name: 'script', capture: () => script.snapshot(), restore: (sim, data) => { void sim; script.restore(data); } };
}

/** Control hardware of every body that has it (legs, grid fins, RCS duties). */
export function controlsContributor() {
  return {
    name: 'controls',
    capture: (sim) => {
      const bodies = [];
      for (const body of sim.state.bodies.values()) if (body.controls) bodies.push({ bodyId: body.id, model: body.controls.capture() });
      return { bodies };
    },
    restore: (sim, data) => {
      if (!data || !Array.isArray(data.bodies)) throw new TypeError('controls.restore: snapshot must be { bodies: [...] }');
      for (const saved of data.bodies) {
        const body = getBody(sim.state, saved.bodyId);
        if (!body.controls) throw new RangeError(`controls.restore: body "${body.id}" has no control model`);
        body.controls.restore(saved.model);
        body.legsDeploy = body.controls.legsDeploy;
      }
    },
  };
}
