// S13: separations (stage / side booster / fairing), run-time self-checks and the multi-body
// continuation of the scripted ascent. Every separation is a rigid-body split; mass, linear
// momentum and angular momentum must survive each one.
import { test, assert } from '../harness.mjs';
import { DEG } from '../../src/config/units.js';
import { createSiteFrame } from '../../src/frames/frames.js';
import { createAssembly } from '../../src/vehicle/assembly.js';
import { createBody, addBody, createSimState } from '../../src/sim/state.js';
import * as quat from '../../src/math/quat.js';
import {
  SEPARATION_DEFAULTS,
  captureSystem,
  checkConservation,
  childBodyId,
  resolveImpulse,
  separateParts,
  separateStage,
  separateSubtree,
  stageOf,
  topmostParts,
  topmostPartsOfStage,
} from '../../src/sim/separation.js';
import { checkState, runSelfChecks, SelfCheckError, assertSelfChecks } from '../../src/sim/selfchecks.js';
import { runScriptedAscent, replayScriptedAscent, createAscentRig } from '../../src/sim/ascent.js';
import { collectAeroSurfaces } from '../../src/vehicle/aero.js';
import { TICKS } from '../../src/config/constants.js';
import { buildOne, loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { norm } from './helpers.mjs';

const DATA = loadVehicleData();
const SITE = createSiteFrame({ lat: 28.562 * DEG, lon: -80.577 * DEG, alt: 5 });

const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

/** A two-part stack: `lower` (root) with an off-axis `upper`; enough asymmetry to exercise L. */
function twoPartAssembly({ stage = 'lower' } = {}) {
  const assembly = createAssembly({
    root: {
      id: 'lower',
      kind: 'stage',
      capabilities: { stage },
      massProperties: { mass: 1000, centroidZ: -0.5, inertia: { Ixx: 400, Izz: 250 } },
      attach: { fwd: { position: [1, 0, 2] } },
    },
  });
  assembly.attach('lower', 'fwd', {
    id: 'upper',
    kind: 'stage',
    capabilities: { stage: 'upper' },
    massProperties: { mass: 200, centroidZ: 0.4, inertia: { Ixx: 30, Izz: 20 } },
  });
  return assembly;
}

/** A flying body with a rotation and a body rate so the split must use the velocity field. */
function flyingBody({ id = 'stack', assembly = twoPartAssembly() } = {}) {
  const state = createSimState();
  const q = quat.fromAxisAngle(new Float64Array(4), Float64Array.of(1, 1, 0), 0.3);
  const body = createBody({
    id,
    assembly,
    r: Float64Array.of(6.8e6, 1.2e3, -2.0e3),
    v: Float64Array.of(12, 180, -7),
    q,
    w: Float64Array.of(0.01, -0.02, 0.1),
  });
  addBody(state, body);
  return { state, body };
}

// ------------------------------------------------------------------------------- rigid split

test('S13 separation: a subtree detach conserves mass, momentum and angular momentum', () => {
  const { state, body } = flyingBody();
  const before = captureSystem({ state });
  const rOld = Float64Array.from(body.r);
  const vOld = Float64Array.from(body.v);
  const qOld = Float64Array.from(body.q);
  const omegaEci = quat.rotate(new Float64Array(3), body.q, body.w);

  const result = separateSubtree({ state }, body, 'upper');
  assert.equal(result.child.id, 'stack:upper');
  assert.equal(result.child.assembly.root.id, 'upper');
  assert.equal(result.stage, 'upper');
  assert.equal(state.bodies.size, 2);
  assert.equal(result.check.ok, true, JSON.stringify(result.check));
  assert.equal(Number.isFinite(before.mass), true);

  // Child COM velocity = rigid-body field at the child COM.
  const childArm = Float64Array.of(
    result.child.r[0] - rOld[0],
    result.child.r[1] - rOld[1],
    result.child.r[2] - rOld[2],
  );
  const childExpected = cross(omegaEci, childArm);
  for (let i = 0; i < 3; i += 1) {
    assert.ok(Math.abs(result.child.v[i] - (vOld[i] + childExpected[i])) <= 1e-9, `child v[${i}]`);
  }
  // Parent COM velocity = same field at the new parent COM.
  const parentArm = Float64Array.of(
    body.r[0] - rOld[0],
    body.r[1] - rOld[1],
    body.r[2] - rOld[2],
  );
  const parentExpected = cross(omegaEci, parentArm);
  for (let i = 0; i < 3; i += 1) {
    assert.ok(Math.abs(body.v[i] - (vOld[i] + parentExpected[i])) <= 1e-9, `parent v[${i}]`);
  }
  // Attitude is inherited exactly (placement orientation is identity here).
  for (let i = 0; i < 4; i += 1) assert.ok(Math.abs(result.child.q[i] - qOld[i]) <= 1e-15, `child q[${i}]`);
  // The parent's COM moved inside its fixed root frame; the body was not teleported sideways
  // beyond that shift.
  assert.ok(norm(Float64Array.of(body.r[0] - rOld[0], body.r[1] - rOld[1], body.r[2] - rOld[2])) < 1.5);
  assert.equal(SEPARATION_DEFAULTS.impulseNs, 0);
});

test('S13 separation: an equal-and-opposite impulse changes relative speed but conserves totals', () => {
  const { state, body } = flyingBody({ id: 'impulse' });
  const before = captureSystem({ state });
  const omegaEci = quat.rotate(new Float64Array(3), body.q, body.w);
  const childMass = 2e2;
  const result = separateSubtree({ state }, body, 'upper', {
    impulseNs: 3000,
    direction: [0, 0, 1],
  });
  assert.equal(result.impulse.impulseNs, 3000);
  assert.equal(result.check.ok, true, JSON.stringify(result.check));
  // Equal and opposite: the impulse adds J / mu to the relative velocity along the impulse axis.
  const reduced = (body.mass * childMass) / (body.mass + childMass);
  const arm = Float64Array.of(
    result.child.r[0] - body.r[0],
    result.child.r[1] - body.r[1],
    result.child.r[2] - body.r[2],
  );
  const natural = cross(omegaEci, arm);
  const extra = Float64Array.of(
    (result.child.v[0] - body.v[0]) - natural[0],
    (result.child.v[1] - body.v[1]) - natural[1],
    (result.child.v[2] - body.v[2]) - natural[2],
  );
  assert.ok(Math.abs(norm(extra) - 3000 / reduced) < 1e-6, `relative speed ${norm(extra)}`);
  for (let i = 0; i < 3; i += 1) {
    assert.ok(Math.abs(extra[i] - (3000 / reduced) * result.impulse.direction[i]) < 1e-9, `extra v[${i}]`);
  }

  const after = captureSystem({ state });
  const conservation = checkConservation(before, after);
  assert.equal(conservation.ok, true, JSON.stringify(conservation));
  assert.equal(Number.isFinite(after.mass), true);
});

test('S13 separation: root detach, constrained bodies and unknown stages are refused', () => {
  const { state, body } = flyingBody({ id: 'guard' });
  assert.throws(() => separateSubtree({ state }, body, 'lower'), /root/i);

  body.constraint = { kind: 'padHold' };
  assert.throws(() => separateSubtree({ state }, body, 'upper'), /constraint/i);
  body.constraint = null;

  assert.throws(() => separateStage({ state }, body, 'nope'), /no attached stage/i);
  assert.throws(() => separateStage({ state }, body, ''), /stageId/);
});

test('S13 separation: a lower stage splits at its upper boundary and the active body moves up', () => {
  const { state, body } = flyingBody({ id: 'stage-split' });
  const result = separateStage({ state }, body, 'lower');
  assert.equal(result.separation, 'complement');
  assert.equal(result.detached.length, 1);
  assert.equal(result.detached[0].child.id, 'stage-split:upper');
  assert.equal(result.activeBody.id, 'stage-split:upper');
  assert.equal(result.detached[0].check.ok, true);
  assert.equal(body.assembly.nodes.size, 1);
  assert.equal(body.assembly.root.id, 'lower');
});

test('S13 separation: stage and fairing predicates use data tags, not vehicle ids', () => {
  const assembly = createAssembly({
    root: {
      id: 'core',
      kind: 'stage',
      capabilities: { stage: 'core' },
      massProperties: { mass: 5000, centroidZ: 0, inertia: { Ixx: 2000, Izz: 800 } },
      attach: {
        upper: { position: [0, 0, 4] },
        left: { position: [-2.7, 0, 2] },
        right: { position: [2.7, 0, 2] },
      },
    },
  });
  assembly.attach('core', 'upper', {
    id: 's2',
    kind: 'stage',
    capabilities: { stage: 's2' },
    massProperties: { mass: 1000, centroidZ: 0, inertia: { Ixx: 400, Izz: 200 } },
  });
  const half = (id, x) => ({
    id,
    kind: 'fairing',
    capabilities: { stage: 'fairing' },
    massProperties: { mass: 600, centroid: [x, 0, 0], inertia: { Ixx: 200, Iyy: 200, Izz: 150 } },
  });
  assembly.attach('core', 'left', half('f-left', -2.7));
  assembly.attach('core', 'right', half('f-right', 2.7));

  assert.equal(stageOf(assembly.get('s2')), 's2');
  assert.deepEqual(topmostPartsOfStage(assembly, 's2').map((p) => p.id), ['s2']);
  assert.deepEqual(topmostParts(assembly, (p) => p.kind === 'fairing').map((p) => p.id), ['f-left', 'f-right']);

  const { state, body } = flyingBody({ id: 'tagged', assembly });
  const split = separateParts({ state }, body, (p) => p.kind === 'fairing');
  assert.equal(split.detached.length, 2);
  assert.deepEqual(split.detached.map((d) => d.child.id).sort(), ['tagged:f-left', 'tagged:f-right']);
  assert.equal(state.bodies.size, 3, 'the parent keeps burning; each fairing half is its own body');
  assert.equal(split.parent, body);
  assert.equal(split.activeBody, body);
  assert.equal(childBodyId('tagged', 'f-left'), 'tagged:f-left');
});

test('S13 separation: pusher data resolves to an impulse in every accepted form', () => {
  const parentMass = 1000;
  const childMass = 200;
  const reduced = (parentMass * childMass) / (parentMass + childMass);

  const direct = resolveImpulse({ impulseNs: 500, direction: [0, 0, 1] }, { parentMass, childMass, qParent: [1, 0, 0, 0] });
  assert.equal(direct.impulseNs, 500);

  const thrust = resolveImpulse({ pusher: { thrustN: 1000, durationS: 0.5 } }, { parentMass, childMass, qParent: [1, 0, 0, 0] });
  assert.equal(thrust.impulseNs, 500);

  const dv = resolveImpulse({ deltaV: 2 }, { parentMass, childMass, qParent: [1, 0, 0, 0] });
  assert.ok(Math.abs(dv.impulseNs - 2 * reduced) < 1e-9);

  const bodyAxis = resolveImpulse({ directionBody: [1, 0, 0], impulseNs: 1 }, {
    parentMass,
    childMass,
    qParent: quat.fromAxisAngle(new Float64Array(4), Float64Array.of(0, 0, 1), Math.PI / 2),
  });
  assert.ok(Math.abs(bodyAxis.direction[0]) < 1e-15 && Math.abs(bodyAxis.direction[1] - 1) < 1e-15);

  assert.throws(() => resolveImpulse({ impulseNs: -1 }, { parentMass, childMass, qParent: [1, 0, 0, 0] }), /finite number/i);
  assert.throws(() => resolveImpulse({ pusher: { thrustN: 10 } }, { parentMass, childMass, qParent: [1, 0, 0, 0] }), /pusher/i);
});

// ------------------------------------------------------------------------------- self-checks

test('S13 self-checks: finite state, unit quaternion, positive mass and non-negative tanks', () => {
  const { state, body } = flyingBody({ id: 'health' });
  const clean = checkState({ state, config: {} });
  assert.equal(clean.ok, true, JSON.stringify(clean.errors));
  assert.equal(clean.bodyCount, 1);

  body.q[0] = 2; // |q| != 1
  let report = checkState({ state, config: {} });
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((e) => e.code === 'bad_quaternion'));
  quat.normalize(body.q, body.q);

  body.r[1] = Number.NaN;
  report = checkState({ state, config: {} });
  assert.ok(report.errors.some((e) => e.code === 'non_finite'));
  body.r[1] = 0;

  const tank = createAssembly({
    root: {
      id: 'tanked',
      kind: 'stage',
      capabilities: {
        stage: 'stage1',
        propellantTank: { state: { fuelMass: -5, oxidizerMass: 0, propellantMass: -5 } },
      },
      massProperties: { mass: 100, centroidZ: 0, inertia: { Ixx: 10, Izz: 10 } },
    },
  });
  const tankBody = createBody({ id: 'tank-body', assembly: tank, r: [0, 0, 0], v: [0, 0, 0] });
  const tankState = createSimState();
  addBody(tankState, tankBody);
  report = checkState({ state: tankState, config: {} });
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((e) => e.code === 'negative_tank'));
});

