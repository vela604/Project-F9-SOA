// ZADS-6G/6H live integration: default Hillaire atmosphere + physical transmittance lighting,
// local-up PMREM environment, fullscreen Earth/sky background, texel-snapped shadows, context
// restore and shared `atmoUniforms`. Uses an augmented stub namespace with the WebGL classes the
// atmosphere subsystems need so the active (non-fallback) path is exercised headlessly.
import { test, assert } from '../harness.mjs';
import { createEphemeris } from '../../src/world/ephemeris.js';
import { createScenario } from '../../src/sim/scenarios.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';
import { createRenderEngine } from '../../src/render/scene.js';
import { createEarthSky } from '../../src/render/earth-sky.js';
import { loadVehicleData } from '../vehicle/vehicle-data.mjs';
import {
  THREE as BASE,
  Scene,
  Vector2,
  Vector3,
  Color,
  Object3D,
  Mesh,
  ShaderMaterial,
  WebGLRenderer,
  PerspectiveCamera,
  DirectionalLight,
} from './three-stub.mjs';

if (!BASE.Quaternion.prototype.setFromRotationMatrix) {
  BASE.Quaternion.prototype.setFromRotationMatrix = function setFromRotationMatrix(m) {
    this.from = m;
    return this;
  };
}

const DATA = loadVehicleData();
const SITES = loadSitesFile();
const scenario = (id, extra = {}) => createScenario(id, { data: DATA, sites: SITES, ...extra });

class Disposable {
  constructor() { this.disposed = 0; }
  dispose() { this.disposed += 1; }
}
class Matrix4 {
  constructor() { this.elements = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]; }
  copy(m) { this.elements = [...m.elements]; return this; }
  makeBasis(x, y, z) { this.basis = { x, y, z }; return this; }
  set(...values) { this.elements = values.slice(0, 16); this.setValues = values; return this; }
}
class Matrix3 {
  setFromMatrix4(m) { this.from = m; return this; }
}
class OrthoCam {
  constructor(left = -1, right = 1, top = 1, bottom = -1, near = 0, far = 1) {
    this.left = left; this.right = right; this.top = top; this.bottom = bottom;
    this.near = near; this.far = far;
    this.up = new Vector3(0, 1, 0);
    this.projectionUpdates = 0;
  }
  updateProjectionMatrix() { this.projectionUpdates += 1; }
}
class RenderTarget extends Disposable {
  constructor(width = 1, height = 1, options = {}) {
    super();
    this.width = width; this.height = height; this.options = options;
    this.texture = { isTexture: true, type: options.type };
  }
  setSize(w, h) { this.width = w; this.height = h; }
}
class DataTexture extends Disposable {
  constructor(data, width, height) { super(); this.data = data; this.width = width; this.height = height; this.needsUpdate = false; }
}
class HillaireDirectionalLight extends DirectionalLight {
  constructor(color = 0xffffff, intensity = 1) {
    super(color, intensity);
    this.color = new Color(color);
    this.target = new (class extends Object3D { updateMatrixWorld() {} })();
    this.shadow = {
      bias: 0,
      map: null,
      mapSize: new Vector2(1, 1),
      camera: new OrthoCam(-70, 70, 70, -70, 1, 600),
    };
  }
  updateMatrixWorld() {}
}
class HillairePerspectiveCamera extends PerspectiveCamera {
  constructor(...args) {
    super(...args);
    this.projectionMatrix = new Matrix4();
    this.projectionMatrixInverse = new Matrix4();
    this.matrixWorld = new Matrix4();
  }
  updateMatrixWorld() {}
}
class HillaireShaderMaterial extends ShaderMaterial {
  constructor(options = {}) { super(options); this.isShaderMaterial = true; }
}
class HillairePointsMaterial extends BASE.PointsMaterial {
  constructor(options = {}) { super(options); this.isPointsMaterial = true; }
}
class HillaireMesh extends Mesh {
  constructor(geometry, material) {
    super(geometry, material);
    this.matrix = new Matrix4();
    this.matrixWorldNeedsUpdate = false;
    this.frustumCulled = true;
    this.renderOrder = 0;
    this.castShadow = false;
    this.receiveShadow = false;
  }
  updateMatrixWorld() {}
}
class HillaireRenderer extends WebGLRenderer {
  constructor(options = {}) {
    super(options);
    this._target = null;
    this.autoClear = true;
    this.toneMappingExposure = 1;
    this.capabilities = { isWebGL2: true };
    this.extensions = { has: () => true };
    this.renderCalls = 0;
    this.cubeBakes = 0;
  }
  getRenderTarget() { return this._target; }
  setRenderTarget(target) { this._target = target; }
  render(scene, camera) {
    this.renderCalls += 1;
    this.lastScene = scene;
    this.lastCamera = camera;
  }
}
let pmremBakes = 0;
class HillairePMREM {
  constructor() { this.disposed = 0; }
  fromCubemap(cubemap, target) {
    pmremBakes += 1;
    if (target) return target;
    const rt = new Disposable();
    rt.texture = { isTexture: true, isPMREM: true };
    return rt;
  }
  fromScene() {
    const rt = new Disposable();
    rt.texture = { isTexture: true, isPMREM: true };
    return rt;
  }
  dispose() { this.disposed += 1; }
}

