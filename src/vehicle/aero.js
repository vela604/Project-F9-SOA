/**
 * Vehicle aerodynamics (S09, Plan §4.6): aggregate force and moment of every aero surface in an assembly.
 *
 * DISCOVERY  Surfaces are found by walking `assembly.nodes` and reading each part's
 *            `capabilities.aeroSurface` (one surface or an array, from createAeroSurface()). Nothing here looks
 *            at part ids, kinds or roles: attach a part carrying the capability and its load appears; detach the
 *            subtree and it disappears. Surface key = `${partId}/${surfaceId}` (stable, unique), results are
 *            ordered by key so sums are deterministic.
 * FRAMES     The body frame is the assembly ROOT frame (assembly +z forward). Each surface pose =
 *            part pose (assembly.transformOf) composed with the surface `frame`. Force and moment are returned
 *            in the body frame. The air-relative input is the VEHICLE VELOCITY relative to the air, in the body
 *            frame, v = v_vehicle - v_wind: wind, atmosphere and body attitude are the CALLER's job (physics tick).
 *            Sign/axis conventions of the per-surface load are in aero-surfaces.js (header).
 * MOMENTS    Moment is about `momentReference` [m] (assembly frame; default the root origin): M = sum (cp_i - ref) x F_i.
 *            Surface loads carry no pure couple, so the wrench is exactly forces at points. Per-surface forces,
 *            application points and moments are returned so the wrench can be audited.
 * DRAG/LIFT  drag = -F . u (positive opposes the velocity), lift = F + drag*u (perpendicular to the velocity).
 *            CD = drag / (q * referenceArea) and CL = |lift| / (q * referenceArea) exist ONLY when the caller
 *            supplies `referenceArea` [m^2]: a vehicle-total coefficient is meaningless without its reference area,
 *            and it is echoed in the result.
 * CP         A set of forces generally has NO unique centre of pressure. The result reports the CENTRAL AXIS point
 *            nearest the moment reference, r = ref + (F x M) / |F|^2, together with the line direction F/|F| and
 *            the residual couple about that line, M_par = (F . M) F / |F|^2. When M_par = 0 every point of the line is
 *            a legitimate CP (the line of action); the point returned is the one closest to `momentReference`. It is
 *            null when the net force is zero or cancels to numerical noise.
 * SAFETY     Zero relative speed gives an exactly zero wrench and `status: 'no-relative-flow'`; angle of attack
 *            is derived with atan2 per surface, so 90 deg (and 0/180 deg) are regular. Coefficient evidence gaps
 *            and out-of-domain lookups are flagged per surface and summarised in `validity`:
 *            `allInDomain` is about clamping only; `allWithinEvidence` also requires every declared surface condition to be within evidence
 *            none was bridged across a Mach gap, i.e. every coefficient came from tabulated evidence.
 * COEFFICIENTS `coefficients` is null whenever it cannot be stated; `coefficientsReason` says why
 *            ('no referenceArea supplied' | 'zero dynamic pressure' | 'no relative flow'), never silent.
 */
import * as quat from '../math/quat.js';
import { DEFAULTS } from '../config/constants.js';
import { AeroError, GAP_POLICIES, DOMAIN_POLICIES, isAeroSurface, surfaceLoad } from '../parts/aero-surfaces.js';

const TOL_ABS = DEFAULTS.tolerance.absolute;
const fail = (code, message) => {
  throw new AeroError(code, message);
};
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const isVec3 = (v) => (Array.isArray(v) || ArrayBuffer.isView(v)) && v.length === 3 && Array.from(v).every(isNum);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);

export const AERO_CONVENTIONS = Object.freeze({
  bodyFrame: 'assembly root frame; +z forward',
  flowInput: 'vehicle velocity relative to the air, body frame, v = v_vehicle - v_wind',
  alpha: 'per surface: angle between the surface axis and the velocity, [0, pi], atan2 form',
  drag: 'positive when it opposes the velocity: drag = -F . u',
  moment: 'about momentReference, M = sum (cp_i - ref) x F_i, no pure couples',
  centerOfPressure: 'central-axis point nearest momentReference plus line direction and residual couple',
});

