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

function createSimWorldDeck(world, bodyId) {
  // The deck is a UI model over a live world; importing it here keeps the test on the real path.
  return createDeck({ assembly: world.bodyFor(bodyId).assembly, bodyId, send: (type, payload, options) => world.bus.send(type, payload, options) });
}

import { createCommandDeck } from '../../src/ui/command-deck.js';
const createDeck = createCommandDeck;
