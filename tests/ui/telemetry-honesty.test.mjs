// Telemetry honesty: base-root altitude, AGL, normalized tank fill and Earth-fixed radial speed.
import { test, assert } from '../harness.mjs';
import { createScenario } from '../../src/sim/scenarios.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';
import { loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { createMissionController } from '../../src/ui/controller.js';

const DATA = loadVehicleData();
const SITES = loadSitesFile();

test('telemetry honesty: pad-ready reports base-root altitude, tank fill 1 and zero Earth-fixed speed', () => {
  const scenario = createScenario('pad-ready', { data: DATA, sites: SITES });
  const controller = createMissionController({ scenario, data: DATA, sites: SITES });
  const ext = controller.getExtendedTelemetry();
  const padAltM = SITES.get('launch-f9-fl').frame.alt;

  assert.equal(ext.tankFillFraction, 1, 'pad-ready tank fill is 1.0 (100 % fully fuelled)');
  assert.ok(Math.abs(ext.propellantFraction - 0.924) < 0.01, 'legacy propellantFraction stays the propellant/total mass ratio');
  assert.ok(ext.speedRelativeMps < 0.01, `Earth-fixed pad speed is zero, got ${ext.speedRelativeMps}`);
  assert.ok(Math.abs(ext.vRadialRelativeMps) < 0.01, `Earth-fixed radial speed is zero, got ${ext.vRadialRelativeMps}`);
  assert.ok(ext.speedInertialMps > 400, `ECI pad speed includes Earth rotation, got ${ext.speedInertialMps}`);
  assert.ok(Math.abs(ext.baseAltitudeM - padAltM) < 0.01, `base altitude matches pad elevation, got ${ext.baseAltitudeM}`);
  assert.ok(ext.baseAltitudeM < ext.altitudeM - 20, 'base-root altitude is significantly lower than the CoM altitude');
  assert.ok(ext.aglM >= 0 && ext.aglM < 0.01, `pad AGL is zero, got ${ext.aglM}`);
  assert.equal(ext.groundAltitudeM, padAltM, 'ground reference is the pad elevation');

  const cards = controller.getBodiesSummary();
  assert.equal(cards.length, 1);
  assert.equal(cards[0].tankFillFraction, 1, 'body card tank fill is normalized to 100 % on pad');
  assert.ok(Math.abs(cards[0].propellantFraction - 0.98) < 0.001, 'legacy body card fill stays the weighted raw tank fill');
});