test('S13 self-checks: a failed conservation record is promoted into the run report', () => {
  const { state } = flyingBody({ id: 'checks' });
  const bad = { ok: false, errors: [{ code: 'momentum_not_conserved', message: 'drift' }] };
  const report = runSelfChecks({ state, config: {} }, { separationChecks: [bad] });
  assert.equal(report.ok, false);
  assert.equal(report.errors[0].code, 'momentum_not_conserved');
  assert.throws(() => assertSelfChecks({ state, config: {} }, { separationChecks: [bad] }), SelfCheckError);
});

// ------------------------------------------------------------------------------- full ascents

test('S13 F9 scripted ascent survives staging + fairing separations and replays exactly', () => {
  const first = runScriptedAscent({ built: buildOne(DATA, 'f9b5'), site: SITE, options: { separations: true } });
  const s = first.summary;
  assert.equal(s.reachedStaging, true);
  assert.equal(s.stagingTick, s.mecoTick);
  assert.equal(s.bodyCount, 4, `body ids: ${s.bodyIds}`);
  assert.deepEqual(s.bodyIds, [
    'f9b5',
    'f9b5:s2-skirt',
    'f9b5:s2-skirt:fairing-a',
    'f9b5:s2-skirt:fairing-b',
  ]);
  assert.equal(s.separations.length, 3);
  assert.equal(s.separationOk, true, JSON.stringify(s.separations.filter((c) => !c.ok)));
  assert.equal(s.selfCheck.ok, true, JSON.stringify(s.selfCheck.errors));
  assert.equal(s.selfCheck.bodyCount, 4);
  assert.ok(s.fairingSplitTick > s.mecoTick);
  let totalMass = 0;
  for (const body of first.sim.state.bodies.values()) totalMass += body.mass;
  assert.ok(Math.abs(s.selfCheck.massKg - totalMass) < 1e-6, 'self-check mass is the multi-body total');
  assert.ok(s.selfCheck.massKg > s.massKg, 'detached stages retain the mass that left the active body');
  const types = s.eventTypes;
  assert.equal(types.filter((t) => t === 'separation').length, 1);
  assert.equal(types.filter((t) => t === 'fairing-split').length, 2);

  const replayed = replayScriptedAscent({
    built: buildOne(DATA, 'f9b5'),
    site: SITE,
    commands: first.session.bus.exportLog(),
    untilTick: s.tick,
    options: { separations: true },
  });
  assert.equal(replayed.summary.hash, s.hash, 'replay must reproduce the multi-body state hash');
  assert.equal(replayed.sim.state.bodies.size, 4);
  assert.equal(
    JSON.stringify(replayed.session.recorder.rows),
    JSON.stringify(first.session.recorder.rows),
    'replay must reproduce identical recorder rows',
  );
});

