import { test, assert } from '../harness.mjs';
import { createAssembly } from '../../src/vehicle/assembly.js';
import { computeVehicleAero, collectAeroSurfaces, AERO_CONVENTIONS } from '../../src/vehicle/aero.js';
import {
  AeroError,
  createAeroSurface,
  plateSurface,
  flapSurface,
  cylinderSurface,
} from '../../src/parts/aero-surfaces.js';
import { newtonianCpMax } from '../../src/parts/aero-data.js';
import { closeArr, closeTo } from './helpers.mjs';

const H = Math.SQRT1_2;
const props = { mass: 1, centroidZ: 0, inertia: { Ixx: 1, Izz: 1 } };
const part = (id, kind, extra = {}) => ({ id, kind, massProperties: props, ...extra });
const rejects = (fn, code) => assert.throws(fn, (e) => e instanceof AeroError && e.code === code, `expected AeroError ${code}`);
const isZero = (v) => Array.from(v).every((x) => Object.is(x, 0));

// Mach 10 flow: speed 3400 m/s, speed of sound 340 m/s, density 0.01 kg/m^3.
const SPEED = 3400;
const SOS = 340;
const RHO = 0.01;
const Q = 0.5 * RHO * SPEED * SPEED;
const CP0 = newtonianCpMax(10);
const flow = (velocity, extra = {}) => ({ velocity, density: RHO, speedOfSound: SOS, ...extra });

const plate = (id, extra = {}) => plateSurface({ id, area: 2, chord: 1, ...extra }); // normal +x, chord +z, CP at mid chord
const F0 = Q * CP0 * 2; // broadside Newtonian plate force magnitude

function rootWith(surfaces, extra = {}) {
  return createAssembly({ root: part('core', 'stage', { capabilities: { aeroSurface: surfaces }, ...extra }) });
}

// --------------------------------------------------------------------------------- force, moment, frames

test('single surface: force opposes the velocity, CP at mid-chord, moment = r x F about the origin', () => {
  const a = rootWith(plate('p'));
  const r = computeVehicleAero(a, flow([SPEED, 0, 0]));
  assert.equal(r.status, 'ok');
  closeTo(r.flow.mach, 10, 1e-12);
  closeTo(r.flow.dynamicPressure, Q, 1e-12);
  closeArr(r.force, [-F0, 0, 0], 1e-9);
  // r = (0, 0, 0.5), F = (-F0, 0, 0): r x F = (0, -0.5 F0, 0)
  closeArr(r.moment, [0, -0.5 * F0, 0], 1e-9);
  closeTo(r.drag, F0, 1e-9);
  closeArr(r.lift, [0, 0, 0], 1e-9);
  assert.equal(r.surfaces.length, 1);
  const s = r.surfaces[0];
  assert.equal(s.key, 'core/p');
  closeArr(s.cp, [0, 0, 0.5], 1e-12);
  closeArr(s.force, r.force, 1e-12);
  assert.equal(s.inDomain, true);
  assert.equal(s.withinEvidence, true);
  assert.equal(s.evidence, 'theory');
  assert.equal(s.confidence, 'low');
  assert.equal(r.validity.allInDomain, true);
  assert.equal(r.validity.allWithinEvidence, true);
  assert.equal(typeof AERO_CONVENTIONS.bodyFrame, 'string');
});

test('moment reference: M(ref) = M(origin) - ref x F, and the force is independent of it', () => {
  const a = rootWith(plate('p'));
  const base = computeVehicleAero(a, flow([SPEED, 0, 0]));
  const ref = [0.3, -0.7, 2.0];
  const shifted = computeVehicleAero(a, flow([SPEED, 0, 0]), { momentReference: ref });
  closeArr(shifted.force, base.force, 1e-12);
  const F = base.force;
  const refCrossF = [ref[1] * F[2] - ref[2] * F[1], ref[2] * F[0] - ref[0] * F[2], ref[0] * F[1] - ref[1] * F[0]];
  closeArr(shifted.moment, [0, 1, 2].map((i) => base.moment[i] - refCrossF[i]), 1e-9);
  closeArr(shifted.momentReference, ref, 1e-12);
  // reference on the CP: no moment about it
  closeArr(computeVehicleAero(a, flow([SPEED, 0, 0]), { momentReference: [0, 0, 0.5] }).moment, [0, 0, 0], 1e-9);
  // the options array is copied, not aliased
  const mutable = [1, 2, 3];
  const r = computeVehicleAero(a, flow([SPEED, 0, 0]), { momentReference: mutable });
  mutable[0] = 99;
  assert.equal(r.momentReference[0], 1);
});

