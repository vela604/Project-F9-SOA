import { test, assert } from '../harness.mjs';
import { CONTROL } from '../../src/config/constants.js';
import { createCommandDeck, CommandDeckError } from '../../src/ui/command-deck.js';
import { loadVehicleData, buildOne } from '../vehicle/vehicle-data.mjs';

const built = buildOne(loadVehicleData(), 'f9b5');

test('command deck: discovers engines, stages, legs, fins, RCS, separables and fairing pairs', () => {
  const deck = createCommandDeck({ assembly: built.assembly, bodyId: 'f9b5', send: () => {} });
  const info = deck.describe();
  assert.equal(info.bodyId, 'f9b5');
  assert.equal(info.engines.length, 10, 'nine Merlin 1D plus one MVac');
  assert.ok(info.engines.every((engine) => engine.engineId === engine.partId));
  assert.ok(info.engines.some((engine) => engine.gimbal), 'at least the sea-level engines have a gimbal envelope');
  assert.equal(info.stages.length, 2);
  assert.equal(info.legSets.length, 1);
  assert.equal(info.fins.length, 4);
  assert.ok(info.rcs.length > 0);
  const separableIds = info.separable.map((part) => part.partId);
  assert.ok(separableIds.includes('adapter'), `separables: ${separableIds.join(', ')}`);
  assert.ok(separableIds.includes('interstage'));
  assert.equal(info.fairingPairs.length, 1);
  assert.equal(info.fairingPairs[0].partIds.length, 2);
  assert.ok(Object.isFrozen(info));
});

test('command deck: commands carry the body id, the requested value and the right type', () => {
  const sent = [];
  const send = (type, payload, options) => sent.push({ type, payload, options });
  const deck = createCommandDeck({ assembly: built.assembly, bodyId: 'f9b5', send, source: 'manual' });
  const engineId = deck.engines()[0].engineId;

  deck.throttle(engineId, 0.5);
  assert.deepEqual(sent.at(-1), {
    type: 'engine.throttle',
    payload: { bodyId: 'f9b5', engineId, throttle: 0.5 },
    options: { source: 'manual' },
  });

  deck.ignite(engineId, 1);
  assert.equal(sent.at(-1).type, 'engine.run');
  assert.equal(sent.at(-1).payload.run, true);
  assert.equal(sent.at(-1).payload.throttle, 1);

  deck.shutdown(engineId);
  assert.equal(sent.at(-1).payload.run, false);

  deck.gimbal(engineId, 0.02, -0.03);
  assert.equal(sent.at(-1).type, 'engine.gimbal');
  assert.deepEqual([sent.at(-1).payload.pitch, sent.at(-1).payload.yaw], [0.02, -0.03]);

  deck.legs(0.6);
  assert.equal(sent.at(-1).type, 'legs.deploy');
  assert.equal(sent.at(-1).payload.fraction, 0.6);

  deck.fin(deck.describe().fins[0], 10);
  assert.equal(sent.at(-1).payload.angleRad, CONTROL.gridFin.maxAngleRad, 'fin input is clamped to the envelope');

  deck.rcs(deck.describe().rcs[0].thrusterId, 0.25);
  assert.equal(sent.at(-1).payload.duty, 0.25);

  deck.releaseClamps();
  assert.equal(sent.at(-1).type, 'clamps.release');

  deck.throttleStage(deck.stages()[1].stage, 0.8);
  assert.equal(sent.at(-1).type, 'engine.throttle');
  assert.equal(sent.at(-1).payload.throttle, 0.8);
});

test('command deck: stage separation drops whole stages from the stage tags', () => {
  const data = loadVehicleData();
  const sent = [];
  const deck = createCommandDeck({
    assembly: buildOne(data, 'f9b5').assembly,
    bodyId: 'f9b5',
    separationGroups: [['s1'], ['fairing']],
    send: (type, payload) => sent.push({ type, payload }),
  });
  const plans = deck.stageSeparations();
  assert.equal(deck.describe().stageSeparations.length, 1, 'describe exposes the same plans');
  assert.equal(plans.length, 1, 'the fairing has its own Split fairing action');
  assert.deepEqual(plans[0].partIds, ['s2-skirt'], 'the upper stack leaves, the interstage stays');
  assert.equal(plans[0].mode, 'root-leaves');
  assert.deepEqual(plans[0].newBodyIds, ['f9b5-upper']);
  deck.separateStages(0);
  assert.deepEqual(sent.at(-1), { type: 'stage.separate', payload: { bodyId: 'f9b5', partId: 's2-skirt', newBodyId: 'f9b5-upper' } });

  const heavy = createCommandDeck({
    assembly: buildOne(data, 'fh').assembly,
    bodyId: 'fh',
    separationGroups: [['sl-b', 'sr-b'], ['core']],
    send: () => {},
  });
  const side = heavy.stageSeparations()[0];
  assert.equal(heavy.stageSeparations().length, 1, 'the core drop waits until both side boosters are gone');
  assert.equal(side.mode, 'children-leave');
  assert.deepEqual(side.partIds, ['sl-skirt', 'sr-skirt'], 'both whole side boosters leave');
  assert.deepEqual(side.newBodyIds, ['fh-sl-skirt', 'fh-sr-skirt']);

  assert.throws(() => deck.separateStages(9), /no stage separation/);
});

test('command deck: separation and fairing split use derived body ids and refuse bad input', () => {
  const sent = [];
  const deck = createCommandDeck({ assembly: built.assembly, bodyId: 'f9b5', send: (type, payload) => sent.push({ type, payload }) });
  deck.separate('adapter');
  assert.deepEqual(sent.at(-1), { type: 'stage.separate', payload: { bodyId: 'f9b5', partId: 'adapter', newBodyId: 'f9b5-adapter' } });

  deck.splitFairing(0);
  const payload = sent.at(-1).payload;
  assert.equal(sent.at(-1).type, 'fairing.split');
  assert.equal(payload.partIds.length, 2);
  assert.equal(payload.newBodyIds.length, 2);
  assert.ok(payload.partIds.every((id) => payload.newBodyIds.includes(`f9b5-${id}`)));

  assert.throws(() => deck.separate('nope'), CommandDeckError);
  assert.throws(() => deck.splitFairing(4), /no fairing pair/);
  assert.throws(() => deck.throttle('nope', 2), /\[0, 1\]/);
  assert.throws(() => deck.throttleStage('nope', 1), /no engine in stage/);
  assert.throws(() => deck.gimbal('x', NaN, 0), /finite angle/);
});
