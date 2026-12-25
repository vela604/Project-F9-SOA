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
import { addBody, createBody, hashState, refreshMassProperties, validateBody } from './state.js';
import { unshroudAeroSurface, reshroudAeroSurface } from './separation.js';
import { exportGroundState, importGroundState } from '../world/surface-model.js';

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
    massScale: body.massScale ?? 1,
    comRoot: Array.from(body.comRoot),
    inertia: Array.from(body.inertia),
    constraint: serializeConstraint(body.constraint),
  }));

  const feed = session.feed ? session.feed.exportState() : null;
  const detachedAttachments = [];
  if (session.detachedAttachments instanceof Map) {
    for (const [childBodyId, rec] of [...session.detachedAttachments.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
      detachedAttachments.push(JSON.parse(JSON.stringify({
        childBodyId: rec?.childBodyId ?? childBodyId,
        parentBodyId: rec?.parentBodyId ?? null,
        rootPartId: rec?.rootPartId ?? null,
        attachment: rec?.attachment ?? null,
      })));
    }
  }

  return deepFreeze({
    version: SNAPSHOT_VERSION,
    meta: { ...meta },
    hash: hashState(sim.state),
    manifestHash: sim.manifest?.hash ?? null,
    fullHash: typeof session.fullStateHash === 'function' ? session.fullStateHash() : null,
    sim: { tick: sim.state.tick, theta0: sim.state.theta0, bodies },
    groundState: sim.state.groundState ? exportGroundState(sim.state.groundState) : null,
    detachedAttachments,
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
 * Restore a snapshot into a session. The part universe must match exactly; bodies may be split
 * differently (full-topology cross-staging) and are reconciled bidirectionally before state apply.
 * On any error the live session is rolled back completely.
 * @param {object} session
 * @param {object|string} snapshot
 * @param {{sites?:object, allowTopologyReconcile?:boolean}} [options]
 * @returns {{tick:number, hash:string}}
 */
export function restoreSnapshot(session, snapshot, { sites = null, allowTopologyReconcile = true } = {}) {
  if (!session || !session.sim || !session.sim.state) fail('bad_session', 'restoreSnapshot: pass a flight session');
  const data = deserializeSnapshot(snapshot);
  const rollback = createSnapshot(session);
  try {
    return applySnapshotInternal(session, data, { sites, allowTopologyReconcile });
  } catch (error) {
    try {
      // Roll back through the same internal path; the backup is a trusted snapshot of the live state.
      applySnapshotInternal(session, deserializeSnapshot(JSON.parse(JSON.stringify(rollback))), { sites, allowTopologyReconcile: true });
    } catch {
      // Preserve the original failure; the backup path should always succeed for a valid live session.
    }
    throw error;
  }
}

function applySnapshotInternal(session, data, { sites = null, allowTopologyReconcile = true }) {
  const sim = session.sim;
  const savedBodies = data.sim.bodies;

  // ---- Phase A: zero-mutation validation of the part universe and snapshot shape.
  if (!Array.isArray(savedBodies) || savedBodies.length === 0) {
    fail('topology_mismatch', 'restoreSnapshot: snapshot has no bodies');
  }
  if (data.feed !== null && data.feed !== undefined && !session.feed) {
    fail('topology_mismatch', 'restoreSnapshot: snapshot has feed tanks but this session has no feed');
  }
  const savedIds = new Set();
  const savedUniverse = new Set();
  for (const saved of savedBodies) {
    if (!isObject(saved) || typeof saved.id !== 'string' || savedIds.has(saved.id)) {
      fail('topology_mismatch', `restoreSnapshot: duplicate or malformed body id "${String(saved?.id)}"`);
    }
    savedIds.add(saved.id);
    if (!isVec(saved.r, 3) || !isVec(saved.v, 3) || !isVec(saved.q, 4) || !isVec(saved.w, 3)) {
      fail('bad_body', `restoreSnapshot: body "${saved.id}" has malformed r/v/q/w`);
    }
    if (!Array.isArray(saved.partIds)) {
      fail('topology_mismatch', `restoreSnapshot: body "${saved.id}" has no partIds`);
    }
    for (const partId of saved.partIds) {
      if (typeof partId !== 'string' || savedUniverse.has(partId)) {
        fail('topology_mismatch', `restoreSnapshot: duplicate or malformed part id "${String(partId)}"`);
      }
      savedUniverse.add(partId);
    }
    if (saved.rootPartId && !saved.partIds.includes(saved.rootPartId)) {
      fail('topology_mismatch', `restoreSnapshot: body "${saved.id}" root part "${saved.rootPartId}" is not in its partIds`);
    }
    if (!saved.rootPartId && (!(Number.isFinite(saved.mass) && saved.mass > 0) || !isVec(saved.comRoot, 3) || !isVec(saved.inertia, 9))) {
      fail('bad_body', `restoreSnapshot: body "${saved.id}" has malformed mass properties`);
    }
    // Validate each saved body's constraint before mutating anything.
    restoreConstraint(saved.constraint, sites);
  }

  const currentUniverse = new Set();
  for (const body of sim.state.bodies.values()) {
    if (body.assembly) for (const partId of body.assembly.nodes.keys()) currentUniverse.add(partId);
  }
  if (currentUniverse.size !== savedUniverse.size) {
    fail('topology_mismatch', `restoreSnapshot: session part universe has ${currentUniverse.size} parts, snapshot has ${savedUniverse.size}`);
  }
  for (const partId of savedUniverse) {
    if (!currentUniverse.has(partId)) {
      fail('topology_mismatch', `restoreSnapshot: part "${partId}" is not in this session`);
    }
  }
  if (!allowTopologyReconcile) {
    if (savedBodies.length !== sim.state.bodies.size || [...sim.state.bodies.keys()].some((id) => !savedIds.has(id))) {
      fail('topology_mismatch', 'restoreSnapshot: body split differs and topology reconciliation is disabled');
    }
  }

  // Saved detachment records (used when restoring a post-staging snapshot into a fresh session).
  const savedDetached = new Map();
  if (Array.isArray(data.detachedAttachments)) {
    for (const raw of data.detachedAttachments) {
      if (!isObject(raw) || typeof raw.childBodyId !== 'string') continue;
      savedDetached.set(raw.childBodyId, JSON.parse(JSON.stringify(raw)));
    }
  }

  // ---- Phase B: topology reconciliation (bidirectional cross-staging).
  const feed = session.feed ?? null;
  const rebindTanks = (assembly, target) => {
    if (!feed || typeof feed.bindMassTarget !== 'function' || !assembly) return;
    for (const node of assembly.nodes.values()) {
      if (node.capabilities?.propellantTank) feed.bindMassTarget(node.id, target(node));
    }
  };

  // Case A — rewind post-staging -> pre-staging: reattach live detached bodies in reverse depth order.
  const extraBodies = [...sim.state.bodies.values()].filter((body) => !savedIds.has(body.id));
  if (extraBodies.length > 0) {
    if (!(session.detachedAttachments instanceof Map)) {
      fail('topology_mismatch', 'restoreSnapshot: session has no detachment metadata for reattachment');
    }
    const depthOf = (bodyId) => {
      let depth = 0;
      let cursor = session.detachedAttachments.get(bodyId);
      const guard = new Set([bodyId]);
      while (cursor && guard.size <= sim.state.bodies.size + 1) {
        depth += 1;
        const parentId = cursor.parentBodyId;
        if (!parentId || savedIds.has(parentId) && sim.state.bodies.has(parentId)) break;
        if (guard.has(parentId)) break;
        guard.add(parentId);
        cursor = session.detachedAttachments.get(parentId);
      }
      return depth;
    };
    const ordered = extraBodies.slice().sort((a, b) => (depthOf(b.id) - depthOf(a.id)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const childBody of ordered) {
      const rec = session.detachedAttachments.get(childBody.id);
      if (!rec || !isObject(rec.attachment) || typeof rec.attachment.parentId !== 'string' || typeof rec.attachment.parentPoint !== 'string') {
        fail('topology_mismatch', `restoreSnapshot: no attachment metadata for detached body "${childBody.id}"`);
      }
      const parentBody = sim.state.bodies.get(rec.parentBodyId)
        ?? [...sim.state.bodies.values()].find((candidate) => candidate !== childBody && candidate.assembly?.nodes.has(rec.attachment.parentId));
      if (!parentBody || !parentBody.assembly) {
        fail('topology_mismatch', `restoreSnapshot: parent body for "${childBody.id}" is missing`);
      }
      if (!childBody.assembly) fail('topology_mismatch', `restoreSnapshot: detached body "${childBody.id}" has no assembly`);
      const movedNodes = [...childBody.assembly.nodes.values()];
      // Hide a root surface that the original separation exposed, restoring the pre-staging part.
      if (rec.rootPartId && childBody.assembly.root?.id === rec.rootPartId) reshroudAeroSurface(childBody.assembly.root);
      parentBody.assembly.attachAssembly(
        rec.attachment.parentId,
        rec.attachment.parentPoint,
        childBody.assembly,
        rec.attachment.mate ?? {},
      );
      if (feed && typeof feed.bindMassTarget === 'function') {
        for (const node of movedNodes) {
          if (node.capabilities?.propellantTank) feed.bindMassTarget(node.id, { part: node });
        }
      }
      session.removeBodyArtifacts?.(childBody.id);
      sim.state.bodies.delete(childBody.id);
      session.detachedAttachments.delete(childBody.id);
      refreshMassProperties(parentBody);
    }
  }

  // Case B — forward load pre-staging -> post-staging: detach saved child bodies from their owner.
  if (allowTopologyReconcile) {
    let guard = 0;
    const maxPasses = savedBodies.length * 2 + 2;
    while (savedBodies.some((saved) => !sim.state.bodies.has(saved.id))) {
      guard += 1;
      if (guard > maxPasses) fail('topology_mismatch', 'restoreSnapshot: unable to reconcile snapshot body topology');
      let progress = false;
      for (const saved of savedBodies) {
        if (sim.state.bodies.has(saved.id)) continue;
        if (!saved.rootPartId) continue;
        let owner = null;
        for (const candidate of sim.state.bodies.values()) {
          if (candidate.assembly?.nodes.has(saved.rootPartId)) { owner = candidate; break; }
        }
        if (!owner) continue;
        if (owner.assembly.root.id === saved.rootPartId) {
          fail('topology_mismatch', `restoreSnapshot: part "${saved.rootPartId}" is the root of body "${owner.id}"`);
        }
        const { assembly: childAssembly, attachment } = owner.assembly.detach(saved.rootPartId);
        const savedRec = savedDetached.get(saved.id);
        const record = savedRec && savedRec.rootPartId === saved.rootPartId ? savedRec : {
          childBodyId: saved.id,
          parentBodyId: owner.id,
          rootPartId: saved.rootPartId,
          attachment,
        };
        unshroudAeroSurface(childAssembly.root);
        const childBody = createBody({
          id: saved.id,
          assembly: childAssembly,
          r: saved.r,
          v: saved.v,
          q: saved.q,
          w: saved.w,
          massScale: saved.massScale ?? 1,
        });
        addBody(sim.state, childBody);
        if (session.detachedAttachments instanceof Map) {
          session.detachedAttachments.set(saved.id, JSON.parse(JSON.stringify(record)));
        }
        rebindTanks(childAssembly, (node) => ({ part: node }));
        session.provisionBody?.(childBody);
        refreshMassProperties(owner);
        progress = true;
      }
      if (!progress) fail('topology_mismatch', 'restoreSnapshot: no live owner body holds a required detached root part');
    }
  }

  if (sim.state.bodies.size !== savedBodies.length || [...sim.state.bodies.keys()].some((id) => !savedIds.has(id))) {
    fail('topology_mismatch', 'restoreSnapshot: body topology does not match the snapshot after reconciliation');
  }
  for (const saved of savedBodies) {
    const body = sim.state.bodies.get(saved.id);
    if (!body) fail('topology_mismatch', `restoreSnapshot: body "${saved.id}" is missing after reconciliation`);
    if (!body.assembly) fail('topology_mismatch', `restoreSnapshot: body "${saved.id}" has no assembly for snapshot partIds`);
    const liveParts = new Set(body.assembly.nodes.keys());
    if (liveParts.size !== saved.partIds.length || saved.partIds.some((id) => !liveParts.has(id))) {
      fail('topology_mismatch', `restoreSnapshot: body "${saved.id}" parts do not match the snapshot`);
    }
    if (saved.rootPartId && body.assembly.root.id !== saved.rootPartId) {
      fail('topology_mismatch', `restoreSnapshot: body "${saved.id}" root part is ${body.assembly.root.id}, snapshot has ${saved.rootPartId}`);
    }
  }

  // ---- Phase C: apply scalar state, feed, bodies, session and verify the canonical hash.
  sim.state.tick = data.sim.tick;
  sim.state.theta0 = data.sim.theta0;
  if (Object.prototype.hasOwnProperty.call(data, 'groundState')) {
    if (data.groundState === null) sim.state.groundState = null;
    else {
      if (!sim.state.groundState) sim.state.groundState = { sites: {} };
      importGroundState(sim.state.groundState, data.groundState);
    }
  }
  if (data.feed !== null && data.feed !== undefined && session.feed) session.feed.importState(data.feed);
  session.importState(data.session);
  for (const saved of savedBodies) {
    const body = sim.state.bodies.get(saved.id);
    const massScale = Number.isFinite(saved.massScale) && saved.massScale > 0 ? saved.massScale : 1;
    body.massScale = massScale;
    if (body.assembly && Array.isArray(saved.partIds)) {
      const reordered = new Map();
      for (const pid of saved.partIds) {
        const node = body.assembly.nodes.get(pid);
        if (node) reordered.set(pid, node);
      }
      for (const [pid, node] of body.assembly.nodes) {
        if (!reordered.has(pid)) reordered.set(pid, node);
      }
      body.assembly.nodes = reordered;
    }
    if (body.assembly) refreshMassProperties(body);
    else {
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
  if (session.detachedAttachments instanceof Map && Array.isArray(data.detachedAttachments)) {
    session.detachedAttachments.clear();
    for (const rec of savedDetached.values()) {
      if (rec && typeof rec.childBodyId === 'string' && sim.state.bodies.has(rec.childBodyId)) {
        session.detachedAttachments.set(rec.childBodyId, rec);
      }
    }
  }
  const hash = hashState(sim.state);
  if (hash !== data.hash) fail('hash_mismatch', `restoreSnapshot: hash ${hash} does not match the saved hash ${data.hash}`);
  return { tick: sim.state.tick, hash };
}
