// Stage separation and multi-body splits (S13).
//
// A separation is a SUBTREE DETACH from a body's Assembly into a NEW rigid body. The operation
// conserves mass, linear momentum and angular momentum by construction:
//
//   1. The parent root frame is kept fixed in ECI. The removed subtree's pose in that frame is
//      returned by Assembly.detach().
//   2. Before the detach the whole body moves as one rigid body. After the detach both pieces
//      inherit the same instantaneous rigid-body velocity field around the OLD centre of mass:
//          v_piece = v_old + omega x (r_piece - r_old)
//      with omega = R(q) * w in ECI. The child attitude is q_parent (x) placement.orientation
//      and the child body rate is the parent rate re-expressed in the child axes.
//   3. The parent COM shifts inside its root frame when mass leaves. The parent COM position is
//      rebuilt from the (fixed) root position and the refreshed comRoot, and its velocity is
//      re-derived from the same velocity field. No body is teleported.
//   4. An optional separation impulse is applied EQUALLY AND OPPOSITELY at one application
//      point (default: the detached subtree root), so total linear and angular momentum are
//      unchanged. The default impulse is zero: mass leaves with the velocity it already had.
//      Pusher DATA can supply the impulse (impulseNs, thrustN+durationS, or deltaV); see
//      resolveImpulse().
//
// The module is deterministic and headless. It never looks at a vehicle id: a stage is a data
// tag on parts (capabilities.stage), and kind/capability predicates are supplied by the caller.

import { DEFAULTS } from '../config/constants.js';
import * as quat from '../math/quat.js';
import * as mat3 from '../math/mat3.js';
import { addBody, createBody, getBody, refreshMassProperties, rootPositionEci, validateBody } from './state.js';

export class SeparationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SeparationError';
    this.code = code;
  }
}
const fail = (code, message) => {
  throw new SeparationError(code, message);
};

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const finite3 = (v) => (Array.isArray(v) || ArrayBuffer.isView(v)) && v.length === 3 && Array.from(v).every((x) => typeof x === 'number' && Number.isFinite(x));

const cross = (a, b) => Float64Array.of(
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
);

/** Conservation self-check tolerances (relative to a per-quantity magnitude scale). */
export const SEPARATION_DEFAULTS = Object.freeze({
  toleranceRel: 1e-8,
  impulseNs: 0,
  direction: Object.freeze([0, 0, 1]),
});

/** Stable id for the body created by detaching part `partId` from `parentBodyId`. */
export function childBodyId(parentBodyId, partId) {
  return `${parentBodyId}:${partId}`;
}

/** Stage tag of a part, or null when it carries none. */
export const stageOf = (part) => (typeof part?.capabilities?.stage === 'string' ? part.capabilities.stage : null);

/**
 * Parts that are a top-level entry into a stage region: the part has `stageId`, and either it is
 * the assembly root or its parent has a different stage. Deterministic (assembly node order).
 * @returns {object[]} Part[]
 */
export function topmostPartsOfStage(assembly, stageId) {
  if (!assembly) return [];
  const out = [];
  for (const part of assembly.nodes.values()) {
    if (stageOf(part) !== stageId) continue;
    if (!part.parent || stageOf(part.parent) !== stageId) out.push(part);
  }
  return out;
}

/** Topmost parts matching a predicate (e.g. kind === 'fairing'), in assembly node order. */
export function topmostParts(assembly, predicate) {
  if (!assembly) return [];
  const out = [];
  for (const part of assembly.nodes.values()) {
    if (!predicate(part)) continue;
    if (!part.parent || !predicate(part.parent)) out.push(part);
  }
  return out;
}

// --------------------------------------------------------------------------------------------- totals

/** Total mass of every body in the simulation [kg]. */
export function totalMass(sim) {
  let mass = 0;
  for (const body of sim.state.bodies.values()) mass += body.mass;
  return mass;
}

/** Total linear momentum in ECI [kg m/s]. */
export function totalLinearMomentum(out = new Float64Array(3), sim) {
  out.fill(0);
  for (const body of sim.state.bodies.values()) {
    for (let i = 0; i < 3; i += 1) out[i] += body.mass * body.v[i];
  }
  return out;
}

