// S16 Frontier: 3D Three.js render core — floating origin, procedural meshes, plumes, Earth/sky,
// quality presets and engineering overlays.
//
// The whole render layer takes THREE by injection, so these tests run on a tiny zero-dependency
// stub (no WebGL, no DOM, no npm packages).
import { test, assert } from '../harness.mjs';
import { AIR, EARTH, TICKS } from '../../src/config/constants.js';
import { earthRotationAngle, siteToEci } from '../../src/frames/frames.js';
import * as quat from '../../src/math/quat.js';
import { stepSimulation } from '../../src/sim/core.js';
import { createScenario } from '../../src/sim/scenarios.js';
import { rootPositionEci, removeBody } from '../../src/sim/state.js';
import { cheatTeleportToSite } from '../../src/sim/cheat.js';
import { createEphemeris } from '../../src/world/ephemeris.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';
import { buildOne, loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { createFloatingOrigin } from '../../src/render/floating-origin.js';
import { QUALITY_PRESETS, resolveQuality } from '../../src/render/quality.js';
import { buildVehicleMesh, createVehicleMeshManager, updateArticulation } from '../../src/render/vehicle-mesh.js';
import { createPlumeManager } from '../../src/render/plume.js';
import { createRenderEngine } from '../../src/render/scene.js';

const DATA = loadVehicleData();
const SITES = loadSitesFile();

const scenario = (id, extra = {}) => createScenario(id, { data: DATA, sites: SITES, ...extra });

// ---------------------------------------------------------------------------------------------------
// Minimal Three.js stand-in. Enough of the API surface for the render modules, with no rendering.

class Vector2 {
  constructor(x = 0, y = 0) { this.x = x; this.y = y; }
  set(x, y) { this.x = x; this.y = y; return this; }
}

class Vector3 {
  constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
  set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; }
  copy(v) { this.x = v.x; this.y = v.y; this.z = v.z; return this; }
  clone() { return new Vector3(this.x, this.y, this.z); }
  normalize() { const l = Math.hypot(this.x, this.y, this.z) || 1; return this.set(this.x / l, this.y / l, this.z / l); }
  length() { return Math.hypot(this.x, this.y, this.z); }
}

class Quaternion {
  constructor(x = 0, y = 0, z = 0, w = 1) { this.x = x; this.y = y; this.z = z; this.w = w; }
  set(x, y, z, w) { this.x = x; this.y = y; this.z = z; this.w = w; return this; }
  copy(q) { return this.set(q.x, q.y, q.z, q.w); }
  clone() { return new Quaternion(this.x, this.y, this.z, this.w); }
  setFromUnitVectors(from, to) { this.from = from.clone(); this.to = to.clone(); return this; }
}

class Object3D {
  constructor() {
    this.children = [];
    this.position = new Vector3();
    this.rotation = { x: 0, y: 0, z: 0 };
    this.quaternion = new Quaternion();
    this.scale = new Vector3(1, 1, 1);
    this.visible = true;
    this.userData = {};
    this.name = '';
    this.parent = null;
  }
  add(...objects) {
    for (const object of objects) {
      if (!object) continue;
      object.parent = this;
      this.children.push(object);
    }
    return this;
  }
  remove(object) {
    const index = this.children.indexOf(object);
    if (index >= 0) {
      this.children.splice(index, 1);
      object.parent = null;
    }
    return this;
  }
  traverse(fn) {
    fn(this);
    for (const child of this.children) child.traverse?.(fn);
  }
}

class Group extends Object3D {}
class Scene extends Object3D { constructor() { super(); this.background = null; } }
class Mesh extends Object3D {
  constructor(geometry = null, material = null) { super(); this.geometry = geometry; this.material = material; this.isMesh = true; }
}
class Points extends Object3D {
  constructor(geometry = null, material = null) { super(); this.geometry = geometry; this.material = material; this.isPoints = true; }
}
class ArrowHelper extends Object3D {
  constructor(direction, origin, length, color) {
    super();
    this.direction = direction;
    this.origin = origin;
    this.length = length;
    this.color = color;
  }
  setDirection(direction) { this.direction = direction.clone(); return this; }
}

class Material {
  constructor(options = {}) { Object.assign(this, options); this.disposed = false; }
  dispose() { this.disposed = true; }
}
class MeshStandardMaterial extends Material {}
class MeshBasicMaterial extends Material {}
class PointsMaterial extends Material {}
class ShaderMaterial extends Material {
  constructor(options = {}) { super(options); this.uniforms = options.uniforms ?? {}; }
}

