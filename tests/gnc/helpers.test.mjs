// GNC helper toolkit & wind range acceptance tests:
// Verifies 1-tick predictor, online sensor-based CoP estimator, torque-to-gimbal solver,
// live wind estimation, and statistical altitude wind range against live 3D physics.
import { test, assert } from '../harness.mjs';
import * as vec3 from '../../src/math/vec3.js';
import * as quat from '../../src/math/quat.js';
import { gravityAcceleration } from '../../src/world/gravity.js';
import { createWind, windAt, windForecastAt } from '../../src/world/wind.js';
import { createScenario } from '../../src/sim/scenarios.js';
import { stepSimulation } from '../../src/sim/core.js';
import { buildObservation } from '../../src/sim/observation.js';
import {
  gravityEci,
  computePropulsionWrench,
  predictNextTick,
  createCopEstimator,
  estimateWindEnu,
  forecastWindRangeAt,
  solveGimbalForTorque,
  orbitalElementsEci,
} from '../../src/gnc/helpers.js';
import { loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { loadSitesFile } from '../../src/sim/runner-node.js';

const DATA = loadVehicleData();
const SITES = loadSitesFile();

test('gnc/helpers gravityEci matches world/gravity.js (WGS84 + J2) to machine precision', () => {
  const r = Float64Array.of(5.12e6, -3.45e6, 2.89e6);
  const gRef = gravityAcceleration(new Float64Array(3), r, { j2: true });
  const gGnc = gravityEci(new Float64Array(3), r, { j2: true });
  const err = vec3.distance(gRef, gGnc);
  assert.ok(err < 1e-12, 'J2 gravity mismatch: ' + err);
});

test('gnc/helpers predictNextTick matches live 3D stepSimulation during powered ascent', () => {
  const sc = createScenario('mid-ascent', { data: DATA, sites: SITES });
  const desc = sc.session.effectorDescriptor(sc.body.id);
  stepSimulation(sc.sim);
  const obs0 = buildObservation(sc.session, sc.body.id);
  const pred = predictNextTick(obs0, desc);
  stepSimulation(sc.sim);
  const obs1 = buildObservation(sc.session, sc.body.id);

  const posErrM = vec3.distance(pred.positionEci, obs1.nav.positionEci);
  const velErrMps = vec3.distance(pred.velocityEci, obs1.nav.velocityEci);
  const attErrRad = quat.angleBetween(pred.attitude, obs1.nav.attitude);
  assert.ok(posErrM < 0.05, '1-tick position error too large: ' + posErrM + ' m');
  assert.ok(velErrMps < 0.25, '1-tick velocity error too large: ' + velErrMps + ' m/s');
  assert.ok(attErrRad < 1e-3, '1-tick attitude error too large: ' + attErrRad + ' rad');
});

test('gnc/helpers solveGimbalForTorque matches core.js sign convention and torque magnitude', () => {
  const sc = createScenario('mid-ascent', { data: DATA, sites: SITES });
  const desc = sc.session.effectorDescriptor(sc.body.id);
  const obs = buildObservation(sc.session, sc.body.id);

  const desired = [2.5e6, -1.8e6, 0];
  const cmds = solveGimbalForTorque(desired, desc, obs, { stage: 's1' });
  assert.equal(cmds.length, 9, 'all 9 running S1 Merlins receive gimbal commands');
  const overrides = {};
  for (const c of cmds) overrides[c.engineId] = { pitch: c.pitch, yaw: c.yaw };
  const wrench = computePropulsionWrench(desc, obs, { gimbalOverrides: overrides });

  assert.ok(Math.abs(wrench.torqueBody[0] - desired[0]) / Math.abs(desired[0]) < 0.02, 'tau_x mismatch: ' + wrench.torqueBody[0]);
  assert.ok(Math.abs(wrench.torqueBody[1] - desired[1]) / Math.abs(desired[1]) < 0.02, 'tau_y mismatch: ' + wrench.torqueBody[1]);
});

test('gnc/helpers createCopEstimator estimates physical CoP from sensors under crosswind and round-trips snapshots', () => {
  const sc = createScenario('mid-ascent', {
    data: DATA,
    sites: SITES,
    wind: { mode: 'steady', steady: { speed: 45, from: Math.PI * 1.5 } },
  });
  const desc = sc.session.effectorDescriptor(sc.body.id);
  const est = createCopEstimator({ minQPa: 200, minLateralForceN: 500 });

  let last = null;
  for (let i = 0; i < 40; i += 1) {
    stepSimulation(sc.sim);
    const obs = buildObservation(sc.session, sc.body.id);
    last = est.update(obs, desc);
  }
  assert.ok(last && last.valid, 'CoP estimator should converge under crosswind excitation');
  assert.ok(last.sampleCount > 5, 'expected multiple observable samples, got ' + last.sampleCount);
  assert.ok(last.zCopRootM > 5 && last.zCopRootM < 70, 'estimated zCopRootM out of stack bounds: ' + last.zCopRootM);

  const snap = est.exportState();
  const est2 = createCopEstimator({ minQPa: 200, minLateralForceN: 500 });
  est2.importState(snap);
  stepSimulation(sc.sim);
  const nextObs = buildObservation(sc.session, sc.body.id);
  const a = est.update(nextObs, desc);
  const b = est2.update(nextObs, desc);
  assert.equal(a.zCopRootM, b.zCopRootM, 'restored CoP estimator must be bit-identical');
});

test('gnc/helpers estimateWindEnu and windForecastAt track stochastic wind without seed peeking', () => {
  const wind = createWind({ mode: 'stochastic', seed: 42 });
  const fGround = windForecastAt(wind, 0);
  const fJet = windForecastAt(wind, 13000);
  assert.ok(fJet.maxSpeedMps > fGround.maxSpeedMps * 4, 'altitude wind range rises strongly in jet stream');
  assert.ok(fJet.maxSpeedMps > fJet.minSpeedMps, 'stochastic wind has a non-zero altitude range');

  const gncForecast = forecastWindRangeAt(13000);
  assert.ok(Math.abs(gncForecast.maxSpeedMps - fJet.maxSpeedMps) < 1e-6, 'GNC range matches world/wind range');

  const sc = createScenario('mid-ascent', { data: DATA, sites: SITES, wind: { mode: 'stochastic', seed: 42 } });
  const obs = buildObservation(sc.session, sc.body.id);
  const estWind = estimateWindEnu(obs);
  const trueEnu = windAt(new Float64Array(3), sc.sim.config.wind, obs.nav.altM, obs.timeS);
  const errE = Math.abs(estWind.east - trueEnu[0]);
  const errN = Math.abs(estWind.north - trueEnu[1]);
  assert.ok(errE < 0.05 && errN < 0.05, 'estimated ENU wind must match true wind: err=(' + errE + ', ' + errN + ')');

  assert.ok(estWind.fromDeg >= 0 && estWind.fromDeg < 360, 'wind fromDeg must be in degrees');
  const orb = orbitalElementsEci(obs.nav.positionEci, obs.nav.velocityEci);
  assert.ok(Number.isFinite(orb.apogeeM) && orb.inclinationDeg > 20 && orb.inclinationDeg < 45, 'orbitalElementsEci returns degrees, got ' + orb.inclinationDeg);
});