/** Total angular momentum about the ECI origin [kg m^2/s]. */
export function totalAngularMomentum(out = new Float64Array(3), sim) {
  out.fill(0);
  const spin = new Float64Array(3);
  for (const body of sim.state.bodies.values()) {
    const p = Float64Array.of(body.mass * body.v[0], body.mass * body.v[1], body.mass * body.v[2]);
    const orbital = cross(body.r, p);
    mat3.mulVec(spin, body.inertia, body.w); // I w in body axes
    quat.rotate(spin, body.q, spin); // ... to ECI
    for (let i = 0; i < 3; i += 1) out[i] += orbital[i] + spin[i];
  }
  return out;
}

/**
 * Snapshot the conserved totals and the magnitude scales used by the conservation check.
 * @returns {{mass:number, momentum:Float64Array, angularMomentum:Float64Array,
 *            momentumScale:number, angularScale:number, bodyCount:number}}
 */
export function captureSystem(sim) {
  const momentum = totalLinearMomentum(new Float64Array(3), sim);
  const angularMomentum = totalAngularMomentum(new Float64Array(3), sim);
  let mass = 0;
  let momentumScale = 0;
  let angularScale = 0;
  const spin = new Float64Array(3);
  for (const body of sim.state.bodies.values()) {
    mass += body.mass;
    const speed = Math.hypot(body.v[0], body.v[1], body.v[2]);
    const radius = Math.hypot(body.r[0], body.r[1], body.r[2]);
    momentumScale += body.mass * speed;
    mat3.mulVec(spin, body.inertia, body.w);
    angularScale += body.mass * radius * speed + Math.hypot(spin[0], spin[1], spin[2]);
  }
  return {
    mass,
    momentum,
    angularMomentum,
    momentumScale,
    angularScale,
    bodyCount: sim.state.bodies.size,
  };
}

const abs3 = (v) => Math.hypot(v[0], v[1], v[2]);

/**
 * Compare two captureSystem() snapshots. The tolerance on each vector is relative to that
 * snapshot's magnitude scale, never to the (possibly near-zero) vector itself.
 */
export function checkConservation(before, after, { toleranceRel = SEPARATION_DEFAULTS.toleranceRel } = {}) {
  if (!isObject(before) || !isObject(after)) fail('bad_check', 'checkConservation: pass two captureSystem() snapshots');
  const abs = DEFAULTS.tolerance.absolute;
  const massTol = toleranceRel * Math.max(before.mass, after.mass, 1) + abs;
  const momentumTol = toleranceRel * Math.max(before.momentumScale, after.momentumScale, 1) + abs;
  const angularTol = toleranceRel * Math.max(before.angularScale, after.angularScale, 1) + abs;
  const diff = (a, b) => {
    const out = new Float64Array(3);
    for (let i = 0; i < 3; i += 1) out[i] = b[i] - a[i];
    return out;
  };
  const dMomentum = diff(before.momentum, after.momentum);
  const dAngular = diff(before.angularMomentum, after.angularMomentum);
  const massDiff = after.mass - before.mass;
  const checks = {
    mass: { before: before.mass, after: after.mass, absDiff: Math.abs(massDiff), tolerance: massTol, ok: Math.abs(massDiff) <= massTol },
    momentum: { absDiff: abs3(dMomentum), tolerance: momentumTol, ok: abs3(dMomentum) <= momentumTol },
    angularMomentum: { absDiff: abs3(dAngular), tolerance: angularTol, ok: abs3(dAngular) <= angularTol },
  };
  return {
    ok: checks.mass.ok && checks.momentum.ok && checks.angularMomentum.ok,
    toleranceRel,
    bodyCountBefore: before.bodyCount,
    bodyCountAfter: after.bodyCount,
    ...checks,
  };
}

// --------------------------------------------------------------------------------------------- impulse

