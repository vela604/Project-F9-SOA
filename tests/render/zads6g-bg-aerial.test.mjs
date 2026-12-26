import { assert, test } from '../harness.mjs';
import { Vector2, Vector3 } from './three-stub.mjs';
import { EARTH } from '../../src/config/constants.js';
import { ATMO_TIERS } from '../../src/render/atmosphere/params.js';
import { createAtmosphereBackground } from '../../src/render/atmosphere/background.js';
import * as A from '../../src/render/atmosphere/aerial.js';

class Disposable { constructor() { this.disposed = 0; } dispose() { this.disposed += 1; } }
class Matrix4 {
  constructor() { this.elements = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]; }
  copy(m) { this.elements = [...m.elements]; return this; }
}
const made = { textures: [], geometries: [] };
const THREE = {
  Vector2, Vector3, Matrix4, AlwaysDepth: 1, FrontSide: 0, GLSL3: '300 es',
  Matrix3: class { setFromMatrix4(m) { this.from = m; return this; } },
  DataTexture: class extends Disposable { constructor() { super(); made.textures.push(this); } },
  BufferGeometry: class extends Disposable {
    constructor() { super(); made.geometries.push(this); }
    setAttribute() {}
  },
  BufferAttribute: class {},
  ShaderMaterial: class extends Disposable { constructor(o) { super(); Object.assign(this, o); } },
  Mesh: class { constructor(g, m) { this.geometry = g; this.material = m; } },
};
const luts = {
  getTextures: () => ({
    transmittance: 't', multiScatter: 'm', irradiance: 'i', skyView: 's',
    rgba8Fallback: false, skyViewSize: [128, 72],
  }),
};
const camera = { far: 5e8, matrixWorld: new Matrix4(), projectionMatrixInverse: new Matrix4() };
const finiteAll = (uniforms) => {
  for (const [name, { value }] of Object.entries(uniforms)) {
    const nums = typeof value === 'number' ? [value] : [value?.x, value?.y, value?.z].filter((n) => n !== undefined);
    assert.ok(nums.every(Number.isFinite), `${name} is not finite`);
  }
};

test('background mesh and material settings', () => {
  for (const tier of Object.keys(ATMO_TIERS)) {
    const bg = createAtmosphereBackground(THREE, { luts, tier });
    assert.equal(bg.mesh.renderOrder, -1000);
    assert.equal(bg.mesh.frustumCulled, false);
    assert.equal(bg.mesh.name, 'atmo-earth-sky');
    assert.equal(bg.material.depthTest, true);
    assert.equal(bg.material.depthWrite, true);
    assert.equal(bg.material.depthFunc, THREE.AlwaysDepth);
    const src = bg.material.fragmentShader;
    assert.doesNotMatch(src, /\b(uTransTex|uMsTex|uIrrTex|uSkyTex|uCamForward|uTanHalfFov)\b/);
  }
});

test('update stays finite from 2 m to 20,000 km and wraps the wave offset', () => {
  const bg = createAtmosphereBackground(THREE, { luts });
  for (const alt of [2, 10e3, 400e3, 20000e3]) {
    bg.update({
      camera, camFromEarthCenterM: [0, EARTH.b + alt, 0], theta: -1, sunDir: [1, 1, 0],
      up: [0, 1, 0], waveEnuM: [-1234567.5, 7654321.25], timeS: 1e6,
    });
    finiteAll(bg.uniforms);
    const w = bg.uniforms.uWaveOffset.value;
    assert.ok(w.x >= 0 && w.x < 256 && w.y >= 0 && w.y < 256);
    assert.ok(bg.uniforms.uC.value > 0);
    assert.ok(Math.abs(bg.uniforms.uCamH.value / alt - EARTH.a / EARTH.b) < 1e-2);
  }
});

test('setTextures, setTier and dispose', () => {
  made.textures.length = 0;
  made.geometries.length = 0;
  const bg = createAtmosphereBackground(THREE, { luts });
  const material = bg.material;
  bg.setTextures({ dayMap: 'day' });
  assert.equal(bg.uniforms.uDayMap.value, 'day');
  assert.equal(bg.uniforms.uHasDayMap.value, 1);
  assert.equal(bg.material, material);
  assert.equal(bg.setTier('medium'), false);
  assert.equal(bg.setTier('ultra'), true);
  assert.equal(material.disposed, 1);
  assert.notEqual(bg.mesh.material, material);
  bg.dispose();
  bg.dispose();
  for (const x of [bg.material, ...made.textures, ...made.geometries]) assert.equal(x.disposed, 1);
});

test('shared uniforms update in place and propagate by reference', () => {
  const U = A.createAtmosphereUniforms(THREE, luts);
  const sunDir = U.uSunDir.value;
  const shared = { uSunDir: U.uSunDir };
  A.updateAtmosphereUniforms(U, { luts, sunDir: [0, 0, 1], up: [0, 1, 0], altM: 500, skyIrr: [0.1, 0.2, 0.3] });
  assert.equal(U.uSunDir.value, sunDir);
  assert.equal(shared.uSunDir.value.z, 1);
  assert.equal(U.uCamH.value, 500);
  A.updateAtmosphereUniforms(U, { altM: NaN, sunDir: [NaN, 0, 0], enabled: false });
  assert.equal(U.uAtmoEnabled.value, 0);
  finiteAll(U);
});

test('patchAtmosphere chains, keys, injects and never double-patches', () => {
  const U = A.createAtmosphereUniforms(THREE, luts);
  let called = 0;
  const make = () => ({
    onBeforeCompile() { called += 1; },
    customProgramCacheKey() { return 'base'; },
  });
  const mat = make();
  assert.equal(A.patchAtmosphere(mat, U), true);
  assert.equal(A.patchAtmosphere(mat, U), false);
  assert.equal(mat.customProgramCacheKey(), 'base|atmo1:16');
  const shader = {
    uniforms: {},
    vertexShader: 'void main() {\n#include <fog_vertex>\n}',
    fragmentShader: 'void main() {\n#include <opaque_fragment>\n}',
  };
  mat.onBeforeCompile(shader, null);
  assert.equal(called, 1);
  assert.match(shader.vertexShader, /vAtmoRel =/);
  assert.match(shader.fragmentShader, /aerial\(vAtmoRel/);
  assert.equal(shader.uniforms.uSunDir, U.uSunDir);
  const list = [make(), make()];
  const objects = [{ material: list }, { material: make() }, { material: list[0] }, {}, { material: { isShaderMaterial: true } }];
  const root = { traverse: (fn) => objects.forEach(fn) };
  assert.equal(A.patchAtmosphereTree(root, U), 3);
  assert.equal(A.patchAtmosphereTree(root, U), 0);
});