class BufferGeometry {
  constructor() { this.attributes = {}; this.disposed = false; this.rotateXCalls = []; this.translateCalls = []; }
  setAttribute(name, attribute) { this.attributes[name] = attribute; return this; }
  rotateX(angle) { this.rotateXCalls.push(angle); return this; }
  translate(x, y, z) { this.translateCalls.push([x, y, z]); return this; }
  dispose() { this.disposed = true; }
}
class Float32BufferAttribute {
  constructor(array, itemSize) { this.array = array; this.itemSize = itemSize; this.count = array.length / itemSize; }
}
class CylinderGeometry extends BufferGeometry {
  constructor(radiusTop, radiusBottom, height, radialSegments = 8, heightSegments = 1, openEnded = false, thetaStart = 0, thetaLength = Math.PI * 2) {
    super();
    this.parameters = { radiusTop, radiusBottom, height, radialSegments, heightSegments, openEnded, thetaStart, thetaLength };
  }
}
class SphereGeometry extends BufferGeometry {
  constructor(radius, widthSegments = 8, heightSegments = 6) { super(); this.parameters = { radius, widthSegments, heightSegments }; }
}
class LatheGeometry extends BufferGeometry {
  constructor(points, segments = 8, phiStart = 0, phiLength = Math.PI * 2) {
    super();
    this.points = points;
    this.parameters = { segments, phiStart, phiLength };
  }
}
class BoxGeometry extends BufferGeometry {
  constructor(width, height, depth) { super(); this.parameters = { width, height, depth }; }
}
class PlaneGeometry extends BufferGeometry {
  constructor(width, height) { super(); this.parameters = { width, height }; }
}
class CircleGeometry extends BufferGeometry {
  constructor(radius, segments = 8) { super(); this.parameters = { radius, segments }; }
}

class Color {
  constructor(value = 0) { this.value = value; }
  setRGB(r, g, b) { this.r = r; this.g = g; this.b = b; return this; }
  copy(color) { this.value = color.value; return this; }
}

class PerspectiveCamera extends Object3D {
  constructor(fov, aspect, near, far) {
    super();
    this.fov = fov;
    this.aspect = aspect;
    this.near = near;
    this.far = far;
  }
  updateProjectionMatrix() {}
  lookAt(x, y, z) { this.lookTarget = typeof x === 'object' ? x : new Vector3(x, y, z); }
}

class WebGLRenderer {
  constructor(options = {}) {
    this.options = options;
    this.domElement = options.canvas ?? new Object3D();
    this.shadowMap = { enabled: false, type: null };
    this.pixelRatio = 1;
    this.size = { width: 0, height: 0 };
    this.renderCount = 0;
  }
  setPixelRatio(value) { this.pixelRatio = value; }
  setSize(width, height) { this.size = { width, height }; }
  render() { this.renderCount += 1; }
  dispose() {}
}

class DirectionalLight extends Object3D {
  constructor(color, intensity) {
    super();
    this.color = color;
    this.intensity = intensity;
    this.castShadow = false;
    this.shadow = { mapSize: { set() {} }, camera: {} };
  }
}
class HemisphereLight extends Object3D {}
class AmbientLight extends Object3D {}

const THREE = {
  Vector2,
  Vector3,
  Quaternion,
  Color,
  Object3D,
  Group,
  Scene,
  Mesh,
  Points,
  ArrowHelper,
  MeshStandardMaterial,
  MeshBasicMaterial,
  PointsMaterial,
  ShaderMaterial,
  BufferGeometry,
  Float32BufferAttribute,
  CylinderGeometry,
  SphereGeometry,
  LatheGeometry,
  BoxGeometry,
  PlaneGeometry,
  CircleGeometry,
  PerspectiveCamera,
  WebGLRenderer,
  DirectionalLight,
  HemisphereLight,
  AmbientLight,
  AdditiveBlending: 2,
  DoubleSide: 2,
  BackSide: 1,
  PCFSoftShadowMap: 2,
  ACESFilmicToneMapping: 4,
};

const makeManager = (segments = 10) => createVehicleMeshManager({ THREE, scene: new Scene(), segments });

// ---------------------------------------------------------------------------------------------------
// 1. Floating origin: precision, right-handedness and the [w,x,y,z] -> (x,y,z,w) quaternion trap.