function normalise3(v, label) {
  if (!finite3(v)) fail('bad_impulse', `${label} must be 3 finite numbers`);
  const n = Math.hypot(v[0], v[1], v[2]);
  if (!(n > 0)) fail('bad_impulse', `${label} must not be the zero vector`);
  return Float64Array.of(v[0] / n, v[1] / n, v[2] / n);
}

/**
 * Resolve the separation impulse from plain options or a pusher data record.
 * Supported forms:
 *   impulseNs                              total impulse magnitude [N s]
 *   pusher: { impulseNs }                  same, from a pusher record
 *   pusher: { thrustN, durationS }         impulse = thrust * duration
 *   pusher: { deltaV, reducedMassKg }      impulse = reduced mass * relative speed
 *   deltaV                                 relative speed; reduced mass is computed from the two bodies
 * A negative magnitude is rejected. Direction forms (first match): directionEci, directionBody,
 * direction (parent root frame). The default is parent +Z (axial, pushing the subtree forward).
 */
export function resolveImpulse(options, { parentMass, childMass, qParent }) {
  const opts = isObject(options) ? options : {};
  let impulseNs = opts.impulseNs ?? 0;
  const pusher = isObject(opts.pusher) ? opts.pusher : null;
  if (pusher) {
    if (pusher.impulseNs !== undefined) impulseNs = pusher.impulseNs;
    else if (pusher.thrustN !== undefined && pusher.durationS !== undefined) impulseNs = pusher.thrustN * pusher.durationS;
    else if (pusher.deltaV !== undefined) {
      const reduced = pusher.reducedMassKg ?? (parentMass * childMass) / (parentMass + childMass);
      impulseNs = pusher.deltaV * reduced;
    } else fail('bad_pusher', 'pusher data needs impulseNs, thrustN+durationS, or deltaV');
  }
  if (opts.deltaV !== undefined) {
    const reduced = (parentMass * childMass) / (parentMass + childMass);
    impulseNs = opts.deltaV * reduced;
  }
  if (!(typeof impulseNs === 'number' && Number.isFinite(impulseNs) && impulseNs >= 0)) {
    fail('bad_impulse', `separation impulse must be a finite number >= 0 [N s], got ${String(impulseNs)}`);
  }
  let direction;
  if (opts.directionEci !== undefined) direction = normalise3(opts.directionEci, 'directionEci');
  else if (opts.directionBody !== undefined) direction = quat.rotate(new Float64Array(3), qParent, normalise3(opts.directionBody, 'directionBody'));
  else direction = quat.rotate(new Float64Array(3), qParent, normalise3(opts.direction ?? SEPARATION_DEFAULTS.direction, 'direction'));
  return { impulseNs, direction };
}

// --------------------------------------------------------------------------------------------- detach

/**
 * G12: promote a part's latent (shrouded) aerodynamic surface to an active one.
 *
 * A part whose vehicle data says `aero: false` is enclosed at build time (payload adapter and
 * payload inside the fairing, stage-2 engine skirt inside the interstage). stack-builder.js keeps
 * that geometry as `capabilities.shroudedAeroSurface` instead of `capabilities.aeroSurface`, so it
 * contributes no load while the shroud is attached. As soon as the part is exposed — its own body
 * was detached, or the fairing around it left — the latent surface must become active.
 *
 * Part capabilities are frozen (assembly.js), so the part receives a new frozen capabilities object.
 * No-op when the part has no latent surface or already exposes one.
 *
 * @param {object} part  part node of an Assembly
 * @returns {boolean} true when a surface was promoted
 */
export function unshroudAeroSurface(part) {
  const caps = part?.capabilities;
  if (!caps || caps.shroudedAeroSurface === undefined || caps.aeroSurface !== undefined) return false;
  part.capabilities = Object.freeze({ ...caps, aeroSurface: caps.shroudedAeroSurface });
  return true;
}

/**
 * Inverse of unshroudAeroSurface for snapshot topology reconciliation: hide a surface again when
 * it was exposed purely by a separation detach and still matches its shrouded original.
 */
