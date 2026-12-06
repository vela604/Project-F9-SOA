import { test, assert } from '../harness.mjs';
import { EARTH, TICKS } from '../../src/config/constants.js';
import { applyScenario, listScenarios, SCENARIO_IDS, SCENARIOS } from '../../src/sim/scenarios.js';
import { createScenarioWorld, runScenario } from '../../src/sim/runner-node.js';

test('scenarios: the six presets are listed in plan order', () => {
  assert.deepEqual([...SCENARIO_IDS], ['pad', 'mid-ascent', 'apogee', 'entry-interface', 'orbit', 'landing-approach']);
  const list = listScenarios();
  assert.equal(list.length, 6);
  for (const entry of list) {
    assert.equal(entry.id, SCENARIOS[entry.id].id);
    assert.ok(entry.title.length > 0 && entry.description.length > 0);
    assert.ok(Object.isFrozen(entry));
  }
  assert.throws(() => applyScenario(createScenarioWorld().sim, 'moon'), /unknown/);
});

test('scenarios: pad holds the vehicle at rest and is deterministic', () => {
  const a = runScenario({ scenarioId: 'pad', ticks: TICKS(2) });
  const b = runScenario({ scenarioId: 'pad', ticks: TICKS(2) });
  assert.equal(a.held, true);
  assert.ok(Math.abs(a.speedMps) < 1e-9, `speed ${a.speedMps}`);
  assert.ok(Math.abs(a.verticalSpeedMps) < 1e-9, `vertical speed ${a.verticalSpeedMps}`);
  assert.equal(a.hash, b.hash);
  assert.equal(a.cheated, false);
});

test('scenarios: mid-ascent, apogee and entry interface place the body where the preset says', () => {
  const mid = runScenario({ scenarioId: 'mid-ascent', ticks: 1 });
  assert.ok(Math.abs(mid.altitudeM - SCENARIOS['mid-ascent'].altitudeM) < 500, `altitude ${mid.altitudeM}`);
  assert.ok(mid.speedMps > 200, `speed ${mid.speedMps}`);

  const apogee = runScenario({ scenarioId: 'apogee', ticks: 1 });
  assert.ok(apogee.altitudeM > 100e3, `altitude ${apogee.altitudeM}`);
  assert.ok(apogee.verticalSpeedMps < 5, `vertical speed ${apogee.verticalSpeedMps}`);
  assert.ok(apogee.speedMps > 1400, `speed ${apogee.speedMps}`);

  const entry = runScenario({ scenarioId: 'entry-interface', ticks: 1 });
  assert.ok(entry.altitudeM > 90e3, `altitude ${entry.altitudeM}`);
  assert.ok(entry.verticalSpeedMps < -1400, `descent ${entry.verticalSpeedMps}`);
});

test('scenarios: orbit starts at the circular speed about a spherical Earth', () => {
  const orbit = runScenario({ scenarioId: 'orbit', ticks: 1 });
  const expected = Math.sqrt(EARTH.GM / (EARTH.a + SCENARIOS.orbit.altitudeM));
  assert.ok(Math.abs(orbit.altitudeM - SCENARIOS.orbit.altitudeM) < 2000, `altitude ${orbit.altitudeM}`);
  assert.ok(Math.abs(orbit.speedMps - expected) / expected < 1e-6, `speed ${orbit.speedMps} vs ${expected}`);
  assert.ok(orbit.verticalSpeedMps > -5 && orbit.verticalSpeedMps < 5, `vertical speed ${orbit.verticalSpeedMps}`);
});

test('scenarios: landing approach starts high with the legs deploying and reaches the deck', () => {
  const world = createScenarioWorld({ scenarioId: 'landing-approach', siteId: 'lz-fl-1' });
  assert.ok(world.body.legsDeploy === 0);
  assert.ok(world.scenario.legs === 1, 'the preset commands the legs down');
  const start = runScenario({ scenarioId: 'landing-approach', siteId: 'lz-fl-1', ticks: TICKS(1) });
  assert.ok(start.legsDeploy > 0, 'the legs have started to deploy');
  assert.ok(start.altitudeM > 1000, `altitude ${start.altitudeM}`);

  // The preset is an approach, not a landing: without a landing burn the booster reaches the deck
  // with its legs down and is reported as a hard impact, never as a safe landing.
  const landing = runScenario({ scenarioId: 'landing-approach', siteId: 'lz-fl-1', ticks: TICKS(60) });
  assert.ok(landing.landing);
  assert.ok(landing.landing.touchdownTick !== null, 'the approach reaches the deck');
  assert.equal(landing.landing.hullContacts, 0, 'the legs are the ground interface');
  assert.ok(landing.landing.peakLegForceN > 0, 'the legs carried the contact');
  assert.equal(landing.landing.crashed, true, 'an unpowered approach is a hard impact');
  assert.ok(landing.landing.reasons.includes('vertical_speed'), JSON.stringify(landing.landing.reasons));
  assert.equal(landing.landing.landed, false);
});
