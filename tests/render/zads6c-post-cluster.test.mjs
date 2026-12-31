import { test, assert } from '../harness.mjs';
import { createPlumeCluster, CLUSTER_RING_LAYOUTS } from '../../src/render/plume/plume-cluster.js';
import { createPostFx } from '../../src/render/fx/post-fx.js';
import { SIM_HZ, AIR } from '../../src/config/constants.js';

const live = new Set();
class Res {
  constructor() { live.add(this); }
  dispose() { live.delete(this); }
}
class V {
  constructor(x = 0, y = 0, z = 0, w = 0) { this.set(x, y, z, w); }
  set(x, y, z, w) { Object.assign(this, { x, y, z, w }); return this; }
  normalize() { return this; }
}
class Node3 {
  constructor() { this.children = []; this.visible = true; }
  add(c) { this.children.push(c); }
  remove(c) { this.children = this.children.filter((x) => x !== c); }
}
class Mesh extends Node3 { constructor(geometry, material) { super(); Object.assign(this, { geometry, material }); } }
class Geo extends Res {
  attributes = {};
  setAttribute(n, a) { this.attributes[n] = a; }
  setIndex(i) { this.index = i; }
  rotateZ() {}
  translate() {}
}
class Attr { constructor(array) { this.array = array; } }
const THREE = {
  Vector2: V, Vector3: V, Vector4: V, Color: V,
  Quaternion: class { setFromUnitVectors() { return this; } },
  Matrix4: class { compose() { return this; } },
  Group: Node3, Scene: Node3, Mesh,
  OrthographicCamera: class {},
  InstancedMesh: class extends Mesh {
    constructor(g, m) { super(g, m); this.instanceMatrix = {}; }
    setMatrixAt() {}
  },
  CylinderGeometry: class extends Geo { constructor() { super(); this.attributes.position = new Attr([]); this.dispose(); } },
  SphereGeometry: Geo, BufferGeometry: Geo, InstancedBufferGeometry: Geo,
  BufferAttribute: Attr, InstancedBufferAttribute: Attr,
  ShaderMaterial: class extends Res { constructor(p) { super(); Object.assign(this, p); } },
  DepthTexture: class extends Res { constructor(width, height) { super(); this.image = { width, height }; } },
  WebGLRenderTarget: class extends Res {
    constructor(width, height, o) { super(); Object.assign(this, { width, height, samples: 0, texture: {} }, o); }
  },
  HalfFloatType: 1, UnsignedByteType: 2,
};

const makeRenderer = () => ({
  autoClear: true, target: null, passes: [],
  setRenderTarget(t) { this.target = t; },
  render(scene) { this.passes.push({ target: this.target, material: scene.children[0].material }); },
  clear() {},
  getClearColor() {},
  getClearAlpha: () => 1,
  setClearColor() {},
});

test('layouts have 9, 1 and 33 engines', () => {
  const engines = (k) => CLUSTER_RING_LAYOUTS[k].reduce((s, r) => s + r.count, 0);
  assert.deepEqual(['f9s1', 'f9s2', 'fhCore', 'fhBooster', 'superheavy'].map(engines), [9, 1, 9, 9, 33]);
});

test('f9s1: bounds, visibility, throttles and flash window', () => {
  const c = createPlumeCluster(THREE);
  const off = c.update({ tick: 500, paPa: AIR.seaLevelPressure, throttles: 0 });
  assert.equal(off.visible, false);
  const throttles = [1, 1, 0, 1, 1, 1, 1, 1, 1];
  const on = c.update({ tick: 501, paPa: AIR.seaLevelPressure, throttles });
  assert.ok(on.visible);
  assert.equal(on.activeEngines, 8);
  assert.equal(c.uniforms.uBoundR.value, on.flow.boundR + 1.25);
  assert.deepEqual(c.uniforms.uThr.value.slice(0, 10), [...throttles, 0]);
  assert.ok(c.uniforms.uHalfGap.value > 0);
  const flash = (tick) => {
    c.update({ tick, paPa: 100, throttles: 0, ignitionTick: 1000 });
    return c.uniforms.uTeaTeb.value;
  };
  assert.equal(flash(999), 0);
  const a = flash(1004);
  assert.ok(a > 0 && c.mesh.visible);
  assert.equal(flash(1000 + Math.ceil(0.3 * SIM_HZ)), 0);
  assert.equal(flash(1004), a);
  c.dispose();
});

test('f9s2: bell glows on burn and cools after cutoff', () => {
  const c = createPlumeCluster(THREE, { presetKey: 'mvac', layoutKey: 'f9s2' });
  assert.equal(c.uniforms.uHalfGap.value, 0);
  let red = 0;
  for (let s = 0; s <= 30; s += 1) {
    const [r] = c.update({ tick: s * SIM_HZ, paPa: 100, throttles: [1] }).bellEmissiveRgb;
    assert.ok(r >= red);
    red = r;
  }
  assert.ok(red > 0.9);
  const [cool] = c.update({ tick: 40 * SIM_HZ, paPa: 100, throttles: [0] }).bellEmissiveRgb;
  assert.ok(cool < red && cool > 0);
  c.dispose();
});