test('S16 floating origin keeps orbital precision and a right-handed, Y-up frame', () => {
  const rEci = [6.6e6, 1.2e6, 2.5e6];
  const origin = createFloatingOrigin(rEci);
  const out = new Float64Array(3);

  origin.eciToRenderPos(out, rEci);
  assert.ok(Math.abs(out[0]) < 1e-12 && Math.abs(out[1]) < 1e-12 && Math.abs(out[2]) < 1e-12,
    `the origin itself must map to [0,0,0], got [${out.join(', ')}]`);

  origin.eciToRenderPos(out, [rEci[0] + 6, rEci[1] + 8, rEci[2]]);
  assert.equal(out[0], 6);
  assert.equal(out[1], 0);
  assert.equal(out[2], -8);
  assert.ok(Math.abs(Math.hypot(out[0], out[1], out[2]) - 10) < 1e-12, 'a 10 m neighbour must keep its 10 m length');

  // Identity body attitude (+Z nose) must map +Z to Three.js +Y.
  const qThree = new Float64Array(4);
  origin.eciQuatToRenderQuat(qThree, [1, 0, 0, 0]);
  const q = [qThree[3], qThree[0], qThree[1], qThree[2]];
  const nose = quat.rotate(new Float64Array(3), q, Float64Array.of(0, 0, 1));
  assert.ok(Math.abs(nose[0]) < 1e-12 && Math.abs(nose[1] - 1) < 1e-12 && Math.abs(nose[2]) < 1e-12,
    `+Z ECI must become +Y render, got [${Array.from(nose).join(', ')}]`);

  // The rendered attitude stays orthogonal and unit length.
  const ex = quat.rotate(new Float64Array(3), q, Float64Array.of(1, 0, 0));
  const ey = quat.rotate(new Float64Array(3), q, Float64Array.of(0, 1, 0));
  assert.ok(Math.abs(Math.hypot(ex[0], ex[1], ex[2]) - 1) < 1e-12);
  assert.ok(Math.abs(Math.hypot(ey[0], ey[1], ey[2]) - 1) < 1e-12);
  assert.ok(Math.abs(ex[0] * ey[0] + ex[1] * ey[1] + ex[2] * ey[2]) < 1e-12);

  // WGS84 geodetic Up at the North Pole is render +Y.
  const up = new Float64Array(3);
  origin.localUpRender(up, [0, 0, EARTH.b], 0);
  assert.ok(Math.abs(up[0]) < 1e-12 && Math.abs(up[1] - 1) < 1e-12 && Math.abs(up[2]) < 1e-12,
    `pole Up must be +Y, got [${Array.from(up).join(', ')}]`);
});

// ---------------------------------------------------------------------------------------------------
// 2. Data-driven part-tree meshes (no vehicle-id branching).

test('S16 procedural meshes cover every part family for F9B5 and FH', () => {
  const f9 = buildOne(DATA, 'f9b5');
  const rig = buildVehicleMesh(f9.assembly, { THREE, segments: 12 });

  assert.equal(rig.engines.size, 10, 'F9B5 has nine first-stage engines and one vacuum engine');
  assert.equal(rig.legs.length, 4, 'F9B5 has four landing legs');
  assert.equal(rig.gridFins.size, 4, 'F9B5 has four grid fins');
  assert.equal(rig.nodeKey, [...f9.assembly.nodes.keys()].sort().join('|'));

  const renderTypes = new Set(rig.group.children.map((child) => child.userData.renderType));
  for (const type of ['tank', 'skirt', 'interstage', 'fairing-half', 'engine', 'gridfin', 'legs', 'payload']) {
    assert.ok(renderTypes.has(type), `expected a ${type} sub-mesh, got ${[...renderTypes].join(', ')}`);
  }
  const ofType = (type) => rig.group.children.filter((child) => child.userData.renderType === type).length;
  assert.equal(ofType('tank'), 4);
  assert.equal(ofType('fairing-half'), 2);
  assert.equal(ofType('legs'), 1);

  const fh = buildOne(DATA, 'fh');
  const fhRig = buildVehicleMesh(fh.assembly, { THREE, segments: 8 });
  assert.equal(fhRig.engines.size, 28, 'FH has three nine-engine cores plus one vacuum engine');
  assert.equal(fhRig.gridFins.size, 12, 'FH has four grid fins on each of three boosters');

  rig.dispose();
  assert.equal(rig.group.disposed, true);
});

