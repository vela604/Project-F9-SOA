import { assert, test } from '../harness.mjs';
import * as G from '../../src/render/atmosphere/glsl.js';
import { ATMO_TIERS, SUN_DISC_MAX_HDR } from '../../src/render/atmosphere/params.js';
import { createAtmosphereLuts, detectHalfFloatRenderSupport } from '../../src/render/atmosphere/luts.js';

function stubThree() {
  const made = { targets: [], materials: [], geometries: [] };
  class Disposable { constructor() { this.disposed = 0; } dispose() { this.disposed += 1; } }
  const THREE = {
    HalfFloatType: 'half', UnsignedByteType: 'byte', RGBAFormat: 'rgba',
    LinearFilter: 'linear', ClampToEdgeWrapping: 'clamp', GLSL3: '300 es',
    Vector2: class { constructor(x, y) { this.set(x, y); } set(x, y) { this.x = x; this.y = y; return this; } },
    WebGLRenderTarget: class extends Disposable {
      constructor(w, h, o) { super(); this.width = w; this.height = h; this.texture = { ...o }; made.targets.push(this); }
      setSize(w, h) { this.width = w; this.height = h; }
    },
    ShaderMaterial: class extends Disposable {
      constructor(o) { super(); Object.assign(this, o); made.materials.push(this); }
    },
    BufferGeometry: class extends Disposable {
      constructor() { super(); made.geometries.push(this); }
      setAttribute() {}
    },
    BufferAttribute: class {},
    OrthographicCamera: class {},
    Scene: class { add() {} remove() {} },
    Mesh: class { constructor(g, m) { this.geometry = g; this.material = m; } },
  };
  return { THREE, made };
}

function mockRenderer(halfFloat = true) {
  const screen = { name: 'previous' };
  return {
    screen, current: screen, autoClear: false, passes: [],
    extensions: { has: () => halfFloat },
    getRenderTarget() { return this.current; },
    setRenderTarget(t) { this.current = t; },
    render() { this.passes.push(this.current); },
  };
}

const view = (deg = 10, altM = 1000) => ({
  sunDir: [Math.cos(deg * Math.PI / 180), Math.sin(deg * Math.PI / 180), 0], up: [0, 1, 0], altM,
});

test('shader builders are complete for every tier and mode', () => {
  for (const tier of Object.values(ATMO_TIERS)) {
    for (const rgba8Fallback of [false, true]) {
      const opts = { ...tier, rgba8Fallback };
      const all = [G.buildTransmittanceFrag(opts), G.buildMultiScatterFrag(opts), G.buildIrradianceFrag(opts),
        G.buildSkyViewFrag(opts), G.buildBackgroundFrag(opts), G.FULLSCREEN_TRI_VERT_GLSL, G.AERIAL_PARS_GLSL];
      for (const src of all) {
        assert.ok(src.length > 100);
        assert.doesNotMatch(src, /undefined|NaN|\$\{|\[object/);
      }
      for (const src of all.slice(0, 5)) {
        assert.equal(src.startsWith('#define ATMO_RGBA8_FALLBACK'), rgba8Fallback);
        assert.match(src, /out highp vec4 pc_fragColor/);
      }
      const bg = all[4];
      assert.match(bg, /#include <tonemapping_fragment>/);
      assert.match(bg, /#include <colorspace_fragment>/);
      assert.ok(bg.includes(`min(disc * uSunE / omega, ${SUN_DISC_MAX_HDR}.0)`));
      assert.ok(bg.includes(`#define MARCH_STEPS ${tier.marchSteps}\n`));
    }
  }
});

test('static bake runs three passes and restores renderer state', () => {
  const { THREE, made } = stubThree();
  const luts = createAtmosphereLuts(THREE);
  const r = mockRenderer();
  assert.equal(made.targets.length, 4);
  assert.equal(luts.bakeStatic(r), true);
  assert.equal(r.passes.length, 3);
  assert.equal(r.current, r.screen);
  assert.equal(r.autoClear, false);
  assert.equal(luts.bakeStatic(r), false);
  assert.equal(r.passes.length, 3);
});

test('sky-view re-bakes on real changes only, and after context restore', () => {
  const { THREE } = stubThree();
  const luts = createAtmosphereLuts(THREE);
  const r = mockRenderer();
  assert.equal(luts.updateSkyView(r, view()), true);
  assert.equal(r.passes.length, 4);
  assert.equal(luts.needsSkyViewUpdate(view(10.01)), false);
  assert.equal(luts.updateSkyView(r, view(10.01)), false);
  assert.equal(luts.needsSkyViewUpdate(view(10.15)), true);
  assert.equal(luts.needsSkyViewUpdate(view(10, 1020)), true);
  assert.equal(luts.updateSkyView(r, { ...view(), force: true }), true);
  luts.onContextRestored(r);
  assert.equal(r.passes.length, 9);
  assert.equal(luts.setTier('ultra'), true);
  assert.deepEqual(luts.getTextures().skyViewSize, [192, 108]);
  assert.equal(luts.needsSkyViewUpdate(view()), true);
});

test('fallback selects byte targets and dispose releases everything once', () => {
  for (const [forced, support] of [[true, true], [false, false]]) {
    const { THREE, made } = stubThree();
    const luts = createAtmosphereLuts(THREE, { forceRgba8Fallback: forced });
    const r = mockRenderer(support);
    assert.equal(detectHalfFloatRenderSupport(r, { forceRgba8Fallback: forced }), false);
    luts.bakeStatic(r);
    assert.equal(luts.getTextures().rgba8Fallback, true);
    assert.ok(made.targets.every((t) => t.texture.type === 'byte'));
    assert.ok(made.materials.every((m) => m.fragmentShader.startsWith('#define ATMO_RGBA8_FALLBACK')));
    for (const t of made.targets) t.disposed = 0;
    luts.dispose();
    luts.dispose();
    for (const x of [...made.targets, ...made.materials, ...made.geometries]) assert.equal(x.disposed, 1);
  }
});
