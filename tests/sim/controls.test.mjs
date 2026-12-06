import { test, assert } from '../harness.mjs';
import { readFileSync } from 'node:fs';
import { CONTROL, DT, TICKS } from '../../src/config/constants.js';
import { earthRotationAngle, siteToEci, siteToEciVelocity } from '../../src/frames/frames.js';
import { loadSitesRegistryNode } from '../../src/world/sites-node.js';
import { buildVehicle } from '../../src/vehicle/stack-builder.js';
import { rcsWrench } from '../../src/parts/rcs.js';
import { attachControls, controlsHook, createControls } from '../../src/sim/controls.js';
import { attachContact, legContactPoints } from '../../src/sim/contact.js';
import { createCommandBus, CommandError } from '../../src/sim/bus.js';
import { createSimulation, stepSimulation } from '../../src/sim/core.js';
import { createEventLog } from '../../src/sim/events.js';
import { addBody, createBody, createSimState } from '../../src/sim/state.js';

const VEHICLES = JSON.parse(readFileSync('data/vehicles/f9-vehicles.json', 'utf8'));
const STRUCTURES = JSON.parse(readFileSync('data/parts/f9b5-structures.json', 'utf8')).parts;
const SITE = loadSitesRegistryNode().get('lz-fl-1');
const vehicle = () => buildVehicle(VEHICLES, 'f9b5', { structureDefinitions: STRUCTURES }).assembly;

const bodyAtPad = (assembly, vEnu = new Float64Array(3)) => {
  const theta = earthRotationAngle(0, 0);
  const enu = Float64Array.of(0, 0, 60);
  const site = SITE.frame;
  const state = createSimState();
  const r = siteToEci(new Float64Array(3), site, enu, theta);
  const v = siteToEciVelocity(new Float64Array(3), site, vEnu, enu, theta);
  const body = createBody({ id: 'v', assembly, r, v });
  addBody(state, body);
  return { state, body, site };
};

test('controls: legs deploy through the actuator model and the contact geometry follows', () => {
  const assembly = vehicle();
  const { state, body } = bodyAtPad(assembly);
  const controls = attachControls(body, { legsInitial: 0 });
  assert.equal(controls.legs.length, 1);
  assert.equal(controls.fins.length, 4);
  assert.equal(controls.rcs.length, 1);
  assert.equal(body.legsDeploy, 0);
  assert.equal(legContactPoints(assembly, body.legsDeploy).length, 0, 'stowed: no feet');

  const events = createEventLog();
  const sim = createSimulation({ state, events, hooks: { actuators: controlsHook } });

  controls.legsCommand(1);
  for (let i = 0; i < TICKS(6); i += 1) stepSimulation(sim);
  assert.ok(body.legsDeploy > 0.999, `deployed to ${body.legsDeploy}`);
  assert.equal(events.list({ type: 'legs.deployed' }).length, 1);
  assert.equal(legContactPoints(assembly, body.legsDeploy).length, 4, 'deployed: four feet');
  assert.ok(controls.legs.every((leg) => leg.actuator.state.atMax));
  assert.ok(CONTROL.legs.maxRatePerS > 0);
});

test('controls: a positive grid-fin deflection pushes that station counter-clockwise (tangential force)', () => {
  const assembly = vehicle();
  // 200 m/s straight down at the pad: dynamic pressure is large enough to see the fin force.
  const { state, body } = bodyAtPad(assembly, Float64Array.of(0, 0, -200));
  const controls = attachControls(body);
  controls.finCommand('gridfin-1', CONTROL.gridFin.maxAngleRad);
  const sim = createSimulation({ state });
  controls.actuate(sim, body); // move the fin actuator to its command
  const { forceBody, momentBody } = controls.forces(sim, body);
  const fin = controls.fins.find((entry) => entry.partId === 'gridfin-1');
  const along = forceBody[0] * fin.normal[0] + forceBody[1] * fin.normal[1];
  assert.ok(along > 0, `force along the fin normal: ${along}`);
  assert.ok(Math.abs(forceBody[2]) < 1e-9, 'no axial component from the fin model');
  assert.ok(momentBody[2] > 0, `expected a positive yaw moment, got ${momentBody[2]}`);

  // Zero deflection gives exactly no force; the actuator saturates at the envelope.
  controls.finCommand('gridfin-1', 0);
  controls.actuate(sim, body);
  const zero = controls.forces(sim, body);
  assert.deepEqual(Array.from(zero.forceBody), [0, 0, 0]);
  controls.finCommand('gridfin-1', 10);
  assert.equal(controls.fins[0].actuator.target, 10);
  controls.fins[0].actuator.step(DT);
  assert.ok(Math.abs(controls.fins[0].actuator.state.position) <= CONTROL.gridFin.maxAngleRad);
});

