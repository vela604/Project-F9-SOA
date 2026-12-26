import { assert, test } from '../harness.mjs';
import { createAtmosphereLights } from '../../src/render/atmosphere/lights.js';
import { createAtmosphereEnv } from '../../src/render/atmosphere/env.js';
import { createAtmosphereShadows } from '../../src/render/atmosphere/shadows.js';

class V3 {
  constructor(x = 0, y = 0, z = 0) { this.set(x, y, z); }
  set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; }
}
class V2 {
  constructor(x = 0, y = 0) { this.set(x, y); }
  set(x, y) { this.x = x; this.y = y; return this; }
}
class Disposable { constructor() { this.disposed = 0; } dispose() { this.disposed += 1; } }
const made = [];
const THREE = {
  Vector2: V2, Vector3: V3, GLSL3: '300 es', BackSide: 1, HalfFloatType: 1, UnsignedByteType: 2, LinearFilter: 3,
  DirectionalLight: class {
    constructor(color, intensity) {
      this.intensity = intensity;
      this.color = { setRGB: (r, g, b) => Object.assign(this.color, { r, g, b }) };
      this.position = new V3();
      this.target = { position: new V3(), updates: 0, updateMatrixWorld() { this.updates += 1; } };
      this.shadow = { mapSize: new V2(), camera: { up: new V3(), updateProjectionMatrix() {} } };
    }
  },
  Scene: class {
    constructor() { this.children = []; }
    add(o) { this.children.push(o); }
    remove(o) { this.children = this.children.filter((c) => c !== o); }
  },
  Mesh: class {
    constructor(g, m) {
      this.geometry = g; this.material = m;
      this.matrix = { set(...e) { this.e = e; } };
    }
  },
  SphereGeometry: class extends Disposable {},
  PlaneGeometry: class extends Disposable {},
  ShaderMaterial: class extends Disposable { constructor(o) { super(); Object.assign(this, o); } },
  WebGLCubeRenderTarget: class extends Disposable {
    constructor(size) { super(); this.size = size; this.texture = {}; made.push(this); }
  },
  CubeCamera: class { update(renderer) { renderer.setRenderTarget('cube'); } },
  PMREMGenerator: class extends Disposable {
    constructor() { super(); made.push(this); }
    fromCubemap(_, target) {
      if (target) return target;
      const rt = new Disposable();
      rt.texture = {};
      made.push(rt);
      return rt;
    }
  },
};
const luts = {
  getTextures: () => ({
    transmittance: 't', irradiance: 'i', skyView: 's', rgba8Fallback: false, skyViewSize: [128, 72],
  }),
};
const DEG = Math.PI / 180;
const at = (elDeg, azDeg = 0) => [
  Math.cos(elDeg * DEG) * Math.sin(azDeg * DEG), Math.sin(elDeg * DEG), Math.cos(elDeg * DEG) * Math.cos(azDeg * DEG),
];
const UP = [0, 1, 0];
const renderer = () => ({
  target: 'main',
  getRenderTarget() { return this.target; },
  setRenderTarget(t) { this.target = t; },
});

test('lights attach light and target, no ambient lights', () => {
  const lights = createAtmosphereLights(THREE);
  const scene = new THREE.Scene();
  lights.attachTo(scene);
  assert.deepEqual(scene.children, [lights.sunLight, lights.sunLight.target]);
  assert.equal(lights.sunLight.castShadow, true);
  assert.equal(lights.getExposure(), 1);
  lights.dispose();
  assert.equal(scene.children.length, 0);
});

test('noon, sunset and orbital eclipse are physically consistent', () => {
  const lights = createAtmosphereLights(THREE);
  const gl = {};
  const sample = (elDeg, altM) => {
    const r = lights.update({ altM, sunDir: at(elDeg), up: UP, dtS: 100, renderer: gl });
    const nums = [...r.sunColor, ...r.sunT, ...r.skyIrr, r.intensity, r.vis, r.elevRad, r.exposure];
    assert.ok(nums.every(Number.isFinite));
    assert.equal(gl.toneMappingExposure, r.exposure);
    for (let c = 0; c < 3; c += 1) {
      assert.ok(Math.abs(r.sunColor[c] * r.intensity - 6 * r.sunT[c]) < 1e-9);
    }
    return JSON.parse(JSON.stringify(r));
  };
  const noon = sample(70, 0);
  const sunset = sample(1, 0);
  const night = sample(-40, 400e3);
  assert.ok(noon.intensity > sunset.intensity && sunset.intensity > 0);
  assert.ok(sunset.sunColor[0] > sunset.sunColor[2] * 2);
  assert.ok(noon.skyIrr[2] > sunset.skyIrr[2]);
  assert.equal(night.intensity, 0);
  assert.deepEqual(night.skyIrr, [0, 0, 0]);
  assert.ok(night.exposure > noon.exposure);
  assert.ok(sample(-10, 400e3).intensity > 0, 'orbit still sees the sun below the local horizontal');
  const before = lights.getExposure();
  const step = lights.update({ sunDir: at(70), up: UP, dtS: 0.016 });
  assert.ok(Math.abs(step.exposure - before) < 0.05 * Math.abs(before));
});

