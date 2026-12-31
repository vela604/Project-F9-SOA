// Simulation state (S11): bodies keyed by stable ids, validation, mass-property refresh, canonical hash.
//
// ---- Conventions (shared with core.js) --------------------------------------------------------
// Frame      Physics runs in ECI (Plan D05). No rotating-frame terms are ever added to the equations.
// Position   body.r is the position of the body's CENTRE OF MASS in ECI [m]; body.v is the COM velocity in ECI [m/s].
// Attitude   body.q is a unit quaternion [w, x, y, z] mapping BODY axes to ECI (v_eci = R(q) v_body). The body axes
//            are the assembly ROOT-part axes (the S10 convention: +Z toward the nose).
// Rates      body.w is the angular velocity of the body w.r.t. ECI, expressed in BODY axes [rad/s].
// Mass       body.mass [kg]; body.comRoot is the COM in root-frame coordinates [m] (the root origin is NOT the COM);
//            body.inertia / body.inertiaInv are the full 3x3 tensor about the COM in body axes (row-major, length 9).
//            Root-origin position in ECI = r - R(q) comRoot (rootPositionEci).
// Time       state.tick is an integer; seconds are derived with SECONDS(tick) from constants.js.
// Bodies     state.bodies is a Map keyed by id; iteration order is insertion order and is the order every system uses.

import { DEFAULTS, SECONDS } from '../config/constants.js';
import * as quat from '../math/quat.js';
import * as mat3 from '../math/mat3.js';

export class SimStateError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SimStateError';
    this.code = code;
  }
}
const fail = (code, message) => {
  throw new SimStateError(code, message);
};

const finiteVec = (v, n) => (Array.isArray(v) || ArrayBuffer.isView(v)) && v.length === n && Array.from(v).every((x) => typeof x === 'number' && Number.isFinite(x));
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Same id rule as assembly parts: non-empty, no surrounding whitespace, no "/". */
export function validateBodyId(id) {
  if (typeof id !== 'string' || id.length === 0 || id.trim() !== id || id.includes('/')) {
    fail('bad_id', `body id must be a non-empty string without surrounding whitespace or "/", got ${String(id)}`);
  }
  return id;
}

/** @param {{tick?:number, theta0?:number}} [options] theta0: Earth rotation angle at tick 0 [rad]. */
export function createSimState({ tick = 0, theta0 = 0 } = {}) {
  if (!Number.isSafeInteger(tick)) fail('bad_tick', `tick must be a safe integer, got ${tick}`);
  if (!Number.isFinite(theta0)) fail('bad_theta0', `theta0 must be finite, got ${theta0}`);
  return { tick, theta0, bodies: new Map(), groundState: null };
}

export const simTime = (state) => SECONDS(state.tick);

function setMassProperties(body, props, label) {
  const { mass, centerOfMass, inertia } = props;
  if (!(typeof mass === 'number' && Number.isFinite(mass) && mass > 0)) fail('bad_mass', `${label}: mass must be a finite number > 0, got ${mass}`);
  if (!finiteVec(centerOfMass, 3)) fail('bad_mass', `${label}: centerOfMass must be 3 finite numbers`);
  if (!finiteVec(inertia, 9)) fail('bad_mass', `${label}: inertia must be 9 finite numbers (row-major 3x3 about the COM)`);
  const tensor = Float64Array.from(inertia);
  // Scale-aware symmetry: full-scale vehicles have O(1e8-1e9) kg m^2 inertia terms, where a few
  // ULP of round-off after R I R^T or a parallel-axis shift is far above an absolute 1e-9. The
  // relative term is matched to vehicle/massprops.js. After the check the tensor is symmetrised
  // exactly, so the stored body.inertia is bit-symmetric.
  const scale = Math.abs(tensor[0]) + Math.abs(tensor[4]) + Math.abs(tensor[8]);
  if (!mat3.isSymmetric(tensor, DEFAULTS.tolerance.relative * Math.max(1, scale))) {
    fail('bad_mass', `${label}: inertia tensor must be symmetric`);
  }
  const m01 = (tensor[1] + tensor[3]) / 2;
  const m02 = (tensor[2] + tensor[6]) / 2;
  const m12 = (tensor[5] + tensor[7]) / 2;
  tensor[1] = m01; tensor[3] = m01;
  tensor[2] = m02; tensor[6] = m02;
  tensor[5] = m12; tensor[7] = m12;
  const inverse = mat3.invert(mat3.create(), tensor); // throws on a singular tensor
  body.mass = mass;
  body.comRoot = Float64Array.from(centerOfMass);
  body.inertia = tensor;
  body.inertiaInv = inverse;
}