/**
 * Every aero surface in the assembly: [{ key, part, surface }] sorted by key.
 * @throws AeroError 'bad_assembly' | 'bad_capability' | 'duplicate_surface'
 */
export function collectAeroSurfaces(assembly) {
  if (!assembly || !(assembly.nodes instanceof Map) || typeof assembly.transformOf !== 'function') {
    fail('bad_assembly', 'collectAeroSurfaces: expected an Assembly (see vehicle/assembly.js)');
  }
  const out = [];
  const keys = new Set();
  for (const part of assembly.nodes.values()) {
    const cap = part.capabilities?.aeroSurface;
    if (cap === undefined || cap === null) continue;
    const list = Array.isArray(cap) ? cap : [cap];
    for (const surface of list) {
      if (!isAeroSurface(surface)) fail('bad_capability', `part "${part.id}": capabilities.aeroSurface must hold surfaces from createAeroSurface()`);
      const key = `${part.id}/${surface.id}`;
      if (keys.has(key)) fail('duplicate_surface', `part "${part.id}" holds two surfaces with id "${surface.id}"`);
      keys.add(key);
      out.push({ key, part, surface });
    }
  }
  out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return out;
}

function checkFlow(flow) {
  if (!isPlain(flow)) fail('bad_flow', 'flow must be an object { velocity, density, speedOfSound, viscosity? }');
  if (flow.omega !== undefined && !isVec3(flow.omega)) fail('bad_flow', 'flow.omega must be 3 finite numbers [rad/s] when given');
  if (!isVec3(flow.velocity)) fail('bad_flow', 'flow.velocity must be 3 finite numbers [m/s] (vehicle velocity relative to the air, body frame)');
  if (!isNum(flow.density) || flow.density < 0) fail('bad_flow', `flow.density must be finite and >= 0 [kg/m^3], got ${flow.density}`);
  if (!isNum(flow.speedOfSound) || !(flow.speedOfSound > 0)) fail('bad_flow', `flow.speedOfSound must be finite and > 0 [m/s], got ${flow.speedOfSound}`);
  if (flow.viscosity !== undefined && !(isNum(flow.viscosity) && flow.viscosity > 0)) fail('bad_flow', `flow.viscosity must be finite and > 0 [Pa s] when given, got ${flow.viscosity}`);
}

function checkOptions(options, surfaces) {
  if (!isPlain(options)) fail('bad_option', 'options must be an object');
  const ref = options.momentReference ?? [0, 0, 0];
  if (!isVec3(ref)) fail('bad_option', 'options.momentReference must be 3 finite numbers [m]');
  if (options.referenceArea !== undefined && !(isNum(options.referenceArea) && options.referenceArea > 0)) {
    fail('bad_option', `options.referenceArea must be a finite number > 0 [m^2], got ${options.referenceArea}`);
  }
  const gapPolicy = options.gapPolicy ?? 'bridge';
  const domainPolicy = options.domainPolicy ?? 'clamp';
  if (!GAP_POLICIES.includes(gapPolicy)) fail('bad_option', `options.gapPolicy must be one of ${GAP_POLICIES.join(', ')}`);
  if (!DOMAIN_POLICIES.includes(domainPolicy)) fail('bad_option', `options.domainPolicy must be one of ${DOMAIN_POLICIES.join(', ')}`);
  const deflections = options.deflections ?? {};
  if (!isPlain(deflections)) fail('bad_option', 'options.deflections must be an object { "partId/surfaceId": angle [rad] }');
  const known = new Set(surfaces.map((s) => s.key));
  for (const [key, value] of Object.entries(deflections)) {
    if (!known.has(key)) fail('unknown_surface', `options.deflections names unknown surface "${key}" (known: ${[...known].join(', ') || 'none'})`);
    if (!isNum(value)) fail('bad_option', `deflection for "${key}" must be a finite angle [rad]`);
  }
  const surfaceScales = options.surfaceScales ?? null;
  if (surfaceScales !== null && !isPlain(surfaceScales)) fail('bad_option', 'options.surfaceScales must be an object { "partId/surfaceId": factor }');
  return { ref: Float64Array.from(ref), gapPolicy, domainPolicy, deflections, referenceArea: options.referenceArea, surfaceScales };
}