export function reshroudAeroSurface(part) {
  const caps = part?.capabilities;
  if (!caps || caps.shroudedAeroSurface === undefined || caps.aeroSurface === undefined) return false;
  if (caps.aeroSurface !== caps.shroudedAeroSurface) return false;
  const { aeroSurface: _removed, ...rest } = caps;
  part.capabilities = Object.freeze(rest);
  return true;
}

function applyLinearAndAngularImpulse(body, impulseEci, applicationPointEci, sign) {
  const arm = Float64Array.of(
    applicationPointEci[0] - body.r[0],
    applicationPointEci[1] - body.r[1],
    applicationPointEci[2] - body.r[2],
  );
  const j = Float64Array.of(sign * impulseEci[0], sign * impulseEci[1], sign * impulseEci[2]);
  for (let i = 0; i < 3; i += 1) body.v[i] += j[i] / body.mass;
  // Angular impulse about the body COM: L_body = R(q)^T (arm x J).
  const angularEci = cross(arm, j);
  const angularBody = quat.rotateInverse(new Float64Array(3), body.q, angularEci);
  const deltaW = mat3.mulVec(new Float64Array(3), body.inertiaInv, angularBody);
  for (let i = 0; i < 3; i += 1) body.w[i] += deltaW[i];
}

/**
 * Detach the subtree rooted at `partId` from `parentBody` and create a new body for it.
 *
 * @param {object} sim
 * @param {object} parentBody            body in sim.state
 * @param {string} partId                non-root part id inside parentBody.assembly
 * @param {object} [options]
 * @param {number} [options.impulseNs=0] equal-and-opposite impulse magnitude [N s]
 * @param {number[]} [options.direction] unit/any direction in the PARENT ROOT frame
 * @param {number[]} [options.directionBody] direction in the parent BODY axes
 * @param {number[]} [options.directionEci] direction in ECI
 * @param {object} [options.pusher]      pusher data record (see resolveImpulse)
 * @param {number} [options.deltaV]      requested relative separation speed [m/s]
 * @param {number[]} [options.applicationPoint] impulse application point in the parent root frame
 * @param {number[]} [options.applicationPointEci]
 * @param {object} [options.feed]        vehicle feed; detached tank targets are rebound to their part
 * @param {string} [options.childId]     override the generated child body id
 * @returns {{parent:object, child:object, placement:object, stage:string|null,
 *            impulse:object, check:object}}
 */
