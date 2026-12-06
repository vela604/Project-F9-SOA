import { test, assert } from '../harness.mjs';
import { createBodyCards } from '../../src/ui/body-cards.js';
import { createEventTimeline, formatMissionTime, eventLabel, eventSeverity } from '../../src/ui/event-timeline.js';
import { createEventLog } from '../../src/sim/events.js';

const body = (id, mass) => ({
  id,
  mass,
  legsDeploy: 0,
  assembly: { size: 3, nodes: new Map([['p', { capabilities: { stage: 's1' } }]]) },
});

test('body cards: a new body auto-opens, focus/follow/camera reach their callbacks', () => {
  const focused = [];
  const cameras = [];
  const cards = createBodyCards({ onFocus: (id) => focused.push(id), onCamera: (id, rig) => cameras.push([id, rig]) });
  const bodies = new Map([['a', body('a', 550000)]]);
  const first = cards.sync(bodies);
  assert.deepEqual(first.newlyOpened, []);
  assert.equal(first.cards.length, 1);
  assert.equal(first.cards[0].stages[0], 's1');
  assert.equal(cards.focusBodyId, 'a');

  bodies.set('b', body('b', 30000));
  const second = cards.sync(bodies);
  assert.deepEqual(second.newlyOpened, ['b']);
  assert.equal(second.cards.length, 2);

  cards.follow('b');
  assert.deepEqual(focused, ['b']);
  assert.deepEqual(cameras, [['b', 'chase']]);
  assert.equal(cards.followedBodyId, 'b');
  cards.camera('a', 'pad');
  assert.deepEqual(cameras.at(-1), ['a', 'pad']);
  assert.throws(() => cards.camera('a', 'nope'), /must be one of/);
  assert.throws(() => cards.focus('nope'), /no card/);

  cards.close('b');
  assert.equal(cards.isOpen('b'), false);
  cards.open('b');
  assert.equal(cards.isOpen('b'), true);

  bodies.delete('a');
  cards.sync(bodies);
  assert.equal(cards.list().length, 1);
});

test('event timeline: mission time, labels and severities', () => {
  assert.equal(formatMissionTime(0), 'T+00:00.0');
  assert.equal(formatMissionTime(61), 'T+01:01.0');
  assert.equal(formatMissionTime(-1.5), 'T-00:01.5');
  assert.equal(eventLabel('max_q'), 'Max Q');
  assert.equal(eventLabel('custom_thing'), 'custom thing');
  assert.equal(eventSeverity('crash'), 'danger');
  assert.equal(eventSeverity('liftoff'), 'accent');
  assert.equal(eventSeverity('unknown'), 'info');
});

test('event timeline: newest first, capped to the row window and filtered', () => {
  const events = createEventLog();
  events.emit('liftoff', { bodyId: 'a' }, { tick: 0 });
  events.emit('max_q', { q: 36000 }, { tick: 4800 });
  events.emit('separation', { partId: 'adapter' }, { tick: 9600 });
  events.emit('crash', { reason: 'hull_contact' }, { tick: 9700 });
  const timeline = createEventTimeline({ events, maxRows: 2 });
  const rows = timeline.rows();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].type, 'crash');
  assert.equal(rows[0].label, 'Crash');
  assert.equal(rows[0].severity, 'danger');
  assert.ok(rows[0].time.startsWith('T+'));
  const oldestFirst = timeline.rows({ newestFirst: false, sinceTick: 4800, types: ['max_q', 'separation'] });
  assert.deepEqual(oldestFirst.map((row) => row.type), ['max_q', 'separation']);
  assert.deepEqual(timeline.summary(), { danger: 1, warn: 0, ok: 0, accent: 3, info: 0 });
  assert.equal(timeline.count(), 4);
});
