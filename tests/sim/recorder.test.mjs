import { test, assert } from '../harness.mjs';
import { DEG } from '../../src/config/units.js';
import { createSiteFrame, siteToEci, siteToEciVelocity, siteToEciVector, earthRotationAngle } from '../../src/frames/frames.js';
import * as quat from '../../src/math/quat.js';
import * as mat3 from '../../src/math/mat3.js';
import { createRecorder, flightChannels, recorderToCsv, recorderToJson } from '../../src/sim/recorder.js';
import { addBody, createBody, createSimState } from '../../src/sim/state.js';

const SITE = createSiteFrame({ lat: 28.562 * DEG, lon: -80.577 * DEG, alt: 5 });

function fixture() {
  const state = createSimState();
  const theta = earthRotationAngle(0, 0);
  const r = siteToEci(new Float64Array(3), SITE, Float64Array.of(0, 0, 100), theta);
  const v = siteToEciVelocity(new Float64Array(3), SITE, new Float64Array(3), Float64Array.of(0, 0, 100), theta);
  // Pad attitude: body +X east, +Y north, +Z up (the core's pad-hold convention).
  const east = siteToEciVector(new Float64Array(3), SITE, [1, 0, 0], theta);
  const north = siteToEciVector(new Float64Array(3), SITE, [0, 1, 0], theta);
  const up = siteToEciVector(new Float64Array(3), SITE, [0, 0, 1], theta);
  const q = quat.fromMat3(new Float64Array(4), mat3.fromColumns(new Float64Array(9), east, north, up));
  const body = createBody({ id: 'v', q, massProperties: { mass: 1000, centerOfMass: [0, 0, 0], inertia: [100, 0, 0, 0, 100, 0, 0, 0, 100] }, r, v });
  addBody(state, body);
  return { sim: { state }, state, body };
}

test('recorder: channels sample on an integer tick cadence, once per tick', () => {
  const { sim, body } = fixture();
  const recorder = createRecorder({ rateHz: 10, channels: [{ id: 'mass', unit: 'kg', get: ({ body: b }) => b.mass }] });
  assert.equal(recorder.everyTicks, 8);
  sim.state.tick = 0;
  recorder.sample(sim);
  recorder.sample(sim);
  assert.equal(recorder.rows.length, 1, 'one row per body per tick');
  sim.state.tick = 3;
  recorder.sample(sim);
  assert.equal(recorder.rows.length, 1, 'off-cadence ticks are skipped');
  sim.state.tick = 8;
  recorder.sample(sim);
  assert.equal(recorder.rows.length, 2);
  assert.equal(recorder.rows[1].tick, 8);
  assert.equal(recorder.rows[1].bodyId, 'v');
  assert.equal(recorder.rows[1].mass, body.mass);
  recorder.reset();
  assert.equal(recorder.rows.length, 0);
});

test('recorder: channel definitions are validated and impossible values fail loudly', () => {
  assert.throws(() => createRecorder({ rateHz: 0 }), RangeError);
  assert.throws(() => createRecorder({ rateHz: NaN }), RangeError);
  const recorder = createRecorder();
  assert.throws(() => recorder.registerChannel({ id: '9bad', unit: 'm', get: () => 0 }), (e) => e.code === 'bad_id');
  assert.throws(() => recorder.registerChannel({ id: 'x', unit: '', get: () => 0 }), (e) => e.code === 'bad_unit');
  assert.throws(() => recorder.registerChannel({ id: 'x', unit: 'm', get: 3 }), (e) => e.code === 'bad_getter');
  recorder.registerChannel({ id: 'x', unit: 'm', get: () => 0 });
  assert.throws(() => recorder.registerChannel({ id: 'x', unit: 'm', get: () => 0 }), (e) => e.code === 'duplicate');
  const broken = createRecorder({ channels: [{ id: 'nan', unit: 'm', get: () => NaN }] });
  const { sim } = fixture();
  assert.throws(() => broken.sample(sim), (e) => e.code === 'bad_value');
});

test('recorder: standard flight channels read the real state (altitude, speed, pitch)', () => {
  const { sim, body } = fixture();
  const recorder = createRecorder({ rateHz: 10, channels: flightChannels() });
  recorder.sample(sim);
  const row = recorder.rows[0];
  assert.ok(Math.abs(row.altitude - 105) < 1, `altitude ${row.altitude}`);
  assert.ok(Math.abs(row.speed - 0) < 1e-9, `pad speed ${row.speed}`);
  assert.ok(Math.abs(row.verticalSpeed) < 1e-9, `pad vertical speed ${row.verticalSpeed}`);
  assert.ok(Math.abs(row.pitch) < 1e-6, `pad pitch ${row.pitch}`);
  assert.equal(row.mass, body.mass);
  assert.equal(row.dynamicPressure, 0);
});

test('recorder: CSV and JSON exports are deterministic, order-preserving and safe to quote', () => {
  const { sim } = fixture();
  const recorder = createRecorder({
    rateHz: 10,
    channels: [
      { id: 'mass', unit: 'kg', get: ({ body }) => body.mass },
      { id: 'pitch', unit: 'deg', get: () => 0.5 },
    ],
  });
  recorder.sample(sim);
  const csv = recorderToCsv(recorder);
  const lines = csv.trimEnd().split('\n');
  assert.equal(lines[0], 'tick,seconds,body,mass,pitch');
  assert.equal(lines[1].split(',').length, 5);
  assert.equal(lines[1].split(',')[2], 'v');
  assert.equal(recorderToCsv(recorder), csv, 'same recorder, same text');
  const json = recorderToJson(recorder);
  const parsed = JSON.parse(json);
  assert.deepEqual(parsed.channels.map((c) => c.id), ['mass', 'pitch']);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0].bodyId, 'v');
  assert.throws(() => recorderToCsv({}), TypeError);
});