// The Falcon Heavy ascent is the most expensive scenario in the suite (multi-body, 27 engines and
// a ~200 s flight). Run it once and share the result between the tests that assert on it.
let fhAscent = null;
function fhAscentRun() {
  if (fhAscent === null) {
    fhAscent = runScriptedAscent({ built: buildOne(DATA, 'fh'), site: SITE, options: { separations: true } });
  }
  return fhAscent;
}

test('S13 Falcon Heavy drops both side boosters and the core, then splits the fairing', () => {
  const { summary: s } = fhAscentRun();
  assert.equal(s.reachedStaging, true);
  assert.equal(s.bodyCount, 6, `body ids: ${s.bodyIds}`);
  assert.deepEqual(s.bodyIds, [
    'fh',
    'fh:s2-skirt',
    'fh:s2-skirt:fairing-a',
    'fh:s2-skirt:fairing-b',
    'fh:sl-skirt',
    'fh:sr-skirt',
  ]);
  assert.ok(s.sideBoosterSeparationTick > 0);
  assert.ok(s.mecoTick > s.sideBoosterSeparationTick, 'the core keeps burning after booster drop');
  const stages = s.separations.map((c) => c.stage).sort();
  assert.deepEqual(stages, ['fairing', 'fairing', 's2', 'sl-b', 'sr-b']);
  assert.equal(s.separationOk, true, JSON.stringify(s.separations.filter((c) => !c.ok)));
  assert.equal(s.selfCheck.ok, true, JSON.stringify(s.selfCheck.errors));
  assert.equal(s.selfCheck.bodyCount, 6);
  assert.equal(s.eventTypes.filter((t) => t === 'fairing-split').length, 2);
});