/** Stations along an axisymmetric surface used to integrate the omega x r velocity. */
const DAMPING_STRIPS = 4;

/** Force and moment of one surface with every station seeing its own airspeed. */
function localFlowLoad({ surface, qs, cp, axis, ref, omega, velocity, density, speedOfSound, deflection, gapPolicy, domainPolicy }) {
  const strips = surface.model === 'axisymmetric' ? DAMPING_STRIPS : 1;
  const force = new Float64Array(3);
  const moment = new Float64Array(3);
  for (let k = 0; k < strips; k += 1) {
    const offset = ((k + 0.5) / strips - 0.5) * surface.referenceLength * (strips > 1 ? 1 : 0);
    const arm = Float64Array.of(
      cp[0] + offset * axis[0] - ref[0],
      cp[1] + offset * axis[1] - ref[1],
      cp[2] + offset * axis[2] - ref[2],
    );
    const spin = cross(omega, arm);
    const v = Float64Array.of(velocity[0] + spin[0], velocity[1] + spin[1], velocity[2] + spin[2]);
    const speed = Math.hypot(v[0], v[1], v[2]);
    if (!(speed > 0)) continue;
    const uLocal = quat.rotateInverse(new Float64Array(3), qs, v.map((x) => x / speed));
    const load = surfaceLoad(surface, { flowDirLocal: uLocal, mach: speed / speedOfSound, deflection, gapPolicy, domainPolicy });
    const f = quat.rotate(new Float64Array(3), qs, load.forcePerQ);
    const q = (0.5 * density * speed * speed) / strips;
    for (let i = 0; i < 3; i += 1) f[i] *= q;
    const m = cross(arm, f);
    for (let i = 0; i < 3; i += 1) {
      force[i] += f[i];
      moment[i] += m[i];
    }
  }
  return { force, moment };
}