test('surface frame: position and orientation inside the part are composed (local x -> body y, local z -> body z)', () => {
  // surface rotated +90 deg about z: local x (normal) -> body +y, chord stays along +z; origin offset (0.2, 0.3, 1.0)
  const s = plate('p', { frame: { position: [0.2, 0.3, 1.0], orientation: [H, 0, 0, H] } });
  const a = rootWith(s);
  const r = computeVehicleAero(a, flow([0, SPEED, 0]));
  closeArr(r.force, [0, -F0, 0], 1e-9);
  const cp = r.surfaces[0].cp;
  closeArr(cp, [0.2, 0.3, 1.5], 1e-9);
  // r x F with r = (0.2, 0.3, 1.5), F = (0, -F0, 0): (ry Fz - rz Fy, rz Fx - rx Fz, rx Fy - ry Fx)
  closeArr(r.moment, [1.5 * F0, 0, -0.2 * F0], 1e-9);
  // flow along body +x is parallel to this plate's span axis (local y = body -x): spanwise only, no in-plane
  // direction. Round-off noise in the rotated flow must not turn it into a broadside load.
  const span = computeVehicleAero(a, flow([SPEED, 0, 0]));
  assert.ok(Math.hypot(...span.force) < 1e-9 * F0, `spanwise flow gave ${Array.from(span.force)}`);
  closeTo(Math.abs(span.surfaces[0].spanwiseFlow), 1, 1e-12);
});

test('surface frame rotated about +y: chord direction becomes body +x; flow along +z hits the plate face-on', () => {
  const s = plate('p', { frame: { position: [0.2, 0.3, 1.0], orientation: [H, 0, H, 0] } });
  const r = computeVehicleAero(rootWith(s), flow([0, 0, SPEED]));
  closeArr(r.force, [0, 0, -F0], 1e-9);
  closeArr(r.surfaces[0].cp, [0.7, 0.3, 1.0], 1e-9);
  // r x F with r = (0.7, 0.3, 1.0), F = (0, 0, -F0)
  closeArr(r.moment, [-0.3 * F0, 0.7 * F0, 0], 1e-9);
  closeTo(r.drag, F0, 1e-9);
  closeArr(r.lift, [0, 0, 0], 1e-9);
});

test('part placement: a child on a rotated attach point contributes at its assembly pose', () => {
  const a = createAssembly({
    root: part('core', 'stage', { attach: { side: { position: [2, 0, 3], orientation: [H, 0, H, 0] } } }),
  });
  a.attach('core', 'side', part('fin', 'strut', { capabilities: { aeroSurface: plate('p') } }));
  // fixture sanity (not the aero code): the child's local +z maps to assembly +x
  closeArr(a.transformOf('fin').orientation, [H, 0, H, 0], 1e-12);
  const r = computeVehicleAero(a, flow([0, 0, SPEED]));
  closeArr(r.force, [0, 0, -F0], 1e-9);
  closeArr(r.surfaces[0].cp, [2.5, 0, 3], 1e-9);
  // r = (2.5, 0, 3), F = (0, 0, -F0): r x F = (0, 2.5 F0, 0)
  closeArr(r.moment, [0, 2.5 * F0, 0], 1e-9);
  assert.equal(r.surfaces[0].partId, 'fin');
});

