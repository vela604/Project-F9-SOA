import { test, assert } from '../harness.mjs';
import { createFuelingPanel } from '../../src/ui/fueling-panel.js';
import { createEnvironmentPanel, ENVIRONMENT_DEFAULTS } from '../../src/ui/environment-panel.js';
import { DEG } from '../../src/config/units.js';

const feed = () => {
  const calls = [];
  const tanks = [
    { id: 'a', propellantId: 'rp1-lox', fuelMassKg: 30, oxidizerMassKg: 70, propellantMassKg: 100, totalMassKg: 110, fillFraction: 1 },
    { id: 'b', propellantId: 'rp1-lox', fuelMassKg: 15, oxidizerMassKg: 35, propellantMassKg: 50, totalMassKg: 55, fillFraction: 0.5 },
  ];
  return {
    calls,
    target: {
      snapshot: () => ({ tanks }),
      loadMaster: (fraction) => calls.push({ kind: 'master', fraction }),
      loadTank: (id, fraction) => calls.push({ kind: 'tank', id, fraction }),
    },
  };
};

test('fueling panel: rows and aggregate master fraction come from the feed snapshot', () => {
  const spy = feed();
  const panel = createFuelingPanel({ feed: spy.target });
  const rows = panel.rows();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].percent, 100);
  assert.equal(rows[1].percent, 50);
  assert.ok(Math.abs(panel.masterFraction() - 0.75) < 1e-12, `master ${panel.masterFraction()}`);
  assert.equal(panel.snapshot().master, panel.masterFraction());
});

test('fueling panel: sends normalized fractions and validates ids and ranges', () => {
  const spy = feed();
  const loaded = [];
  const panel = createFuelingPanel({ feed: spy.target, onLoad: (event) => loaded.push(event) });
  panel.setMaster(0.4);
  assert.deepEqual(spy.calls.at(-1), { kind: 'master', fraction: 0.4 });
  panel.setTank('b', 0.25);
  assert.deepEqual(spy.calls.at(-1), { kind: 'tank', id: 'b', fraction: 0.25 });
  assert.deepEqual(loaded.map((event) => event.kind), ['master', 'tank']);
  assert.throws(() => panel.setMaster(50), /fraction in \[0, 1\]/);
  assert.throws(() => panel.setTank('nope', 0.5), /no tank/);
  assert.throws(() => panel.setTank('', 0.5), /non-empty/);
});

test('environment panel: validates settings, converts bearings to radians and reports a restart', () => {
  const panel = createEnvironmentPanel();
  assert.deepEqual(panel.snapshot(), ENVIRONMENT_DEFAULTS);
  assert.equal(panel.restartRequired, false);

  panel.set('mode', 'steady');
  panel.set('speedMps', 12);
  panel.set('fromDeg', 90);
  panel.set('temperatureOffsetK', 8);
  panel.set('sloshEnabled', true);
  const config = panel.simConfig();
  assert.equal(config.wind.mode, 'steady');
  assert.ok(Math.abs(config.wind.steady.from - 90 * DEG) < 1e-15);
  assert.equal(config.wind.steady.speed, 12);
  assert.equal(config.deltaT, 8);
  assert.equal(config.sloshEnabled, true);
  assert.equal(panel.restartRequired, true);
  panel.markApplied();
  assert.equal(panel.restartRequired, false);

  assert.throws(() => panel.set('mode', 'hurricane'), /must be one of/);
  assert.throws(() => panel.set('speedMps', -1), /must be in/);
  assert.throws(() => panel.set('fromDeg', 400), /must be in/);
  assert.throws(() => panel.set('nope', 1), /no field/);
  assert.throws(() => panel.restore({ mode: 'nope' }), /must be one of/);
});