const cross = (a, b) => Float64Array.of(a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/**
 * Aggregate aerodynamic wrench of an assembly.
 * @param {object} assembly vehicle/assembly.js Assembly
 * @param {{velocity:ArrayLike<number>, density:number, speedOfSound:number, viscosity?:number, omega?:ArrayLike<number>}} flow
 *        omega: body rates [rad/s]. When non-zero each surface sees the local velocity
 *        v + omega x (p - momentReference), strip-wise along axisymmetric bodies (rotational damping).
 * @param {{momentReference?:ArrayLike<number>, referenceArea?:number, deflections?:Object<string,number>,
 *          gapPolicy?:'bridge'|'refuse', domainPolicy?:'clamp'|'refuse'}} [options]
 *        deflections: planar surface deflection [rad] by surface key; unlisted surfaces are at 0.
 * @returns see the file header; `surfaces[i]` = { key, partId, surfaceId, kind, setId, alpha, alphaSigned, mach,
 *   reynolds, reynoldsOutsideEvidence, reynoldsEvidenceStatus, evidenceIssues, CA, CN, XCP, force, cp, moment, flags, inDomain, bridged, conditionsWithinEvidence, withinEvidence, evidence,
 *   confidence, spanwiseFlow } with force [N], cp [m] and moment [N m] in the body frame.
 */
export function computeVehicleAero(assembly, flow, options = {}) {
  checkFlow(flow);
  const surfaces = collectAeroSurfaces(assembly);
  const { ref, gapPolicy, domainPolicy, deflections, referenceArea, surfaceScales } = checkOptions(options, surfaces);
  const speed = Math.hypot(flow.velocity[0], flow.velocity[1], flow.velocity[2]);
  const q = 0.5 * flow.density * speed * speed;
  const mach = speed / flow.speedOfSound;
  const force = new Float64Array(3);
  const moment = new Float64Array(3);
  const records = [];
  let absForce = 0;

  const omega = flow.omega;
  const rotating = omega !== undefined && (omega[0] !== 0 || omega[1] !== 0 || omega[2] !== 0);
  if (speed === 0 && !rotating) {
    for (const s of surfaces) records.push(Object.freeze({ key: s.key, partId: s.part.id, surfaceId: s.surface.id, kind: s.surface.kind, force: new Float64Array(3), moment: new Float64Array(3), flags: Object.freeze(['no-relative-flow']) }));
    return Object.freeze({
      status: 'no-relative-flow',
      flow: Object.freeze({ speed, mach, dynamicPressure: 0 }),
      momentReference: ref,
      force,
      moment,
      drag: 0,
      lift: new Float64Array(3),
      liftMagnitude: 0,
      coefficients: null,
      coefficientsReason: 'no relative flow',
      centerOfPressure: null,
      centerOfPressureReason: 'no relative flow',
      surfaces: Object.freeze(records),
      validity: Object.freeze({ allInDomain: true, allWithinEvidence: true, outOfDomain: Object.freeze([]), bridged: Object.freeze([]), outsideEvidence: Object.freeze([]) }),
      conventions: AERO_CONVENTIONS,
    });
  }

  const u = speed > 0
    ? Float64Array.of(flow.velocity[0] / speed, flow.velocity[1] / speed, flow.velocity[2] / speed)
    : Float64Array.of(0, 0, 1);
  const outOfDomain = [];
  const bridged = [];
  const outsideEvidence = [];
  for (const { key, part, surface } of surfaces) {
    const pose = assembly.transformOf(part.id);
    const qs = quat.multiply(new Float64Array(4), pose.orientation, surface.frame.orientation);
    const n = Math.hypot(qs[0], qs[1], qs[2], qs[3]);
    for (let i = 0; i < 4; i += 1) qs[i] /= n;
    const origin = quat.rotate(new Float64Array(3), pose.orientation, surface.frame.position);
    for (let i = 0; i < 3; i += 1) origin[i] += pose.position[i];
    const uLocal = quat.rotateInverse(new Float64Array(3), qs, u);
    const load = surfaceLoad(surface, { flowDirLocal: uLocal, mach, deflection: deflections[key] ?? 0, gapPolicy, domainPolicy });
    const f = quat.rotate(new Float64Array(3), qs, load.forcePerQ);
    for (let i = 0; i < 3; i += 1) f[i] *= q;
    if (surfaceScales && isNum(surfaceScales[key])) {
      const scale = Math.max(0, surfaceScales[key]);
      for (let i = 0; i < 3; i += 1) f[i] *= scale;
    }
    const cp = quat.rotate(new Float64Array(3), qs, load.cp);
    for (let i = 0; i < 3; i += 1) cp[i] += origin[i];
    let m = cross(Float64Array.of(cp[0] - ref[0], cp[1] - ref[1], cp[2] - ref[2]), f);
    if (rotating) {
      const axis = quat.rotate(new Float64Array(3), qs, [0, 0, 1]);
      const scale = surfaceScales && isNum(surfaceScales[key]) ? Math.max(0, surfaceScales[key]) : 1;
      const local = localFlowLoad({
        surface, qs, cp, axis, ref, omega, velocity: flow.velocity, density: flow.density,
        speedOfSound: flow.speedOfSound, deflection: deflections[key] ?? 0, gapPolicy, domainPolicy,
      });
      for (let i = 0; i < 3; i += 1) f[i] = local.force[i] * scale;
      m = local.moment.map((x) => x * scale);
    }
    for (let i = 0; i < 3; i += 1) {
      force[i] += f[i];
      moment[i] += m[i];
    }
    absForce += Math.hypot(f[0], f[1], f[2]);
    const reynolds = flow.viscosity === undefined ? null : (flow.density * speed * surface.referenceLength) / flow.viscosity;
    const rr = load.reynoldsRange;
    const reynoldsOutside = reynolds !== null && rr !== null ? reynolds < rr[0] || reynolds > rr[1] : null;
    const evidenceIssues = [...load.evidenceIssues];
    let reynoldsEvidenceStatus = 'not-specified';
    if (rr !== null) {
      if (reynolds === null) {
        reynoldsEvidenceStatus = 'not-assessed';
        evidenceIssues.push('reynolds-not-assessed');
      } else if (reynoldsOutside) {
        reynoldsEvidenceStatus = 'outside';
        evidenceIssues.push('reynolds-outside-evidence');
      } else {
        reynoldsEvidenceStatus = 'within';
      }
    }
    const withinEvidence = load.withinEvidence && evidenceIssues.length === 0;
    const flags = [...new Set([...load.flags, ...evidenceIssues.map((issue) => `condition:${issue}`)])].sort();
    if (!load.inDomain) outOfDomain.push(key);
    if (load.bridged) bridged.push(key);
    if (!withinEvidence) outsideEvidence.push(key);
    records.push(Object.freeze({
      key,
      partId: part.id,
      surfaceId: surface.id,
      kind: surface.kind,
      setId: load.setId,
      alpha: load.alpha,
      alphaSigned: load.alphaSigned,
      mach,
      reynolds,
      reynoldsOutsideEvidence: reynoldsOutside,
      reynoldsEvidenceStatus,
      evidenceIssues: Object.freeze(evidenceIssues),
      CA: load.CA,
      CN: load.CN,
      XCP: load.XCP,
      force: f,
      cp,
      moment: m,
      flags: Object.freeze(flags),
      inDomain: load.inDomain,
      bridged: load.bridged,
      conditionsWithinEvidence: load.conditionsWithinEvidence && evidenceIssues.length === 0,
      withinEvidence,
      evidence: load.provenance.evidence,
      confidence: load.provenance.confidence,
      spanwiseFlow: load.spanwiseFlow,
    }));
  }

  const drag = -dot(force, u);
  const lift = Float64Array.of(force[0] + drag * u[0], force[1] + drag * u[1], force[2] + drag * u[2]);
  const liftMagnitude = Math.hypot(lift[0], lift[1], lift[2]);
  const coefficients = referenceArea !== undefined && q > 0
    ? Object.freeze({ referenceArea, CD: drag / (q * referenceArea), CL: liftMagnitude / (q * referenceArea) })
    : null;
  const coefficientsReason = coefficients !== null ? null : referenceArea === undefined ? 'no referenceArea supplied' : 'zero dynamic pressure';

  let centerOfPressure = null;
  let reason = null;
  const f2 = dot(force, force);
  if (!(absForce > 0)) reason = 'no aerodynamic force';
  else if (Math.sqrt(f2) <= TOL_ABS * absForce) reason = 'net force cancels to numerical noise';
  else {
    const fm = cross(force, moment);
    const point = Float64Array.of(ref[0] + fm[0] / f2, ref[1] + fm[1] / f2, ref[2] + fm[2] / f2);
    const fl = Math.sqrt(f2);
    const k = dot(force, moment) / f2;
    centerOfPressure = Object.freeze({
      point,
      direction: Float64Array.of(force[0] / fl, force[1] / fl, force[2] / fl),
      residualCouple: Float64Array.of(k * force[0], k * force[1], k * force[2]),
      definedBy: 'central axis point nearest momentReference',
    });
  }
  return Object.freeze({
    status: 'ok',
    flow: Object.freeze({ speed, mach, dynamicPressure: q }),
    momentReference: ref,
    force,
    moment,
    drag,
    lift,
    liftMagnitude,
    coefficients,
    coefficientsReason,
    centerOfPressure,
    centerOfPressureReason: reason,
    surfaces: Object.freeze(records),
    validity: Object.freeze({
      allInDomain: outOfDomain.length === 0,
      allWithinEvidence: outsideEvidence.length === 0,
      outOfDomain: Object.freeze(outOfDomain),
      bridged: Object.freeze(bridged),
      outsideEvidence: Object.freeze(outsideEvidence),
    }),
    conventions: AERO_CONVENTIONS,
  });
}