test('part rotation also rotates the surface frame offset: offset (0.2, 0.3, 1.0) in a part turned +90 deg about y', () => {
  const a = createAssembly({
    root: part('core', 'stage', { attach: { side: { position: [2, 0, 3], orientation: [H, 0, H, 0] } } }),
  });
  a.attach('core', 'side', part('fin', 'strut', { capabilities: { aeroSurface: plate('p', { frame: { position: [0.2, 0.3, 1.0] } }) } }));
  // rotation +90 deg about y: part x -> assembly -z, part y -> y, part z -> +x. Offset (0.2,0.3,1.0) -> (1.0, 0.3, -0.2).
  const r = computeVehicleAero(a, flow([0, 0, SPEED]));
  closeArr(r.force, [0, 0, -F0], 1e-9);
  // surface origin (3.0, 0.3, 2.8); chord along assembly +x, CP at mid-chord => (3.5, 0.3, 2.8)
  closeArr(r.surfaces[0].cp, [3.5, 0.3, 2.8], 1e-9);
  // r x F with F = (0, 0, -F0): (ry Fz, -rx Fz, 0) = (-0.3 F0, 3.5 F0, 0)
  closeArr(r.moment, [-0.3 * F0, 3.5 * F0, 0], 1e-9);
});

// ----------------------------------------------------------------------- discovery, attach and detach

test('discovery is by capability only: kind and id play no role, arrays of surfaces work, ordering is by key', () => {
  const a = createAssembly({
    root: part('core', 'stage', { attach: { a: { position: [0, 0, 1] }, b: { position: [0, 0, 2] } } }),
  });
  // a part called 'leg' of kind 'leg' WITHOUT the capability contributes nothing
  a.attach('core', 'a', part('leg-1', 'leg'));
  // an arbitrary part with two surfaces
  a.attach('core', 'b', part('zzz', 'payload', { capabilities: { aeroSurface: [plate('q'), plate('p')] } }));
  const found = collectAeroSurfaces(a);
  assert.deepEqual(found.map((f) => f.key), ['zzz/p', 'zzz/q']);
  const r = computeVehicleAero(a, flow([SPEED, 0, 0]));
  assert.deepEqual(r.surfaces.map((s) => s.key), ['zzz/p', 'zzz/q']);
  closeArr(r.force, [-2 * F0, 0, 0], 1e-9);
  // empty assembly capabilities
  const bare = createAssembly({ root: part('r', 'stage') });
  assert.deepEqual(collectAeroSurfaces(bare), []);
});

test('discovery errors: bad assembly, bad capability, duplicate surface ids on one part', () => {
  rejects(() => collectAeroSurfaces(null), 'bad_assembly');
  rejects(() => collectAeroSurfaces({ nodes: new Map() }), 'bad_assembly');
  rejects(() => collectAeroSurfaces(rootWith({ id: 'fake', brand: 'x' })), 'bad_capability');
  rejects(() => collectAeroSurfaces(rootWith([plate('p'), plate('p')])), 'duplicate_surface');
  rejects(() => computeVehicleAero(null, flow([1, 0, 0])), 'bad_assembly');
});

test('attach adds and detach removes the aerodynamic contribution; re-attaching restores it exactly', () => {
  const a = createAssembly({ root: part('core', 'stage', { attach: { side: { position: [1, 0, 2] } } }) });
  const v = flow([SPEED, 0, 0]);
  const bare = computeVehicleAero(a, v);
  assert.ok(isZero(bare.force) && isZero(bare.moment));
  assert.equal(bare.centerOfPressure, null);
  assert.equal(bare.centerOfPressureReason, 'no aerodynamic force');
  assert.equal(bare.surfaces.length, 0);

  a.attach('core', 'side', part('fin', 'strut', { capabilities: { aeroSurface: plate('p') } }));
  const withFin = computeVehicleAero(a, v);
  closeArr(withFin.force, [-F0, 0, 0], 1e-9);
  closeArr(withFin.surfaces[0].cp, [1, 0, 2.5], 1e-9);
  // r = (1, 0, 2.5), F = (-F0, 0, 0): r x F = (0, -2.5 F0, 0)
  closeArr(withFin.moment, [0, -2.5 * F0, 0], 1e-9);

  const { assembly: detached } = a.detach('fin');
  const after = computeVehicleAero(a, v);
  assert.ok(isZero(after.force) && isZero(after.moment), 'the original no longer carries the fin');
  assert.equal(after.surfaces.length, 0);
  const alone = computeVehicleAero(detached, v);
  closeArr(alone.force, [-F0, 0, 0], 1e-9);
  closeArr(alone.surfaces[0].cp, [0, 0, 0.5], 1e-9, 'the detached subtree is its own root frame');

  a.attachAssembly('core', 'side', detached);
  const again = computeVehicleAero(a, v);
  closeArr(again.force, withFin.force, 1e-12);
  closeArr(again.moment, withFin.moment, 1e-12);
});

