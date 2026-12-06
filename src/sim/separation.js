// Separation: a subtree leaves an assembly and becomes an independent rigid body (S13, Plan §4.3).
//
// Physics, all inherited from the parent at the separation instant:
//   * detached root pose in ECI = parent root pose * detached placement (translation + rotation);
//   * the new body's COM is that pose applied to the detached assembly's own centre of mass;
//   * velocity at the new COM = v_parent + w_parent x (r_new - r_parent)   (rigid-body kinematics);
//   * attitude q_new = q_parent * placement.orientation; rates w_new = w_parent.
// No mass, momentum or angular velocity is invented: mass leaves the parent with the subtree.
//
// Optional separation impulse (the S13 "pusher" hook): the caller supplies a relative speed and a
// direction in the PARENT body axes. The detached body receives +dv and the parent the equal and
// opposite momentum, so total linear momentum is unchanged by construction.
//
// Every separation is checked before it is reported: total linear momentum and total mass across
// all bodies, before vs after. A violation beyond tolerance throws SeparationError (the run must
// not continue with a broken world).
//
// Wiring carried across the cut:
//   * feed: tanks of the subtree are rebound to the new assembly, so a committed draw invalidates
//     the right mass cache; their mass providers (issued by the feed) travel with the parts;
//   * propulsion: engine runtimes move to the new body id, keeping their state (a running MVac
//     keeps running);
//   * fairing halves, FH side boosters and the F9 upper stack are all just subtrees to this code.

import * as quat from '../math/quat.js';
import { addBody, createBody, getBody, refreshMassProperties, rootPositionEci, SimStateError } from './state.js';

export class SeparationError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'SeparationError';
    this.code = code;
    this.details = details;
  }
}
const fail = (code, message, details = null) => {
  throw new SeparationError(code, message, details);
};

const finite3 = (v) => (Array.isArray(v) || ArrayBuffer.isView(v)) && v.length === 3 && Array.from(v).every((x) => typeof x === 'number' && Number.isFinite(x));

/** Total mass and linear momentum (about the ECI origin) of every body, using fresh mass properties. */
export function bodyTotals(sim) {
  let mass = 0;
  const momentum = new Float64Array(3);
  for (const body of sim.state.bodies.values()) {
    const bodyMass = body.assembly ? body.assembly.massProperties().mass : body.mass;
    mass += bodyMass;
    for (let i = 0; i < 3; i += 1) momentum[i] += bodyMass * body.v[i];
  }
  return { mass, momentum };
}

const relError = (after, before) => Math.abs(after - before) / Math.max(1, Math.abs(after), Math.abs(before));

/** Subtree part ids of each tank/engine capability, used to rewire the feed and the plant. */
function capabilitiesIn(assembly, partId) {
  const tankIds = [];
  const engineIds = [];
  for (const id of assembly.subtreeIds(partId)) {
    const part = assembly.get(id);
    if (part.capabilities?.propellantTank) tankIds.push(id);
    if (part.capabilities?.resolvedEngine) engineIds.push(id);
  }
  return { tankIds, engineIds };
}

/**
 * Decide which subtree roots to detach when the parts tagged with `dropTags` leave the vehicle.
 * Two shapes occur in the shipped data:
 *   * dropped parts do NOT include the assembly root (FH side boosters, fairing halves): each
 *     maximal dropped subtree whose parent is not dropped is a separation target; the original
 *     body continues.
 *   * dropped parts include the root (F9/FH first stage): the parts that STAY form the upper
 *     stack attached below the root, so each root child that is not dropped is a target; the new
 *     body continues and the original body becomes the jettisoned stage.
 * @returns {{mode: 'children-leave'|'root-leaves', partIds: string[]}}
 */