// ------------------------------------------------------------------- G12: unshrouded aerodynamics

test('G12: a shrouded surface stays latent and becomes active when its shroud separates', () => {
  const built = buildOne(DATA, 'f9b5');
  const partIds = () => collectAeroSurfaces(built.assembly).map((s) => s.part.id);
  // Data says `aero: false`: these parts are enclosed at build time, so they contribute no skin.
  for (const id of ['s2-skirt', 'adapter', 'payload']) {
    assert.equal(partIds().includes(id), false, `${id} must not carry active skin while enclosed`);
    const part = built.assembly.get(id);
    assert.equal(part.capabilities.aeroSurface, undefined, `${id} has no active surface`);
    assert.ok(part.capabilities.shroudedAeroSurface !== undefined, `${id} keeps its latent surface`);
  }

  const { state, body } = flyingBody({ id: 'shroud', assembly: built.assembly });
  const stage = separateStage({ state }, body, 's2');
  assert.equal(stage.detached.length, 1);
  const upper = stage.detached[0].child;
  const exposed = () => collectAeroSurfaces(upper.assembly).map((s) => s.part.id);
  assert.ok(exposed().includes('s2-skirt'), 'the stage-2 skirt is exposed once it leaves the interstage');
  assert.equal(exposed().includes('adapter'), false, 'the adapter is still inside the fairing');

  const split = separateParts({ state }, upper, (p) => p.kind === 'fairing');
  assert.equal(split.detached.length, 2);
  assert.ok(exposed().includes('adapter'), 'the adapter carries skin once the fairing halves leave');
  assert.ok(exposed().includes('payload'), 'the payload hull is exposed with the fairing gone');
  for (const half of split.detached) {
    assert.ok(collectAeroSurfaces(half.child.assembly).length > 0, 'each fairing half keeps its own skin');
  }
});

