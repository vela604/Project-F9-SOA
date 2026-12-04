import { test, assert } from '../harness.mjs';
import { EARTH } from '../../src/config/constants.js';
import { DEG } from '../../src/config/units.js';
import {
  createSiteFrame,
  earthAngularVelocity,
  earthRotationAngle,
  siteToEci,
  siteToEciVector,
  siteToEciVelocity,
} from '../../src/frames/frames.js';
import { gravityAcceleration } from '../../src/world/gravity.js';
import * as quat from '../../src/math/quat.js';
import * as mat3 from '../../src/math/mat3.js';
import { createSimulation, runTicks, setPadHold, stepSimulation } from '../../src/sim/core.js';
import { addBody, createBody, createSimState, hashState } from '../../src/sim/state.js';
import { diagonalProps, norm, sphereProps, specificEnergy, angularMomentum, v3, vecRelDiff } from './helpers.mjs';

const SITE = createSiteFrame({ lat: 28.562 * DEG, lon: -80.577 * DEG, alt: 5 });

const makeSim = ({ bodySpec, state: stateOpts, j2 = true, aero = null, engineInput, hooks } = {}) => {
  const state = createSimState(stateOpts);
  const body = createBody(bodySpec);
  addBody(state, body);
  const sim = createSimulation({ state, j2, aero, engineInput, hooks });
  return { sim, state, body };
};

test('core: the tick pipeline runs commands, actuators, feed, integrate, events, recorder in order', () => {
  const seen = [];
  const hook = (name) => () => seen.push(name);
  const { sim, state } = makeSim({
    bodySpec: { id: 'b', massProperties: sphereProps(10), r: [EARTH.a + 1e6, 0, 0], v: [0, 0, 0] },
    j2: false,
    hooks: {
      commands: hook('commands'),
      actuators: hook('actuators'),
      feed: hook('feed'),
      events: hook('events'),
      recorder: (s) => seen.push(`recorder:${s.state.tick}`),
    },
  });
  stepSimulation(sim);
  assert.deepEqual(seen, ['commands', 'actuators', 'feed', 'events', 'recorder:1']);
  assert.equal(state.tick, 1);
  // recorder observes the state of the NEW tick
  assert.equal(seen[seen.length - 1], 'recorder:1');
  assert.throws(() => createSimulation({ hooks: { nonsense: () => {} } }), (e) => e.code === 'bad_hook');
  assert.throws(() => runTicks(sim, -1), (e) => e.code === 'bad_count');
  assert.throws(() => runTicks(sim, 1.5), (e) => e.code === 'bad_count');
});

test('core: pad hold keeps exactly zero motion relative to the rotating ground', () => {
  const state = createSimState({ theta0: 0.7 });
  const body = createBody({ id: 'pad', massProperties: sphereProps(1000), r: [0, 0, 0], v: [0, 0, 0] });
  addBody(state, body);
  const sim = createSimulation({ state });
  const enu = [3, -2, 25];
  setPadHold(sim, body, { site: SITE, enu });
  for (let i = 0; i < 120; i += 1) {
    stepSimulation(sim);
    const theta = earthRotationAngle(state.tick, state.theta0);
    const rExpected = siteToEci(v3(), SITE, enu, theta);
    const vExpected = siteToEciVelocity(v3(), SITE, v3(), enu, theta);
    assert.ok(vecRelDiff(body.r, rExpected) < 1e-12, `position drift at tick ${state.tick}`);
    assert.ok(vecRelDiff(body.v, vExpected) < 1e-12, `velocity drift at tick ${state.tick}`);
    // ground-relative velocity is zero: v - w x r
    const w = earthAngularVelocity(v3());
    const vGround = [body.v[0] - (w[1] * body.r[2] - w[2] * body.r[1]), body.v[1] - (w[2] * body.r[0] - w[0] * body.r[2]), body.v[2] - (w[0] * body.r[1] - w[1] * body.r[0])];
    assert.ok(norm(vGround) < 1e-9, `ground-relative speed at tick ${state.tick}`);
    // attitude: body +Z is ENU up, and the body rate is the Earth rate expressed in body axes
    const up = siteToEciVector(v3(), SITE, [0, 0, 1], theta);
    const bodyUp = quat.rotate(v3(), body.q, [0, 0, 1]);
    assert.ok(vecRelDiff(bodyUp, up) < 1e-12, `attitude drift at tick ${state.tick}`);
    const wEci = quat.rotate(v3(), body.q, body.w);
    assert.ok(vecRelDiff(wEci, w) < 1e-12, `body rate at tick ${state.tick}`);
  }
});

test('core: vacuum orbit conserves specific energy and angular momentum (j2 off)', () => {
  const r0 = EARTH.a + 400e3;
  const vc = Math.sqrt(EARTH.GM / r0);
  const { sim, body } = makeSim({
    bodySpec: { id: 'orb', massProperties: sphereProps(1000), r: [r0, 0, 0], v: [0, vc, 0] },
    j2: false,
  });
  const e0 = specificEnergy(body.r, body.v, EARTH.GM);
  const h0 = angularMomentum(body.r, body.v);
  const h0n = norm(h0);
  const seconds = 600;
  runTicks(sim, Math.round(seconds / (1 / 80)));
  const e1 = specificEnergy(body.r, body.v, EARTH.GM);
  const h1 = angularMomentum(body.r, body.v);
  assert.ok(Math.abs((e1 - e0) / e0) < 1e-10, `specific energy drift ${(e1 - e0) / e0}`);
  assert.ok(norm([h1[0] - h0[0], h1[1] - h0[1], h1[2] - h0[2]]) / h0n < 1e-10, 'angular momentum drift');
});

