import { assert, test } from '../harness.mjs';
import { EARTH } from '../../src/config/constants.js';
import { ATMO_RG_KM as RG } from '../../src/render/atmosphere/params.js';
import * as M from '../../src/render/atmosphere/math.js';

const DEG = Math.PI / 180;
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? ''} ${a} !~ ${b}`);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

test('sea-level transmittance matches reference values', () => {
  const cases = [[90, [0.941, 0.869, 0.764]], [10, [0.716, 0.462, 0.223]], [0, [0.107, 0.010, 0.000]]];
  for (const [deg, want] of cases) {
    const got = M.transmittanceCPU(RG + 0.001, Math.sin(deg * DEG));
    want.forEach((w, i) => near(got[i], w, 0.01, `${deg} deg ch${i}`));
  }
});

test('orbit: clear high sun, reddened limb, full eclipse', () => {
  const r = RG + 400;
  assert.deepEqual(M.transmittanceCPU(r, 1), [1, 1, 1]);
  const limb = (hKm) => M.transmittanceCPU(r, -Math.sqrt(1 - ((RG + hKm) / r) ** 2));
  const T = limb(10);
  assert.ok(T[0] > T[1] && T[1] > T[2] && T[2] > 0, `${T}`);
  let prev = limb(0)[0];
  for (let h = 2; h <= 100; h += 2) {
    const red = limb(h)[0];
    assert.ok(red >= prev - 1e-6 && red - prev < 0.25, `limb step at ${h} km`);
    prev = red;
  }
  assert.deepEqual(M.transmittanceCPU(r, -1), [0, 0, 0]);
  const eclipsed = M.sunAt(400e3, -1);
  assert.equal(eclipsed.vis, 0);
  assert.equal(eclipsed.intensity, 0);
});

test('sunAt sunset scrub is finite, smooth and monotonic', () => {
  let prev = null;
  for (let i = 0; i <= 440; i += 1) {
    const s = M.sunAt(2, Math.sin((90 - i * 0.25) * DEG));
    const values = [...s.color, ...s.T, s.intensity, s.vis, s.elevRad, s.horizonRad];
    assert.ok(values.every(Number.isFinite), `non-finite at step ${i}`);
    if (prev !== null) {
      assert.ok(s.intensity <= prev + 1e-9, `intensity rose at step ${i}`);
      assert.ok(prev - s.intensity < 0.6, `jump at step ${i}`);
    }
    prev = s.intensity;
  }
  assert.equal(prev, 0);
});

test('ellipsoid camera params stay accurate from 2 m to 20,000 km', () => {
  for (const alt of [2, 10e3, 400e3, 20000e3]) {
    for (const [pos, h] of [[[EARTH.a + alt, 0, 0], alt], [[0, EARTH.b + alt, 0], alt * EARTH.a / EARTH.b]]) {
      const p = M.ellipsoidCameraParams(pos);
      const want = h * (2 * EARTH.a + h);
      assert.ok(p.uC > 0);
      near(p.uC / want, 1, 1e-8, `alt ${alt}`);
      assert.ok(p.rKm >= RG && p.rKm <= RG + 100);
      assert.equal(p.uCCloud > 0, alt > 4000);
    }
  }
});

test('snapToTexel ignores sub-texel jitter and steps by whole texels', () => {
  const right = [0.6, 0, 0.8];
  const up = [0, 1, 0];
  const texel = 168 / 2048;
  const base = M.snapToTexel([12.3, 4.5, -6.7], right, up, 84, 2048);
  const move = (k) => base.map((v, i) => v + right[i] * k * texel);
  const jitter = M.snapToTexel(move(0.3), right, up, 84, 2048);
  near(dot(jitter, right), dot(base, right), 1e-9);
  near(dot(jitter, up), dot(base, up), 1e-9);
  const stepped = M.snapToTexel(move(1), right, up, 84, 2048);
  near(dot(stepped, right) - dot(base, right), texel, 1e-9);
});

test('direction quantization is stable and blob shadow clamps and fades', () => {
  const dirAt = (az, el) => [Math.cos(el * DEG) * Math.sin(az * DEG), Math.sin(el * DEG), Math.cos(el * DEG) * Math.cos(az * DEG)];
  const a = M.quantizeDirectionDeg(dirAt(30.01, 20.02));
  assert.deepEqual(M.quantizeDirectionDeg(dirAt(30.03, 19.98)), a);
  near(Math.hypot(...a), 1, 1e-12);
  assert.notDeepEqual(M.quantizeDirectionDeg(dirAt(30.2, 20)), a);
  assert.deepEqual(M.quantizeDirectionDeg([0, 0, 0]), [0, 1, 0]);
  assert.equal(M.blobShadowParams(0, 0, 1).lengthM, 300);
  assert.equal(M.blobShadowParams(0, 1, 1).opacity, 1);
  near(M.blobShadowParams(150, 1, 1).opacity, Math.exp(-1), 1e-12);
  assert.equal(M.blobShadowParams(0, 1, 0).opacity, 0);
});