// --------------------------------------------------------------------------- flow, safety, coefficients

test('zero relative flow gives an exactly zero wrench, no CP and no coefficients', () => {
  const a = rootWith(plate('p'));
  const r = computeVehicleAero(a, flow([0, 0, 0]), { referenceArea: 5, momentReference: [1, 2, 3] });
  assert.equal(r.status, 'no-relative-flow');
  assert.ok(isZero(r.force) && isZero(r.moment) && isZero(r.lift));
  assert.equal(r.drag, 0);
  assert.equal(r.liftMagnitude, 0);
  assert.equal(r.flow.dynamicPressure, 0);
  assert.equal(r.coefficients, null);
  assert.equal(r.coefficientsReason, 'no relative flow');
  assert.equal(r.centerOfPressure, null);
  assert.equal(r.surfaces.length, 1);
  assert.ok(isZero(r.surfaces[0].force) && isZero(r.surfaces[0].moment));
  assert.ok(r.surfaces[0].flags.includes('no-relative-flow'));
  // vacuum with motion: q = 0, wrench exactly zero, coefficients refused with a stated reason
  const vac = computeVehicleAero(a, flow([SPEED, 0, 0], { density: 0 }), { referenceArea: 5 });
  assert.equal(vac.status, 'ok');
  assert.ok(isZero(vac.force) && isZero(vac.moment));
  assert.equal(vac.coefficients, null);
  assert.equal(vac.coefficientsReason, 'zero dynamic pressure');
  assert.equal(vac.centerOfPressure, null);
});

test('vehicle CD/CL exist only with a supplied reference area and scale with it', () => {
  const a = rootWith(plate('p'));
  const none = computeVehicleAero(a, flow([SPEED, 0, 0]));
  assert.equal(none.coefficients, null);
  assert.equal(none.coefficientsReason, 'no referenceArea supplied');
  // 45 deg incidence: normal force F0/2 along -x; drag = lift magnitude = F0/2 * sin45
  const u = [SPEED * H, 0, SPEED * H];
  const r5 = computeVehicleAero(a, flow(u), { referenceArea: 5 });
  const r10 = computeVehicleAero(a, flow(u), { referenceArea: 10 });
  closeArr(r5.force, [-0.5 * F0, 0, 0], 1e-9);
  closeTo(r5.drag, 0.5 * F0 * H, 1e-9);
  closeTo(r5.liftMagnitude, 0.5 * F0 * H, 1e-9);
  closeTo(r5.coefficients.CD, (0.5 * F0 * H) / (Q * 5), 1e-9);
  closeTo(r5.coefficients.CL, r5.coefficients.CD, 1e-9);
  closeTo(r10.coefficients.CD, r5.coefficients.CD / 2, 1e-9);
  assert.equal(r10.coefficients.referenceArea, 10);
  // analytic: F = (-F0/2, 0, 0), u = (H, 0, H)  =>  lift = F + drag*u = (-F0/4, 0, F0/4), perpendicular to u
  closeArr(r5.lift, [-0.25 * F0, 0, 0.25 * F0], 1e-9);
  closeTo(r5.lift[0] * H + r5.lift[2] * H, 0, 1e-9 * F0);
  for (const bad of [0, -1, NaN, Infinity, '5']) rejects(() => computeVehicleAero(a, flow([SPEED, 0, 0]), { referenceArea: bad }), 'bad_option');
});