export function separateSubtree(sim, parentBody, partId, options = {}) {
  if (!sim || !sim.state || !sim.state.bodies) fail('bad_sim', 'separateSubtree: pass a simulation');
  const body = getBody(sim.state, parentBody?.id);
  if (body.constraint) fail('constrained_body', `cannot separate from body "${body.id}" while a constraint is active`);
  if (!body.assembly) fail('no_assembly', `body "${body.id}" has no assembly`);
  const part = body.assembly.get(partId);
  if (part === body.assembly.root) fail('root_part', `cannot detach the root part "${partId}"; separate the other side instead`);

  const before = captureSystem(sim);
  const qParent = Float64Array.from(body.q);
  const wParent = Float64Array.from(body.w);
  const rOld = Float64Array.from(body.r);
  const vOld = Float64Array.from(body.v);
  const rootEci = rootPositionEci(new Float64Array(3), body);
  const omegaEci = quat.rotate(new Float64Array(3), body.q, body.w);
  const parentMassBefore = body.mass;

  const { assembly: childAssembly, placement, attachment } = body.assembly.detach(partId);
  refreshMassProperties(body);

  // Parent COM after the mass shift, at the same root position and orientation.
  const parentComRootEci = quat.rotate(new Float64Array(3), qParent, body.comRoot);
  const rParentNew = Float64Array.of(
    rootEci[0] + parentComRootEci[0],
    rootEci[1] + parentComRootEci[1],
    rootEci[2] + parentComRootEci[2],
  );
  // The parent COM moved inside the fixed root frame: move the body's COM there and re-derive
  // its velocity from the same rigid-body field. No body is teleported.
  const parentArm = Float64Array.of(rParentNew[0] - rOld[0], rParentNew[1] - rOld[1], rParentNew[2] - rOld[2]);
  const parentDeltaV = cross(omegaEci, parentArm);
  body.r.set(rParentNew);
  for (let i = 0; i < 3; i += 1) body.v[i] = vOld[i] + parentDeltaV[i];

  // Child COM and velocity from the same rigid-body field.
  const childProps = childAssembly.massProperties();
  if (childProps.status !== 'ok') fail('bad_mass', `detached subtree "${partId}" mass status is ${childProps.status}`);
  const childComRootLocal = Float64Array.from(childProps.centerOfMass);
  const childComInParent = quat.rotate(new Float64Array(3), placement.orientation, childComRootLocal);
  for (let i = 0; i < 3; i += 1) childComInParent[i] += placement.position[i];
  const childComRootEci = quat.rotate(new Float64Array(3), qParent, childComInParent);
  const rChild = Float64Array.of(
    rootEci[0] + childComRootEci[0],
    rootEci[1] + childComRootEci[1],
    rootEci[2] + childComRootEci[2],
  );
  const childArm = Float64Array.of(rChild[0] - rOld[0], rChild[1] - rOld[1], rChild[2] - rOld[2]);
  const childDeltaV = cross(omegaEci, childArm);
  const vChild = Float64Array.of(vOld[0] + childDeltaV[0], vOld[1] + childDeltaV[1], vOld[2] + childDeltaV[2]);
  const qChild = quat.multiply(new Float64Array(4), qParent, placement.orientation);
  quat.renormalize(qChild, qChild);
  const wChild = quat.rotateInverse(new Float64Array(3), placement.orientation, wParent);

  const id = options.childId ?? childBodyId(body.id, partId);
  const child = createBody({
    id,
    assembly: childAssembly,
    r: rChild,
    v: vChild,
    q: qChild,
    w: wChild,
    massScale: body.massScale ?? 1,
  });

  // G12: the detached piece flies in the freestream, so a latent surface on its root (the stage-2
  // engine skirt once it leaves the interstage, a payload adapter once the fairing is gone) becomes
  // active. Shrouded structures deeper inside the piece stay latent.
  unshroudAeroSurface(childAssembly.root);

  // Equal-and-opposite impulse at one point -> total linear and angular momentum unchanged.
  const { impulseNs, direction } = resolveImpulse(options, {
    parentMass: body.mass,
    childMass: child.mass,
    qParent,
  });
  const impulseEci = Float64Array.of(direction[0] * impulseNs, direction[1] * impulseNs, direction[2] * impulseNs);
  let applicationEci = null;
  if (impulseNs > 0) {
    if (options.applicationPointEci !== undefined) {
      if (!finite3(options.applicationPointEci)) fail('bad_impulse', 'applicationPointEci must be 3 finite numbers');
      applicationEci = Float64Array.from(options.applicationPointEci);
    } else {
      const pointRoot = options.applicationPoint ?? placement.position;
      if (!finite3(pointRoot)) fail('bad_impulse', 'applicationPoint must be 3 finite numbers in the parent root frame');
      applicationEci = quat.rotate(new Float64Array(3), qParent, pointRoot);
      for (let i = 0; i < 3; i += 1) applicationEci[i] += rootEci[i];
    }
    // Parent gets -J, child gets +J.
    applyLinearAndAngularImpulse(body, impulseEci, applicationEci, -1);
    applyLinearAndAngularImpulse(child, impulseEci, applicationEci, +1);
  }

  validateBody(body);
  addBody(sim.state, child);

  // A detached tank part still has the same feed tank id; rebind its invalidation target to the
  // part object so feed.tick() invalidates the CHILD assembly, not the old parent assembly.
  if (options.feed && typeof options.feed.bindMassTarget === 'function') {
    for (const node of childAssembly.nodes.values()) {
      if (node.capabilities?.propellantTank) options.feed.bindMassTarget(node.id, { part: node });
    }
  }

  // ZADS-5D: propellant/routing lines cannot cross body boundaries after separation.
  let severedRoutes = [];
  if (options.feed && typeof options.feed.severCrossBodyRoutes === 'function') {
    const partSets = [...sim.state.bodies.values()]
      .filter((b) => b.assembly)
      .map((b) => new Set(b.assembly.nodes.keys()));
    severedRoutes = options.feed.severCrossBodyRoutes(partSets);
  }

  const after = captureSystem(sim);
  return {
    parent: body,
    child,
    placement,
    attachment,
    stage: stageOf(part),
    parentMassBefore,
    impulse: Object.freeze({ impulseNs, direction: Float64Array.from(direction) }),
    check: checkConservation(before, after, { toleranceRel: options.toleranceRel }),
    severedRoutes,
  };
}