/**
 * Re-read mass, COM and the full inertia tensor from the body's assembly (S10 API: assembly.massProperties()).
 * Bodies without an assembly keep the properties they were created with. Call after any assembly mutation;
 * core.js also calls it automatically when assembly.revision changes.
 */
export function refreshMassProperties(body) {
  if (!body.assembly) return body;
  const props = body.assembly.massProperties();
  if (props.status !== 'ok') fail('bad_mass', `body "${body.id}": assembly mass status is ${props.status}`);
  setMassProperties(body, props, `body "${body.id}"`);
  const scale = Number.isFinite(body.massScale) && body.massScale > 0 ? body.massScale : 1;
  if (scale !== 1) {
    body.mass *= scale;
    for (let i = 0; i < 9; i += 1) body.inertia[i] *= scale;
    body.inertiaInv = mat3.invert(mat3.create(), body.inertia);
  }
  body.massRevision = body.assembly.revision;
  return body;
}

/**
 * Create a body.
 * @param {object} spec
 * @param {string} spec.id
 * @param {object} [spec.assembly]  S10 assembly (preferred: mass properties and engines come from it)
 * @param {{mass:number, centerOfMass:ArrayLike<number>, inertia:ArrayLike<number>}} [spec.massProperties]  explicit properties when there is no assembly
 * @param {ArrayLike<number>} spec.r  COM position, ECI [m]
 * @param {ArrayLike<number>} spec.v  COM velocity, ECI [m/s]
 * @param {ArrayLike<number>} [spec.q=[1,0,0,0]]  body -> ECI
 * @param {ArrayLike<number>} [spec.w=[0,0,0]]  body-axes rates [rad/s]
 */
export function createBody(spec) {
  if (!isObject(spec)) fail('bad_spec', 'body spec must be an object');
  const body = {
    id: validateBodyId(spec.id),
    assembly: spec.assembly ?? null,
    mass: 0,
    comRoot: new Float64Array(3),
    inertia: mat3.create(),
    inertiaInv: mat3.create(),
    massScale: 1,
    massRevision: -1,
    r: new Float64Array(3),
    v: new Float64Array(3),
    q: Float64Array.of(1, 0, 0, 0),
    w: new Float64Array(3),
    constraint: null,
    cache: null,
  };
  const label = `body "${body.id}"`;
  if (spec.massScale !== undefined) {
    if (!(typeof spec.massScale === 'number' && Number.isFinite(spec.massScale) && spec.massScale > 0)) {
      fail('bad_mass', `${label}: massScale must be a finite number > 0, got ${String(spec.massScale)}`);
    }
    body.massScale = spec.massScale;
  }
  if (!finiteVec(spec.r, 3)) fail('bad_state', `${label}: r must be 3 finite numbers`);
  if (!finiteVec(spec.v, 3)) fail('bad_state', `${label}: v must be 3 finite numbers`);
  body.r.set(spec.r);
  body.v.set(spec.v);
  if (spec.q !== undefined) {
    if (!finiteVec(spec.q, 4)) fail('bad_state', `${label}: q must be 4 finite numbers`);
    body.q.set(quat.normalize(new Float64Array(4), spec.q));
  }
  if (spec.w !== undefined) {
    if (!finiteVec(spec.w, 3)) fail('bad_state', `${label}: w must be 3 finite numbers`);
    body.w.set(spec.w);
  }
  if (body.assembly) refreshMassProperties(body);
  else if (spec.massProperties) setMassProperties(body, spec.massProperties, label);
  else fail('bad_spec', `${label}: give an assembly or massProperties`);
  return body;
}

/** Throws SimStateError unless every number is finite, q is unit and mass properties are valid. */
export function validateBody(body) {
  const label = `body "${body.id}"`;
  validateBodyId(body.id);
  if (!finiteVec(body.r, 3) || !finiteVec(body.v, 3) || !finiteVec(body.w, 3)) fail('non_finite', `${label}: r, v or w is not finite`);
  if (!finiteVec(body.q, 4)) fail('non_finite', `${label}: q is not finite`);
  if (!quat.isUnit(body.q)) fail('bad_quaternion', `${label}: |q| = ${quat.norm(body.q)} is not 1 within tolerance`);
  if (!(body.mass > 0) || !finiteVec(body.comRoot, 3) || !finiteVec(body.inertia, 9) || !finiteVec(body.inertiaInv, 9)) fail('bad_mass', `${label}: invalid mass properties`);
  return body;
}

export function addBody(state, body) {
  validateBody(body);
  if (state.bodies.has(body.id)) fail('duplicate_id', `a body with id "${body.id}" already exists`);
  state.bodies.set(body.id, body);
  return body;
}