test('input validation: flow and options', () => {
  const a = rootWith(plate('p'));
  const v = [SPEED, 0, 0];
  for (const bad of [null, [], 'x', { ...flow(v), velocity: [1, 2] }, { ...flow(v), velocity: [NaN, 0, 0] }, { ...flow(v), density: -1 },
    { ...flow(v), density: NaN }, { ...flow(v), speedOfSound: 0 }, { ...flow(v), speedOfSound: -3 }, { ...flow(v), viscosity: 0 }]) {
    rejects(() => computeVehicleAero(a, bad), 'bad_flow');
  }
  rejects(() => computeVehicleAero(a, flow(v), null), 'bad_option');
  rejects(() => computeVehicleAero(a, flow(v), { momentReference: [0, 0] }), 'bad_option');
  rejects(() => computeVehicleAero(a, flow(v), { momentReference: [0, NaN, 0] }), 'bad_option');
  rejects(() => computeVehicleAero(a, flow(v), { gapPolicy: 'smooth' }), 'bad_option');
  rejects(() => computeVehicleAero(a, flow(v), { domainPolicy: 'extrapolate' }), 'bad_option');
  rejects(() => computeVehicleAero(a, flow(v), { deflections: [] }), 'bad_option');
  // Reynolds is reported only when a viscosity is supplied; Newtonian tables declare no Reynolds evidence
  const noMu = computeVehicleAero(a, flow(v));
  assert.equal(noMu.surfaces[0].reynolds, null);
  const mu = computeVehicleAero(a, flow(v, { viscosity: 1.5e-5 }));
  closeTo(mu.surfaces[0].reynolds, (RHO * SPEED * 1) / 1.5e-5, 1e-12);
  assert.equal(mu.surfaces[0].reynoldsOutsideEvidence, null);
});

// --------------------------------------------------------------------------- deflection, domain and gaps

test('deflection keys: unknown and non-finite are rejected; planar deflection changes the load; axisymmetric refuses it', () => {
  const a = createAssembly({ root: part('core', 'stage', { attach: { f: { position: [0, 0, 1] } }, capabilities: { aeroSurface: cylinderSurface({ id: 'body', radius: 1, length: 4 }) } }) });
  a.attach('core', 'f', part('flap', 'control', { capabilities: { aeroSurface: flapSurface({ id: 's', span: 2, chord: 1 }) } }));
  const v = flow([0, 0, SPEED]);
  const base = computeVehicleAero(a, v);
  assert.ok(Math.hypot(...base.force) < 1e-9 * F0, 'axial flow: undeflected flap and a side wall carry no Newtonian load');
  const turned = computeVehicleAero(a, v, { deflections: { 'flap/s': Math.PI / 2 } });
  closeArr(turned.force, [0, 0, -F0], 1e-9);
  rejects(() => computeVehicleAero(a, v, { deflections: { 'flap/nope': 0.1 } }), 'unknown_surface');
  rejects(() => computeVehicleAero(a, v, { deflections: { 'ghost/s': 0.1 } }), 'unknown_surface');
  rejects(() => computeVehicleAero(a, v, { deflections: { 'flap/s': NaN } }), 'bad_option');
  rejects(() => computeVehicleAero(a, v, { deflections: { 'flap/s': '0.1' } }), 'bad_option');
  rejects(() => computeVehicleAero(a, v, { deflections: { 'core/body': 0.1 } }), 'deflection_unsupported');
  assert.doesNotThrow(() => computeVehicleAero(a, v, { deflections: { 'core/body': 0 } }));
});

