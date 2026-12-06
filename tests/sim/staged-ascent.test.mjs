import { test, assert } from '../harness.mjs';
import { TICKS } from '../../src/config/constants.js';
import { runStagedAscent } from '../../src/sim/runner-node.js';

const report = (summary) => ({
  seps: summary.separationCount,
  phase: summary.phase,
  bodies: summary.bodies.map((body) => body.id),
  self: summary.selfCheck,
  maxQ: summary.maxSeparationMomentumErrorRel,
  maxMass: summary.maxSeparationMassErrorRel,
});

test('staged ascent: F9 stages, splits the fairing and stays physically consistent throughout', () => {
  const summary = runStagedAscent({ vehicleId: 'f9b5', maxTicks: TICKS(175), includeCommands: true });
  const r = report(summary);
  assert.equal(r.seps, 3, `separations: ${JSON.stringify(summary.separations)}`);
  assert.equal(r.phase, 1, 'the run continues on the upper stage');
  assert.deepEqual([...r.bodies].sort(), ['f9b5', 'f9b5-fairing-1', 'f9b5-fairing-2', 'f9b5-upper']);
  assert.equal(summary.fairingSplit, true);
  assert.ok(r.self.ok, JSON.stringify(r.self.errors));

  // Every separation conserves mass and linear momentum to round-off.
  assert.ok(r.maxQ <= 1e-12, `momentum error ${r.maxQ}`);
  assert.ok(r.maxMass <= 1e-12, `mass error ${r.maxMass}`);
  const partIds = summary.separations.map((separation) => separation.partId);
  assert.deepEqual(partIds, ['s2-skirt', 'fairing-b', 'fairing-a']);
  assert.ok(summary.separations.every((separation) => separation.source === 'script'));
  for (const separation of summary.separations) {
    assert.ok(separation.detachedMassKg > 0);
    assert.ok(separation.parentMassKg > 0);
    assert.ok(separation.detachedMassKg < summary.totalMassKg, 'a separated part is lighter than the whole vehicle');
  }

  // The staging commands live in the command log, stamped at the ticks they took effect.
  const types = summary.commands.map((command) => command.type);
  assert.ok(types.includes('stage.separate'));
  assert.ok(types.includes('fairing.split'));
  assert.ok(summary.commands.every((command) => command.tick >= 0 && command.tick <= summary.ticks));
  const separate = summary.commands.filter((command) => command.type === 'stage.separate');
  assert.deepEqual(separate.map((command) => command.payload.partId), ['s2-skirt']);
  assert.equal(separate[0].tick, summary.separations[0].tick);

  // The upper stage is lighter than the liftoff stack and still has its propellant.
  const upper = summary.bodies.find((body) => body.id === 'f9b5-upper');
  assert.ok(upper.massKg < summary.totalMassKg);
  assert.ok(upper.parts === 7);
  assert.ok(summary.altitudeM > 100e3);
});

test('staged ascent: Falcon Heavy drops both boosters, then the core, then splits the fairing', () => {
  const summary = runStagedAscent({ vehicleId: 'fh', maxTicks: TICKS(170) });
  const r = report(summary);
  assert.equal(r.seps, 5, `separations: ${JSON.stringify(summary.separations.map((separation) => [separation.tick, separation.partId]))}`);
  assert.equal(r.phase, 2);
  assert.deepEqual([...r.bodies].sort(), [
    'fh', 'fh-fairing-1', 'fh-fairing-2', 'fh-sl-skirt', 'fh-sr-skirt', 'fh-upper',
  ]);
  assert.equal(summary.fairingSplit, true);
  assert.ok(r.self.ok, JSON.stringify(r.self.errors));
  assert.ok(r.maxQ <= 1e-12, `momentum error ${r.maxQ}`);
  assert.ok(r.maxMass <= 1e-12, `mass error ${r.maxMass}`);

  const parts = summary.separations.map((separation) => separation.partId);
  assert.deepEqual([...parts].sort(), ['fairing-a', 'fairing-b', 's2-skirt', 'sl-skirt', 'sr-skirt']);
  // Both side boosters leave together; the core separation comes after them.
  const boosters = summary.separations.filter((separation) => separation.partId.endsWith('-skirt') && separation.partId !== 's2-skirt');
  assert.equal(boosters.length, 2);
  assert.equal(boosters[0].tick, boosters[1].tick);
  const upperSeparation = summary.separations.find((separation) => separation.partId === 's2-skirt');
  assert.ok(upperSeparation.tick >= boosters[0].tick);

  const upper = summary.bodies.find((body) => body.id === 'fh-upper');
  const side = summary.bodies.find((body) => body.id === 'fh-sl-skirt');
  assert.ok(upper.massKg > side.massKg, 'the upper stack is heavier than an empty side booster');
  assert.equal(side.parts, 18);
});
