import { assert, test } from '../harness.mjs';
import { EARTH, SIM_HZ } from '../../src/config/constants.js';
import * as A from '../../src/ui/audio/propagation.js';
import { createRocketSynthState, renderRocketAudioBlock } from '../../src/ui/audio/rocket-worklet.js';

const EAR = [EARTH.a, 0, 0];
const emitter = (y, over = {}) => ({
  bodyId: 'stack', posEcef: [EARTH.a, y, 0], axisEcef: [-1, 0, 0], thrustN: 7.6e6, veMps: 3000,
  exitDiameterM: 0.92, activeEngines: 9, rhoSrc: 1.2, engineFamily: 'merlin', ...over,
});
function record(p, fromS, toS, make) {
  for (let tick = Math.round(fromS * SIM_HZ); tick <= Math.round(toS * SIM_HZ); tick += SIM_HZ / 20) {
    p.recordSample({ tick, emitters: make(tick / SIM_HZ) });
  }
}
const ear = (p, simTimeS, over = {}) => p.evaluate({ simTimeS, listenerEcef: EAR, ...over });

test('physics helpers', () => {
  assert.ok(Math.abs(A.effectiveSoundSpeed(0, 0) - 340.29) < 0.05);
  assert.equal(A.airGain(0), 0);
  assert.equal(A.acousticPowerW(1000, 100), 250);
  assert.equal(A.directivityDb(0), -6);
  assert.ok(Math.abs(A.directivityDb(Math.PI * 55 / 180)) < 1e-9);
  assert.equal(A.cutoffHz(1000), 2600);
  assert.equal(A.levelToDbfs(200), -3);
});

test('ground sound arrives after the travel time, onboard at once', () => {
  const p = A.createAcousticPropagator();
  record(p, 0, 12, () => [emitter(3400)]);
  assert.equal(ear(p, 9.94).voices.length, 0);
  const v = ear(p, 10.04).voices;
  assert.equal(v.length, 1);
  assert.ok(Math.abs(v[0].delayS - 9.99) < 0.05 && v[0].levelLinear > 0);
  const on = ear(p, 0, { mode: 'onboard', onboardBodyId: 'stack' }).voices[0];
  assert.equal(on.delayS, 0);
});

test('vacuum is silent on the ground but rumbles onboard', () => {
  const p = A.createAcousticPropagator();
  record(p, 0, 12, () => [emitter(3400, { rhoSrc: 0 })]);
  assert.equal(ear(p, 11).totalLevelLinear, 0);
  const on = ear(p, 11, { mode: 'onboard', onboardBodyId: 'stack' }).voices[0];
  assert.equal(on.levelLinear, 0);
  assert.ok(on.structureRumble > 0);
});

test('receding Mach 3 gives one stretched branch', () => {
  const p = A.createAcousticPropagator();
  record(p, 0, 20, (t) => [emitter(3400 + 1020 * t)]);
  const v = ear(p, 30).voices;
  assert.equal(v.length, 1);
  assert.ok(v[0].doppler < 1);
});

test('supersonic approach folds into branches with a caustic boom', () => {
  const p = A.createAcousticPropagator();
  record(p, 0, 20, (t) => [emitter(20000 - 1000 * t + 25 * t * t)]);
  let booms = 0;
  for (let t = 44; t <= 48; t += 0.1) booms += ear(p, t).booms.length;
  assert.equal(booms, 1);
  assert.ok(ear(p, 48).voices.length >= 2);
  assert.equal(ear(p, 48, { cinematicFx: 'low' }).voices.length, 1);
});

test('staging keeps history, rewind clears it, warp mutes but still records', () => {
  const p = A.createAcousticPropagator();
  record(p, 0, 5, () => [emitter(3400)]);
  const before = p.sampleCount('stack');
  record(p, 5.05, 12, () => [emitter(3400, { bodyId: 'upper' })]);
  assert.equal(p.sampleCount('stack'), before);
  assert.ok(ear(p, 12).voices.some((v) => v.bodyId === 'stack'));
  const fast = ear(p, 12, { warp: 4 });
  assert.ok(fast.muted && fast.shakeLevel > 0);
  record(p, 1, 1, () => [emitter(3400, { thrustN: 0 })]);
  assert.deepEqual(p.bodyIds(), ['stack']);
  assert.equal(p.sampleCount('stack'), 1);
  record(p, 30, 30, () => [emitter(3400)]);
  assert.equal(p.sampleCount('stack'), 6000);
  assert.equal(ear(p, 30).voices.length, 1);
});

const render = (params, seconds = 2) => {
  const state = createRocketSynthState();
  const out = new Float32Array(48000 * seconds);
  for (let i = 0; i < out.length; i += 128) renderRocketAudioBlock(state, out.subarray(i, i + 128), params);
  return out;
};
const moments = (x) => {
  const mean = x.reduce((a, v) => a + v, 0) / x.length;
  let m2 = 0;
  let m3 = 0;
  for (const v of x) { m2 += (v - mean) ** 2; m3 += (v - mean) ** 3; }
  return { rms: Math.sqrt(m2 / x.length), skew: (m3 / x.length) / (m2 / x.length) ** 1.5 };
};
const brightness = (x) => {
  let d = 0;
  let e = 0;
  for (let i = 1; i < x.length; i += 1) { d += (x[i] - x[i - 1]) ** 2; e += x[i] ** 2; }
  return d / e;
};
const safe = (x) => x.every((v) => Number.isFinite(v) && Math.abs(v) <= 0.708);

test('synth is skewed, bounded and darker with distance', () => {
  const near = render({ level: 0.2, distanceM: 200 });
  const far = render({ level: 0.2, distanceM: 3400 });
  for (const x of [near, far]) assert.ok(safe(x));
  assert.ok(moments(near).rms > 0.02, `rms ${moments(near).rms}`);
  assert.ok(moments(near).skew > 0.3, `skew ${moments(near).skew}`);
  assert.ok(brightness(far) < brightness(near));
});

test('synth survives bad params, loud input, booms and low tier', () => {
  const bad = { level: NaN, doppler: Infinity, fPeakHz: NaN, distanceM: -Infinity, cutoffHz: NaN };
  assert.ok(safe(render(bad, 1)));
  assert.ok(safe(render({ level: 1, structureRumble: 1, boomTrigger: 1, boomCount: 3 }, 1)));
  const low = render({ level: 0.2, lowTier: true }, 1);
  assert.ok(safe(low) && moments(low).rms > 0.02);
  const boom = render({ level: 0, boomTrigger: 1 }, 1);
  assert.ok(boom.some((v) => v > 0.3) && boom.some((v) => v < -0.3));
});
