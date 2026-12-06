import { test, assert } from '../harness.mjs';
import { createTimePanel, TIME_SCALES } from '../../src/ui/time-panel.js';
import { createCheatPanel, CHEAT_ACTIONS } from '../../src/ui/cheat-panel.js';

function fakeClock() {
  let scale = 1;
  let paused = false;
  let tick = 0;
  return {
    get scale() { return scale; },
    get paused() { return paused; },
    setScale(value) { scale = value; },
    pause() { paused = true; },
    resume() { paused = false; },
    step() { tick += 1; return tick; },
    advance(realSeconds) { const n = Math.floor(realSeconds * 10); tick += n; return n; },
  };
}

test('time panel: scales, pause, single step and real-time advance', () => {
  const sim = { state: { tick: 0 } };
  const panel = createTimePanel({ sim, controls: fakeClock() });
  assert.deepEqual(panel.scales(), TIME_SCALES);
  assert.equal(panel.setScale(5), 5);
  assert.throws(() => panel.setScale(3), /choose one of/);
  assert.throws(() => panel.setScale(NaN), /finite/);

  assert.equal(panel.togglePause(), true);
  assert.equal(panel.status().paused, true);
  panel.resume();
  assert.equal(panel.status().paused, false);
  assert.equal(panel.step(), 1);
  sim.state.tick = 1;
  assert.equal(panel.advance(0.5), 5);
  assert.equal(panel.status().scale, 5);
  assert.equal(panel.status().tick, 1);
});

test('time panel: fast-forward is delegated with its stop events and refuses an empty target', () => {
  const sim = { state: { tick: 0 } };
  const calls = [];
  const panel = createTimePanel({
    sim,
    controls: fakeClock(),
    runFastForward: (innerSim, options) => {
      calls.push(options);
      return Object.freeze({ endTick: 42, reason: 'event', samples: [] });
    },
  });
  const result = panel.fastForward({ durationSeconds: 2, stopOn: ['meco'], sampleEveryS: 0.5 });
  assert.equal(result.endTick, 42);
  assert.equal(calls[0].durationSeconds, 2);
  assert.deepEqual(calls[0].stopOn, ['meco']);
  assert.equal(calls[0].sampleEveryS, 0.5);

  panel.fastForward({ toTick: 100 });
  assert.equal(calls[1].toTick, 100);
  assert.throws(() => panel.fastForward({}), /durationSeconds/);
  assert.throws(() => panel.fastForward({ durationSeconds: 1, stopOn: [1] }), /event type strings/);
});

test('cheat panel: every action reaches the cheat API and stays flagged', () => {
  const calls = [];
  const cheat = {
    cheated: false,
    actions: [],
    setFuel(fraction) { this.cheated = true; calls.push({ kind: 'fuel', fraction }); return fraction; },
    setBody(bodyId, patch) { this.cheated = true; calls.push({ kind: 'body', bodyId, patch }); return patch; },
    setTick(tick) { this.cheated = true; calls.push({ kind: 'tick', tick }); return tick; },
    setEngine(bodyId, engineId, patch) { this.cheated = true; calls.push({ kind: 'engine', bodyId, engineId, patch }); return patch; },
  };
  const panel = createCheatPanel({ cheat });
  assert.equal(panel.flagged, false);
  assert.equal(panel.actions().length, CHEAT_ACTIONS.length);

  panel.refill();
  assert.deepEqual(calls.at(-1), { kind: 'fuel', fraction: 1 });
  panel.setFuel(0.25);
  assert.equal(calls.at(-1).fraction, 0.25);
  panel.setPosition('f9b5', [1, 2, 3], [4, 5, 6]);
  assert.deepEqual(calls.at(-1).patch, { r: [1, 2, 3], v: [4, 5, 6] });
  panel.setAttitude('f9b5', [1, 0, 0, 0], [0, 0, 0]);
  assert.deepEqual(calls.at(-1).patch, { q: [1, 0, 0, 0], w: [0, 0, 0] });
  panel.apply('tick', { tick: 40 });
  assert.deepEqual(calls.at(-1), { kind: 'tick', tick: 40 });
  panel.apply('engine', { bodyId: 'f9b5', engineId: 'e', run: true });
  assert.deepEqual(calls.at(-1).patch, { run: true });
  assert.equal(panel.flagged, true);

  assert.throws(() => panel.setFuel(2), /fraction in \[0, 1\]/);
  assert.throws(() => panel.setPosition('b', [1, 2], [0, 0, 0]), /3 finite numbers/);
  assert.throws(() => panel.setAttitude('b', [1, 0, 0], [0, 0, 0]), /4 finite numbers/);
  assert.throws(() => panel.apply('nope'), /no cheat action/);
});
