// F9B5 Ascent Test #1: schema/registry, bit-identical rewind, Pad-to-MECO flights.
import { test, assert } from '../harness.mjs';
import { G0, SIM_HZ } from '../../src/config/constants.js';
import { DEG } from '../../src/config/units.js';
import * as vec3 from '../../src/math/vec3.js';
import { createScenario } from '../../src/sim/scenarios.js';
import { stepSimulation } from '../../src/sim/core.js';
import { createSnapshot, restoreSnapshot, serializeSnapshot, deserializeSnapshot } from '../../src/sim/snapshot.js';
import { createSensorModel } from '../../src/sensors/models.js';
import { localEnuBasisEci, orbitalElementsEci } from '../../src/gnc/helpers.js';
import { resolveParams, validateParams, diffParams } from '../../src/gnc/params/schema.js';
import { F9B5_ASCENT_SCHEMA } from '../../src/gnc/params/f9b5-ascent.js';
import { createGncFactory, listMissionsForVehicle, validateMissionParams, getMissionDefaults } from '../../src/gnc/missions/registry.js';
import { loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { loadSitesFile } from '../../src/sim/runner-node.js';

const DATA = loadVehicleData();
const SITES = loadSitesFile();
const NOISE = { mode: 'estimated', seed: 11, imuAccelSigma: 0.05, imuGyroSigma: 0.001, navPosSigma: 5, navVelSigma: 0.1 };
const INCLINATION_DEG = 28.5;

function setup({ full = false, params = {} } = {}) {
  const sc = createScenario('pad-ready', {
    data: DATA, sites: SITES, ...(full ? { wind: { mode: 'stochastic' }, windSeed: 7 } : { wind: { mode: 'none' } }),
  });
  const factory = createGncFactory('f9b5-ascent-test1', { params });
  const gnc = factory(sc.body.id, 'stack', sc.session.effectorDescriptor(sc.body.id));
  sc.session.registerGnc(sc.body.id, gnc, {
    config: { targetOrbit: { inclinationDeg: INCLINATION_DEG } },
    ...(full ? { sensorModel: createSensorModel(NOISE) } : {}),
  });
  return { ...sc, gnc };
}

function fly(opts) {
  const sc = setup(opts);
  const { body, sim, session, gnc } = sc;
  const peak = { qPa: 0, qAlphaPaDeg: 0, g: 0 };
  let targetNormal = null;
  let stepMs = 0;
  let ticks = 0;
  const limit = 240 * SIM_HZ;
  while (!gnc.status().done && ticks < limit) {
    const t0 = performance.now();
    stepSimulation(sim);
    stepMs += performance.now() - t0;
    ticks += 1;
    const liftoff = gnc.status().blocks[0].liftoffS !== null;
    if (liftoff && !targetNormal) {
      // Target plane: pad position and the un-offset inclination heading.
      const obs = session.observe(body.id);
      const { east, north } = localEnuBasisEci(obs);
      const az = Math.asin(Math.max(-1, Math.min(1, Math.cos(INCLINATION_DEG * DEG) / Math.cos(obs.nav.latRad))));
      const dir = [0, 1, 2].map((i) => east[i] * Math.sin(az) + north[i] * Math.cos(az));
      targetNormal = vec3.normalize(new Float64Array(3), vec3.cross(new Float64Array(3), body.r, dir));
    }
    const imu = sim.lastImu.get(body.id);
    if (liftoff && imu?.valid) peak.g = Math.max(peak.g, Math.hypot(...imu.specificForceBody) / G0);
    if (liftoff && ticks % 8 === 0) {
      const air = session.observe(body.id).airData;
      peak.qPa = Math.max(peak.qPa, air.dynamicPressurePa);
      if (air.airspeedMps > 40) peak.qAlphaPaDeg = Math.max(peak.qAlphaPaDeg, air.dynamicPressurePa * (air.alphaRad / DEG));
    }
  }
  assert.ok(gnc.status().done, `no MECO after ${ticks} ticks, phase ${gnc.getPhase()}`);
  assert.equal(session.gncStatus(body.id).lastError, null);
  const block = gnc.status().blocks[0];
  const obs = session.observe(body.id);
  const orbit = orbitalElementsEci(body.r, body.v);
  const metrics = {
    liftoffS: +block.liftoffS.toFixed(2),
    mecoS: +block.mecoS.toFixed(2),
    altKm: +(obs.nav.altM / 1000).toFixed(2),
    airspeedMps: +obs.airData.airspeedMps.toFixed(1),
    inertialSpeedMps: +vec3.length(body.v).toFixed(1),
    flightPathDeg: +(Math.atan2(orbit.radialSpeedMps, orbit.horizontalSpeedMps) / DEG).toFixed(2),
    apogeeKm: +(orbit.apogeeM / 1000).toFixed(2),
    perigeeKm: +(orbit.perigeeM / 1000).toFixed(1),
    inclinationDeg: +orbit.inclinationDeg.toFixed(3),
    planeOffsetDeg: +(Math.acos(Math.max(-1, Math.min(1, vec3.dot(orbit.orbitalPlaneNormalEci, targetNormal)))) / DEG).toFixed(3),
    peakQkPa: +(peak.qPa / 1000).toFixed(2),
    peakQAlphaKPaDeg: +(peak.qAlphaPaDeg / 1000).toFixed(1),
    peakG: +peak.g.toFixed(2),
    s1FuelAtMecoCmdKg: Math.round(block.s1FuelKg),
    msPerTick: +(stepMs / ticks).toFixed(3),
  };
  return metrics;
}

test('gnc/ascent-test1 schema and registry validate', () => {
  assert.equal(resolveParams(F9B5_ASCENT_SCHEMA).verticalHoldS, 1);
  assert.throws(() => resolveParams(F9B5_ASCENT_SCHEMA, { nope: 1 }));
  assert.throws(() => resolveParams(F9B5_ASCENT_SCHEMA, { kickPeriodS: 0 }));
  assert.throws(() => createGncFactory('nope'));
  assert.equal(createGncFactory('f9b5-ascent-test1')('x', 'booster', { stages: ['s1'] }).getPhase(), 'idle');
});

test('gnc/ascent-test1 noisy flight rewinds bit-identically through a serialized snapshot', () => {
  const sc = setup({ full: true });
  const run = (n) => { for (let i = 0; i < n; i += 1) stepSimulation(sc.sim); };
  run(6 * SIM_HZ);
  assert.equal(sc.gnc.getPhase(), 'kick');
  const snap = serializeSnapshot(createSnapshot(sc.session));
  const sample = () => JSON.stringify([[...sc.body.r], [...sc.body.v], [...sc.body.q], [...sc.body.w], sc.gnc.exportState()]);
  run(8 * SIM_HZ);
  const first = sample();
  restoreSnapshot(sc.session, deserializeSnapshot(snap), { sites: SITES });
  run(8 * SIM_HZ);
  const again = sc.session.gncRegistry.get(sc.body.id).instance;
  assert.equal(again, sc.gnc);
  assert.equal(sample(), first);
});

for (const full of [false, true]) {
  const name = full ? 'Full Difficulty' : 'Nominal';
  test(`gnc/ascent-test1 Pad-to-MECO (${name})`, () => {
    const m = fly({ full });
    console.log(`${name}: ${JSON.stringify(m)}`);
    assert.ok(m.mecoS > 60 && m.altKm > 10);
  });
}

test('gnc/registry vehicle-scoped discovery and non-throwing parameter validation', () => {
  const f9List = listMissionsForVehicle('f9b5', { stages: ['s1', 's2'] });
  assert.equal(f9List.length, 1, 'f9b5 lists its registered main guidance system');
  assert.equal(f9List[0].id, 'f9b5-ascent-test1');
  assert.ok(f9List[0].importantFields.includes('kickAmplitudeDeg'));
  assert.equal(f9List[0].stackReady, true);

  const fhList = listMissionsForVehicle('fh', { stages: ['core', 'sl-b', 'sr-b', 's2'] });
  assert.equal(fhList.length, 0, 'Falcon Heavy must not receive F9B5-only guidance');
  assert.equal(createGncFactory('f9b5-ascent-test1')('x', 'stack', { stages: ['core', 's1', 's2'] }).getPhase(), 'idle');

  const customF9 = listMissionsForVehicle('my-custom-f9', { stages: ['s1', 's2'] });
  assert.equal(customF9.length, 1, 'custom single-core F9 stack inherits compatible F9B5 guidance');
  const customFh = listMissionsForVehicle('my-custom-fh', { stages: ['core', 'sl-b', 'sr-b', 's2'] });
  assert.equal(customFh.length, 0, 'custom heavy stack does not inherit F9B5 guidance');

  const valid = validateMissionParams('f9b5-ascent-test1', { kickAmplitudeDeg: 1.25, kickPeriodS: 4 });
  assert.equal(valid.ok, true);
  assert.equal(valid.values.kickAmplitudeDeg, 1.25);
  const diff = diffParams(F9B5_ASCENT_SCHEMA, valid.values);
  assert.deepEqual(Object.keys(diff).sort(), ['kickAmplitudeDeg', 'kickPeriodS']);

  const bad = validateMissionParams('f9b5-ascent-test1', { kickPeriodS: 0, kickAmplitudeDeg: 99 });
  assert.equal(bad.ok, false);
  assert.equal(bad.errors.length, 2);
  assert.equal(getMissionDefaults('f9b5-ascent-test1').kickPeriodS, 3);
  assert.equal(validateParams(F9B5_ASCENT_SCHEMA, { southbound: true }).values.southbound, true);
});