test('RCS puffs live about 0.1 s; low tier has no raymarch; dispose is leak free', () => {
  live.clear();
  const c = createPlumeCluster(THREE);
  const rcsPuffs = [{ position: [0, 2, 0], direction: [0, 1, 0], startTick: SIM_HZ }];
  c.update({ tick: SIM_HZ, paPa: 100, rcsPuffs });
  assert.ok(c.rcsMesh.visible);
  c.update({ tick: 2 * SIM_HZ, paPa: 100 });
  assert.equal(c.rcsMesh.visible, false);
  c.setTier('low');
  const r = c.update({ tick: 2 * SIM_HZ + 1, paPa: 100, throttles: 1 });
  assert.equal(r.effectiveSteps, 0);
  assert.equal(c.mesh.geometry.instanceCount, 9);
  assert.ok(!c.mesh.material.fragmentShader.includes('#define STEPS'));
  assert.equal(c.group.children.length, 2);
  c.dispose();
  assert.equal(c.group.children.length, 0);
  assert.equal(live.size, 0);
});

test('low post tier is bypassed with no passes', () => {
  const fx = createPostFx(THREE, { tier: 'low' });
  const renderer = makeRenderer();
  assert.ok(fx.isBypassed());
  assert.equal(fx.beginScene(renderer), null);
  assert.equal(fx.beginFx(renderer), null);
  fx.endAndPresent(renderer);
  assert.equal(renderer.passes.length, 0);
  assert.equal(fx.getDepthTexture(), null);
  fx.dispose();
});

test('beginFx disables autoClear so fx cannot be wiped opaque; endAndPresent restores it', () => {
  const fx = createPostFx(THREE, { tier: 'medium' });
  const renderer = makeRenderer();
  fx.beginScene(renderer);
  const fxTarget = fx.beginFx(renderer);
  assert.ok(fxTarget);
  assert.equal(renderer.autoClear, false, 'fx scene render must not auto-clear alpha back to 1.0');
  fx.endAndPresent(renderer);
  assert.equal(renderer.autoClear, true, 'autoClear restored after presenting');
  // beginScene defensively restores autoClear if a prior beginFx was never presented.
  fx.beginScene(renderer);
  fx.beginFx(renderer);
  assert.equal(renderer.autoClear, false);
  fx.beginScene(renderer);
  assert.equal(renderer.autoClear, true);
  fx.dispose();
});

test('mip chain passes, depth safety, resize, fallback and dispose', () => {
  live.clear();
  for (const [tier, mips] of [['medium', 3], ['high', 5], ['ultra', 6]]) {
    const fx = createPostFx(THREE, { tier });
    const renderer = makeRenderer();
    const main = fx.beginScene(renderer);
    assert.equal(main.samples, 0);
    assert.ok(fx.getDepthTexture());
    fx.endAndPresent(renderer);
    assert.equal(fx.mipTargets.length, mips);
    assert.equal(renderer.passes.length, 1 + (mips - 1) * 2 + 1);
    assert.equal(renderer.passes.at(-1).target, null);
    assert.equal(renderer.target, null);
    assert.equal(renderer.autoClear, true);
    fx.setSize(640, 360);
    assert.equal(fx.getSceneTarget().width, 640);
    assert.equal(fx.mipTargets[0].width, 320);
    assert.equal(fx.beginFx(renderer).width, fx.getFxSize().width);
    fx.onContextRestored();
    fx.dispose();
  }
  const msaa = createPostFx(THREE, { tier: 'high', useMsaa: true });
  assert.equal(msaa.getDepthTexture(), null);
  assert.equal(msaa.getSceneTarget().samples, 2);
  msaa.dispose();
  const low8 = createPostFx(THREE, { forceRgba8Fallback: true });
  assert.equal(low8.getSceneTarget().type, THREE.UnsignedByteType);
  low8.dispose();
  assert.equal(live.size, 0);
});

test('cluster output toggle follows tier and forwards exposure', () => {
  const c = createPlumeCluster(THREE);
  assert.equal(c.uniforms.uOutputSrgb.value, 0);
  c.setTier('low');
  c.update({ tick: 1, paPa: 100, exposure: 1.3 });
  assert.equal(c.uniforms.uOutputSrgb.value, 1);
  assert.equal(c.uniforms.uExposure.value, 1.3);
  c.setTier('high');
  assert.equal(c.uniforms.uOutputSrgb.value, 0);
  c.dispose();
});

test('fx target follows resScale through resize and tier changes', () => {
  live.clear();
  const post = createPostFx(THREE, { tier: 'medium', width: 1000, height: 500 });
  const renderer = makeRenderer();
  const size = () => { const t = post.beginFx(renderer); return [t.width, t.height]; };
  assert.deepEqual(size(), [400, 200]);
  assert.equal(post.getSceneTarget().width, 1000);
  post.setSize(800, 600);
  assert.deepEqual(size(), [320, 240]);
  for (const tier of ['high', 'ultra']) {
    post.setTier(tier);
    assert.deepEqual(size(), [400, 300]);
    assert.deepEqual(post.getFxSize(), { width: 400, height: 300 });
  }
  post.dispose();
  assert.equal(live.size, 0);
});
