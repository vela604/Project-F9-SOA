import { readFileSync } from 'node:fs';
import { assert, test } from '../harness.mjs';
import { createSitesRegistry } from '../../src/world/sites.js';
import * as S from '../../src/render/spectator-math.js';

const load = (name) => JSON.parse(readFileSync(new URL(`../../data/${name}`, import.meta.url), 'utf8'));
const DEG = Math.PI / 180;

test('every viewpoint resolves and unknown sites are skipped', () => {
  const data = load('viewpoints.json');
  const sites = createSitesRegistry(load('sites.json'));
  const all = S.resolveViewpoints(data, sites);
  assert.equal(all.length, data.viewpoints.length);
  for (const v of all) {
    assert.ok(Object.isFrozen(v));
    assert.ok(v.posEcef.every(Number.isFinite));
    assert.ok(Math.hypot(...v.posEcef) > 6e6);
    // Curvature correction keeps the viewer heightM above local ground.
    assert.ok(Math.abs(v.altM - sites.get(v.siteId).frame.alt - v.heightM) < 0.2, v.id);
  }
  const extra = { schema: 1, viewpoints: [...data.viewpoints, { id: 'x', siteId: 'nowhere' }] };
  assert.equal(S.resolveViewpoints(extra, sites).length, all.length);
  assert.throws(() => S.resolveViewpoints({ schema: 2, viewpoints: [] }, sites));
});

test('refracted horizon', () => {
  const see = (rangeM, alt = 5) => S.checkHorizonVisibility({ camHeightM: 15, targetAltAboveCamGroundM: alt, rangeM });
  assert.equal(see(10e3).visible, true);
  assert.equal(see(30e3).visible, false);
  assert.equal(see(10e3, 0).visible, true);
});

test('auto zoom frames the vehicle in landscape and portrait', () => {
  const zoom = (over) => S.computeAutoZoomFovDeg({ distanceM: 3400, ...over });
  assert.ok(Math.abs(zoom() - 1.97) < 0.05);
  const portrait = zoom({ aspect: 0.5 });
  assert.ok(2 * 3400 * Math.tan(portrait * DEG / 2) * 0.5 * 0.6 >= 70 - 1e-9);
  assert.ok(Math.abs(zoom({ aspect: 0.5, axisScreenAngleRad: 0 }) - zoom()) < 1e-9);
  assert.equal(zoom({ distanceM: 1 }), 55);
  assert.equal(zoom({ distanceM: 1e7 }), 0.5);
});

test('zoom spring is frame-rate independent and reset snaps', () => {
  const run = (hz) => {
    const spring = S.createZoomSpring();
    spring.reset(40);
    let fov = 40;
    for (let i = 0; i < hz; i += 1) fov = spring.step(2, 1 / hz);
    return fov;
  };
  assert.ok(Math.abs(run(30) - run(60)) < 1e-4 && Math.abs(run(60) - run(120)) < 1e-4);
  assert.ok(run(60) > 2 && run(60) < 3);
  const spring = S.createZoomSpring();
  spring.reset(40);
  spring.reset(1.5);
  assert.ok(Math.abs(spring.step(1.5, 1 / 60) - 1.5) < 1e-9);
});

test('operator lag is bounded and settles', () => {
  const state = {};
  for (let i = 0; i < 60; i += 1) {
    const offset = S.computeOperatorAimOffset({ targetAngleDeltaRad: 0.01, maxErrorRad: 0.002, dtS: 1 / 60, state });
    assert.ok(offset <= 0 && Math.abs(offset) <= 0.002);
  }
  for (let i = 0; i < 180; i += 1) {
    S.computeOperatorAimOffset({ targetAngleDeltaRad: 0, maxErrorRad: 0.002, dtS: 1 / 60, state });
  }
  assert.ok(Math.abs(state.offsetRad) < 1e-6);
});

test('shake is deterministic, bounded on screen and off for reduced motion', () => {
  for (const fovDeg of [1, 45]) {
    const limit = 0.006 * fovDeg * DEG;
    for (let i = 0; i < 500; i += 1) {
      const args = { timeS: i / 97, fovDeg, shakeLevel: 10 };
      const a = S.computeAcousticShakeRad(args);
      assert.deepEqual(a, S.computeAcousticShakeRad(args));
      const corner = Math.hypot(a.pitchRad, a.yawRad) / (fovDeg * DEG)
        + Math.abs(a.rollRad) * 0.5 * Math.hypot(1, 16 / 9);
      assert.ok(corner <= 0.006, `corner ${corner}`);
      for (const v of Object.values(a)) assert.ok(Math.abs(v) <= limit);
    }
  }
  const zero = { pitchRad: 0, yawRad: 0, rollRad: 0 };
  assert.deepEqual(S.computeAcousticShakeRad({ timeS: 1, fovDeg: 1, shakeLevel: 1, reducedMotion: true }), zero);
  assert.deepEqual(S.computeAcousticShakeRad({ timeS: 1, fovDeg: 1 }), zero);
});

test('long lens guards', () => {
  assert.ok(S.computeTelephotoNearPlane(1, 3400) > S.computeTelephotoNearPlane(45, 3400));
  assert.ok(S.computeTelephotoNearPlane(0.5, 10) <= 5);
  assert.equal(S.plumeStepScaleForCoverage(45, 3400, 100), 1);
  assert.ok(S.plumeStepScaleForCoverage(1, 3400, 200) < 1);
});