// ---------------------------------------------------------------------------------------------------
// 3. Multi-body staging spawns/rebuilds/disposes meshes correctly.

test('S16 the mesh manager tracks separations without rebuilding on fuel burn', () => {
  const sc = scenario('mid-ascent');
  const manager = makeManager();
  const origin = createFloatingOrigin(sc.body.r);

  manager.sync(sc.sim, sc.session, origin);
  assert.equal(manager.tracked.size, 1);
  const parentId = sc.body.id;
  const firstRig = manager.getRig(parentId);
  assert.ok(firstRig, 'the parent body must have a mesh');
  const buildsAfterFirst = manager.buildCount;

  // Fuel burn changes the assembly revision but not its node set: no geometry rebuild.
  for (let i = 0; i < TICKS(0.1); i += 1) stepSimulation(sc.sim);
  manager.sync(sc.sim, sc.session, origin);
  assert.equal(manager.getRig(parentId), firstRig, 'fuel burn must not rebuild the mesh');
  assert.equal(manager.buildCount, buildsAfterFirst, 'no extra build on fuel burn');

  // Stage 1 separation + fairing split -> four independent bodies.
  const plumes = createPlumeManager({ THREE, segments: 8 });
  plumes.sync(sc.sim, sc.session, manager);
  const parentEngineId = [...firstRig.engines.keys()][0];
  const oldPlume = plumes.plumes.get(`${parentId}/${parentEngineId}`);
  assert.ok(oldPlume, 'the parent must have a plume attachment');
  assert.equal(oldPlume.group.parent, firstRig.engines.get(parentEngineId).pivot);

  sc.session.separateStage('s1');
  sc.session.splitFairing();
  assert.equal(sc.sim.state.bodies.size, 4, 'F9B5 must end up with four bodies');

  manager.sync(sc.sim, sc.session, origin);
  assert.equal(manager.tracked.size, 4, 'every body needs its own mesh group');
  assert.notEqual(manager.getRig(parentId), firstRig, 'the parent mesh must be rebuilt after detachment');
  assert.ok(manager.buildCount > buildsAfterFirst);

  // The rebuilt rig disposes the old pivots, so the plumes must be re-parented to the new ones.
  plumes.sync(sc.sim, sc.session, manager);
  const rebuiltRig = manager.getRig(parentId);
  const newPlume = plumes.plumes.get(`${parentId}/${parentEngineId}`);
  assert.ok(newPlume, 'the rebuilt parent must keep its plume');
  assert.equal(newPlume.group.parent, rebuiltRig.engines.get(parentEngineId).pivot, 'plumes must reattach after a staging rebuild');
  assert.notEqual(newPlume.group, oldPlume.group);

  const victimId = [...sc.sim.state.bodies.keys()].find((id) => id !== parentId);
  const victimRig = manager.getRig(victimId);
  assert.ok(victimRig);
  removeBody(sc.sim.state, victimId);
  manager.sync(sc.sim, sc.session, origin);
  assert.equal(manager.tracked.size, 3);
  assert.equal(manager.getRig(victimId), null);
  assert.equal(victimRig.disposed, true, 'a removed body must dispose its mesh');
  assert.ok(manager.disposeCount >= 1);
});

// ---------------------------------------------------------------------------------------------------
// 4. Live hardware articulation and pressure-aware plumes.