test('controls: RCS duties produce exactly the S07 wrench about the body COM', () => {
  const assembly = vehicle();
  const { state, body } = bodyAtPad(assembly);
  const controls = attachControls(body);
  controls.rcsCommand('c1-ccw', 1);
  controls.rcsCommand('c3-cw', 0.5);
  const sim = createSimulation({ state });
  const result = controls.forces(sim, body);
  const entry = controls.rcs[0];
  const expected = rcsWrench(entry.layout, { 'c1-ccw': 1, 'c3-cw': 0.5 }, {
    ambientPressurePa: 0,
    comM: { x: body.comRoot[0], y: body.comRoot[1], z: body.comRoot[2] },
  });
  assert.ok(Math.abs(result.forceBody[2] - expected.force.z) < 1e-9);
  assert.ok(Math.abs(result.momentBody[0] - expected.torque.x) < 1e-9);
  assert.ok(expected.force.z !== 0 && expected.torque.x !== 0);

  controls.rcsCommand('c1-ccw', 0);
  controls.rcsCommand('c3-cw', 0);
  const off = controls.forces(sim, body);
  assert.deepEqual(Array.from(off.forceBody), [0, 0, 0]);
});

test('controls: commands are validated through the bus and reject unknown hardware', () => {
  const assembly = vehicle();
  const { state, body } = bodyAtPad(assembly);
  const controls = attachControls(body);
  const bus = createCommandBus({ handlers: controls.handlers });
  const tick = state.tick;
  bus.send('legs.deploy', { bodyId: 'v', fraction: 1 }, { tick, source: 'manual' });
  bus.send('gridfin.set', { bodyId: 'v', finId: 'gridfin-2', angleRad: 0.1 }, { tick, source: 'manual' });
  bus.send('rcs.set', { bodyId: 'v', thrusterId: 'c4-out', duty: 0.25 }, { tick, source: 'manual' });
  const sim = { state };
  bus.dispatch(sim);
  assert.equal(controls.legs[0].actuator.target, 1);
  assert.equal(controls.fins.find((fin) => fin.partId === 'gridfin-2').actuator.target, 0.1);
  assert.equal(controls.rcs[0].duties['c4-out'], 0.25);

  const code = (fn) => {
    try {
      fn();
    } catch (error) {
      assert.ok(error instanceof CommandError, `expected CommandError, got ${error}`);
      return error.code;
    }
    return null;
  };
  assert.equal(code(() => bus.send('legs.deploy', { bodyId: 'v', fraction: 2 }, { tick: tick + 1, source: 'manual' })), 'bad_payload');
  // Handler-side refusals happen at dispatch: use a fresh bus per case.
  const dispatchError = (type, payload) => {
    const fresh = createCommandBus({ handlers: controls.handlers });
    fresh.send(type, payload, { tick: 0, source: 'manual' });
    return code(() => fresh.dispatch({ state }));
  };
  assert.equal(dispatchError('gridfin.set', { bodyId: 'v', finId: 'fin-x', angleRad: 0.1 }), 'unknown_fin');
  assert.equal(dispatchError('rcs.set', { bodyId: 'v', thrusterId: 'zzz', duty: 0.1 }), 'unknown_thruster');
  assert.equal(dispatchError('legs.deploy', { bodyId: 'ghost', fraction: 1 }), 'unknown_body');
  const plain = createBody({
    id: 'plain', r: [7e6, 0, 0], v: [0, 0, 0],
    massProperties: { mass: 1, centerOfMass: [0, 0, 0], inertia: [1, 0, 0, 0, 1, 0, 0, 0, 1] },
  });
  addBody(state, plain);
  assert.equal(dispatchError('legs.deploy', { bodyId: 'plain', fraction: 1 }), 'no_controls');
  assert.throws(() => createControls({ assembly: null }), TypeError);
});

test('controls: a body without control hardware is unaffected and the hook steps every body', () => {
  const assembly = vehicle();
  const { state, body } = bodyAtPad(assembly);
  attachControls(body, { legsInitial: 0.5 });
  const sim = createSimulation({ state });
  controlsHook(sim);
  assert.ok(body.legsDeploy >= 0.5, 'no command, no motion beyond the initial state');
  assert.equal(sim.state.tick, 0, 'the hook does not advance time');
});
