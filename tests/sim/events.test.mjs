import { test, assert } from '../harness.mjs';
import { EVENT_SOURCES, EventLogError, createEventLog } from '../../src/sim/events.js';

test('events: entries carry a monotonic sequence, tick, type, source and frozen data', () => {
  const log = createEventLog();
  const payload = { altitudeM: 12.5, nested: { stage: 's1' } };
  const first = log.emit('liftoff', payload, { tick: 4, source: 'sim' });
  const second = log.emit('max_q', { dynamicPressurePa: 30000 }, { tick: 90 });
  assert.equal(first.seq, 0);
  assert.equal(second.seq, 1);
  assert.equal(second.source, 'sim');
  assert.equal(second.tick, 90);
  assert.equal(log.size, 2);
  payload.altitudeM = 99;
  assert.equal(first.data.altitudeM, 12.5, 'the log keeps its own snapshot');
  assert.ok(Object.isFrozen(first) && Object.isFrozen(first.data) && Object.isFrozen(first.data.nested));
  assert.deepEqual([...EVENT_SOURCES], ['sim', 'manual', 'script', 'cheat', 'guidance']);
});

test('events: invalid input is rejected explicitly', () => {
  const log = createEventLog();
  assert.throws(() => log.emit('', {}, { tick: 0 }), EventLogError);
  assert.throws(() => log.emit('x', {}, { tick: -1 }), EventLogError);
  assert.throws(() => log.emit('x', {}, { tick: 0, source: 'wizard' }), EventLogError);
  assert.throws(() => log.emit('x', [1, 2], { tick: 0 }), EventLogError);
  assert.throws(() => createEventLog({ capacity: -1 }), RangeError);
});

test('events: list/first/count filter by type, source and tick range', () => {
  const log = createEventLog();
  log.emit('engine.ignition', { engineId: 'a' }, { tick: 0, source: 'script' });
  log.emit('engine.ignition', { engineId: 'b' }, { tick: 0, source: 'script' });
  log.emit('liftoff', {}, { tick: 2 });
  log.emit('engine.shutdown_complete', {}, { tick: 30 });
  assert.equal(log.count(), 4);
  assert.equal(log.count('engine.ignition'), 2);
  assert.equal(log.list({ type: 'engine.ignition' }).length, 2);
  assert.equal(log.list({ type: ['liftoff', 'engine.shutdown_complete'] }).length, 2);
  assert.equal(log.list({ source: 'script' }).length, 2);
  assert.equal(log.list({ sinceTick: 2 }).length, 2);
  assert.equal(log.list({ sinceTick: 1, untilTick: 2 }).length, 1);
  assert.equal(log.first('liftoff').tick, 2);
  assert.equal(log.first('missing'), null);
});

test('events: a capacity keeps only the newest entries and toJSON is a plain copy', () => {
  const log = createEventLog({ capacity: 2 });
  log.emit('a', { i: 1 }, { tick: 0 });
  log.emit('b', { i: 2 }, { tick: 1 });
  log.emit('c', { i: 3 }, { tick: 2 });
  assert.equal(log.size, 2);
  assert.deepEqual(log.entries.map((e) => e.type), ['b', 'c']);
  const json = log.toJSON();
  assert.deepEqual(json.map((e) => e.type), ['b', 'c']);
  json[0].type = 'changed';
  assert.equal(log.entries[0].type, 'b');
  log.clear();
  assert.equal(log.size, 0);
});