test('S16 hardware articulation moves legs/fins/gimbals and plumes scale with flow and pressure', () => {
  const sc = scenario('mid-ascent');
  const manager = makeManager();
  const origin = createFloatingOrigin(sc.body.r);
  manager.sync(sc.sim, sc.session, origin);
  const rig = manager.getRig(sc.body.id);
  assert.ok(rig);

  const legsBefore = rig.legs.map((leg) => leg.pivot.rotation.y);
  updateArticulation(rig, { legDeployFraction: 1 });
  const legsAfter = rig.legs.map((leg) => leg.pivot.rotation.y);
  legsAfter.forEach((angle, index) => {
    assert.ok(Math.abs(angle) > Math.abs(legsBefore[index]), `leg ${index} must rotate outward when deployed`);
  });

  const finIds = [...rig.gridFins.keys()];
  assert.equal(finIds.length, 4);
  const deflections = Object.fromEntries(finIds.map((id) => [`${id}/surface`, 0.2]));
  updateArticulation(rig, { finDeflections: deflections });
  for (const fin of rig.gridFins.values()) {
    assert.ok(fin.mesh.position.x > 0, 'the fin must project radially outboard from the hull');
    assert.ok(Math.abs(fin.pivot.rotation.x - 0.2) < 1e-12, 'fin deflection must rotate about the radial hinge');
  }

  const engineId = [...rig.engines.keys()][0];
  assert.ok(rig.engines.get(engineId).mesh.position.z < 0, 'the nozzle bell must extend aft of the part origin');
  updateArticulation(rig, { gimbals: { [engineId]: { pitch: 0.03, yaw: -0.02 } } });
  assert.equal(rig.engines.get(engineId).pivot.rotation.x, 0.03, 'pitch is a rotation about +X');
  assert.equal(rig.engines.get(engineId).pivot.rotation.y, -0.02, 'yaw is a rotation about +Y');

  const plumes = createPlumeManager({ THREE, segments: 10 });
  plumes.sync(sc.sim, sc.session, manager);
  const hidden = plumes.updateEngine(sc.body.id, engineId, { flow: 0, pressurePa: AIR.seaLevelPressure, tick: 0 });
  assert.ok(hidden, 'the engine must have a plume attachment');
  assert.equal(hidden.group.visible, false, 'zero flow hides the plume');
  assert.ok(hidden.inner.geometry.rotateXCalls.includes(Math.PI / 2), 'plume cones must be rotated from +Y onto +Z');
  assert.ok(hidden.group.position.z < 0, 'the plume must start at the aft nozzle exit');

  const seaLevel = plumes.updateEngine(sc.body.id, engineId, { flow: 1, pressurePa: AIR.seaLevelPressure, tick: 40 });
  assert.equal(seaLevel.group.visible, true);
  const seaRadius = seaLevel.outer.scale.x;
  const vacuum = plumes.updateEngine(sc.body.id, engineId, { flow: 1, pressurePa: 0, tick: 40 });
  assert.ok(vacuum.outer.scale.x > seaRadius, `the plume must widen in vacuum (${vacuum.outer.scale.x} vs ${seaRadius})`);
});

// ---------------------------------------------------------------------------------------------------
// 5. Quality presets, Earth rotation, ephemeris directions and overlay toggles.

test('S16 quality presets, Earth/sky and debug overlays update from one engine', () => {
  for (const name of ['low', 'medium', 'high', 'ultra']) {
    const preset = resolveQuality(name);
    assert.equal(preset.preset, name);
    assert.ok(preset.earthSegments > 0 && preset.rocketSegments > 0 && preset.starsCount > 0);
    assert.equal(QUALITY_PRESETS[name].pixelRatioCap, preset.pixelRatioCap);
  }
  const merged = resolveQuality({ preset: 'low', shadows: true, starsCount: 900 });
  assert.equal(merged.shadows, true);
  assert.equal(merged.starsCount, 900);
  assert.equal(merged.pixelRatioCap, 1);

  const sc = scenario('pad-ready');
  const engine = createRenderEngine({
    THREE,
    canvas: {},
    quality: 'low',
    ephemeris: createEphemeris(),
    sites: SITES,
  });

  assert.equal(engine.getStats().quality, 'low');
  engine.sync(sc.sim, sc.session);
  assert.equal(engine.getStats().bodiesRendered, 1);
  assert.ok(Number.isFinite(engine.getStats().originAltitudeM));

  const theta = earthRotationAngle(sc.sim.state.tick, sc.sim.state.theta0);
  assert.ok(Math.abs(engine.earthSky.earthGroup.rotation.y - theta) < 1e-12, 'Earth rotation must follow the simulation clock');
  const earthPos = engine.earthSky.earthGroup.position;
  assert.ok(Math.hypot(earthPos.x, earthPos.y, earthPos.z) > 6.3e6,
    `the Earth centre must sit one radius below the floating origin, got ${Math.hypot(earthPos.x, earthPos.y, earthPos.z)}`);

  for (const key of ['sunDirectionRender', 'moonDirectionRender']) {
    const dir = engine.earthSky[key];
    assert.ok(Math.abs(Math.hypot(dir[0], dir[1], dir[2]) - 1) < 1e-12, `${key} must be a unit vector`);
  }

  engine.setQuality('high');
  assert.equal(engine.getStats().quality, 'high');
  assert.equal(engine.renderer.shadowMap.enabled, true);
  assert.ok(engine.renderer.pixelRatio <= QUALITY_PRESETS.high.pixelRatioCap);
  engine.setQuality('low');
  assert.equal(engine.renderer.shadowMap.enabled, false);

  // Live quality propagation: atmosphere, shadows and plumes.
  const qualityRig = engine.vehicles.getRig(sc.body.id);
  const qualityEngineId = [...qualityRig.engines.keys()][0];
  const livePlume = engine.plumes.updateEngine(sc.body.id, qualityEngineId, { flow: 1, pressurePa: 0, tick: 10 });
  assert.equal(livePlume.group.visible, true);
  engine.setQuality({ preset: 'low', atmosphere: false, plumes: false, ocean: false, shadows: false });
  assert.equal(engine.earthSky.atmosphere.visible, false, 'setQuality must hide the atmosphere');
  assert.equal(engine.earthSky.sunLight.castShadow, false, 'setQuality must disable sun shadows');
  assert.equal(engine.earthSky.ocean.receiveShadow, false);
  assert.equal(livePlume.group.visible, false, 'setQuality must hide active plumes immediately');
  const restyled = engine.plumes.updateEngine(sc.body.id, qualityEngineId, { flow: 1, pressurePa: 0, tick: 11 });
  assert.equal(restyled.group.visible, false, 'plumes stay hidden while the plumes knob is off');
  engine.setQuality('low');

  engine.setOverlays({ comMarker: true, bodyAxes: true });
  assert.equal(engine.overlays.flags.comMarker, true);
  assert.equal(engine.overlays.markers.com.visible, true);
  assert.equal(engine.overlays.markers.axes.visible, true);
  assert.equal(engine.overlays.markers.velocity.visible, false);

  engine.setOverlays({ wireframe: true });
  engine.sync(sc.sim, sc.session);
  const rig = engine.vehicles.getRig(sc.body.id);
  assert.ok(rig.materials.every((material) => material.wireframe === true), 'wireframe must reach every vehicle material');

  engine.resize(800, 600);
  assert.equal(engine.camera.aspect, 800 / 600);
  engine.setFocusBody(sc.body.id);
  assert.equal(engine.getStats().focusBodyId, sc.body.id);
  engine.dispose();
});