test('env respects interval and change thresholds', () => {
  for (const [tier, ms] of [['medium', 500], ['low', 2000]]) {
    const env = createAtmosphereEnv(THREE, { luts, tier });
    const gl = renderer();
    const scene = {};
    const base = { sunDir: at(5), up: UP, altM: 1000 };
    assert.equal(env.needsUpdate({ ...base, nowMs: 0 }), true);
    assert.equal(env.update(gl, scene, { ...base, nowMs: 0 }), true);
    assert.equal(gl.target, 'main');
    assert.equal(scene.environment, env.getTexture());
    assert.equal(scene.environmentIntensity, 1);
    const need = (change, nowMs = ms) => env.needsUpdate({ ...base, ...change, nowMs });
    assert.equal(need({ sunDir: at(5.3) }, ms - 1), false);
    assert.equal(need({ sunDir: at(5.3) }), true);
    assert.equal(need({ up: [Math.sin(2.5 * DEG), Math.cos(2.5 * DEG), 0], sunDir: at(5) }), true);
    assert.equal(need({ altM: 1200 }), true);
    assert.equal(need({ sunDir: at(5.1), altM: 1050 }), false);
    env.onContextRestored();
    assert.equal(need({}, 1), true);
    env.dispose();
  }
});

test('env reuses its target, has no sun disc and disposes everything', () => {
  made.length = 0;
  const env = createAtmosphereEnv(THREE, { luts });
  const gl = renderer();
  const scene = {};
  env.update(gl, scene, { sunDir: at(30), up: UP, altM: 0 });
  const first = env.getTexture();
  const count = made.length;
  env.update(gl, scene, { sunDir: at(30), up: UP, altM: 0, force: true });
  assert.equal(env.getTexture(), first);
  assert.equal(made.length, count);
  assert.doesNotMatch(env.material.fragmentShader, /sunDisc|SUN_DISC|disc \* uSunE/);
  env.setTier('low');
  env.update(gl, scene, { sunDir: at(30), up: UP, altM: 0 });
  assert.notEqual(env.getTexture(), first);
  env.dispose();
  env.dispose();
  assert.ok(made.every((x) => x.disposed === 1));
  assert.equal(scene.environment, null);
});

const rig = (tier, opts = {}) => {
  const shadows = createAtmosphereShadows(THREE, { tier, ...opts });
  const sunLight = new THREE.DirectionalLight(0xffffff, 6);
  shadows.configureLight(sunLight);
  return { shadows, sunLight };
};
const xyz = (v) => [v.x, v.y, v.z];

test('map sizes and pad versus flight regimes', () => {
  assert.equal(rig('medium').sunLight.shadow.mapSize.x, 1024);
  assert.equal(rig('high').sunLight.shadow.mapSize.x, 2048);
  assert.equal(rig('ultra').sunLight.shadow.mapSize.x, 4096);
  assert.equal(rig('ultra', { isMobile: true }).sunLight.shadow.mapSize.x, 2048);
  const { shadows, sunLight } = rig('medium');
  const pad = shadows.update({ sunLight, altM: 10, sunDirRender: at(45, 30) });
  assert.equal(pad.halfExtent, 84);
  assert.equal(sunLight.shadow.camera.far, 1500);
  const flight = shadows.update({ sunLight, altM: 5000, sunDirRender: at(45, 30) });
  assert.equal(flight.halfExtent, 45);
  assert.equal(sunLight.shadow.camera.right, 45);
  assert.equal(sunLight.shadow.camera.far, 400);
  assert.ok(Math.abs(sunLight.shadow.normalBias - 1.5 * 90 / 1024) < 1e-12);
  assert.deepEqual(xyz(sunLight.shadow.camera.up), flight.up);
  assert.ok(sunLight.target.updates >= 2);
});

test('jitter and small sun drift do not move the snapped target', () => {
  const { shadows, sunLight } = rig('medium');
  const state = shadows.update({ sunLight, altM: 5000, sunDirRender: at(45, 30) });
  const right = [...state.right];
  const up = [...state.up];
  const first = xyz(sunLight.target.position);
  const offset = xyz(sunLight.position);
  const t = 90 / 1024;
  shadows.update({
    sunLight, altM: 5000, sunDirRender: at(45.02, 30.02),
    bodyPosRender: right.map((r, i) => r * 0.2 * t - up[i] * 0.3 * t),
  });
  xyz(sunLight.target.position).forEach((v, i) => assert.ok(Math.abs(v - first[i]) < 1e-9));
  xyz(sunLight.position).forEach((v, i) => assert.ok(Math.abs(v - offset[i]) < 1e-9));
  const fixed = shadows.update({
    sunLight, sunDirRender: at(45, 30), sunDirEcef: at(45, 30), ecefToRender: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  });
  at(45, 30).forEach((v, i) => assert.ok(Math.abs(v - fixed.sunDir[i]) < 1e-9));
});

test('low tier swaps the shadow map for a stretched blob', () => {
  const { shadows, sunLight } = rig('low');
  assert.equal(sunLight.castShadow, false);
  shadows.update({ sunLight, sunDirRender: at(20), elevRad: 20 * DEG, altM: 0 });
  const blob = shadows.getBlobMesh();
  assert.equal(blob.visible, true);
  const e = blob.matrix.e;
  assert.ok(Math.hypot(e[1], e[5], e[9]) > 10 * Math.hypot(e[0], e[4], e[8]));
  assert.ok(e[11] < 0, 'stretched away from a +z sun');
  assert.ok(e.every(Number.isFinite));
  shadows.setTier('high');
  assert.equal(sunLight.castShadow, true);
  assert.equal(blob.visible, false);
  shadows.dispose();
});