const THREE = {
  ...BASE,
  Vector2,
  Vector3,
  Matrix4,
  Matrix3,
  OrthographicCamera: OrthoCam,
  WebGLRenderTarget: RenderTarget,
  DataTexture,
  WebGLCubeRenderTarget: RenderTarget,
  CubeCamera: class {
    constructor() { this.updated = 0; }
    update(renderer) {
      renderer.cubeBakes += 1;
      renderer.setRenderTarget('cube');
    }
  },
  PMREMGenerator: HillairePMREM,
  DirectionalLight: HillaireDirectionalLight,
  PerspectiveCamera: HillairePerspectiveCamera,
  ShaderMaterial: HillaireShaderMaterial,
  PointsMaterial: HillairePointsMaterial,
  Mesh: HillaireMesh,
  WebGLRenderer: HillaireRenderer,
  GLSL3: '300 es',
  AlwaysDepth: 1,
  FrontSide: 0,
  BackSide: 1,
  AdditiveBlending: 2,
  DoubleSide: 2,
  HalfFloatType: 1,
  UnsignedByteType: 2,
  RGBAFormat: 1024,
  LinearFilter: 1006,
  ClampToEdgeWrapping: 1001,
  PCFSoftShadowMap: 2,
  ACESFilmicToneMapping: 4,
};

function makeCanvas() {
  const listeners = new Map();
  return {
    clientWidth: 800,
    clientHeight: 600,
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    fire(type, event = {}) { listeners.get(type)?.(event); },
  };
}