export function getBody(state, id) {
  const body = state.bodies.get(id);
  if (!body) fail('unknown_body', `no body with id "${String(id)}"`);
  return body;
}

export function removeBody(state, id) {
  getBody(state, id);
  state.bodies.delete(id);
}

/** Root-part origin in ECI: r - R(q) comRoot. `out` must not alias body.r. */
export function rootPositionEci(out, body) {
  quat.rotate(out, body.q, body.comRoot);
  out[0] = body.r[0] - out[0];
  out[1] = body.r[1] - out[1];
  out[2] = body.r[2] - out[2];
  return out;
}

// ---- canonical hash -------------------------------------------------------------------------------------
// FNV-1a over the IEEE-754 bit patterns, two independent 32-bit lanes (64 bits in total). Bodies are visited in
// sorted-id order, so the hash does not depend on insertion order; -0 is folded into +0.

const FNV_PRIME = 0x01000193;
const LANE_OFFSETS = Object.freeze([0x811c9dc5, 0x9747b28c]);
const _f64 = new Float64Array(1);
const _u32 = new Uint32Array(_f64.buffer);

function mix(lanes, word) {
  for (let i = 0; i < lanes.length; i += 1) lanes[i] = Math.imul(lanes[i] ^ (word + i), FNV_PRIME) >>> 0;
}
function mixNumber(lanes, x) {
  _f64[0] = x === 0 ? 0 : x;
  mix(lanes, _u32[0]);
  mix(lanes, _u32[1]);
}
function mixString(lanes, text) {
  for (let i = 0; i < text.length; i += 1) mix(lanes, text.charCodeAt(i));
  mix(lanes, 0xff);
}

/** Deterministic 16-hex-digit digest of tick, theta0 and every body's id, r, v, q, w, mass, COM and inertia. */
export function hashState(state) {
  const lanes = [...LANE_OFFSETS];
  mixNumber(lanes, state.tick);
  mixNumber(lanes, state.theta0);
  for (const id of [...state.bodies.keys()].sort()) {
    const b = state.bodies.get(id);
    mixString(lanes, id);
    for (const arr of [b.r, b.v, b.q, b.w]) for (let i = 0; i < arr.length; i += 1) mixNumber(lanes, arr[i]);
    mixNumber(lanes, b.mass);
    // COM and inertia belong to the state: a propellant drain that shifts either must change the hash.
    for (let i = 0; i < 3; i += 1) mixNumber(lanes, b.comRoot[i]);
    for (let i = 0; i < 9; i += 1) mixNumber(lanes, b.inertia[i]);
  }
  return lanes.map((l) => l.toString(16).padStart(8, '0')).join('');
}


/**
 * Feed any JSON-like value into the 64-bit FNV-1a lanes used by hashState / hashFullState.
 * Object keys are visited in sorted code-unit order; -0 folds to +0; numbers hash by IEEE-754 bits.
 */
export function mixCanonicalValue(lanes, value) {
  if (value === null || value === undefined) { mix(lanes, 0x01); return; }
  if (typeof value === 'boolean') { mix(lanes, value ? 0x02 : 0x03); return; }
  if (typeof value === 'number') {
    mix(lanes, 0x04);
    if (Number.isFinite(value)) mixNumber(lanes, value);
    else mix(lanes, 0x05);
    return;
  }
  if (typeof value === 'string') { mix(lanes, 0x06); mixString(lanes, value); return; }
  if (Array.isArray(value)) {
    mix(lanes, 0x07);
    mix(lanes, value.length);
    for (const item of value) mixCanonicalValue(lanes, item);
    return;
  }
  if (typeof value === 'object') {
    mix(lanes, 0x08);
    const keys = Object.keys(value).sort();
    mix(lanes, keys.length);
    for (const key of keys) {
      mixString(lanes, key);
      mixCanonicalValue(lanes, value[key]);
    }
    return;
  }
  mix(lanes, 0x09);
  mixString(lanes, String(value));
}

const canonicalObject = (value) => JSON.parse(JSON.stringify(value));

/**
 * ZADS-5D (D1): deterministic full-state digest covering everything outside `sim.state` that
 * changes the future trajectory: session control/gimbal state, engine delivery, feed tanks and
 * routes, hardware actuators/RCS propellant, contact tracker, event latches, bus queue and the
 * run manifest hash. `hashState(sim.state)` remains the canonical body-state-only digest.
 */
