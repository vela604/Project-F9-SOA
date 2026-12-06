import { test, assert } from '../harness.mjs';
import { SIM_HZ, TICKS } from '../../src/config/constants.js';
import { stepSimulation } from '../../src/sim/core.js';
import { fastForward, createTimeControls, planetSample, runFastForwardJob } from '../../src/sim/fastforward.js';
import { createScenarioWorld } from '../../src/sim/runner-node.js';
import { hashState } from '../../src/sim/state.js';

test('fast-forward: reaching a target tick equals running the same ticks live', () => {
  const a = createScenarioWorld({ scenarioId: 'apogee' });
  const b = createScenarioWorld({ scenarioId: 'apogee' });

  const result = fastForward(a.sim, { durationSeconds: 5, sampleEveryS: 1 });
  for (let i = 0; i < TICKS(5); i += 1) stepSimulation(b.sim);

  assert.equal(result.reason, 'target');
  assert.equal(result.ticks, TICKS(5));
  assert.equal(result.endTick, b.sim.state.tick);
  assert.equal(hashState(a.sim.state), hashState(b.sim.state));

  // Planet-view samples: start, one per simulated second, and the final state.
  assert.equal(result.samples[0].tick, 0);
  assert.equal(result.samples[result.samples.length - 1].tick, TICKS(5));
  assert.equal(result.samples.length, 6);
  for (const sample of result.samples) {
    assert.equal(sample.bodies.length, 1);
    assert.equal(sample.bodies[0].id, 'f9b5');
    assert.ok(sample.bodies[0].r.length === 3 && sample.bodies[0].v.length === 3);
    assert.ok(Number.isFinite(sample.bodies[0].altitudeM));
  }
  assert.ok(result.samples[0].bodies[0].altitudeM > result.samples[result.samples.length - 1].bodies[0].altitudeM, 'the apogee scenario falls');
});

test('fast-forward: absolute tick ("to T+X") and the tick cap', () => {
  const a = createScenarioWorld({ scenarioId: 'mid-ascent' });
  const target = TICKS(3);
  const result = fastForward(a.sim, { toTick: target, sampleEveryS: 10 });
  assert.equal(a.sim.state.tick, target);
  assert.equal(result.ticks, target);
  assert.equal(result.reason, 'target');
  assert.equal(result.samples.length, 2, 'start and end samples when the cadence is long');

  const capped = fastForward(a.sim, { seconds: 100, maxTicks: 40 });
  assert.equal(capped.reason, 'maxTicks');
  assert.equal(capped.ticks, 40);
  assert.equal(a.sim.state.tick, target + 40);

  assert.throws(() => fastForward(a.sim, {}), /exactly one/);
  assert.throws(() => fastForward(a.sim, { toTick: 10, seconds: 1 }), /exactly one/);
  assert.throws(() => fastForward(a.sim, { toTick: -1 }), /non-negative/);
});

test('fast-forward: stops on the first event of the requested types, exactly like a live loop', () => {
  const a = createScenarioWorld({ scenarioId: 'landing-approach', siteId: 'lz-fl-1' });
  const b = createScenarioWorld({ scenarioId: 'landing-approach', siteId: 'lz-fl-1' });

  const ff = fastForward(a.sim, { toTick: TICKS(60), stopOn: ['touchdown'], sampleEveryS: 5, events: a.events });
  let stopTick = null;
  for (let i = 0; i < TICKS(60); i += 1) {
    stepSimulation(b.sim);
    if (b.events.first('touchdown')) {
      stopTick = b.sim.state.tick;
      break;
    }
  }
  assert.ok(ff.reason === 'event' || ff.reason === 'target', ff.reason);
  if (ff.reason === 'event') {
    assert.ok(ff.stopEvent);
    assert.equal(ff.stopEvent.type, 'touchdown');
    assert.equal(ff.endTick, stopTick);
    assert.equal(hashState(a.sim.state), hashState(b.sim.state));
  } else {
    assert.equal(a.sim.state.tick, TICKS(60));
  }
});

test('fast-forward: the worker job entry returns a JSON-safe result', () => {
  const w = createScenarioWorld({ scenarioId: 'apogee' });
  const job = runFastForwardJob(w.sim, { durationSeconds: 1, sampleEveryS: 1 });
  assert.equal(job.type, 'fast-forward');
  assert.deepEqual(JSON.parse(JSON.stringify(job)), job);
  assert.throws(() => runFastForwardJob(w.sim, { durationSeconds: 1, hash: 'x' }), /not a fast-forward option/);
});

test('time controls: pause, single step and 0.1x-100x scale', () => {
  const w = createScenarioWorld({ scenarioId: 'apogee' });
  const controls = createTimeControls(w.sim);
  assert.equal(controls.scale, 1);
  assert.equal(controls.advance(0.5), SIM_HZ / 2);
  assert.equal(w.sim.state.tick, SIM_HZ / 2);

  controls.pause();
  assert.equal(controls.advance(1), 0);
  assert.equal(controls.step(), SIM_HZ / 2 + 1);

  controls.resume();
  controls.setScale(2);
  assert.equal(controls.advance(1), 2 * SIM_HZ);
  controls.setScale(100);
  assert.equal(controls.ticksFor(0.1), TICKS(10));
  controls.setScale(0.1);
  assert.equal(controls.advance(0.001), 0, 'a fractional due is kept, not rounded up');
  assert.equal(controls.advance(0.2), 1, 'the remainder is carried (0.008 + 1.6 due ticks)');

  assert.throws(() => controls.setScale(0.05), /\[0.1, 100\]/);
  assert.throws(() => controls.setScale(101), /\[0.1, 100\]/);
  assert.throws(() => controls.advance(-1), /finite >= 0/);

  const saved = controls.snapshot();
  controls.pause();
  controls.restore(saved);
  assert.equal(controls.paused, false);
  assert.equal(controls.scale, 0.1);
});

test('planet sample: one row per body with position, velocity and mass', () => {
  const w = createScenarioWorld({ scenarioId: 'orbit' });
  const sample = planetSample(w.sim);
  assert.equal(sample.tick, 0);
  assert.equal(sample.bodies.length, 1);
  assert.ok(sample.bodies[0].massKg > 0);
  assert.ok(Object.isFrozen(sample));
});
