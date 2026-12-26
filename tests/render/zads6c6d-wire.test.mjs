// ZADS-6C/6D live integration: cluster-proxy volumetric plumes, HDR bloom post-fx and ground
// exhaust / deluge steam wired into the render engine. A rich mock THREE exercises the active
// (non-fallback) path headlessly: two-pass depth-safe ordering, depth/fxSize rebinding, low-tier
// bypass, deterministic rewind and clean disposal.
import { test, assert } from '../harness.mjs';
import { createEphemeris } from '../../src/world/ephemeris.js';
import { createScenario } from '../../src/sim/scenarios.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';
import { stepSimulation } from '../../src/sim/core.js';
import { createRenderEngine } from '../../src/render/scene.js';
import { loadVehicleData } from '../vehicle/vehicle-data.mjs';
import {
  THREE as BASE,
  Scene,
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
if (!BASE.BufferGeometry.prototype.rotateZ) {
  BASE.BufferGeometry.prototype.rotateZ = function rotateZ(angle) {
    (this.rotateZCalls ??= []).push(angle);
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
class Vec2 {
  constructor(x = 0, y = 0) { this.x = x; this.y = y; }
  set(x, y) { this.x = x; this.y = y; return this; }
  copy(v) { return this.set(v.x, v.y); }
}
class Vec4 {
  constructor(x = 0, y = 0, z = 0, w = 0) { this.x = x; this.y = y; this.z = z; this.w = w; }
  set(x, y, z, w) { this.x = x; this.y = y; this.z = z; this.w = w; return this; }
}
class Matrix4 {
  constructor() {
    this.elements = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    this.composed = null;
  }
  compose(position, quaternion, scale) {
    this.composed = { position, quaternion, scale };
    return this;
  }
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
    this.width = width;
    this.height = height;
    this.samples = 0;
    this.texture = { isTexture: true, type: options.type };
    Object.assign(this, options);
  }
  setSize(w, h) { this.width = w; this.height = h; }
}
class DepthTexture extends Disposable {
  constructor(width = 1, height = 1) {
    super();
    this.image = { width, height };
    this.type = 0;
  }
}
class InstancedBufferAttribute extends BASE.BufferAttribute {
  constructor(array, itemSize) {
    super(array, itemSize);
    this.updateRanges = [];
    this.needsUpdate = false;
    this.usage = 0;
  }
  addUpdateRange(start, count) { this.updateRanges.push({ start, count }); }
  clearUpdateRanges() { this.updateRanges.length = 0; }
  setUsage(usage) { this.usage = usage; return this; }
}
class InstancedBufferGeometry extends BASE.BufferGeometry {
  constructor() {
    super();
    this.instanceCount = 0;
    this.rotateZCalls = [];
  }
  rotateZ(angle) { this.rotateZCalls.push(angle); return this; }
}
class DataTexture extends Disposable {
  constructor(data, width, height) {
    super();
    this.data = data;
    this.width = width;
    this.height = height;
    this.needsUpdate = false;
  }
}
class HillaireDirectionalLight extends DirectionalLight {
  constructor(color = 0xffffff, intensity = 1) {
    super(color, intensity);
    this.color = new Color(color);
    this.target = new (class extends Object3D { updateMatrixWorld() {} })();
    this.shadow = {
      bias: 0,
      map: null,
      mapSize: new Vec2(1, 1),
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
class InstancedMesh extends HillaireMesh {
  constructor(geometry, material, count = 0) {
    super(geometry, material);
    this.count = count;
    this.instanceMatrix = { needsUpdate: false };
    this.boundingSphere = null;
    this.isInstancedMesh = true;
    this.matrices = [];
  }
  setMatrixAt(index, matrix) {
    this.matrices[index] = matrix;
    this.instanceMatrix.needsUpdate = true;
  }
  dispose() { this.disposed = true; }
}
class PointLight extends Object3D {
  constructor(color = 0xffffff, intensity = 1, distance = 0, decay = 2) {
    super();
    this.color = new Color(color);
    this.intensity = intensity;
    this.distance = distance;
    this.decay = decay;
  }
  dispose() { this.disposed = true; }
}
class Sphere {
  constructor(center = new Vector3(), radius = 0) {
    this.center = center;
    this.radius = radius;
  }
}
class VolumetricRenderer extends WebGLRenderer {
  constructor(options = {}) {
    super(options);
    this._target = null;
    this.autoClear = true;
    this.toneMappingExposure = 1;
    this.capabilities = { isWebGL2: true };
    this.extensions = { has: () => true };
    this.renderCalls = 0;
    this.cubeBakes = 0;
    this.events = [];
    this.clearCalls = 0;
    this._clearColor = new Color(0x04070d);
    this._clearAlpha = 1;
  }
  getRenderTarget() { return this._target; }
  setRenderTarget(target) { this._target = target; return this; }
  getPixelRatio() { return this.pixelRatio; }
  clear() { this.clearCalls += 1; }
  getClearColor(target) {
    if (target) {
      target.value = this._clearColor.value;
      target.r = this._clearColor.r;
      target.g = this._clearColor.g;
      target.b = this._clearColor.b;
    }
    return target ?? this._clearColor;
  }
  getClearAlpha() { return this._clearAlpha; }
  setClearColor(color, alpha = 1) {
    this._clearColor = color && typeof color === 'object' ? color : new Color(color);
    this._clearAlpha = alpha;
  }
  render(scene, camera) {
    this.renderCalls += 1;
    this.lastScene = scene;
    this.lastCamera = camera;
    this.events.push({ scene, camera, target: this._target });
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
  Vector2: Vec2,
  Vector3,
  Vector4: Vec4,
  Color,
  Matrix4,
  Matrix3,
  OrthographicCamera: OrthoCam,
  WebGLRenderTarget: RenderTarget,
  DepthTexture,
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
  InstancedMesh,
  InstancedBufferGeometry,
  InstancedBufferAttribute,
  PointLight,
  Sphere,
  WebGLRenderer: VolumetricRenderer,
  GLSL3: '300 es',
  AlwaysDepth: 1,
  FrontSide: 0,
  BackSide: 1,
  AdditiveBlending: 2,
  DoubleSide: 2,
  NoBlending: 0,
  CustomBlending: 5,
  OneFactor: 1,
  OneMinusSrcAlphaFactor: 205,
  ZeroFactor: 0,
  HalfFloatType: 1,
  UnsignedByteType: 2,
  UnsignedIntType: 5,
  RGBAFormat: 1024,
  LinearFilter: 1006,
  ClampToEdgeWrapping: 1001,
  PCFSoftShadowMap: 2,
  ACESFilmicToneMapping: 4,
  DynamicDrawUsage: 35048,
};

function makeCanvas(width = 640, height = 360) {
  const listeners = new Map();
  return {
    clientWidth: width,
    clientHeight: height,
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    fire(type, event = {}) { listeners.get(type)?.(event); },
  };
}

function isDescendantOf(object, root) {
  let node = object;
  while (node) {
    if (node === root) return true;
    node = node.parent;
  }
  return false;
}

const aliveGroundParticles = (fx) => {
  const a = fx.mesh.geometry.attributes.aBuoySize.array;
  let n = 0;
  for (let i = 3; i < a.length; i += 4) if (a[i] > 0) n += 1;
  return n;
};

test('volumetric plumes, HDR post-fx and ground FX wire into the render pipeline', () => {
  const canvas = makeCanvas(640, 360);
  const engine = createRenderEngine({
    THREE,
    canvas,
    quality: 'medium',
    ephemeris: createEphemeris(),
    sites: SITES,
    atmosphereMode: 'hillaire',
    cinematicFxMode: 'volumetric',
  });
  let disposed = false;
  try {
    assert.equal(engine.cinematicFxMode, 'volumetric');
    assert.ok(engine.postFx, 'postFx is exposed');
    assert.ok(engine.groundFx, 'groundFx is exposed');
    assert.ok(engine.volumetricFx, 'volumetricFx is exposed');
    assert.equal(engine.volumetricFx.groundFx, engine.groundFx);
    assert.equal(engine.earthSky.hillaireActive, true);

    const sc = scenario('pad-ready');
    engine.setLocalSolarHour(12);
    engine.sync(sc.sim, sc.session, { dtS: 1 / 60 });
    assert.equal(engine.earthSky.ocean.visible, false, 'Hillaire mode hides the legacy ocean patch');
    assert.equal(engine.earthSky.pad.visible, true, 'Local coastal pad patch stays visible');

    const bodyId = sc.body.id;
    const record = engine.volumetricFx.clusters.get(bodyId);
    assert.ok(record, 'cluster created lazily for the live pad body');
    assert.equal(record.presetKey, 'merlin1d');
    assert.equal(record.layoutKey, 'f9s1');
    assert.equal(record.cluster.group.rotation.y, Math.PI / 2);
    assert.deepEqual([record.cluster.group.scale.x, record.cluster.group.scale.y, record.cluster.group.scale.z], [1, 1, 1]);

    const { postFx, groundFx, volumetricFx, renderer, scene } = engine;
    const fxScene = engine.fxScene;
    assert.ok(fxScene && fxScene !== scene);

    // Exact two-pass order: beginScene -> main scene -> beginFx -> fxScene -> endAndPresent.
    const timeline = [];
    const original = {
      beginScene: postFx.beginScene.bind(postFx),
      beginFx: postFx.beginFx.bind(postFx),
      endAndPresent: postFx.endAndPresent.bind(postFx),
      render: renderer.render.bind(renderer),
    };
    let mainTarget = null;
    let fxTarget = null;
    let presentOptions = null;
    postFx.beginScene = (r) => {
      timeline.push({ type: 'beginScene' });
      mainTarget = original.beginScene(r);
      return mainTarget;
    };
    postFx.beginFx = (r) => {
      timeline.push({ type: 'beginFx' });
      fxTarget = original.beginFx(r);
      return fxTarget;
    };
    postFx.endAndPresent = (r, options) => {
      timeline.push({ type: 'endAndPresent' });
      presentOptions = options;
      return original.endAndPresent(r, options);
    };
    renderer.render = (targetScene, camera) => {
      timeline.push({
        type: 'render',
        scene: targetScene,
        target: renderer.getRenderTarget(),
        autoClear: renderer.autoClear,
      });
      return original.render(targetScene, camera);
    };
    renderer.events.length = 0;

    engine.sync(sc.sim, sc.session, { dtS: 1 / 60 });

    assert.deepEqual(timeline.slice(0, 5).map((e) => e.type), [
      'beginScene', 'render', 'beginFx', 'render', 'endAndPresent',
    ]);
    assert.equal(timeline[1].scene, scene, 'first pass renders the main scene');
    assert.equal(timeline[1].target, mainTarget);
    assert.equal(timeline[3].scene, fxScene, 'second pass renders the dedicated fxScene');
    assert.equal(timeline[3].target, fxTarget);
    assert.equal(timeline[3].autoClear, false, 'fxScene pass cannot auto-clear alpha back to 1.0');
    assert.ok(fxTarget && fxTarget !== mainTarget);
    assert.equal(fxTarget.depthTexture ?? null, null, 'fx target never owns the sampled depth texture');
    assert.ok(presentOptions);
    assert.equal(presentOptions.exposure, renderer.toneMappingExposure);
    assert.equal(presentOptions.bloomStrength, 0.35);
    assert.equal(presentOptions.heatHazeStrength, 0, 'engines-off pad keeps heat haze at 0');
    assert.equal(renderer.autoClear, true, 'autoClear restored after the frame');
    assert.equal(renderer.getRenderTarget(), null, 'endAndPresent presents to the default framebuffer');
    assert.equal(timeline.at(-1).target, null);

    // Zero depth-feedback and main-scene hardware depth testing.
    assert.equal(postFx.getDepthTexture(), mainTarget.depthTexture);
    const depthTex = postFx.getDepthTexture();
    assert.ok(depthTex);
    assert.equal(record.cluster.uniforms.uDepth.value, depthTex);
    assert.equal(record.cluster.uniforms.uHasDepth.value, 1);
    assert.equal(record.cluster.uniforms.uResolution.value.x, postFx.getFxSize().width);
    assert.equal(record.cluster.uniforms.uResolution.value.y, postFx.getFxSize().height);
    assert.equal(groundFx.uniforms.uDepthTex.value, depthTex);
    assert.equal(groundFx.uniforms.uHasDepthTex.value, 1);
    assert.deepEqual(groundFx.uniforms.uDepthRes.value, [
      postFx.getFxSize().width, postFx.getFxSize().height,
    ]);
    assert.ok(isDescendantOf(record.plumeOuter, fxScene), 'plume cluster rigid group lives in fxScene');
    assert.ok(isDescendantOf(record.cluster.mesh, fxScene), 'plume mesh lives in fxScene');
    assert.ok(!isDescendantOf(record.plumeOuter, scene));
    assert.equal(groundFx.mesh.parent, fxScene, 'groundFx.mesh lives in fxScene');
    assert.ok(!isDescendantOf(groundFx.mesh, scene));
    assert.ok(isDescendantOf(groundFx.light, scene), 'fire PointLight stays in the main scene');
    assert.ok(!isDescendantOf(groundFx.light, fxScene));
    assert.ok(isDescendantOf(record.rcsMesh, scene), 'RCS puffs stay in the main scene for hull depth test');
    assert.ok(!isDescendantOf(record.rcsMesh, fxScene));

    // Resize sizes postFx by drawing-buffer pixels (CSS width * DPR) and rebinds depth/fxSize.
    const oldDepth = postFx.getDepthTexture();
    renderer.setPixelRatio(2);
    engine.resize(800, 600);
    const resizedDepth = postFx.getDepthTexture();
    assert.ok(resizedDepth && resizedDepth !== oldDepth, 'resize allocates a new depth texture');
    assert.equal(postFx.getSceneTarget().width, 1600, 'postFx main target uses DPR-scaled pixels');
    assert.equal(postFx.getSceneTarget().height, 1200);
    assert.deepEqual(postFx.getFxSize(), { width: 640, height: 480 });
    assert.equal(record.cluster.uniforms.uDepth.value, resizedDepth);
    assert.equal(record.cluster.uniforms.uHasDepth.value, 1);
    assert.equal(record.cluster.uniforms.uResolution.value.x, 640);
    assert.equal(record.cluster.uniforms.uResolution.value.y, 480);
    assert.equal(groundFx.uniforms.uDepthTex.value, resizedDepth);
    assert.equal(groundFx.uniforms.uHasDepthTex.value, 1);
    assert.deepEqual(groundFx.uniforms.uDepthRes.value, [640, 480]);

    // Tier switch to high rebuilds the cluster mesh and rebinds again.
    engine.setQuality('high');
    const highDepth = postFx.getDepthTexture();
    assert.ok(highDepth && highDepth !== resizedDepth);
    assert.deepEqual(postFx.getFxSize(), { width: 400, height: 300 });
    assert.equal(record.cluster.uniforms.uDepth.value, highDepth);
    assert.equal(record.cluster.uniforms.uHasDepth.value, 1);
    assert.equal(record.cluster.uniforms.uResolution.value.x, 400);
    assert.equal(record.cluster.uniforms.uResolution.value.y, 300);
    assert.equal(record.cluster.mesh.material.depthTest, false, 'depth-sampled raymarch skips hardware depth test');
    assert.equal(groundFx.uniforms.uDepthTex.value, highDepth);
    assert.equal(groundFx.uniforms.uHasDepthTex.value, 1);
    assert.deepEqual(groundFx.uniforms.uDepthRes.value, [400, 300]);
    assert.ok(isDescendantOf(record.cluster.mesh, fxScene));
    assert.equal(groundFx.mesh.parent, fxScene);

    // Switching to low bypasses postFx, moves FX meshes to the main scene and enables sRGB output.
    engine.setQuality('low');
    assert.equal(postFx.isBypassed(), true);
    assert.equal(postFx.getDepthTexture(), null);
    assert.equal(record.cluster.uniforms.uOutputSrgb.value, 1);
    assert.equal(record.cluster.uniforms.uHasDepth.value, 0);
    assert.equal(groundFx.uniforms.uOutputSrgb.value, 1);
    assert.equal(groundFx.uniforms.uHasDepthTex.value, 0);
    assert.equal(groundFx.mesh.parent, scene, 'low tier groundFx draws directly in main scene');
    assert.ok(isDescendantOf(record.cluster.mesh, scene), 'low tier plume draws directly in main scene');
    assert.ok(!isDescendantOf(record.cluster.mesh, fxScene));
    assert.ok(isDescendantOf(groundFx.light, scene));
    assert.ok(isDescendantOf(record.rcsMesh, scene));

    timeline.length = 0;
    renderer.events.length = 0;
    engine.sync(sc.sim, sc.session, { dtS: 1 / 60 });
    assert.equal(timeline.filter((e) => e.type === 'beginScene').length, 0, 'low tier never starts post-fx');
    assert.equal(timeline.filter((e) => e.type === 'endAndPresent').length, 0);
    assert.equal(timeline.filter((e) => e.type !== 'render').length, 0, 'low tier bypasses every postFx hook');
    const lowMainRenders = timeline.filter((e) => e.type === 'render' && e.scene === scene);
    const lowFxRenders = timeline.filter((e) => e.type === 'render' && e.scene === fxScene);
    assert.equal(lowMainRenders.length, 1, 'low tier renders the main scene directly');
    assert.equal(lowFxRenders.length, 0, 'low tier never renders the fxScene pass');
    assert.equal(lowMainRenders[0].target, null);
    // The detail-level change rebuilt the vehicle rig, so the controller replaced the old cluster.
    assert.equal(record.disposed, true, 'old cluster disposed when its rig is rebuilt');
    let activeRecord = volumetricFx.clusters.get(bodyId);
    assert.ok(activeRecord && activeRecord !== record);
    assert.equal(activeRecord.cluster.uniforms.uOutputSrgb.value, 1);
    assert.equal(activeRecord.cluster.uniforms.uHasDepth.value, 0);
    assert.equal(activeRecord.cluster.uniforms.uExposure.value, renderer.toneMappingExposure);
    assert.equal(groundFx.uniforms.uExposure.value, renderer.toneMappingExposure);
    assert.ok(isDescendantOf(activeRecord.cluster.mesh, scene));

    // Real ignition + 10 ticks: cluster starts firing and TEA-TEB ignition is tracked.
    engine.setQuality('medium');
    assert.equal(postFx.isBypassed(), false);
    engine.sync(sc.sim, sc.session, { dtS: 1 / 60 });
    activeRecord = volumetricFx.clusters.get(bodyId);
    assert.ok(activeRecord, 'fresh medium cluster after detail rebuild');
    sc.session.send({
      type: 'engine.ignite',
      source: 'script',
      bodyId,
      engineId: 'skirt-eng-centre-01',
      throttle: 1,
    });
    for (let i = 0; i < 10; i += 1) {
      stepSimulation(sc.sim);
      engine.sync(sc.sim, sc.session, { dtS: 1 / 60 });
    }
    const stateAt10 = volumetricFx.getClusterState(bodyId);
    assert.equal(sc.sim.state.tick, 10);
    assert.equal(stateAt10.ignitionTick, 1, 'ignition tick is deterministic');
    assert.equal(stateAt10.wasFiring, true);
    assert.ok(stateAt10.activeEngines >= 1);
    assert.equal(stateAt10.surfaceKind, 'pad');
    assert.ok(stateAt10.heightAboveSurfaceM < 1);
    assert.ok(activeRecord.cluster.uniforms.uTeaTeb.value > 0, 'TEA-TEB flash is active during startup');
    assert.ok(Number.isFinite(activeRecord.cluster.uniforms.uRe.value));
    assert.ok(presentOptions.heatHazeStrength > 0, 'active firing thrust gates heat haze on');
    assert.ok(presentOptions.heatHazeStrength <= 0.35);
    assert.ok(presentOptions.heatHazeCenter[1] >= 0 && presentOptions.heatHazeCenter[1] <= 1);

    // Rewind: advance to tick 30 (flash expires), then jump backwards to tick 0.
    for (let i = 0; i < 20; i += 1) {
      stepSimulation(sc.sim);
      engine.sync(sc.sim, sc.session, { dtS: 1 / 60 });
    }
    assert.equal(sc.sim.state.tick, 30);
    assert.equal(activeRecord.cluster.uniforms.uTeaTeb.value, 0, 'TEA-TEB flash expired after 0.3 s');
    assert.ok(aliveGroundParticles(groundFx) > 0, 'ground exhaust pool is populated before rewind');
    const before = volumetricFx.getClusterState(bodyId);
    assert.equal(before.ignitionTick, 1);

    sc.sim.state.tick = 0;
    engine.sync(sc.sim, sc.session, { dtS: 1e-9 });
    const after = volumetricFx.getClusterState(bodyId);
    assert.equal(after.ignitionTick, 0, 'rewind resets and restarts deterministic TEA-TEB tracking');
    assert.ok(activeRecord.cluster.uniforms.uTeaTeb.value > 0, 'fresh ignition flash at rewound tick 0');
    assert.equal(aliveGroundParticles(groundFx), 0, 'rewind resets the groundFx particle pool');

    // Dispose tears down post-fx, groundFx and all active clusters.
    const postFxRef = engine.postFx;
    const groundFxRef = engine.groundFx;
    const clusterRef = activeRecord.cluster;
    let postDisposed = 0;
    let groundDisposed = 0;
    let clusterDisposed = 0;
    const originalPostDispose = postFxRef.dispose.bind(postFxRef);
    const originalGroundDispose = groundFxRef.dispose.bind(groundFxRef);
    const originalClusterDispose = clusterRef.dispose.bind(clusterRef);
    postFxRef.dispose = () => { postDisposed += 1; return originalPostDispose(); };
    groundFxRef.dispose = () => { groundDisposed += 1; return originalGroundDispose(); };
    clusterRef.dispose = () => { clusterDisposed += 1; return originalClusterDispose(); };

    engine.dispose();
    disposed = true;
    assert.equal(postDisposed, 1, 'postFx disposed once');
    assert.equal(groundDisposed, 1, 'groundFx disposed once');
    assert.equal(clusterDisposed, 1, 'active plumeCluster disposed once');
    assert.equal(volumetricFx.clusters.size, 0);
    assert.equal(activeRecord.plumeOuter.parent, null);
    assert.equal(activeRecord.rcsOuter.parent, null);
    assert.equal(groundFxRef.mesh.parent, null);
    assert.equal(groundFxRef.light.parent, null);
    assert.equal(clusterRef.mesh, null);
    assert.equal(postFxRef.getSceneTarget(), null);
  } finally {
    if (!disposed) engine.dispose();
  }
});
