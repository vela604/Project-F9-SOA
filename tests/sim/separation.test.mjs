import { test, assert } from '../harness.mjs';
import { readFileSync } from 'node:fs';
import { createAssembly } from '../../src/vehicle/assembly.js';
import { buildVehicle } from '../../src/vehicle/stack-builder.js';
import { wirePropellantFeed } from '../../src/vehicle/feed-binding.js';
import { createPropulsion } from '../../src/sim/propulsion.js';
import {
  bodyTotals, createSeparationController, planSeparation, SeparationError,
} from '../../src/sim/separation.js';
import { addBody, createBody, createSimState, getBody, rootPositionEci, SimStateError } from '../../src/sim/state.js';
import { closeArr } from '../vehicle/helpers.mjs';

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const structureDefinitions = () => readJson('data/parts/f9b5-structures.json').parts;

const VEHICLES = readJson('data/vehicles/f9-vehicles.json');

function buildVehicleFor(vehicleId) {
  return buildVehicle(VEHICLES, vehicleId, { structureDefinitions: structureDefinitions() }).assembly;
}

/** Booster (stage s1) with an upper stack (stage s2) hanging below its top point. */
function twoStageAssembly() {
  const assembly = createAssembly({
    root: {
      id: 'booster', kind: 'stage',
      capabilities: { stage: 's1' },
      massProperties: { mass: 1000, centroidZ: 0, inertia: { Ixx: 1200, Izz: 600 } },
      attach: { top: { position: [0, 0, 3] } },
    },
  });
  assembly.attach('booster', 'top', {
    id: 'upper', kind: 'stage',
    capabilities: { stage: 's2' },
    massProperties: { mass: 500, centroidZ: 1.5, inertia: { Ixx: 700, Izz: 400 } },
    attach: { aft: { position: [0, 0, 1] } },
  }, { childPoint: 'aft' });
  return assembly;
}

function simWith(assembly, overrides = {}) {
  const state = createSimState({ tick: 17 });
  const emitted = [];
  const body = createBody({
    id: 'booster',
    assembly,
    r: [7e6, 0, 0],
    v: [10, 5900, 300],
    w: [0, 0.2, 0.1],
    ...overrides,
  });
  addBody(state, body);
  return { sim: { state, events: { emit: (type, data, meta) => emitted.push({ type, data, meta }) } }, body, emitted };
}

const relError = (after, before) => Math.abs(after - before) / Math.max(1, Math.abs(after), Math.abs(before));
const errorCode = (fn) => {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return null;
};