// ------------------------------------------------------------- G13: per-body pressure and MECO

test('G13: every engine uses the ambient pressure of the body that currently owns it', () => {
  const rig = createAscentRig({ built: buildOne(DATA, 'f9b5'), site: SITE });
  const { session } = rig;
  session.releaseClamps();
  // The s2 region does not contain the assembly root, so the parent stays active and the upper
  // stack leaves as a detached child body.
  const split = session.separateStage('s2');
  assert.equal(split.detached.length, 1);
  const upper = split.detached[0].child;
  const lower = split.parent;

  const engineOn = (stage) => {
    for (const [partId, control] of session.controls) if (control.stage === stage) return partId;
    return null;
  };
  const lowerEngine = engineOn('s1');
  const upperEngine = engineOn('s2');
  assert.ok(lowerEngine && upperEngine, 'the session controls every stage engine after the split');
  assert.equal(lower.assembly.nodes.has(upperEngine), false, 'the upper engine left the lower body');

  assert.ok(session.ambientPressureFor(lowerEngine) > 90e3, 'the lower stage still reads pad pressure');

  // Park the upper stack 80 km above the pad along the local vertical and re-read both.
  const radius = Math.hypot(lower.r[0], lower.r[1], lower.r[2]);
  const scale = 1 + 80e3 / radius;
  for (let i = 0; i < 3; i += 1) upper.r[i] = lower.r[i] * scale;

  const high = session.ambientPressureFor(upperEngine);
  assert.ok(high < 2, `80 km pressure ${high} Pa`);
  assert.ok(session.ambientPressureFor(lowerEngine) > 90e3, 'the pad pressure is not applied to the upper stage');
});

