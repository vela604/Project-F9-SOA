/**
 * S15 snapshots: full quick-save / quick-load of a flight session.
 *
 * A snapshot is plain JSON data (no live references), stamped with the canonical `hashState`.
 * Restoring it puts back everything the next tick depends on:
 *   - simulation state (tick, theta0, every body's r/v/q/w, mass properties, pad-hold constraint)
 *   - feed tank masses (exact fuel/oxidiser mass per tank)
 *   - session state (engine machines, gimbal actuators, delivery factors, MECO latches,
 *     landing hardware, contact latches, event log, recorder grid and command bus)
 *
 * The restore path verifies `hashState` after writing the state: a silent mismatch throws
 * `SnapshotError('hash_mismatch')` instead of producing a subtly different run.
 */

import * as quat from '../math/quat.js';
import * as mat3 from '../math/mat3.js';
import { createSiteFrame } from '../frames/frames.js';
import { hashState, refreshMassProperties, validateBody } from './state.js';

export const SNAPSHOT_VERSION = 1;

export class SnapshotError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SnapshotError';
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new SnapshotError(code, message);
};
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isVec = (v, n) => (Array.isArray(v) || ArrayBuffer.isView(v)) && v.length === n && Array.from(v).every((x) => typeof x === 'number' && Number.isFinite(x));

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return Object.freeze(value.map(deepFreeze));
  const out = {};
  for (const [key, child] of Object.entries(value)) out[key] = deepFreeze(child);
  return Object.freeze(out);
}

function serializeConstraint(constraint) {
  if (!constraint) return null;
  if (constraint.kind !== 'padHold') fail('bad_constraint', `snapshot: unsupported constraint kind "${String(constraint.kind)}"`);
  const { site, enu, qRel, anchor = 'com' } = constraint;
  return {
    kind: 'padHold',
    site: { lat: site.lat, lon: site.lon, alt: site.alt },
    enu: Array.from(enu),
    qRel: Array.from(qRel),
    anchor,
  };
}

function restoreConstraint(data, sites) {
  if (data === null) return null;
  if (!isObject(data) || data.kind !== 'padHold' || !isObject(data.site)) fail('bad_constraint', 'snapshot: padHold constraint is malformed');
  if (!Number.isFinite(data.site.lat) || !Number.isFinite(data.site.lon) || !Number.isFinite(data.site.alt)) {
    fail('bad_constraint', 'snapshot: padHold site must be { lat, lon, alt }');
  }
  if (!isVec(data.enu, 3) || !isVec(data.qRel, 4)) fail('bad_constraint', 'snapshot: padHold enu/qRel are malformed');
  let site = null;
  if (sites && data.siteId && typeof sites.get === 'function' && sites.has?.(data.siteId)) site = sites.get(data.siteId).frame;
  if (!site) site = createSiteFrame(data.site);
  return {
    kind: 'padHold',
    site,
    enu: Float64Array.from(data.enu),
    qRel: quat.normalize(new Float64Array(4), data.qRel),
    anchor: data.anchor === 'root' ? 'root' : 'com',
  };
}

/**
 * Capture a session as a frozen, JSON-serialisable snapshot.
 * @param {object} session  createFlightSession() result
 * @param {object} [meta]   free-form labels (scenario id, notes, ...) copied into the snapshot
 */
export function createSnapshot(session, meta = {}) {
  if (!session || !session.sim || !session.sim.state) fail('bad_session', 'createSnapshot: pass a flight session');
  if (!isObject(meta)) fail('bad_meta', 'createSnapshot: meta must be an object');
  const sim = session.sim;
  const bodies = [...sim.state.bodies.values()].map((body) => ({
    id: body.id,
    rootPartId: body.assembly?.root?.id ?? null,
    partIds: body.assembly ? [...body.assembly.nodes.keys()] : [],
    r: Array.from(body.r),
    v: Array.from(body.v),
    q: Array.from(body.q),
    w: Array.from(body.w),
    mass: body.mass,
    comRoot: Array.from(body.comRoot),
    inertia: Array.from(body.inertia),
    constraint: serializeConstraint(body.constraint),
  }));

  const feed = session.feed ? session.feed.exportState() : null;

  return deepFreeze({
    version: SNAPSHOT_VERSION,
    meta: { ...meta },
    hash: hashState(sim.state),
    sim: { tick: sim.state.tick, theta0: sim.state.theta0, bodies },
    feed,
    session: session.exportState(),
  });
}