// ---------------------------------------------------------------------------------------------------
// 6. S15 carryovers: scenario aero binding and cheat root anchor.

test('S16 S15 carryovers: scenario aero hears grid fins and teleport respects a free root anchor', () => {
  const sc = scenario('landing-approach');
  assert.equal(typeof sc.sim.config.aero, 'function', 'scenarios must install the session aero binding');

  const body = sc.body;
  const session = sc.session;
  const fins = [...session.hardware.get(body.id).finActuators.keys()];
  assert.equal(fins.length, 4, 'the landing rig must expose four grid-fin actuators');

  const context = {
    assembly: body.assembly,
    velocityBody: Float64Array.of(0, 120, 0),
    comRoot: body.comRoot,
    density: 1,
    speedOfSound: 340,
    viscosity: 1.8e-5,
    altitude: 100,
  };
  const baseline = session.sim.config.aero(context);
  const deflections = Object.fromEntries(fins.map((key) => [key, 0.25]));
  session.send({ type: 'fin.deflect', source: 'script', bodyId: body.id, deflections });
  for (let i = 0; i < TICKS(1); i += 1) stepSimulation(session.sim);

  const deflected = session.sim.config.aero(context);
  const delta = Math.hypot(
    deflected.momentBody[0] - baseline.momentBody[0],
    deflected.momentBody[1] - baseline.momentBody[1],
    deflected.momentBody[2] - baseline.momentBody[2],
  );
  assert.ok(delta > 1e-6, `grid-fin deflection must change the aero moment, delta ${delta}`);

  const pad = scenario('pad-ready');
  const site = SITES.get('launch-f9-fl').frame;
  const enu = [0, 0, 25];
  cheatTeleportToSite(pad.session, pad.body, site, { enu, velocityEnu: [0, 0, 0], anchor: 'root', hold: false });

  const root = new Float64Array(3);
  rootPositionEci(root, pad.body);
  const theta = earthRotationAngle(pad.sim.state.tick, pad.sim.state.theta0);
  const expected = siteToEci(new Float64Array(3), site, enu, theta);
  for (let i = 0; i < 3; i += 1) {
    assert.ok(Math.abs(root[i] - expected[i]) < 1e-9, `root position axis ${i}: ${root[i]} vs ${expected[i]}`);
  }
});
