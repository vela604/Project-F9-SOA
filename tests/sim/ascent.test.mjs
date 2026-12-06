import { test, assert } from '../harness.mjs';
import { parseArgs, runAscent } from '../../src/sim/runner-node.js';

test('ascent: the scripted F9B5 ascent reaches MECO/staging conditions headless', () => {
  const run = runAscent({});
  assert.equal(run.vehicleId, 'f9b5');
  assert.deepEqual(run.stageTags, ['s1']);
  assert.equal(run.stagingReached, true, 'the first-stage propellant is exhausted');
  assert.ok(run.seconds > 100 && run.seconds < 220, `burn time ${run.seconds} s`);
  assert.ok(run.altitudeM > 50e3, `altitude ${run.altitudeM} m`);
  assert.ok(run.speedMps > 1500, `speed ${run.speedMps} m/s`);
  assert.ok(run.propellantFraction <= 0.011);
  assert.ok(run.massKg < 200e3, `final mass ${run.massKg} kg`);
  // max-Q: real F9 is roughly 30-35 kPa in the 60-80 s region; the model is not tuned to a source,
  // so this only checks that a plausible peak exists and is reported once.
  assert.ok(run.maxQPa > 20e3 && run.maxQPa < 60e3, `max-Q ${run.maxQPa} Pa`);
  assert.ok(run.maxQSeconds > 30 && run.maxQSeconds < 110, `max-Q time ${run.maxQSeconds} s`);
  assert.equal(run.eventCounts.liftoff, 1);
  assert.equal(run.eventCounts.clamps_released, 1);
  assert.equal(run.eventCounts.max_q, 1);
  assert.equal(run.eventCounts['engine.ignition'], 9, 'nine stage-1 engines ignite, MVac stays off');
  assert.equal(run.engines.filter((e) => e.engineTypeId === 'merlin-vacuum')[0].phase, 'off');
  assert.equal(run.commandCount, run.commandCount | 0);
  assert.ok(run.commandCount > 100, 'the command log is non-trivial');
  assert.ok(run.recorderRows > 100, 'telemetry was recorded');
  assert.match(run.hash, /^[0-9a-f]{16}$/);
});

test('ascent: two runs are bit-identical and a replay of the command log reproduces the run', () => {
  const first = runAscent({ includeCommands: true });
  const second = runAscent({});
  assert.equal(second.hash, first.hash, 'two fresh runs agree');
  assert.equal(second.ticks, first.ticks);
  assert.equal(second.altitudeM, first.altitudeM);

  const replayed = runAscent({ replay: first.commands });
  assert.equal(replayed.hash, first.hash, 'replay from the command log is bit-identical');
  assert.equal(replayed.ticks, first.ticks);
  assert.equal(replayed.altitudeM, first.altitudeM);
  assert.equal(replayed.speedMps, first.speedMps);
  assert.equal(replayed.commandCount, first.commandCount);
});

test('ascent: CLI flags select the ascent and its program without running the default headless mode', () => {
  const options = parseArgs(['--ascent', '--max-ticks', '999', '--hold-down', '3', '--pitch-deg', '60', '--pitch-end', '120']);
  assert.equal(options.ascent, true);
  assert.equal(options.maxTicks, 999);
  assert.deepEqual(options.program, { holdDownS: 3, targetPitchDeg: 60, pitchEndS: 120 });
  assert.throws(() => runAscent({ maxTicks: 0 }), RangeError);
  assert.throws(() => runAscent({ propellantEndFraction: 1 }), RangeError);
});
