import { test, assert } from '../harness.mjs';
import { TICKS } from '../../src/config/constants.js';
import { createCheat } from '../../src/sim/cheat.js';
import { stepSimulation } from '../../src/sim/core.js';
import { createScenarioWorld } from '../../src/sim/runner-node.js';
import { runScenario } from '../../src/sim/runner-node.js';

function setup() {
  const w = createScenarioWorld({ scenarioId: 'pad' });
  const cheat = createCheat(w.sim, { plant: w.plant, feed: w.feed, events: w.events, bus: w.bus });
  return { w, cheat };
}

test('cheat: editing a body flags the run and logs one cheat event', () => {
  const { w, cheat } = setup();
  assert.equal(w.sim.cheated, false);
  assert.equal(cheat.cheated, false);

  const before = Array.from(w.body.r);
  cheat.setBody('f9b5', { r: [before[0], before[1], before[2] + 1000], v: [0, 0, 0] });
  assert.equal(w.sim.cheated, true);
  assert.equal(cheat.cheated, true);
  assert.equal(w.body.r[2], before[2] + 1000);
  assert.equal(w.body.v[2], 0);

  const events = w.events.list({ type: 'cheat' });
  assert.equal(events.length, 1);
  assert.equal(events[0].source, 'cheat');
  assert.equal(events[0].data.action, 'set_body');
  assert.equal(events[0].data.bodyId, 'f9b5');
  assert.deepEqual(cheat.actions.map((entry) => entry.action), ['set_body']);

  assert.throws(() => cheat.setBody('f9b5', { mass: 1 }), /unknown field/);
  assert.throws(() => cheat.setBody('nope', { r: [0, 0, 0] }), /no body/);
});

test('cheat: fuel, engine state, tick and bus commands all go through normal validation', () => {
  const { w, cheat } = setup();
  const fullMass = w.body.mass;
  cheat.setFuel(0.5);
  assert.ok(w.body.mass < fullMass, 'draining propellant lightens the body');
  for (const tank of w.feed.snapshot().tanks) assert.ok(Math.abs(tank.fillFraction - 0.5) <= 1e-9, `${tank.id} at ${tank.fillFraction}`);

  const engineId = [...w.built.assembly.nodes.values()].find((part) => part.capabilities?.resolvedEngine).id;
  cheat.setEngine('f9b5', engineId, { phase: 'off', massFlowFraction: 0, run: true, throttle: 1 });
  const row = w.plant.snapshot().find((entry) => entry.bodyId === 'f9b5' && entry.engineId === engineId);
  assert.equal(row.run, true);
  assert.equal(row.throttleTarget, 1);
  assert.throws(() => cheat.setEngine('f9b5', 'nope', { run: true }), /no engine/);

  const commandTick = w.sim.state.tick;
  cheat.command('legs.deploy', { bodyId: 'f9b5', fraction: 1 });
  assert.equal(w.bus.pending, 1);
  stepSimulation(w.sim); // the bus applies queued commands at the tick they target
  const last = w.bus.log[w.bus.log.length - 1];
  assert.equal(last.type, 'legs.deploy');
  assert.equal(last.source, 'cheat');
  assert.equal(last.tick, commandTick);

  const tick = w.sim.state.tick + TICKS(5);
  cheat.setTick(tick);
  assert.equal(w.sim.state.tick, tick);
  assert.throws(() => cheat.setTick(-1), /non-negative/);
  assert.deepEqual(cheat.actions.map((entry) => entry.action), ['set_fuel', 'set_engine', 'command', 'set_tick']);
});

test('cheat: a cheated scenario run reports the flag', () => {
  const clean = runScenario({ scenarioId: 'orbit', ticks: 1 });
  assert.equal(clean.cheated, false);
  const { w, cheat } = setup();
  cheat.setBody('f9b5', { w: [0, 0, 0.01] });
  assert.equal(w.sim.cheated, true);
  assert.equal(w.sim.state.bodies.get('f9b5').w[2], 0.01);
});