export function hashFullState(session, manifest = null) {
  if (!session || !session.sim || !session.sim.state) throw new TypeError('hashFullState: pass a flight session');
  const sim = session.sim;
  const lanes = [...LANE_OFFSETS];
  mixString(lanes, hashState(sim.state));
  mixString(lanes, String(session.activeBodyId ?? session.activeBody?.id ?? ''));
  mixNumber(lanes, Number.isFinite(session.timeScale) ? session.timeScale : 1);

  const controls = session.controls instanceof Map
    ? [...session.controls.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    : [];
  mixNumber(lanes, controls.length);
  for (const [partId, c] of controls) {
    mixString(lanes, partId);
    const cmd = c?.command ?? {};
    const st = c?.state ?? {};
    const gimbal = (axis) => (axis ? {
      position: axis.state?.position ?? 0,
      velocity: axis.state?.velocity ?? 0,
      target: axis.target ?? 0,
    } : null);
    mixCanonicalValue(lanes, {
      phase: st.phase ?? 'off',
      massFlowFraction: st.massFlowFraction ?? 0,
      ignitionsUsed: st.ignitionsUsed ?? 0,
      phaseTimeS: st.phaseTimeS ?? 0,
      failed: c?.failed === true,
      run: cmd.run === true,
      throttle: cmd.throttle ?? 0,
      pitchTarget: c?.pitchTarget ?? 0,
      yawTarget: c?.yawTarget ?? 0,
      pitch: gimbal(c?.pitch),
      yaw: gimbal(c?.yaw),
    });
  }

  const delivery = sim.engineDelivery instanceof Map
    ? [...sim.engineDelivery.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    : [];
  mixCanonicalValue(lanes, delivery);
  mixCanonicalValue(lanes, session.feed?.exportState ? canonicalObject(session.feed.exportState()) : null);
  mixCanonicalValue(lanes, session.hardware?.exportState ? canonicalObject(session.hardware.exportState()) : null);
  const trackerState = session.contactTracker?.exportState ? session.contactTracker.exportState() : null;
  mixCanonicalValue(lanes, trackerState ? canonicalObject(trackerState) : null);
  const contactSolverState = sim.contactSolverState?.exportState ? sim.contactSolverState.exportState() : null;
  if (contactSolverState !== null && contactSolverState !== undefined) {
    mixCanonicalValue(lanes, canonicalObject(contactSolverState));
  }
  // Slosh / parachute state is mixed only once it exists, so untouched runs keep their digests.
  const exported = session.exportState ? session.exportState() : null;
  if (exported?.slosh?.tanks.length) mixCanonicalValue(lanes, canonicalObject(exported.slosh));
  if (exported?.parachute?.chutes.length) mixCanonicalValue(lanes, canonicalObject(exported.parachute));
  const events = session.events;
  const eventBodies = events?.exportState ? events.exportState().bodies : null;
  mixCanonicalValue(lanes, {
    logLength: events?.log ? events.log.length : 0,
    bodies: eventBodies ? canonicalObject(eventBodies) : null,
    mecoLogged: session.mecoLogged instanceof Set ? [...session.mecoLogged].sort() : [],
    mecoCounts: session.mecoCounts instanceof Map
      ? [...session.mecoCounts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      : [],
  });
  const busState = session.bus ? {
    currentTick: session.bus.currentTick,
    pending: [...session.bus.pending].sort((a, b) => (a.tick - b.tick) || (a.seq - b.seq)),
  } : null;
  mixCanonicalValue(lanes, busState);
  // ZADS-5E (B7): hash non-null GNC states only. A no-op GNC whose exportState() is null leaves
  // the digest bit-identical to a session with no GNC registered at all.
  const gncEntries = [];
  if (session.gncRegistry instanceof Map) {
    for (const [bodyId, entry] of [...session.gncRegistry.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
      let state = null;
      try { state = entry?.instance?.exportState?.(); } catch { state = undefined; }
      const ackBuffer = Array.isArray(entry?.ackBuffer) && entry.ackBuffer.length > 0
        ? canonicalObject(entry.ackBuffer)
        : null;
      if ((state !== null && state !== undefined) || ackBuffer !== null) {
        gncEntries.push({
          bodyId,
          id: entry?.instance?.id ?? null,
          state: state === null || state === undefined ? null : canonicalObject(state),
          periodTicks: entry?.periodTicks ?? 1,
          phaseTicks: entry?.phaseTicks ?? 0,
          ...(ackBuffer !== null ? { ackBuffer } : {}),
        });
      }
    }
  }
  if (gncEntries.length > 0) {
    mixCanonicalValue(lanes, gncEntries);
  }
  if (sim.state.groundState !== null && sim.state.groundState !== undefined) {
    mixCanonicalValue(lanes, canonicalObject(sim.state.groundState));
  }
  mixString(lanes, String(manifest?.hash ?? sim.manifest?.hash ?? ''));
  return lanes.map((l) => l.toString(16).padStart(8, '0')).join('');
}