test('evidence gaps and domain: flagged and summarised by default, refused on request', () => {
  const a = rootWith([plate('p'), cylinderSurface({ id: 'c', radius: 1, length: 3 })]);
  const sub = flow([510, 0, 0]); // Mach 1.5: inside the plate's gap, inside the cylinder's continuum set
  const r = computeVehicleAero(a, sub);
  assert.deepEqual(r.validity.bridged, ['core/p']);
  assert.deepEqual(r.validity.outOfDomain, []);
  assert.equal(r.validity.allInDomain, true);
  assert.equal(r.validity.allWithinEvidence, false);
  const plateRec = r.surfaces.find((s) => s.surfaceId === 'p');
  assert.equal(plateRec.bridged, true);
  assert.equal(plateRec.inDomain, true);
  assert.equal(plateRec.withinEvidence, false);
  assert.ok(plateRec.flags.includes('mach:bridged-gap'));
  const cylRec = r.surfaces.find((s) => s.surfaceId === 'c');
  assert.equal(cylRec.inDomain, true);
  rejects(() => computeVehicleAero(a, sub, { gapPolicy: 'refuse' }), 'mach_gap');
  rejects(() => computeVehicleAero(a, flow([SOS * 40, 0, 0]), { domainPolicy: 'refuse' }), 'out_of_domain');
  // a bridged-only vehicle is inDomain but not within evidence
  const only = computeVehicleAero(rootWith(plate('p')), sub);
  assert.equal(only.validity.allInDomain, true);
  assert.equal(only.validity.allWithinEvidence, false);
  // hypersonic: everything tabulated
  assert.equal(computeVehicleAero(a, flow([SPEED, 0, 0])).validity.allWithinEvidence, true);
});

// ------------------------------------------------------------------- central axis, residual couple, noise

function skewPair() {
  // A: normal body +x, CP (0,0,0.5).  B: normal body +y (frame rotated 90 deg about z), CP (0,0,2.5).
  const A = plate('a');
  const B = plate('b', { frame: { position: [0, 0, 2], orientation: [H, 0, 0, H] } });
  return rootWith([A, B]);
}

test('central axis: parallel forces have a line of action and no residual couple', () => {
  const r = computeVehicleAero(rootWith([plate('a'), plate('b', { frame: { position: [0, 0, 2] } })]), flow([SPEED, 0, 0]));
  closeArr(r.force, [-2 * F0, 0, 0], 1e-9);
  const cp = r.centerOfPressure;
  closeArr(cp.direction, [-1, 0, 0], 1e-12);
  closeArr(cp.point, [0, 0, 1.5], 1e-9);
  closeArr(cp.residualCouple, [0, 0, 0], 1e-9);
  assert.equal(cp.definedBy, 'central axis point nearest momentReference');
  // the point is the one nearest the reference: moving the reference along the line's normal moves the result with it
  const moved = computeVehicleAero(rootWith([plate('a'), plate('b', { frame: { position: [0, 0, 2] } })]), flow([SPEED, 0, 0]), { momentReference: [5, 0, 0] });
  closeArr(moved.centerOfPressure.point, [5, 0, 1.5], 1e-9);
});

test('central axis: skew forces leave a residual couple that the point CP cannot absorb', () => {
  const r = computeVehicleAero(skewPair(), flow([SPEED * H, SPEED * H, 0]));
  // each plate sees the flow 45 deg off its plane: only the in-plane half of q loads it
  const F1 = F0 / 2;
  closeArr(r.force, [-F1, -F1, 0], 1e-9);
  // M = r_a x F_a + r_b x F_b = (2.5 F1, -0.5 F1, 0)
  closeArr(r.moment, [2.5 * F1, -0.5 * F1, 0], 1e-9);
  const cp = r.centerOfPressure;
  closeArr(cp.point, [0, 0, 1.5], 1e-9);
  closeArr(cp.direction, [-H, -H, 0], 1e-12);
  // residual couple = (F.M) F / |F|^2 = (F1, F1, 0)
  closeArr(cp.residualCouple, [F1, F1, 0], 1e-9);
  // consistency: M = point x F + residual couple
  const p = cp.point;
  const F = r.force;
  const pxF = [p[1] * F[2] - p[2] * F[1], p[2] * F[0] - p[0] * F[2], p[0] * F[1] - p[1] * F[0]];
  closeArr([0, 1, 2].map((i) => pxF[i] + cp.residualCouple[i]), r.moment, 1e-9);
  // the spanwise component of the flow is ignored by the planar tables but the force is still finite and per-surface
  assert.ok(r.surfaces.every((s) => Math.abs(s.spanwiseFlow) > 0.7 && Number.isFinite(s.spanwiseFlow)));
});

