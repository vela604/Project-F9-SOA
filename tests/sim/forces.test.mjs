import { test, assert } from '../harness.mjs';
import { EARTH } from '../../src/config/constants.js';
import { DEG } from '../../src/config/units.js';
import { createSiteFrame, siteToEci, siteToEciVelocity } from '../../src/frames/frames.js';
import { createAssembly } from '../../src/vehicle/assembly.js';
import { collectAeroSurfaces, computeVehicleAero } from '../../src/vehicle/aero.js';
import { engineThrust, resolveEngine } from '../../src/parts/engines.js';
import { createAeroBinding } from '../../src/sim/aero-binding.js';
import { assembleForces, createSimulation, runTicks } from '../../src/sim/core.js';
import { addBody, createBody, createSimState, hashState } from '../../src/sim/state.js';
import { buildOne, loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { norm, v3, vecRelDiff } from './helpers.mjs';

const ENGINE = resolveEngine('merlin-1d');
const SITE = createSiteFrame({ lat: 28.562 * DEG, lon: -80.577 * DEG, alt: 5 });

function engineAssembly() {
  const assembly = createAssembly({
    root: {
      id: 'core',
      kind: 'stage',
      massProperties: { mass: 1000, centroidZ: 0, inertia: { Ixx: 1000, Izz: 1000 } },
      attach: { side: { position: [1, 0, 0] } },
    },
  });
  assembly.attach('core', 'side', {
    id: 'eng',
    kind: 'engine',
    massProperties: { mass: 100, centroidZ: 0, inertia: { Ixx: 10, Izz: 10 } },
    capabilities: { resolvedEngine: ENGINE },
  });
  return assembly;
}

test('forces: thrust acts along the engine +Z axis and its torque uses the lever arm from the COM', () => {
  const assembly = engineAssembly();
  const state = createSimState();
  const body = createBody({ id: 'v', assembly, r: [EARTH.a + 200e3, 0, 0], v: [0, 0, 0] });
  addBody(state, body);
  const sim = createSimulation({ state, engineInput: () => 1, aero: null });
  const f = assembleForces(sim, body);

  // At 200 km the ambient pressure is negligible: thrust is the vacuum value.
  const vacuum = engineThrust(ENGINE, { massFlowFraction: 1, ambientPressurePa: 0 }).thrustN;
  assert.ok(Math.abs(f.thrustBody[2] - vacuum) / vacuum < 1e-6, `thrust ${f.thrustBody[2]} vs ${vacuum}`);
  assert.ok(Math.abs(f.thrustBody[0]) < 1e-6 && Math.abs(f.thrustBody[1]) < 1e-6);

  // moment = (engine origin - COM) x F in the root/body frame
  const pEngine = assembly.transformOf('eng').position;
  const lever = [pEngine[0] - body.comRoot[0], pEngine[1] - body.comRoot[1], pEngine[2] - body.comRoot[2]];
  const expected = [lever[1] * f.thrustBody[2] - lever[2] * f.thrustBody[1], lever[2] * f.thrustBody[0] - lever[0] * f.thrustBody[2], lever[0] * f.thrustBody[1] - lever[1] * f.thrustBody[0]];
  assert.ok(vecRelDiff(f.thrustTorque, expected) < 1e-12, 'thrust torque lever arm');
  assert.ok(Math.abs(f.thrustTorque[0]) < 1e-9 && Math.abs(f.thrustTorque[1] + f.thrustBody[2] * lever[0]) < 1e-6);

  // gravity has no torque, and the non-gravitational acceleration is F/m rotated into ECI (q = identity)
  assert.ok(f.gravity[0] < 0);
  assert.ok(vecRelDiff(f.accelNonGravEci, [f.thrustBody[0] / body.mass, f.thrustBody[1] / body.mass, f.thrustBody[2] / body.mass]) < 1e-12);
  assert.ok(vecRelDiff(f.torqueBody, f.thrustTorque) < 1e-12);
});

test('forces: engine throttle inputs are validated and zero means no thrust', () => {
  const assembly = engineAssembly();
  const state = createSimState();
  const body = createBody({ id: 'v', assembly, r: [EARTH.a + 200e3, 0, 0], v: [0, 0, 0] });
  addBody(state, body);

  for (const bad of [-0.1, 1.1, NaN, 'half']) {
    const sim = createSimulation({ state, engineInput: () => bad });
    assert.throws(() => assembleForces(sim, body), (e) => e.code === 'bad_input', `input ${bad}`);
  }

  const sim = createSimulation({ state, engineInput: () => 0 });
  const f = assembleForces(sim, body);
  assert.deepEqual([...f.thrustBody], [0, 0, 0]);
  assert.deepEqual([...f.thrustTorque], [0, 0, 0]);
  assert.equal(f.torqueBody[0], 0);
});

test('aero binding: forwards the body-frame relative flow and matches computeVehicleAero exactly', () => {
  const built = buildOne(loadVehicleData(), 'f9b5');
  const assembly = built.assembly;
  const com = Float64Array.from(assembly.massProperties().centerOfMass);
  const flow = { velocity: Float64Array.of(3, 20, -100), density: 1.2, speedOfSound: 340, viscosity: 1.8e-5 };
  const expected = computeVehicleAero(assembly, flow, { momentReference: com });
  const aero = createAeroBinding();
  const actual = aero({ assembly, velocityBody: flow.velocity, comRoot: com, density: flow.density, speedOfSound: flow.speedOfSound, viscosity: flow.viscosity });
  assert.deepEqual([...actual.forceBody], [...expected.force]);
  assert.deepEqual([...actual.momentBody], [...expected.moment]);
  assert.ok(norm(actual.forceBody) > 0);
});

test('aero binding: options are forwarded and deflections may be a function of the context', () => {
  const built = buildOne(loadVehicleData(), 'f9b5');
  const assembly = built.assembly;
  const com = Float64Array.from(assembly.massProperties().centerOfMass);
  const context = {
    assembly,
    velocityBody: Float64Array.of(0, 0, -80),
    comRoot: com,
    density: 1.0,
    speedOfSound: 330,
    viscosity: 1.7e-5,
  };
  const key = collectAeroSurfaces(assembly).find((s) => s.surface.kind === 'grid-fin').key;
  const deflection = 0.05;
  let calls = 0;
  const deflections = (ctx) => {
    calls += 1;
    assert.equal(ctx, context);
    return { [key]: deflection };
  };
  const aero = createAeroBinding({ deflections, referenceArea: 12 });
  const result = aero(context);
  assert.equal(calls, 1);
  const expected = computeVehicleAero(
    assembly,
    { velocity: context.velocityBody, density: context.density, speedOfSound: context.speedOfSound, viscosity: context.viscosity },
    { momentReference: com, referenceArea: 12, deflections: { [key]: deflection } },
  );
  assert.deepEqual([...result.forceBody], [...expected.force]);
  assert.deepEqual([...result.momentBody], [...expected.moment]);
  // the deflection actually did something
  const undeflected = createAeroBinding({ referenceArea: 12 })(context);
  assert.ok(norm(result.forceBody) !== norm(undeflected.forceBody) || norm(result.momentBody) !== norm(undeflected.momentBody));

  assert.throws(() => createAeroBinding([1]), TypeError);
  assert.throws(() => createAeroBinding({ gapPolicy: 'nonsense' })(context), (e) => e.code === 'bad_option');
  // a model without an assembly is simply absent, not an error
  assert.deepEqual([...createAeroBinding()({}).forceBody], [0, 0, 0]);
});

test('aero binding: a full vehicle run is deterministic across two fresh simulations', () => {
  const built = buildOne(loadVehicleData(), 'f9b5');
  const assembly = built.assembly;
  const enu = [0, 0, 100];
  const r0 = siteToEci(v3(), SITE, enu, 0.3);
  const v0 = siteToEciVelocity(v3(), SITE, v3(), enu, 0.3);

  const run = (throttle) => {
    const state = createSimState({ theta0: 0.3 });
    const body = createBody({ id: 'f9', assembly, r: r0, v: v0 });
    addBody(state, body);
    const sim = createSimulation({ state, j2: true, aero: createAeroBinding(), engineInput: () => throttle });
    runTicks(sim, 200);
    return hashState(state);
  };

  assert.equal(run(0.1), run(0.1));
  assert.notEqual(run(0.1), run(0));
});