export function planSeparation(assembly, dropTags) {
  if (!Array.isArray(dropTags) || dropTags.length === 0) throw new TypeError('planSeparation: dropTags must be a non-empty array');
  const dropped = (part) => dropTags.includes(part.capabilities?.stage);
  const root = assembly.root;
  if (!root) fail('empty_assembly', 'cannot separate an empty assembly');
  if (!dropped(root)) {
    const partIds = [];
    const visit = (part) => {
      if (dropped(part)) {
        partIds.push(part.id);
        return;
      }
      for (const child of part.children.values()) visit(child);
    };
    for (const child of root.children.values()) visit(child);
    return { mode: 'children-leave', partIds };
  }
  // The continuing stack can hang below dropped parts of the same stage tag (the F9 interstage is
  // tagged with the first stage): descend through dropped parts and take each first non-dropped
  // subtree as a separation target.
  const partIds = [];
  const find = (part) => {
    if (!dropped(part)) {
      partIds.push(part.id);
      return;
    }
    for (const child of part.children.values()) find(child);
  };
  for (const child of root.children.values()) find(child);
  return { mode: 'root-leaves', partIds };
}

export function createSeparationController({ feed = null, plant = null, toleranceRel = 1e-9 } = {}) {
  /**
   * Detach one subtree as a new body.
   * @param {object} sim
   * @param {{bodyId:string, partId:string, newBodyId:string, source?:string,
   *          impulse?:{dvMps:number, direction:ArrayLike<number>}}} options direction in parent body axes
   * @returns {{body:object, tankIds:string[], engineIds:string[], massErrorRel:number, momentumErrorRel:number}}
   */
  function separate(sim, { bodyId, partId, newBodyId, source = 'manual', impulse = null } = {}) {
    const parent = getBody(sim.state, bodyId);
    if (!parent.assembly) fail('no_assembly', `body "${bodyId}" has no assembly to separate`);
    if (sim.state.bodies.has(newBodyId)) fail('duplicate_body', `a body with id "${newBodyId}" already exists`);
    const assembly = parent.assembly;
    if (partId === assembly.root.id) fail('root_part', `cannot detach the root part "${partId}"; detach the continuing subtree instead`);

    let dv = null;
    if (impulse !== null) {
      if (typeof impulse !== 'object' || !Number.isFinite(impulse.dvMps) || impulse.dvMps < 0) fail('bad_impulse', 'impulse needs a finite dvMps >= 0');
      if (!finite3(impulse.direction)) fail('bad_impulse', 'impulse.direction must be 3 finite numbers');
      const norm = Math.hypot(...Array.from(impulse.direction));
      if (!(norm > 0)) fail('bad_impulse', 'impulse.direction must not be zero');
      dv = Float64Array.from(impulse.direction, (x) => (x / norm) * impulse.dvMps);
    }

    const { tankIds, engineIds } = capabilitiesIn(assembly, partId);
    const before = bodyTotals(sim);
    refreshMassProperties(parent);
    const parentMassBefore = parent.mass;
    const rOld = Float64Array.from(parent.r);
    const vOld = Float64Array.from(parent.v);
    // Root pose BEFORE the cut (both r and comRoot change exactly to keep this fixed).
    const rootEci = rootPositionEci(new Float64Array(3), parent);

    const { assembly: detached, placement } = assembly.detach(partId);
    refreshMassProperties(parent);

    // World pose of the detached root, then of its COM.
    const offset = quat.rotate(new Float64Array(3), parent.q, placement.position);
    const newRoot = new Float64Array(3);
    for (let i = 0; i < 3; i += 1) newRoot[i] = rootEci[i] + offset[i];
    const newQ = quat.normalize(new Float64Array(4), quat.multiply(new Float64Array(4), parent.q, placement.orientation));
    const detachedProps = detached.massProperties();
    const comOffset = quat.rotate(new Float64Array(3), newQ, detachedProps.centerOfMass);
    const rNew = new Float64Array(3);
    for (let i = 0; i < 3; i += 1) rNew[i] = newRoot[i] + comOffset[i];

    // Both parts keep the rigid-body velocity field of the parent at the instant of the cut.
    const omega = quat.rotate(new Float64Array(3), parent.q, parent.w);
    const velocityAt = (point) => {
      const dx = point[0] - rOld[0];
      const dy = point[1] - rOld[1];
      const dz = point[2] - rOld[2];
      return Float64Array.of(
        vOld[0] + (omega[1] * dz - omega[2] * dy),
        vOld[1] + (omega[2] * dx - omega[0] * dz),
        vOld[2] + (omega[0] * dy - omega[1] * dx),
      );
    };
    const vNew = velocityAt(rNew);

    // The parent's COM moved with the cut: keep its root pose fixed and re-derive r and v.
    const rParentNew = new Float64Array(3);
    const parentComOffset = quat.rotate(new Float64Array(3), parent.q, parent.comRoot);
    for (let i = 0; i < 3; i += 1) rParentNew[i] = rootEci[i] + parentComOffset[i];
    const vParentNew = velocityAt(rParentNew);
    parent.r.set(rParentNew);
    parent.v.set(vParentNew);

    const body = createBody({ id: newBodyId, assembly: detached, r: rNew, v: vNew, q: newQ, w: parent.w });
    addBody(sim.state, body);

    // Rigid-body kinematics conserve the pair's linear momentum by construction (the parent COM
    // moves by exactly the mass-weighted opposite of the detached COM). The totals check below
    // verifies that numerically.

    if (dv !== null) {
      const dvEci = quat.rotate(new Float64Array(3), parent.q, dv);
      for (let i = 0; i < 3; i += 1) body.v[i] += dvEci[i];
      const share = body.mass / Math.max(parentMassBefore - body.mass, Number.MIN_VALUE);
      for (let i = 0; i < 3; i += 1) parent.v[i] -= dvEci[i] * share;
    }

    // Rewire the cut: feed mass caches follow the tanks, engine runtimes follow the parts.
    if (feed !== null) for (const tankId of tankIds) feed.bindMassTarget(tankId, { assembly: detached, partId: tankId });
    if (plant !== null && engineIds.length > 0) plant.moveEngines(bodyId, newBodyId, engineIds);

    const after = bodyTotals(sim);
    const massErrorRel = relError(after.mass, before.mass);
    const momentumErrorRel = Math.hypot(after.momentum[0] - before.momentum[0], after.momentum[1] - before.momentum[1], after.momentum[2] - before.momentum[2])
      / Math.max(1, Math.hypot(...before.momentum));
    if (!(massErrorRel <= toleranceRel)) fail('mass_not_conserved', `separation mass error ${massErrorRel} exceeds ${toleranceRel}`, { massErrorRel });
    if (!(momentumErrorRel <= toleranceRel)) {
      fail('momentum_not_conserved', `separation momentum error ${momentumErrorRel} exceeds ${toleranceRel}`, {
        momentumErrorRel,
        before: { massKg: before.mass, momentum: Array.from(before.momentum) },
        after: { massKg: after.mass, momentum: Array.from(after.momentum) },
        parentMassKg: parent.mass, detachedMassKg: body.mass,
      });
    }

    sim.events?.emit('separation', {
      parentBodyId: bodyId, newBodyId, partId, source,
      detachedMassKg: body.mass, parentMassKg: parent.mass,
      relativeSpeedMps: dv === null ? 0 : impulse.dvMps,
      massErrorRel, momentumErrorRel,
    }, { tick: sim.state.tick, source: 'sim' });

    return { body, tankIds, engineIds, massErrorRel, momentumErrorRel };
  }

  const handlers = Object.freeze({
    'stage.separate': (command, sim) => {
      separate(sim, { ...command.payload, source: command.source });
    },
    'fairing.split': (command, sim) => {
      const { bodyId, partIds, newBodyIds } = command.payload;
      for (let i = 0; i < 2; i += 1) separate(sim, { bodyId, partId: partIds[i], newBodyId: newBodyIds[i], source: command.source });
    },
  });

  return Object.freeze({ separate, handlers });
}