test('a pure couple (net force cancels) has no point CP and the moment is preserved', () => {
  // constant-coefficient fixture: CA = +v on one surface, -v on the other, same area, offset in x
  const prov = { sourceUrl: null, sourceNote: 'unit-test fixture', evidence: 'estimate', confidence: 'low', conditions: { machRange: null, reynoldsRange: null, note: 'fixture' }, uncertainty: { note: 'fixture' } };
  const mk = (id, v, x) => createAeroSurface({
    id, kind: 'generic-plate', model: 'planar', referenceAreas: { axial: 2, normal: 2 }, referenceLength: 1, frame: { position: [x, 0, 0] },
    sets: [{
      id: 's',
      CA: { id: 'ca', quantity: 'CA', referenceArea: 'axial', machAxis: [1, 20], alphaAxisDeg: [0, 90, 180], values: [[v, v, v], [v, v, v]], provenance: prov },
      CN: { id: 'cn', quantity: 'CN', referenceArea: 'normal', machAxis: [1, 20], alphaAxisDeg: [0, 90, 180], values: [[0, 0, 0], [0, 0, 0]], provenance: prov },
      XCP: { id: 'xc', quantity: 'XCP', referenceArea: null, machAxis: [1, 20], alphaAxisDeg: [0, 90, 180], values: [[0.5, 0.5, 0.5], [0.5, 0.5, 0.5]], provenance: prov },
    }],
  });
  const a = rootWith([mk('plus', 0.4, 1), mk('minus', -0.4, -1)]);
  const r = computeVehicleAero(a, flow([0, 0, SPEED]));
  assert.ok(isZero(r.force), 'forces cancel exactly');
  const fz = 0.4 * 2 * Q;
  // plus: F = (0,0,-fz) at (1,0,0.5); minus: F = (0,0,+fz) at (-1,0,0.5). M = (0, 2 fz, 0)
  closeArr(r.moment, [0, 2 * fz, 0], 1e-9);
  assert.equal(r.centerOfPressure, null);
  assert.equal(r.centerOfPressureReason, 'net force cancels to numerical noise');
  assert.equal(r.drag === 0 || Math.abs(r.drag) < 1e-9 * fz, true);
});