test('default render engine activates Hillaire atmosphere, physical lighting, env and shadows', () => {
  const canvas = makeCanvas();
  const engine = createRenderEngine({
    THREE,
    canvas,
    quality: 'medium',
    ephemeris: createEphemeris(),
    sites: SITES,
  });
  try {
    assert.equal(engine.atmosphereMode, 'hillaire');
    assert.equal(engine.earthSky.atmosphereMode, 'hillaire');
    assert.equal(engine.earthSky.hillaireActive, true, 'capable THREE must activate the Hillaire path');
    assert.ok(engine.atmoUniforms, 'renderEngine exposes shared atmoUniforms');
    assert.equal(engine.atmoUniforms, engine.earthSky.atmoUniforms, 'engine and earthSky share one uniform set');
    assert.equal(engine.scene.fog, null, 'legacy FogExp2 is disabled in Hillaire mode');
    assert.equal(engine.earthSky.skyDome.visible, false, 'legacy sky dome is hidden');
    assert.equal(engine.earthSky.atmosphere.visible, false, 'legacy atmosphere shell is hidden');
    assert.equal(engine.earthSky.sun.visible, false, 'legacy sun disc is hidden');
    assert.equal(engine.earthSky.earth.visible, false, 'legacy Earth sphere is hidden');
    assert.equal(engine.earthSky.hemisphere.visible, false, 'legacy hemisphere fill is hidden');
    const bgMesh = engine.scene.children.find((node) => node?.name === 'atmo-earth-sky');
    assert.ok(bgMesh, 'fullscreen atmosphere background mesh is in the scene');
    assert.equal(bgMesh.renderOrder, -1000);
    assert.equal(bgMesh.frustumCulled, false);
    assert.equal(bgMesh.material.depthTest, true);
    assert.equal(bgMesh.material.depthWrite, true);
    assert.equal(bgMesh.material.depthFunc, THREE.AlwaysDepth);
    const blob = engine.scene.children.find((node) => node?.name === 'atmo-blob-shadow');
    assert.ok(blob, 'blob shadow mesh is owned by the shadow subsystem');
    assert.equal(blob.visible, false, 'medium tier uses a real shadow map, not the blob');

    const sc = scenario('pad-ready');
    engine.setLocalSolarHour(12);
    engine.sync(sc.sim, sc.session);
    const U = engine.atmoUniforms;
    for (const key of ['uSunDir', 'uUp', 'uSunT', 'uSkyIrr']) {
      const v = U[key].value;
      assert.ok([v.x, v.y, v.z].every(Number.isFinite), `${key} stays finite after sync`);
    }
    assert.ok(Number.isFinite(U.uCamH.value) && U.uCamH.value < 2000, 'camera altitude tracks the pad');
    assert.ok(Number.isFinite(U.uSunE.value) && U.uSunE.value > 0);
    assert.equal(U.uAtmoEnabled.value, 1);
    assert.ok(engine.earthSky.sunLight.intensity > 0, 'physical sun light is lit at local noon');
    assert.notEqual(engine.earthSky.sunLight.intensity, 3.2, 'legacy fixed sun intensity must not overwrite physical light');
    assert.ok(Number.isFinite(engine.renderer.toneMappingExposure) && engine.renderer.toneMappingExposure > 0);
    assert.ok(engine.scene.environment, 'local-up sky PMREM environment is bound');
    assert.ok(engine.scene.environment.isPMREM);
    assert.equal(engine.scene.environmentIntensity, 1);
    assert.ok(engine.renderer.cubeBakes >= 1, 'env cube face was baked');
    assert.ok(engine.earthSky.earth.visible === false);

    // Low tier: blob shadow replaces the shadow map and updates without allocating.
    engine.setQuality('low');
    engine.sync(sc.sim, sc.session);
    assert.equal(engine.earthSky.sunLight.castShadow, false, 'low tier uses the blob shadow instead of a map');
    assert.equal(blob.visible, true, 'low tier blob shadow is visible near the pad');
    assert.equal(engine.atmosphereMode, 'hillaire');
    engine.setQuality('medium');
    engine.sync(sc.sim, sc.session);
    assert.equal(engine.earthSky.sunLight.castShadow, true, 'medium tier restores the shadow map');

    // Context restore re-bakes static LUTs + env without throwing or losing handles.
    const cubeBefore = engine.renderer.cubeBakes;
    const bakesBefore = pmremBakes;
    canvas.fire('webglcontextlost', { preventDefault() {} });
    assert.equal(engine.contextLost, true);
    canvas.fire('webglcontextrestored');
    assert.equal(engine.contextLost, false);
    engine.sync(sc.sim, sc.session);
    assert.ok(engine.renderer.cubeBakes > cubeBefore, 'env re-bakes after context restore');
    assert.ok(pmremBakes > bakesBefore, 'PMREM env is regenerated after context restore');
    assert.ok(engine.scene.environment, 'env environment remains bound after restore');
  } finally {
    engine.dispose();
  }
});

test('legacy rollback flag and standalone earthSky preserve handles and shared uniforms', () => {
  const scene = new Scene();
  const sky = createEarthSky({
    THREE,
    scene,
    quality: 'medium',
    ephemeris: createEphemeris(),
    sites: SITES,
    atmosphereMode: 'legacy',
  });
  try {
    assert.equal(sky.atmosphereMode, 'legacy');
    assert.equal(sky.hillaireActive, false);
    assert.ok(sky.atmoUniforms, 'legacy mode still exposes shared uniforms for future plumes');
    assert.equal(scene.children.some((node) => node?.name === 'atmo-earth-sky'), false);
    assert.equal(typeof sky.setLocalSolarHour, 'function');
    assert.equal(typeof sky.dispose, 'function');
    assert.ok(sky.earth && sky.ocean && sky.pad && sky.groundGroup);
    assert.ok(sky.sunLight && sky.hemisphere && sky.stars && sky.skyDome);
  } finally {
    sky.dispose();
  }

  const scene2 = new Scene();
  const sky2 = createEarthSky({
    THREE,
    scene: scene2,
    quality: 'medium',
    ephemeris: createEphemeris(),
    sites: SITES,
  });
  try {
    assert.equal(sky2.atmosphereMode, 'hillaire');
    assert.equal(sky2.hillaireActive, true);
    assert.equal(sky2.patchAtmosphereMaterials(), 0, 'materials are not double-patched');
    assert.equal(typeof sky2.onContextRestored, 'function');
    assert.equal(sky2.onContextRestored(new HillaireRenderer()), true);
  } finally {
    sky2.dispose();
  }
});
