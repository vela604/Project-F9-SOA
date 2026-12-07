import { test, assert } from '../harness.mjs';
import { createSitesRegistry } from '../../src/world/sites.js';
import { loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { hashState } from '../../src/sim/state.js';
import { createSimWorld } from '../../src/ui/sim-world.js';
import { createQuicksavePanel } from '../../src/ui/quicksave-panel.js';
import { readFileSync } from 'node:fs';

const sites = createSitesRegistry(JSON.parse(readFileSync(new URL('../../data/sites.json', import.meta.url), 'utf8')));
const vehicleData = loadVehicleData().vehicles;
const structures = loadVehicleData().structures;

const make = (options = {}) => createSimWorld({
  data: vehicleData,
  structures,
  sites,
  vehicleId: 'f9b5',
  siteId: 'launch-f9-fl',
  scenarioId: 'pad',
  ...options,
});

test('sim world: pad start wires feed, plant, controls, recorder, cheat and quicksave', () => {
  const world = make();
  assert.equal(world.body.id, 'f9b5');
  assert.ok(world.body.constraint, 'the pad scenario holds the body');
  assert.equal(world.scenario.id, 'pad');
  assert.ok(world.feed.snapshot().tanks.length > 0);
  assert.ok(world.recorder.channels.some((channel) => channel.id === 'altitude'));
  assert.equal(world.cheat.cheated, false);
  assert.deepEqual(world.quicksave.labels(), []);
  assert.equal(world.bodies().size, 1);
  assert.ok(world.flight().altitudeM >= 0);
  assert.throws(() => world.bodyFor('nope'), /no body/);
});

test('sim world: a held vehicle stands on its deck, root above the surface', () => {
  const world = make({ padHeightM: 8 });
  const siteAlt = sites.get('launch-f9-fl').frame.alt;
  const rootAltitude = world.flight().altitudeM - world.body.comRoot[2];
  assert.ok(Math.abs(rootAltitude - (siteAlt + 8)) < 1, `root altitude ${rootAltitude} m`);
  assert.ok(world.body.comRoot[2] > 10, 'the COM sits well above the root');
});

test('sim world: two worlds step bit-identically, and a quicksave restore continues identically', () => {
  const a = make();
  const b = make();
  a.step(16);
  b.step(16);
  assert.equal(hashState(a.state), hashState(b.state));

  const checkpoints = createQuicksavePanel({ quicksave: a.quicksave });
  const saved = checkpoints.save('after-16');
  assert.equal(saved.tick, 16);
  assert.deepEqual(checkpoints.labels(), ['after-16']);
  a.step(32);
  assert.notEqual(hashState(a.state), hashState(b.state));
  checkpoints.load('after-16');
  assert.equal(hashState(a.state), hashState(b.state), 'quickload is bit-identical');
  assert.deepEqual(checkpoints.list(), [{ label: 'after-16', tick: 16 }]);
  assert.throws(() => checkpoints.load('missing'), /no quicksave/);
  assert.throws(() => checkpoints.save('bad/label'), /letters, digits/);
});

test('sim world: the command deck releases the pad hold through the real bus', () => {
  const world = make();
  const deck = createSimWorldDeck(world, 'f9b5');
  deck.releaseClamps();
  assert.equal(world.bus.pending, 1);
  world.step(1);
  assert.equal(world.bus.log.at(-1).type, 'clamps.release');
  assert.ok(!world.body.constraint, 'the pad hold is cleared');

  const engineId = deck.engines()[0].engineId;
  deck.ignite(engineId, 0.9);
  world.step(1);
  assert.equal(world.bus.log.at(-1).type, 'engine.run');
  assert.equal(world.bus.log.at(-1).payload.run, true);
});

test('sim world: ignition burns propellant and a pad launch logs no crash', () => {
  const world = make();
  const deck = createSimWorldDeck(world, 'f9b5');
  assert.equal(world.contact, null, 'the pad holds the mount, not the ground contact patch');
  const massBefore = world.body.mass;

  deck.releaseClamps();
  deck.igniteStage('s1', 1);
  world.step(80);
  assert.ok(world.body.mass < massBefore, `mass must fall while the engines run (${massBefore} -> ${world.body.mass})`);

  world.step(720);
  const types = world.events.list().map((event) => event.type);
  assert.ok(types.includes('liftoff'), 'the released, ignited vehicle lifts off');
  assert.equal(types.filter((type) => type === 'crash').length, 0, 'a pad launch must not emit a crash');
  assert.ok(world.flight().altitudeM > 0, 'the vehicle is above the pad');
});

test('sim world: the FH core drop is offered only after both side boosters have left', () => {
  const world = make({ vehicleId: 'fh', siteId: 'launch-fh-fl' });
  const deck = createSimWorldDeck(world, 'fh', [['sl-b', 'sr-b'], ['core']]);
  assert.deepEqual(deck.stageSeparations().map((plan) => plan.tags), [['sl-b', 'sr-b']]);

  deck.separateStages(0);
  world.step(1);
  const plans = deck.stageSeparations();
  assert.equal(plans.length, 1, 'the core drop replaces the completed side-booster drop');
  assert.deepEqual(plans[0].tags, ['core']);
  assert.equal(plans[0].mode, 'root-leaves');

  deck.separateStages(0);
  world.step(1);
  assert.ok(world.bodyFor('fh-upper').assembly.nodes.size > 0);
  assert.equal(deck.stageSeparations().length, 0, 'nothing is left to drop');
});

test('sim world: stage separation is wired through the bus and creates the upper body', () => {
  const world = make();
  const deck = createDeck({
    assembly: world.body.assembly,
    bodyId: 'f9b5',
    separationGroups: [['s1']],
    send: (type, payload, options) => world.bus.send(type, payload, options),
  });
  assert.deepEqual(deck.stageSeparations()[0].partIds, ['s2-skirt']);
  deck.separateStages(0);
  world.step(1);
  assert.deepEqual([...world.bodies().keys()], ['f9b5', 'f9b5-upper']);
  assert.ok(world.bodyFor('f9b5-upper').assembly.nodes.size > 0);
  assert.equal(world.events.list().filter((event) => event.type === 'separation').length, 1);
});

function createSimWorldDeck(world, bodyId, separationGroups = []) {
  // The deck is a UI model over a live world; importing it here keeps the test on the real path.
  return createDeck({ assembly: world.bodyFor(bodyId).assembly, bodyId, separationGroups, send: (type, payload, options) => world.bus.send(type, payload, options) });
}

import { createCommandDeck } from '../../src/ui/command-deck.js';
const createDeck = createCommandDeck;