test('core: torque-free asymmetric spin conserves rotational energy and inertial angular momentum', () => {
  const props = diagonalProps(500, 120, 900, 950);
  const { sim, body } = makeSim({
    bodySpec: { id: 'spin', massProperties: props, r: [EARTH.a + 2e6, 0, 0], v: [0, 0, 0], w: [0.3, 1.6, 0.2] },
    j2: false,
  });
  const Lbody = mat3.mulVec(v3(), body.inertia, body.w);
  const e0 = 0.5 * (body.w[0] * Lbody[0] + body.w[1] * Lbody[1] + body.w[2] * Lbody[2]);
  const L0 = quat.rotate(v3(), body.q, Lbody);
  const L0n = norm(L0);
  runTicks(sim, Math.round(600 / (1 / 80)));
  const Lbody1 = mat3.mulVec(v3(), body.inertia, body.w);
  const e1 = 0.5 * (body.w[0] * Lbody1[0] + body.w[1] * Lbody1[1] + body.w[2] * Lbody1[2]);
  const L1 = quat.rotate(v3(), body.q, Lbody1);
  assert.ok(Math.abs((e1 - e0) / e0) < 1e-8, `rotational energy drift ${(e1 - e0) / e0}`);
  assert.ok(norm([L1[0] - L0[0], L1[1] - L0[1], L1[2] - L0[2]]) / L0n < 1e-8, 'rotational angular momentum drift');
  assert.ok(Math.abs(quat.norm(body.q) - 1) < 1e-12);
});

test('core: free fall from rest in vacuum matches 0.5 g t^2 and v = g t', () => {
  const r0 = EARTH.a + 1000;
  const g0 = EARTH.GM / (r0 * r0);
  const t = 1;
  const { sim, body } = makeSim({
    bodySpec: { id: 'fall', massProperties: sphereProps(10), r: [r0, 0, 0], v: [0, 0, 0] },
    j2: false,
  });
  runTicks(sim, Math.round(t * 80));
  const drop = r0 - body.r[0];
  const speed = -body.v[0];
  assert.ok(Math.abs(drop - 0.5 * g0 * t * t) / (0.5 * g0 * t * t) < 1e-5, `drop ${drop}`);
  assert.ok(Math.abs(speed - g0 * t) / (g0 * t) < 1e-5, `speed ${speed}`);
  assert.ok(Math.abs(body.r[1]) < 1e-9 && Math.abs(body.r[2]) < 1e-9);
});

test('core: atmospheric drop settles at the analytic terminal velocity', () => {
  const mass = 10;
  const area = 6.4; // synthetic high-drag body (e.g. a parachute-like sphere)
  const cd = 1;
  const altitude = 1000;
  const r0 = EARTH.b + altitude; // geodetic altitude at the pole is r - b
  let lastSpeed = 0;
  let lastDensity = 0;
  let lastAltitude = 0;
  const aero = (context) => {
    lastSpeed = norm(context.velocityBody);
    lastDensity = context.density;
    lastAltitude = context.altitude;
    const k = 0.5 * context.density * cd * area * lastSpeed;
    return { forceBody: Float64Array.of(-k * context.velocityBody[0], -k * context.velocityBody[1], -k * context.velocityBody[2]), momentBody: v3() };
  };
  const { sim } = makeSim({
    bodySpec: { id: 'drop', massProperties: sphereProps(mass), r: [0, 0, r0], v: [0, 0, 0] },
    j2: false,
    aero,
  });
  runTicks(sim, Math.round(40 * 80));
  const rFinal = EARTH.b + lastAltitude;
  const g = EARTH.GM / (rFinal * rFinal);
  const terminal = Math.sqrt((2 * mass * g) / (lastDensity * cd * area));
  assert.ok(lastSpeed > 0.99 * terminal && lastSpeed < 1.02 * terminal, `terminal speed ${lastSpeed} vs analytic ${terminal} (rho ${lastDensity}, alt ${lastAltitude})`);
  assert.ok(Math.abs(lastSpeed - terminal) / terminal < 0.02, `terminal speed ${lastSpeed} vs analytic ${terminal}`);
});

test('core: two identical runs produce the same determinism hash', () => {
  const run = () => {
    const { sim } = makeSim({
      bodySpec: { id: 'hash', massProperties: sphereProps(750), r: [EARTH.a + 150e3, 0, 0], v: [0, 7200, 300] },
      j2: true,
    });
    runTicks(sim, 500);
    return hashState(sim.state);
  };
  assert.equal(run(), run());
});

test('core: a different number of ticks gives a different hash', () => {
  const run = (n) => {
    const { sim } = makeSim({
      bodySpec: { id: 'hash', massProperties: sphereProps(750), r: [EARTH.a + 150e3, 0, 0], v: [0, 7200, 300] },
      j2: true,
    });
    runTicks(sim, n);
    return hashState(sim.state);
  };
  assert.notEqual(run(10), run(11));
});
