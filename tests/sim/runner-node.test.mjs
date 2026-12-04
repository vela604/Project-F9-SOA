import { test, assert } from '../harness.mjs';
import { runScript } from '../helpers.mjs';
import { parseArgs, runHeadless } from '../../src/sim/runner-node.js';

const SCRIPT = 'src/sim/runner-node.js';

test('runner: the default run is a deterministic pad hold for one second', () => {
  const a = runHeadless({ ticks: 80 });
  const b = runHeadless({ ticks: 80 });
  assert.equal(a.free, false);
  assert.equal(a.tick, 80);
  assert.ok(Math.abs(a.seconds - 1) < 1e-12);
  assert.equal(a.vehicleId, 'f9b5');
  assert.equal(a.siteId, 'launch-f9-fl');
  assert.ok(a.massKg > 0 && a.heightM > 0);
  assert.match(a.hash, /^[0-9a-f]{16}$/);
  assert.equal(a.hash, b.hash);
  // a pad hold is pinned; a free release is not
  assert.notEqual(a.hash, runHeadless({ ticks: 80, free: true, altitude: 1000 }).hash);
});

test('runner: arguments select the vehicle, site, altitude and integrator options', () => {
  const lifted = runHeadless({ ticks: 10, altitude: 2500, theta0: 0.4, j2: false, aero: false });
  assert.equal(lifted.altitudeM, 2500);
  assert.equal(lifted.tick, 10);
  const here = runHeadless({ ticks: 10, siteId: 'launch-f9-fl' });
  const otherSite = runHeadless({ ticks: 10, siteId: 'launch-fh-fl', free: true, altitude: 2500, theta0: 0.4, j2: false, aero: false });
  assert.equal(otherSite.siteId, 'launch-fh-fl');
  assert.notEqual(here.hash, otherSite.hash);
  const fh = runHeadless({ ticks: 5, vehicleId: 'fh' });
  assert.equal(fh.vehicleId, 'fh');
  assert.ok(fh.massKg > here.massKg);
  assert.throws(() => runHeadless({ ticks: -1 }), RangeError);
  assert.throws(() => runHeadless({ ticks: 1.5 }), RangeError);
  assert.throws(() => runHeadless({ altitude: NaN }), RangeError);
});

test('runner: CLI parsing and the command line agree with the programmatic API', () => {
  assert.deepEqual(parseArgs(['--vehicle', 'fh', '--free', '--ticks', '12', '--altitude', '50']), {
    vehicleId: 'fh',
    free: true,
    ticks: 12,
    altitude: 50,
  });
  assert.deepEqual(parseArgs(['--no-j2', '--no-aero', '--site', 'lz-fl-1', '--theta0', '0.2']), {
    j2: false,
    aero: false,
    siteId: 'lz-fl-1',
    theta0: 0.2,
  });
  assert.equal(parseArgs(['--help']).help, true);
  assert.throws(() => parseArgs(['--bogus']), /unknown argument/);

  const args = ['--ticks', '8', '--site', 'launch-f9-fl', '--theta0', '0.1'];
  const cli = runScript(SCRIPT, args);
  assert.equal(cli.status, 0, cli.stderr);
  const parsed = JSON.parse(cli.stdout.trim());
  assert.deepEqual(parsed, runHeadless({ ticks: 8, siteId: 'launch-f9-fl', theta0: 0.1 }));

  const help = runScript(SCRIPT, ['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: node src\/sim\/runner-node\.js/);

  const bad = runScript(SCRIPT, ['--bogus']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /unknown argument/);
});
