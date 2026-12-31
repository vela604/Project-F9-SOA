import { test, assert } from '../harness.mjs';
import * as P from '../../src/render/plume/plume-physics.js';
import * as G from '../../src/render/plume/plume-glsl.js';
import { SIM_HZ, AIR } from '../../src/config/constants.js';

const flow = (paPa, preset = P.ENGINE_PLUME_PRESETS.merlin1d, throttle = 1) => P.computePlumeFlow({ paPa, preset, throttle });

test('exit Mach solves the area relation', () => {
  for (const { areaRatio, gamma } of Object.values(P.ENGINE_PLUME_PRESETS)) {
    const M = P.solveNozzleExitMach(areaRatio, gamma);
    assert.ok(M > 1);
    assert.ok(Math.abs(P.areaMach(M, gamma) / areaRatio - 1) < 1e-9);
  }
  assert.equal(P.prandtlMeyer(1, 1.2), 0);
});

test('M1D flow: pinched at sea level, expanded at 5 kPa, capped in vacuum', () => {
  const sl = flow(AIR.seaLevelPressure);
  assert.ok(sl.peOverPa > 0.5 && sl.peOverPa < 0.8, String(sl.peOverPa));
  assert.ok(sl.rj / sl.re < 1);
  const hi = flow(5000);
  assert.ok(hi.peOverPa > 8 && hi.rj / hi.re > 2, `${hi.peOverPa} ${hi.rj / hi.re}`);
  const vac = flow(10);
  assert.equal(vac.pa, 100);
  assert.ok(vac.rj <= 8 * vac.re);
  for (const preset of Object.values(P.ENGINE_PLUME_PRESETS)) {
    for (const pa of [0, 10, 5000, AIR.seaLevelPressure, NaN]) {
      for (const v of Object.values(flow(pa, preset, 0))) assert.ok(Number.isFinite(v));
    }
  }
});

test('MVac bell heats and cools smoothly, red to orange', () => {
  let T = AIR.seaLevelTemperature;
  for (let i = 0; i < 40 * SIM_HZ; i += 1) {
    const next = P.updateBellEmissiveTemp(T, 1, 1 / SIM_HZ);
    assert.ok(next >= T && next - T < 5);
    T = next;
  }
  const hot = P.bellTempToEmissiveRgb(T);
  assert.ok(hot[0] > 0.9 && hot[1] > 0.3 && hot[2] < 0.1);
  const cooled = P.updateBellEmissiveTemp(T, 0, 10);
  assert.ok(cooled < T && cooled > AIR.seaLevelTemperature);
  const dull = P.bellTempToEmissiveRgb(950);
  assert.ok(dull[0] > 0.2 && dull[1] < 0.1);
});

test('TEA-TEB flash and plume time are tick-deterministic', () => {
  const ign = 1000;
  const end = ign + Math.ceil(0.3 * SIM_HZ);
  assert.equal(P.teaTebFlashIntensity(ign - 1, ign), 0);
  assert.equal(P.teaTebFlashIntensity(ign, ign), 1);
  assert.ok(P.teaTebFlashIntensity(ign + 10, ign) > 0);
  assert.equal(P.teaTebFlashIntensity(end, ign), 0);
  assert.equal(P.teaTebFlashIntensity(ign, ign, 0), 0);
  const first = P.teaTebFlashIntensity(ign + 7, ign);
  P.teaTebFlashIntensity(end, ign);
  assert.equal(P.teaTebFlashIntensity(ign + 7, ign), first);
  assert.equal(P.deterministicPlumeTimeS(SIM_HZ, 0.5), (SIM_HZ + 0.5) / SIM_HZ);
});

test('tiers and adaptive steps stay in range', () => {
  assert.deepEqual(Object.values(P.CINEMATIC_FX_TIERS).map((t) => t.raymarchSteps), [0, 16, 28, 48]);
  assert.equal(P.adaptiveStepCount(0, 1, 40), 0);
  assert.equal(P.adaptiveStepCount(28, 0, 16), 28);
  const n = P.adaptiveStepCount(48, 1, 40);
  assert.ok(n >= 8 && n < 48);
});

test('GLSL builders are clean and guarded', () => {
  const sources = [
    G.PLUME_CLUSTER_VERT_GLSL, G.buildLowTierPlumeVert(), G.buildLowTierPlumeFrag(),
    G.buildRcsPuffVert(), G.buildRcsPuffFrag(),
  ];
  for (const { raymarchSteps } of Object.values(P.CINEMATIC_FX_TIERS)) {
    if (!raymarchSteps) continue;
    const src = G.buildPlumeRaymarchFrag({ steps: raymarchSteps });
    assert.ok(src.includes(`#define STEPS ${raymarchSteps}`));
    assert.ok(src.includes('uThr[clamp(idx, 0, 32)]'));
    assert.ok(src.includes('if (uHalfGap > 1e-3)'));
    assert.ok(src.includes('col *= uAtmoT;'));
    sources.push(src);
  }
  assert.ok(!G.buildPlumeRaymarchFrag({ useAtmoTransmittance: false }).includes('uAtmoT'));
  for (const src of sources) {
    assert.ok(src.length > 100);
    assert.ok(!/undefined|NaN|\$\{|#version/.test(src));
  }
});

test('display transform is only in the direct-to-screen shaders', () => {
  for (const src of [G.buildLowTierPlumeFrag(), G.buildRcsPuffFrag()]) assert.ok(src.includes('uOutputSrgb > 0.5 ? toDisplay('));
  assert.ok(!G.buildPlumeRaymarchFrag().includes('toDisplay'));
});