test('separation: a subtree becomes its own body with the parent rigid-body velocity field, momentum and mass conserved', () => {
  const { sim, body } = simWith(twoStageAssembly());
  const controller = createSeparationController();
  const state = sim.state;
  const rootBefore = rootPositionEci(new Float64Array(3), body);
  const before = bodyTotals(sim);
  const rOld = Float64Array.from(body.r);
  const vOld = Float64Array.from(body.v);
  const wOld = Float64Array.from(body.w);
  const qOld = Float64Array.from(body.q);

  const result = controller.separate(sim, { bodyId: 'booster', partId: 'upper', newBodyId: 'upper-body' });
  const parent = getBody(state, 'booster');
  const detached = getBody(state, 'upper-body');

  // Mass leaves the parent with the subtree, nothing is created or lost.
  assert.equal(result.body, detached);
  assert.ok(relError(parent.mass + detached.mass, before.mass) < 1e-12);
  assert.ok(relError(parent.mass, body.assembly.massProperties().mass) < 1e-12);
  assert.ok(result.massErrorRel <= 1e-12, `mass error ${result.massErrorRel}`);
  assert.ok(result.momentumErrorRel <= 1e-12, `momentum error ${result.momentumErrorRel}`);
  const after = bodyTotals(sim);
  for (let i = 0; i < 3; i += 1) assert.ok(Math.abs(after.momentum[i] - before.momentum[i]) <= 1e-12 * Math.hypot(...before.momentum), `momentum ${i}`);

  // The parent's root pose did not move; only its COM (and therefore r) changed.
  const rootAfter = rootPositionEci(new Float64Array(3), parent);
  closeArr(rootAfter, rootBefore, 1e-9, 'parent root position');
  assert.ok(Math.hypot(...[0, 1, 2].map((i) => parent.r[i] - rOld[i])) > 1e-3, 'parent COM moved towards the remaining mass');
  closeArr(parent.q, qOld, 1e-15, 'parent attitude');
  closeArr(parent.w, wOld, 1e-15, 'parent rates');

  // Parent velocity = rigid-body velocity at the NEW COM; detached = velocity at its COM.
  const omega = [wOld[0], wOld[1], wOld[2]];
  const velocityAt = (point) => {
    const d = [point[0] - rOld[0], point[1] - rOld[1], point[2] - rOld[2]];
    return [
      vOld[0] + (omega[1] * d[2] - omega[2] * d[1]),
      vOld[1] + (omega[2] * d[0] - omega[0] * d[2]),
      vOld[2] + (omega[0] * d[1] - omega[1] * d[0]),
    ];
  };
  closeArr(parent.v, velocityAt(parent.r), 1e-12, 'parent COM velocity');
  closeArr(detached.v, velocityAt(detached.r), 1e-12, 'detached COM velocity');
  assert.ok(detached.mass > 0 && detached.r[2] > rOld[2], 'the upper stack sits ahead of the booster COM');

  // Detached body keeps attitude and rates of the parent (identity placement).
  closeArr(detached.q, qOld, 1e-15, 'detached attitude');
  closeArr(detached.w, wOld, 1e-15, 'detached rates');

  // The synthetic parts carry no tank or engine capabilities.
  assert.deepEqual(result.tankIds, []);
  assert.deepEqual(result.engineIds, []);
});

test('separation: an impulse pushes the parts apart with equal and opposite momentum', () => {
  // No rotation: with w = 0 the pre-impulse relative speed is exactly zero.
  const { sim, body } = simWith(twoStageAssembly(), { w: [0, 0, 0] });
  const controller = createSeparationController();
  const before = bodyTotals(sim);
  const dvMps = 2.5;
  const result = controller.separate(sim, {
    bodyId: 'booster', partId: 'upper', newBodyId: 'upper-body',
    impulse: { dvMps, direction: [0, 0, 1] },
  });
  assert.ok(result.momentumErrorRel <= 1e-12, `momentum error ${result.momentumErrorRel}`);
  const after = bodyTotals(sim);
  for (let i = 0; i < 3; i += 1) assert.ok(Math.abs(after.momentum[i] - before.momentum[i]) <= 1e-12 * Math.hypot(...before.momentum), `momentum ${i}`);

  const relative = [0, 1, 2].map((i) => result.body.v[i] - body.v[i]);
  const speed = Math.hypot(...relative);
  const expected = dvMps * (1 + result.body.mass / body.mass);
  assert.ok(Math.abs(speed - expected) < 1e-12, `relative speed ${speed} vs ${expected}`);
  assert.ok(relative[2] > 0, 'impulse direction is body +Z');
});