test('vehicle validity includes planar sideslip and Reynolds-condition evidence', () => {
  const sideslip = computeVehicleAero(rootWith(plate('p')), flow([SPEED, SPEED, SPEED]));
  assert.equal(sideslip.validity.allInDomain, true);
  assert.equal(sideslip.validity.allWithinEvidence, false);
  assert.deepEqual(sideslip.validity.outsideEvidence, ['core/p']);
  assert.ok(sideslip.surfaces[0].evidenceIssues.includes('spanwise-flow-outside-evidence'));

  const provenance = {
    sourceUrl: null,
    sourceNote: 'bounded Reynolds unit-test fixture',
    evidence: 'estimate',
    confidence: 'low',
    conditions: { machRange: [1, 20], reynoldsRange: [1e5, 1e6], note: 'fixture valid only in stated Reynolds interval' },
    uncertainty: { note: 'synthetic test fixture; not physical reference data' },
  };
  const table = (id, quantity, referenceArea, values) => ({
    id, quantity, referenceArea, machAxis: [1, 20], alphaAxisDeg: [0, 90, 180], values, provenance,
  });
  const bounded = createAeroSurface({
    id: 'bounded', kind: 'generic-plate', model: 'planar',
    referenceAreas: { axial: 2, normal: 2 }, referenceLength: 1,
    sets: [{
      id: 'bounded-set',
      CA: table('bounded-ca', 'CA', 'axial', [[0, 0, 0], [0, 0, 0]]),
      CN: table('bounded-cn', 'CN', 'normal', [[0, 1, 0], [0, 1, 0]]),
      XCP: table('bounded-xcp', 'XCP', null, [[0.5, 0.5, 0.5], [0.5, 0.5, 0.5]]),
    }],
  });
  const assembly = rootWith(bounded);
  const noViscosity = computeVehicleAero(assembly, flow([SPEED, 0, 0]));
  assert.equal(noViscosity.surfaces[0].reynolds, null);
  assert.equal(noViscosity.surfaces[0].reynoldsEvidenceStatus, 'not-assessed');
  assert.ok(noViscosity.surfaces[0].evidenceIssues.includes('reynolds-not-assessed'));
  assert.equal(noViscosity.validity.allInDomain, true);
  assert.equal(noViscosity.validity.allWithinEvidence, false);

  const within = computeVehicleAero(assembly, flow([SPEED, 0, 0], { viscosity: 1.7e-4 }));
  closeTo(within.surfaces[0].reynolds, 2e5, 1e-12);
  assert.equal(within.surfaces[0].reynoldsEvidenceStatus, 'within');
  assert.equal(within.surfaces[0].withinEvidence, true);
  assert.equal(within.validity.allWithinEvidence, true);

  const outside = computeVehicleAero(assembly, flow([SPEED, 0, 0], { viscosity: 1.7e-5 }));
  closeTo(outside.surfaces[0].reynolds, 2e6, 1e-12);
  assert.equal(outside.surfaces[0].reynoldsOutsideEvidence, true);
  assert.equal(outside.surfaces[0].reynoldsEvidenceStatus, 'outside');
  assert.ok(outside.surfaces[0].evidenceIssues.includes('reynolds-outside-evidence'));
  assert.equal(outside.validity.allInDomain, true);
  assert.equal(outside.validity.allWithinEvidence, false);
  assert.deepEqual(outside.validity.outsideEvidence, ['core/bounded']);
});

test('static pitch stability sanity: aft CP restores and forward CP destabilises about an explicit CG', () => {
  const angle = Math.PI / 180;
  const velocity = [-SPEED * Math.sin(angle), 0, SPEED * Math.cos(angle)];
  const aft = computeVehicleAero(rootWith(plate('aft', { frame: { position: [0, 0, -2] } })), flow(velocity), {
    momentReference: [0, 0, 0],
  });
  const forward = computeVehicleAero(rootWith(plate('forward', { frame: { position: [0, 0, 2] } })), flow(velocity), {
    momentReference: [0, 0, 0],
  });
  assert.ok(aft.surfaces[0].cp[2] < 0, 'aft CP must lie behind the declared CG');
  assert.ok(forward.surfaces[0].cp[2] > 0, 'forward CP must lie ahead of the declared CG');
  assert.ok(aft.moment[1] < 0, `aft CP should produce a restoring negative pitch moment, got ${aft.moment[1]}`);
  assert.ok(forward.moment[1] > 0, `forward CP should produce a destabilising positive pitch moment, got ${forward.moment[1]}`);
});

test('results are fresh per call: mutating a returned vector does not affect the next call', () => {
  const a = rootWith(plate('p'));
  const r1 = computeVehicleAero(a, flow([SPEED, 0, 0]));
  r1.force[0] = 12345;
  r1.surfaces[0].cp[2] = 99;
  const r2 = computeVehicleAero(a, flow([SPEED, 0, 0]));
  closeArr(r2.force, [-F0, 0, 0], 1e-9);
  closeArr(r2.surfaces[0].cp, [0, 0, 0.5], 1e-12);
  assert.equal(Object.isFrozen(r2), true);
  assert.equal(Object.isFrozen(r2.surfaces), true);
  assert.equal(Object.isFrozen(r2.validity), true);
});