test('G13: a stage that re-ignites records a second MECO instead of staying latched', () => {
  const { session } = createAscentRig({ built: buildOne(DATA, 'f9b5'), site: SITE });
  const engineId = [...session.controls].find(([, control]) => control.stage === 's1')[0];
  const cutoffs = () => session.events.log.list().filter((e) => e.type === 'meco' && e.data.stage === 's1');
  const run = (ticks) => {
    for (let i = 0; i < ticks; i += 1) session.stepActuators();
  };

  session.applyCommand({ type: 'engine.ignite', engineId, throttle: 1 });
  run(400);
  assert.equal(session.engineState(engineId).phase, 'running');
  session.applyCommand({ type: 'engine.shutdown', engineId });
  run(400);
  assert.equal(cutoffs().length, 1, 'the first burn records one cutoff');
  assert.equal(cutoffs()[0].data.cutoffs, 1);

  session.applyCommand({ type: 'engine.ignite', engineId, throttle: 1 });
  run(400);
  assert.equal(session.engineState(engineId).phase, 'running', 'the stage really re-lit');
  session.applyCommand({ type: 'engine.shutdown', engineId });
  run(400);
  assert.deepEqual(cutoffs().map((e) => e.data.cutoffs), [1, 2], 'the second burn records its own cutoff');
});

// ------------------------------------------------------ G14: data-driven FH throttle and cutoff

test('G14: the FH core throttles down for the boost phase, up after booster drop, and cuts off on its budget', () => {
  const built = buildOne(DATA, 'fh');
  const { summary: s, session } = fhAscentRun();
  const consume = built.info.burns.find((burn) => burn.liftoff).consumeFraction;
  assert.equal(consume.core, 0.55, 'the vehicle data still carries the boost-phase throttle');

  const coreEngine = built.info.parts.find((part) => part.kind === 'engine' && part.stage === 'core').id;
  const log = session.bus.exportLog();
  const down = log.find((c) => c.type === 'engine.throttle' && c.engineId === coreEngine && c.fraction === consume.core);
  assert.ok(down, 'the core receives the data-driven throttle-down command');
  const up = log.find((c) => c.type === 'engine.throttle' && c.engineId === coreEngine && c.fraction === 1 && c.tick > down.tick);
  assert.ok(up, 'the core returns to full throttle after the booster drop');
  assert.ok(up.tick >= s.sideBoosterSeparationTick, 'the throttle-up belongs to the post-drop burn');

  assert.ok(s.sideBoosterSeparationTick > 0);
  assert.ok(s.mecoTick > s.sideBoosterSeparationTick, 'the core keeps burning after the boosters drop');
  const soloBurnTicks = s.mecoTick - s.sideBoosterSeparationTick;
  assert.ok(soloBurnTicks > TICKS(20), `the core solo burn must exceed 20 s, got ${soloBurnTicks / 80} s`);

  assert.equal(s.separationOk, true, JSON.stringify(s.separations.filter((c) => !c.ok)));
  assert.equal(s.selfCheck.ok, true, JSON.stringify(s.selfCheck.errors));
  const mecoStages = session.events.log.list().filter((e) => e.type === 'meco').map((e) => e.data.stage).sort();
  assert.deepEqual(mecoStages, ['core', 'sl-b', 'sr-b'], 'each dropped booster and the core log their cutoff');
});