test('separation: invalid cuts and impulses are refused before anything changes', () => {
  const { sim } = simWith(twoStageAssembly());
  const controller = createSeparationController();
  const fails = (fn, code, kind = SeparationError) => {
    const error = errorCode(fn);
    assert.ok(error instanceof kind, `expected ${kind.name}, got ${error}`);
    assert.equal(error.code, code);
  };
  fails(() => controller.separate(sim, { bodyId: 'booster', partId: 'booster', newBodyId: 'x' }), 'root_part');
  assert.equal(errorCode(() => controller.separate(sim, { bodyId: 'booster', partId: 'missing', newBodyId: 'x' })).code, 'unknown_part');
  fails(() => controller.separate(sim, { bodyId: 'booster', partId: 'upper', newBodyId: 'booster' }), 'duplicate_body');
  fails(() => controller.separate(sim, { bodyId: 'ghost', partId: 'upper', newBodyId: 'x' }), 'unknown_body', SimStateError);
  fails(() => controller.separate(sim, { bodyId: 'booster', partId: 'upper', newBodyId: 'x', impulse: { dvMps: -1, direction: [0, 0, 1] } }), 'bad_impulse');
  fails(() => controller.separate(sim, { bodyId: 'booster', partId: 'upper', newBodyId: 'x', impulse: { dvMps: 1, direction: [0, 0, 0] } }), 'bad_impulse');
  fails(() => controller.separate(sim, { bodyId: 'booster', partId: 'upper', newBodyId: 'x', impulse: { dvMps: 1 } }), 'bad_impulse');
  assert.equal(sim.state.bodies.size, 1, 'failed cuts leave the world unchanged');
});

test('separation: planSeparation splits F9/FH stage stacks, boosters and fairing halves from the shipped data', () => {
  const f9 = buildVehicleFor('f9b5');
  const f9Upper = planSeparation(f9, ['s1']);
  assert.equal(f9Upper.mode, 'root-leaves');
  assert.deepEqual(f9Upper.partIds, ['s2-skirt'], 'the upper stack continues; the interstage stays with the booster');
  const f9Fairing = planSeparation(f9, ['fairing']);
  assert.equal(f9Fairing.mode, 'children-leave');
  assert.deepEqual([...f9Fairing.partIds].sort(), ['fairing-a', 'fairing-b']);

  const fh = buildVehicleFor('fh');
  const fhBoosters = planSeparation(fh, ['sl-b', 'sr-b']);
  assert.equal(fhBoosters.mode, 'children-leave');
  assert.deepEqual([...fhBoosters.partIds].sort(), ['sl-skirt', 'sr-skirt']);
  // Once the boosters are gone (as in the staged run), the core case is the F9 shape.
  for (const partId of fhBoosters.partIds) fh.detach(partId);
  assert.deepEqual(planSeparation(fh, ['core']).partIds, ['s2-skirt']);
  assert.deepEqual([...planSeparation(fh, ['fairing']).partIds].sort(), ['fairing-a', 'fairing-b']);

  assert.throws(() => planSeparation(f9, []), TypeError);
  assert.throws(() => planSeparation(createAssembly(), ['s1']), (error) => error instanceof SeparationError && error.code === 'empty_assembly');
});

test('separation: feed tanks and engine runtimes follow the cut', () => {
  const assembly = buildVehicleFor('f9b5');
  const wiring = wirePropellantFeed(assembly);
  const plant = createPropulsion({ feed: wiring.feed });
  const state = createSimState();
  const body = createBody({ id: 'f9b5', assembly, r: [7e6, 0, 0], v: [0, 7800, 0] });
  addBody(state, body);
  plant.ensure(body); // engine runtimes are created lazily per body
  const sim = { state, events: { emit: () => {} } };
  const controller = createSeparationController({ feed: wiring.feed, plant });
  const result = controller.separate(sim, { bodyId: 'f9b5', partId: 's2-skirt', newBodyId: 'f9b5-upper' });
  assert.deepEqual([...result.tankIds].sort(), ['s2-lox', 's2-rp1']);
  assert.deepEqual(result.engineIds, ['s2-skirt-eng-main-01']);

  // The MVac runtime now belongs to the upper body; the first stage keeps its Merlins.
  const runtime = plant.runtimeOf('f9b5-upper', 's2-skirt-eng-main-01');
  assert.ok(runtime, 'MVac runtime moved to the new body');
  assert.equal(runtime.bodyId, 'f9b5-upper');
  assert.equal(plant.runtimeOf('f9b5', 's2-skirt-eng-main-01'), null);
  const merlinsLeft = wiring.engineIds.filter((engineId) => plant.runtimeOf('f9b5', engineId) !== null);
  assert.equal(merlinsLeft.length, 9, 'the nine first-stage Merlins stay on the booster');
});