/** JSON text for storage/transport. */
export function serializeSnapshot(snapshot) {
  if (!isObject(snapshot)) fail('bad_snapshot', 'serializeSnapshot: pass a snapshot object');
  return JSON.stringify(snapshot);
}

/** Parse and validate a snapshot (accepts a JSON string or an already-parsed object). */
export function deserializeSnapshot(json) {
  let data = json;
  if (typeof json === 'string') {
    try {
      data = JSON.parse(json);
    } catch (error) {
      fail('bad_json', `deserializeSnapshot: ${error.message}`);
    }
  }
  if (!isObject(data)) fail('bad_snapshot', 'deserializeSnapshot: snapshot must be an object');
  if (data.version !== SNAPSHOT_VERSION) fail('bad_version', `deserializeSnapshot: unsupported version ${String(data.version)} (expected ${SNAPSHOT_VERSION})`);
  if (typeof data.hash !== 'string' || !/^[0-9a-f]{16}$/.test(data.hash)) fail('bad_hash', 'deserializeSnapshot: hash must be 16 lowercase hex digits');
  if (!isObject(data.sim) || !Number.isSafeInteger(data.sim.tick) || !Number.isFinite(data.sim.theta0) || !Array.isArray(data.sim.bodies)) {
    fail('bad_snapshot', 'deserializeSnapshot: sim must be { tick, theta0, bodies[] }');
  }
  if (!isObject(data.session)) fail('bad_snapshot', 'deserializeSnapshot: session state is missing');
  return data;
}

/**
 * Restore a snapshot into the session that produced it (matching body topology).
 * @param {object} session
 * @param {object|string} snapshot
 * @param {{sites?:object}} [options] optional site registry used for pad-hold reconstruction
 * @returns {{tick:number, hash:string}}
 */
export function restoreSnapshot(session, snapshot, { sites = null } = {}) {
  if (!session || !session.sim || !session.sim.state) fail('bad_session', 'restoreSnapshot: pass a flight session');
  const data = typeof snapshot === 'string' ? deserializeSnapshot(snapshot) : deserializeSnapshot(snapshot);
  const sim = session.sim;

  sim.state.tick = data.sim.tick;
  sim.state.theta0 = data.sim.theta0;

  if (data.feed !== null) {
    if (!session.feed) fail('topology_mismatch', 'restoreSnapshot: snapshot has feed tanks but this session has no feed');
    session.feed.importState(data.feed);
  }

  for (const saved of data.sim.bodies) {
    const body = sim.state.bodies.get(saved.id);
    if (!body) fail('topology_mismatch', `restoreSnapshot: body "${saved.id}" is not in this session`);
    if (!isVec(saved.r, 3) || !isVec(saved.v, 3) || !isVec(saved.q, 4) || !isVec(saved.w, 3)) {
      fail('bad_body', `restoreSnapshot: body "${saved.id}" has malformed r/v/q/w`);
    }
    if (saved.rootPartId && body.assembly && body.assembly.root.id !== saved.rootPartId) {
      fail('topology_mismatch', `restoreSnapshot: body "${saved.id}" root part is ${body.assembly.root.id}, snapshot has ${saved.rootPartId}`);
    }
    if (body.assembly) refreshMassProperties(body);
    else {
      if (!(Number.isFinite(saved.mass) && saved.mass > 0) || !isVec(saved.comRoot, 3) || !isVec(saved.inertia, 9)) {
        fail('bad_body', `restoreSnapshot: body "${saved.id}" has malformed mass properties`);
      }
      body.mass = saved.mass;
      body.comRoot.set(saved.comRoot);
      body.inertia.set(saved.inertia);
      body.inertiaInv = mat3.invert(mat3.create(), body.inertia);
      body.massRevision = -1;
    }
    body.r.set(saved.r);
    body.v.set(saved.v);
    body.q.set(saved.q);
    body.w.set(saved.w);
    body.constraint = restoreConstraint(saved.constraint, sites);
    body.cache = null;
    validateBody(body);
  }

  session.importState(data.session);

  const hash = hashState(sim.state);
  if (hash !== data.hash) fail('hash_mismatch', `restoreSnapshot: hash ${hash} does not match the saved hash ${data.hash}`);
  return { tick: sim.state.tick, hash };
}