/**
 * Detach every top-level part of `stageId`.
 *
 * If the stage region CONTAINS the assembly root (a lower stage), the complement is separated:
 * every direct child leaving the region becomes a body. The returned `activeBody` is then the
 * detached continuation piece with the greatest +Z root offset (the upper stack, not a radial
 * booster). If the stage region does NOT contain the root (a booster/fairing region), only that
 * region is detached and the parent stays active.
 *
 * @returns {{parent:object, detached:object[], activeBody:object, separation:string}}
 */
export function separateStage(sim, parentBody, stageId, options = {}) {
  const body = getBody(sim.state, parentBody?.id);
  if (typeof stageId !== 'string' || stageId.length === 0) fail('bad_stage', 'separateStage: stageId must be a non-empty string');
  if (!body.assembly) fail('no_assembly', `body "${body.id}" has no assembly`);
  const top = topmostPartsOfStage(body.assembly, stageId);
  if (top.length === 0) fail('unknown_stage', `body "${body.id}" has no attached stage "${stageId}"`);

  const containsRoot = top.some((part) => part === body.assembly.root);
  if (!containsRoot) {
    const detached = top.map((part) => separateSubtree(sim, body, part.id, options));
    return { parent: body, detached, activeBody: body, separation: 'subtree' };
  }

  // The requested stage owns the root: detach every subtree crossing out of the region.
  const boundary = [];
  const seen = new Set();
  for (const part of body.assembly.nodes.values()) {
    if (stageOf(part) !== stageId) continue;
    for (const child of part.children.values()) {
      if (stageOf(child) === stageId || seen.has(child.id)) continue;
      seen.add(child.id);
      boundary.push(child);
    }
  }
  if (boundary.length === 0) fail('no_boundary', `stage "${stageId}" has no attached continuation to separate`);
  const detached = boundary.map((child) => separateSubtree(sim, body, child.id, options));
  // The upper stack has the largest root-frame +Z offset; radial boosters sit near z = 0.
  let activeBody = detached[0].child;
  let bestZ = detached[0].placement.position[2];
  for (let i = 1; i < detached.length; i += 1) {
    const z = detached[i].placement.position[2];
    if (z > bestZ) { bestZ = z; activeBody = detached[i].child; }
  }
  return { parent: body, detached, activeBody, separation: 'complement' };
}

/**
 * Detach every top-level part matching `predicate` (e.g. kind === 'fairing') into its own body.
 * The parent stays active.
 */
export function separateParts(sim, parentBody, predicate, options = {}) {
  const body = getBody(sim.state, parentBody?.id);
  if (!body.assembly) fail('no_assembly', `body "${body.id}" has no assembly`);
  const parts = topmostParts(body.assembly, predicate);
  // G12: remember what the detached parts were shielding BEFORE they leave. A detached part loses
  // its `parent` pointer and the host's child list shrinks, so the hosts are captured here.
  const hosts = [];
  for (const part of parts) {
    if (part.kind === 'fairing' && part.parent && !hosts.includes(part.parent)) hosts.push(part.parent);
  }
  const detached = parts.map((part) => separateSubtree(sim, body, part.id, options));
  // G12: the fairing halves are gone, so the adapter that carried them and the payload it carries
  // are exposed to the freestream.
  for (const host of hosts) {
    unshroudAeroSurface(host);
    for (const child of host.children.values()) unshroudAeroSurface(child);
  }
  return { parent: body, detached, activeBody: body };
}
