// ZADS-5C Batch 3 acceptance: WGS84 curved ocean cap + dry landing zones, planet-view fog/zoom/stars,
// shader-composited clouds, sRGB/daytime stars, real eclipse/hemisphere lighting, shared scenery
// materials, selective vehicle shadows, zero-churn planet buffers (360-sample orbits), plume cone
// orientation/disposal, real force debug overlays and WebGL context-loss lifecycle.
import { test, assert } from '../harness.mjs';
import { EARTH } from '../../src/config/constants.js';
import { earthRotationAngle, eciToEcef, ecefToGeodetic, siteEciPosition, siteToEci } from '../../src/frames/frames.js';
import { stepSimulation } from '../../src/sim/core.js';
import { createScenario } from '../../src/sim/scenarios.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';
import { createEphemeris, sunDirection } from '../../src/world/ephemeris.js';
import { createRenderEngine } from '../../src/render/scene.js';
import { buildVehicleMesh } from '../../src/render/models/vehicle-mesh.js';
import { buildCurvedOceanGeometry } from '../../src/render/earth-sky.js';
import { QUALITY_PRESETS } from '../../src/render/quality.js';
import { PLANET_ZOOM } from '../../src/render/cameras.js';
import { loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { THREE, Scene } from './three-stub.mjs';

const DATA = loadVehicleData();
const SITES = loadSitesFile();
const scenario = (id, extra = {}) => createScenario(id, { data: DATA, sites: SITES, ...extra });

function makeCanvas() {
  const listeners = new Map();
  return {
    clientWidth: 800,
    clientHeight: 600,
    listeners,
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
  };
}

function makeEngine(extra = {}) {
  return createRenderEngine({
    THREE,
    canvas: makeCanvas(),
    quality: 'medium',
    ephemeris: createEphemeris(),
    sites: SITES,
    ...extra,
  });
}

function uniqueSceneryMaterials(engine) {
  const seen = new Set();
  engine.scenery.rootGroup.traverse((node) => {
    if (node?.material) seen.add(node.material);
  });
  return seen;
}

// ---------------------------------------------------------------------------------------------------
// 1. WGS84-curved ocean cap, dry LZ-1 and ocean-centered droneship.

test('ZADS-5C curved WGS84 ocean cap is spherical and keeps LZ-1 dry', () => {
  const R = EARTH.a;
  const custom = buildCurvedOceanGeometry(THREE, { maxRadiusM: 60000, rings: 8, sectors: 16 });
  assert.ok(custom.attributes.position, 'curved ocean builder must emit positions');
  assert.equal(custom.attributes.position.count, 1 + 8 * 16);
  assert.ok(custom.attributes.normal && custom.attributes.uv, 'curved ocean must carry analytical normals and UVs');
  assert.ok(
    custom.index && custom.index.array && custom.index.array.byteLength > 0,
    'curved ocean index must be wrapped in a BufferAttribute with a live backing array',
  );

  const sc = scenario('pad-ready');
  const engine = makeEngine({ quality: 'high' });
  try {
    engine.sync(sc.sim, sc.session);
    assert.equal(engine.earthSky.groundGroup.visible, true, 'local ground cap is visible below ground altitude');
    assert.equal(engine.earthSky.ocean.geometry.parameters, undefined, 'ocean must use the curved cap, not PlaneGeometry');
    assert.ok(
      engine.earthSky.ocean.geometry.index.array.byteLength > 0,
      'engine curved ocean index must expose a non-empty backing array for WebGL2',
    );
    const pos = engine.earthSky.ocean.geometry.attributes.position.array;
    assert.ok(pos.length >= 3 * 1000, 'curved cap must have dense near-pad vertices');

    let near9k = 0;
    let near50k = 0;
    let minDrop = 0;
    for (let i = 0; i < pos.length; i += 3) {
      const x = pos[i];
      const y = pos[i + 1];
      const z = pos[i + 2];
      const r = Math.hypot(x, z);
      const exactDrop = R - Math.sqrt(Math.max(0, R * R - r * r));
      assert.ok(Math.abs(y + exactDrop) < 0.02, `vertex at r=${r} must follow exact curvature drop`);
      if (r > 0) {
        assert.ok(Math.abs(y + (r * r) / (2 * R)) < 0.5, `vertex at r=${r} must match -r^2/(2R) within 0.5 m`);
        minDrop = Math.min(minDrop, y);
      }
      if (r >= 8000 && r <= 11000) near9k += 1;
      if (r >= 45000 && r <= 60000) {
        near50k += 1;
        assert.ok(Math.abs(y + (r * r) / (2 * R)) < 0.5);
      }
    }
    assert.ok(near9k > 0, 'rings must bracket ~9 km around landing zones');
    assert.ok(near50k > 0, 'rings must reach ~50 km');
    assert.ok(minDrop < -180, 'curved cap must drop ~196 m at 50 km');

    const theta = earthRotationAngle(sc.sim.state.tick, sc.sim.state.theta0);
    const oceanPos = engine.earthSky.ocean.position;
    const origin = engine.origin.origin;
    const seaEci = Float64Array.of(origin[0] + oceanPos.x, origin[1] - oceanPos.z, origin[2] + oceanPos.y);
    const seaGeodetic = ecefToGeodetic(new Float64Array(3), eciToEcef(new Float64Array(3), seaEci, theta));
    assert.ok(Math.abs(seaGeodetic[2] + 0.2) < 0.01, `ocean cap must sit at sea level (-0.2 m), got ${seaGeodetic[2]}`);

    // LZ-1 (site alt = 3 m) must sit above the curved ocean surface, not buried underwater.
    const lz1 = SITES.get('lz-fl-1');
    const lzEci = siteEciPosition(new Float64Array(3), lz1.frame, theta);
    const lzRender = new Float64Array(3);
    engine.origin.eciToRenderPos(lzRender, lzEci);
    const up = new Float64Array(3);
    engine.origin.localUpRender(up, seaEci, theta);
    const dx = lzRender[0] - oceanPos.x;
    const dy = lzRender[1] - oceanPos.y;
    const dz = lzRender[2] - oceanPos.z;
    const vertical = dx * up[0] + dy * up[1] + dz * up[2];
    const horizontal = Math.hypot(dx - up[0] * vertical, dy - up[1] * vertical, dz - up[2] * vertical);
    const drop = R - Math.sqrt(Math.max(0, R * R - horizontal * horizontal));
    const aboveSurface = vertical + drop;
    assert.ok(aboveSurface > 2.5, `LZ-1 must sit > +2.5 m above the curved ocean, got ${aboveSurface}`);
    assert.ok(Math.abs(aboveSurface - 3.2) < 0.25, `LZ-1 dry height should be ~3.2 m, got ${aboveSurface}`);
  } finally {
    engine.dispose();
  }

  const oceanSc = scenario('pad-ready', { siteId: 'droneship-atlantic' });
  const oceanEngine = makeEngine({ quality: 'medium' });
  try {
    oceanEngine.sync(oceanSc.sim, oceanSc.session);
    const theta = earthRotationAngle(oceanSc.sim.state.tick, oceanSc.sim.state.theta0);
    const oceanPos = oceanEngine.earthSky.ocean.position;
    const origin = oceanEngine.origin.origin;
    const seaEci = Float64Array.of(origin[0] + oceanPos.x, origin[1] - oceanPos.z, origin[2] + oceanPos.y);
    const seaGeodetic = ecefToGeodetic(new Float64Array(3), eciToEcef(new Float64Array(3), seaEci, theta));
    assert.ok(Math.abs(seaGeodetic[2] + 0.2) < 0.01, `droneship ocean center must sit at sea level, got ${seaGeodetic[2]}`);
    assert.equal(oceanEngine.earthSky.pad.visible, false, 'no land pad marker over open Atlantic');
    assert.equal(oceanEngine.earthSky.groundGroup.visible, true, 'curved ocean remains visible over the droneship');
  } finally {
    oceanEngine.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------
// 2. Planet view fog/zoom/stars/isolation, shader clouds and higher-tessellation Earth.

test('ZADS-5C planet view auto-zooms, clears fog and isolates the globe; clouds live in the Earth shader', () => {
  assert.ok(QUALITY_PRESETS.medium.earthSegments >= 96, 'medium Earth tessellation must be >= 96');
  assert.ok(QUALITY_PRESETS.high.earthSegments >= 128, 'high Earth tessellation must be >= 128');

  const sc = scenario('pad-ready');
  const engine = makeEngine({ quality: 'medium' });
  try {
    engine.cameraRig.setDistance(4200);
    engine.sync(sc.sim, sc.session);
    const sky = engine.earthSky;
    assert.equal(sky.clouds.geometry, undefined, 'clouds handle must carry zero geometry (shader-composited)');
    assert.ok(
      sky.earth.material.fragmentShader?.includes('#include <tonemapping_fragment>'),
      'Earth fragment shader must apply ACES tone mapping before output',
    );
    assert.ok(
      sky.earth.material.fragmentShader?.includes('#include <colorspace_fragment>'),
      'Earth fragment shader must apply sRGB output colorspace encoding',
    );
    assert.equal(sky.clouds.parent, sky.earthGroup, 'clouds compatibility handle stays parented to Earth');
    assert.equal(sky.clouds.children.length, 0, 'no intersecting cloud sphere mesh');
    assert.equal(sky.clouds.visible, true);
    assert.equal(sky.stars.material.depthWrite, false, 'stars must not write depth');
    assert.equal(sky.stars.material.fog, false, 'stars must not be fogged');
    assert.equal(sky.stars.visible, false, 'daytime pad sky hides stars (0 star pixels)');
    assert.equal(sky.stars.material.opacity, 0, 'daytime sky fades star opacity to zero');

    engine.setQuality({ preset: 'medium', clouds: false });
    assert.equal(sky.clouds.visible, false, 'setQuality clouds:false hides cloud handle');
    assert.equal(sky.earth.material.uniforms.uCloudsEnabled.value, 0, 'shader cloud flag follows clouds.visible');
    engine.setQuality('medium');
    assert.equal(sky.clouds.visible, true, 'setQuality restores clouds');
    assert.equal(sky.earth.material.uniforms.uCloudsEnabled.value, 1);

    engine.setViewMode('planet');
    engine.sync(sc.sim, sc.session);
    assert.equal(engine.cameraRig.distance, PLANET_ZOOM.defaultM, 'local -> planet auto-zooms to 2e7 m');
    assert.equal(PLANET_ZOOM.defaultM, 2e7);
    assert.equal(engine.scene.fog, null, 'planet view clears local fog');
    assert.equal(sky.skyDome.visible, false, 'planet view hides the local sky dome');
    assert.equal(sky.groundGroup.visible, false, 'planet view hides the local ocean/ground cap');
    assert.equal(sky.stars.visible, true, 'planet view shows stars');
    assert.equal(sky.stars.material.opacity, 1, 'planet view stars are full opacity');

    engine.setViewMode('local');
    assert.ok(Math.abs(engine.cameraRig.distance - 4200) < 1e-6, 'planet -> local restores the previous local distance');
  } finally {
    engine.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------
// 3. Real sun/eclipse physics and geodetic hemisphere position.

test('ZADS-5C sun light extinguishes at local midnight and inside Earth orbital eclipse', () => {
  const sc = scenario('pad-ready');
  const engine = makeEngine({ quality: 'medium' });
  try {
    engine.setLocalSolarHour(12);
    engine.sync(sc.sim, sc.session);
    assert.ok(Math.abs(engine.earthSky.sunLight.intensity - 3.2) < 0.05, 'noon sun light is full 3.2 intensity');
    assert.ok(Math.abs(Math.hypot(
      engine.earthSky.hemisphere.position.x,
      engine.earthSky.hemisphere.position.y,
      engine.earthSky.hemisphere.position.z,
    ) - 1) < 1e-6, 'hemisphere light is positioned along geodetic local up');

    engine.setLocalSolarHour(0);
    engine.sync(sc.sim, sc.session);
    assert.equal(engine.earthSky.sunLight.intensity, 0, 'midnight sun intensity must be 0, not 3.2');
  } finally {
    engine.dispose();
  }

  // ZADS-5C-HOTFIX: real ephemeris at night must still reach full daylight under local noon override.
  const nightEph = createEphemeris();
  const nightSc = scenario('pad-ready', { ephemeris: nightEph });
  const nightEngine = makeEngine({ quality: 'low', ephemeris: nightEph });
  try {
    nightEngine.sync(nightSc.sim, nightSc.session);
    assert.equal(nightEngine.earthSky.sunLight.intensity, 0, 'real night ephemeris starts with zero sunlight');
    nightEngine.setLocalSolarHour(12);
    nightEngine.sync(nightSc.sim, nightSc.session);
    assert.ok(nightEngine.earthSky.sunLight.intensity > 3.0,
      `local noon override must restore full daylight, got ${nightEngine.earthSky.sunLight.intensity}`);
  } finally {
    nightEngine.dispose();
  }

  const orbitSc = scenario('orbit');
  const eclipseEngine = makeEngine({ quality: 'low' });
  try {
    const sun = new Float64Array(3);
    sunDirection(sun, eclipseEngine.ephemeris, orbitSc.sim.state.tick);
    const len = Math.hypot(sun[0], sun[1], sun[2]);
    const shadowRadius = EARTH.b + 200000;
    for (let i = 0; i < 3; i += 1) orbitSc.body.r[i] = (-sun[i] / len) * shadowRadius;
    eclipseEngine.sync(orbitSc.sim, orbitSc.session);
    assert.equal(eclipseEngine.earthSky.sunLight.intensity, 0, 'body inside Earth orbital shadow must have zero sunlight');

    for (let i = 0; i < 3; i += 1) orbitSc.body.r[i] = (sun[i] / len) * shadowRadius;
    eclipseEngine.sync(orbitSc.sim, orbitSc.session);
    assert.ok(Math.abs(eclipseEngine.earthSky.sunLight.intensity - 3.2) < 0.05, 'sunlit orbital body has full sunlight');
  } finally {
    eclipseEngine.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------
// 4. Shared scenery materials, selective vehicle shadows and zero-churn orbit buffers.

test('ZADS-5C mobile GPU: shared scenery mats, selective vehicle shadows and zero-churn 360-sample orbits', () => {
  const sc = scenario('pad-ready');
  const engine = makeEngine({ quality: 'high' });
  try {
    engine.sync(sc.sim, sc.session);
    const mats = uniqueSceneryMaterials(engine);
    assert.ok(mats.size <= 65, `scenery unique materials must be <= 65, got ${mats.size}`);
    assert.ok(mats.size > 5, 'scenery still has distinct material families');

    const rig = engine.vehicles.getRig(sc.body.id);
    assert.ok(rig, 'pad-ready rig exists');
    let casters = 0;
    let total = 0;
    rig.group.traverse((node) => {
      if (node?.isMesh) {
        total += 1;
        if (node.castShadow) casters += 1;
      }
    });
    assert.ok(casters > 0, 'high-quality vehicle must have shadow casters');
    assert.ok(casters < 50, `only primary silhouette parts cast shadows, got ${casters} / ${total}`);
    assert.ok(total > casters, 'fasteners/greebles must not cast shadows');

    engine.setQuality({ preset: 'high', shadows: false });
    let disabledCasters = 0;
    rig.group.traverse((node) => { if (node?.castShadow) disabledCasters += 1; });
    assert.equal(disabledCasters, 0, 'shadows:false disables every vehicle caster');
    engine.setQuality('high');
    let restoredCasters = 0;
    rig.group.traverse((node) => { if (node?.castShadow) restoredCasters += 1; });
    assert.ok(restoredCasters > 0, 're-enabling shadows restores selective casters');
  } finally {
    engine.dispose();
  }

  const orbitSc = scenario('orbit');
  const orbitEngine = makeEngine({ quality: 'low' });
  try {
    assert.equal(orbitEngine.planetView.orbitSamples, 360, 'default orbit samples must be 360');
    orbitEngine.setViewMode('planet');
    orbitEngine.sync(orbitSc.sim, orbitSc.session);
    const entry = orbitEngine.planetView.orbitLines.get(orbitSc.body.id);
    assert.ok(entry, 'planet view must create an orbit line');
    const attribute = entry.geometry.attributes.position;
    const array = attribute.array;
    for (let i = 0; i < 20; i += 1) {
      orbitEngine.sync(orbitSc.sim, orbitSc.session);
      assert.equal(entry.geometry.attributes.position, attribute,
        `orbit position attribute must keep its instance across frame ${i + 1}`);
      assert.equal(entry.geometry.attributes.position.array, array,
        `orbit position Float32Array must be reused across frame ${i + 1}`);
    }
    assert.ok(attribute.count > 0, 'orbit line has drawn points');
    assert.ok(attribute.needsUpdate === true, 'reused orbit buffer flags needsUpdate');
  } finally {
    orbitEngine.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------
// 5. Plume cone orientation and detachRig GPU resource disposal.

test('ZADS-5C plume cones widen at the nozzle exit and detachRig disposes GPU resources', () => {
  const sc = scenario('pad-ready');
  const engine = makeEngine({ quality: 'medium' });
  try {
    engine.sync(sc.sim, sc.session);
    const key = [...engine.plumes.plumes.keys()][0];
    assert.ok(key, 'an engine plume must exist');
    const entry = engine.plumes.plumes.get(key);
    const inner = entry.inner.geometry.parameters;
    const outer = entry.outer.geometry.parameters;
    assert.ok(inner.radiusTop > inner.radiusBottom, 'inner cone is widest at the nozzle exit');
    assert.ok(inner.radiusTop > 0.2, `inner nozzle radiusTop must be > 0.2 m, got ${inner.radiusTop}`);
    assert.ok(outer.radiusTop > outer.radiusBottom, 'outer cone widens at the nozzle exit');
    assert.ok(outer.radiusTop > 0.2, 'outer nozzle radiusTop must be > 0.2 m');
    assert.ok(entry.inner.geometry.rotateXCalls.includes(Math.PI / 2), 'plume rotateX(+PI/2) contract stays intact');
    assert.ok(entry.outer.geometry.rotateXCalls.includes(Math.PI / 2));
    assert.ok(Array.isArray(entry.ownedGeos) && entry.ownedGeos.length > 0, 'plume owns its geometries');
    assert.ok(Array.isArray(entry.ownedMats) && entry.ownedMats.length > 0, 'plume owns its materials');

    const ownedGeos = [...entry.ownedGeos];
    const ownedMats = [...entry.ownedMats];
    const bodyId = entry.bodyId;
    engine.plumes.detachRig(bodyId);
    assert.equal(engine.plumes.plumes.has(key), false, 'detachRig removes the plume attachment');
    for (const geometry of ownedGeos) assert.equal(geometry.disposed, true, 'detached plume geometry is disposed');
    for (const material of ownedMats) assert.equal(material.disposed, true, 'detached plume material is disposed');
  } finally {
    engine.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------
// 6. Real force debug overlays and WebGL context-loss/restore lifecycle.

test('ZADS-5C force overlays use recorded ECI forces and the canvas handles context loss', () => {
  const sc = scenario('pad-ready');
  const canvas = makeCanvas();
  const engine = createRenderEngine({
    THREE,
    canvas,
    quality: 'medium',
    ephemeris: createEphemeris(),
    sites: SITES,
    overlays: { thrustVector: true, aeroVector: true },
  });
  try {
    engine.sync(sc.sim, sc.session);
    assert.equal(engine.overlays.markers.thrust.visible, false, 'pad-held engines show no fake thrust');
    assert.equal(engine.overlays.markers.aero.visible, false, 'pad-held body shows no fake aero drag');

    const beforeRender = engine.renderer.renderCount;
    let prevented = false;
    const lostEvent = { preventDefault() { prevented = true; } };
    canvas.listeners.get('webglcontextlost')?.(lostEvent);
    assert.equal(prevented, true, 'webglcontextlost prevents the browser default');
    assert.equal(engine.contextLost, true, 'engine tracks contextLost');
    engine.sync(sc.sim, sc.session);
    assert.equal(engine.renderer.renderCount, beforeRender, 'no draw calls while the WebGL context is lost');
    canvas.listeners.get('webglcontextrestored')?.();
    assert.equal(engine.contextLost, false, 'webglcontextrestored clears contextLost');
    engine.sync(sc.sim, sc.session);
    assert.equal(engine.renderer.renderCount, beforeRender + 1, 'rendering resumes after context restore');
  } finally {
    engine.dispose();
  }
  assert.equal(canvas.listeners.size, 0, 'dispose removes WebGL context listeners');

  const ascent = scenario('mid-ascent');
  const ascentEngine = makeEngine({ overlays: { thrustVector: true, aeroVector: true } });
  try {
    stepSimulation(ascent.sim);
    const thrust = ascent.sim.lastThrustEci.get(ascent.body.id);
    const aero = ascent.sim.lastAeroEci.get(ascent.body.id);
    assert.ok(thrust && Math.hypot(thrust[0], thrust[1], thrust[2]) > 1, 'force assembler records real ECI thrust');
    assert.ok(aero && Math.hypot(aero[0], aero[1], aero[2]) > 1, 'force assembler records real ECI aero force');
    ascentEngine.sync(ascent.sim, ascent.session);
    assert.equal(ascentEngine.overlays.markers.thrust.visible, true, 'active thrust shows the real thrust arrow');
    assert.equal(ascentEngine.overlays.markers.aero.visible, true, 'active aero shows the real force arrow');
  } finally {
    ascentEngine.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------
// 7. Camera focus target ground sites recenter the floating origin and return to the rocket body.

test('ZADS-5C focus target ground sites recenter origin and switch cleanly back to the rocket', () => {
  const sc = scenario('pad-ready');
  const engine = makeEngine({ quality: 'low' });
  try {
    engine.sync(sc.sim, sc.session);
    const theta = earthRotationAngle(sc.sim.state.tick ?? 0, sc.sim.state.theta0 ?? 0);
    for (const siteId of ['lz-fl-1', 'droneship-atlantic']) {
      engine.setFocusSite(siteId);
      engine.sync(sc.sim, sc.session);
      const site = SITES.get(siteId);
      const expected = siteToEci(
        new Float64Array(3),
        site.frame,
        Float64Array.of(0, 0, site.supportAltM ?? 0),
        theta,
      );
      const origin = engine.origin.origin;
      const error = Math.hypot(origin[0] - expected[0], origin[1] - expected[1], origin[2] - expected[2]);
      assert.equal(engine.getFocusSite()?.id, siteId, `focus site resolves ${siteId}`);
      assert.equal(engine.getStats().focusSiteId, siteId, `stats expose focusSiteId ${siteId}`);
      assert.equal(engine.cameraRig.lastTargetSiteId, siteId, `camera targets ${siteId}`);
      assert.ok(error < 1e-6, `floating origin must sit on ${siteId} ECI (error ${error} m)`);
      assert.equal(engine.earthSky.groundGroup.visible, true, `local curved ground stays visible at ${siteId}`);
    }

    engine.setFocusBody(sc.body.id);
    engine.sync(sc.sim, sc.session);
    const back = engine.origin.origin;
    const bodyError = Math.hypot(back[0] - sc.body.r[0], back[1] - sc.body.r[1], back[2] - sc.body.r[2]);
    assert.equal(engine.getFocusSite(), null, 'focus body clears the focused site');
    assert.equal(engine.getStats().focusSiteId, null);
    assert.equal(engine.getStats().focusBodyId, sc.body.id);
    assert.equal(engine.cameraRig.lastTargetBodyId, sc.body.id, 'camera returns to the rocket body');
    assert.equal(engine.cameraRig.lastTargetSiteId, null);
    assert.ok(bodyError < 1e-6, `floating origin returns to the rocket body (error ${bodyError} m)`);
  } finally {
    engine.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------
// 8. ZADS-5I FH black attach hardware, ENU handedness, heading and body screen projection.

test('ZADS-5J FH builds external black tubular connector and sl-b separation detaches its attach bar', () => {
  const sc = scenario('pad-ready', { vehicleId: 'fh' });
  const count = (rig) => {
    const counts = new Map();
    rig.group.traverse((node) => {
      if (node?.name) counts.set(node.name, (counts.get(node.name) ?? 0) + 1);
    });
    return counts;
  };

  const stackRig = buildVehicleMesh(sc.body.assembly, { THREE, segments: 8, detailLevel: 'low' });
  try {
    const before = count(stackRig);
    assert.equal(before.get('multi-core-attachments'), 1, 'FH builds one multi-core attachment assembly');
    assert.equal(before.get('fh-center-attach-yoke'), 1, 'FH builds one center-core mounting yoke');
    assert.equal(before.get('fh-upper-attach-band'), 2, 'two black upper inter-core attachment linkages');
    assert.equal(before.get('fh-upper-attach-bar'), 4, 'front/back horizontal cross-tubes span both side boosters');
    assert.equal(before.get('fh-upper-attach-elbow'), 4, 'front/back 90-degree elbow knuckles above the grid fins');
    assert.equal(before.get('fh-upper-attach-drop'), 4, 'front/back vertical drop actuator columns between grid fins');
    assert.equal(before.get('fh-lower-attach-strut'), 2, 'two black lower Octaweb tie struts');
    assert.equal(before.get('nosecone-carbon-collar') ?? 0, 0, 'side-booster nosecones stay crisp white (no black collar)');
    assert.equal(before.get('nosecone-collar-rim') ?? 0, 0, 'no nosecone collar rim');
  } finally {
    stackRig.dispose?.();
  }

  sc.session.releaseClamps();
  const separation = sc.session.separateStage('sl-b', { impulseNs: 0 });
  assert.ok(separation.detached.length >= 1, 'sl-b detaches cleanly');
  const bodies = [...sc.sim.state.bodies.values()];
  assert.equal(bodies.length, 2, 'FH stack separates into the core stack and detached side booster');
  const stack = bodies.find((body) => body.role === 'stack') ?? bodies[0];
  const booster = bodies.find((body) => body !== stack);
  assert.ok(booster, 'detached side-booster body exists');

  for (const [label, body, upperBands, bars, drops, lowerStruts] of [
    ['core stack', stack, 1, 2, 2, 1],
    ['detached side booster', booster, 0, 0, 0, 0],
  ]) {
    const rig = buildVehicleMesh(body.assembly, { THREE, segments: 8, detailLevel: 'low' });
    try {
      const counts = count(rig);
      assert.equal(counts.get('fh-upper-attach-band') ?? 0, upperBands, `${label} upper attach bands`);
      assert.equal(counts.get('fh-upper-attach-bar') ?? 0, bars, `${label} horizontal attach bars`);
      assert.equal(counts.get('fh-upper-attach-drop') ?? 0, drops, `${label} vertical drop columns`);
      assert.equal(counts.get('fh-lower-attach-strut') ?? 0, lowerStruts, `${label} lower attach struts`);
      assert.equal(counts.get('nosecone-carbon-collar') ?? 0, 0, `${label} nosecone has no black collar`);
      if (label === 'core stack') {
        assert.equal(counts.get('fh-center-attach-yoke') ?? 0, 1, 'core stack keeps its center mounting yoke');
      }
    } finally {
      rig.dispose?.();
    }
  }
});

test('ZADS-5I ENU basis is right-handed, camera heading hits cardinal points and target projection clamps edges', () => {
  const sc = scenario('pad-ready');
  const engine = makeEngine();
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const norm = (v) => Math.hypot(v[0], v[1], v[2]);
  try {
    engine.setFocusBody(sc.body.id);
    engine.sync(sc.sim, sc.session);
    const theta = earthRotationAngle(sc.sim.state.tick ?? 0, sc.sim.state.theta0 ?? 0);
    const east = new Float64Array(3);
    const north = new Float64Array(3);
    const up = new Float64Array(3);
    engine.origin.localEnuRender(east, north, up, sc.body.r, theta);

    for (const [label, vector] of [['east', east], ['north', north], ['up', up]]) {
      assert.ok([...vector].every(Number.isFinite), `${label} is finite`);
      assert.ok(Math.abs(norm(vector) - 1) < 1e-9, `${label} is unit length (${norm(vector)})`);
    }
    assert.ok(Math.abs(dot(east, north)) < 1e-9, 'east ⟂ north');
    assert.ok(Math.abs(dot(east, up)) < 1e-9, 'east ⟂ up');
    assert.ok(Math.abs(dot(north, up)) < 1e-9, 'north ⟂ up');
    const cross = [
      east[1] * north[2] - east[2] * north[1],
      east[2] * north[0] - east[0] * north[2],
      east[0] * north[1] - east[1] * north[0],
    ];
    assert.ok(
      Math.hypot(cross[0] - up[0], cross[1] - up[1], cross[2] - up[2]) < 1e-9,
      'east × north == up (right-handed ENU)',
    );

    const camera = engine.camera;
    const aim = (position, target) => {
      camera.position.set(position[0], position[1], position[2]);
      camera.up.set(up[0], up[1], up[2]);
      camera.lookAt(target[0], target[1], target[2]);
    };
    const scaled = (v, k) => [v[0] * k, v[1] * k, v[2] * k];
    for (const [label, direction, expected] of [
      ['N', north, 0],
      ['E', east, 90],
      ['S', scaled(north, -1), 180],
      ['W', scaled(east, -1), 270],
    ]) {
      aim([0, 0, 0], scaled(direction, 100));
      const heading = engine.getCameraHeadingDeg();
      assert.ok(Number.isFinite(heading), `${label} heading is finite (no NaN)`);
      const error = Math.abs(((heading - expected + 540) % 360) - 180);
      assert.ok(error < 1e-6, `${label} heading expected ${expected}°, got ${heading}°`);
    }

    aim(scaled(north, -200), [0, 0, 0]);
    const onScreen = engine.projectBodyToScreen(sc.sim, sc.body.id);
    assert.ok(onScreen, 'projection returned for the controlled body');
    assert.equal(onScreen.onScreen, true, 'body projects on-screen while looking at it');
    assert.equal(onScreen.inFront, true);
    assert.ok(Math.abs(onScreen.nx - 0.5) < 1e-6 && Math.abs(onScreen.ny - 0.5) < 1e-6, 'centered projection maps to 0.5,0.5');
    assert.ok(Math.abs(onScreen.distanceM - 200) < 1e-6, 'projection reports camera distance');
    assert.ok(Number.isFinite(onScreen.angleRad), 'on-screen angleRad is finite');

    aim(scaled(north, 150), scaled(north, 250));
    const behind = engine.projectBodyToScreen(sc.sim, sc.body.id);
    assert.equal(behind.onScreen, false, 'looking away/behind clamps body off-screen');
    assert.equal(behind.inFront, false, 'body behind the camera has inFront=false');
    assert.ok(behind.edgeNx >= 0.06 && behind.edgeNx <= 0.94, `edgeNx clamped (${behind.edgeNx})`);
    assert.ok(behind.edgeNy >= 0.14 && behind.edgeNy <= 0.86, `edgeNy clamped (${behind.edgeNy})`);
    assert.ok(Number.isFinite(behind.angleRad), 'behind arrow angleRad is finite');

    aim(scaled(north, -10), [east[0] * 100 + north[0] * 5, east[1] * 100 + north[1] * 5, east[2] * 100 + north[2] * 5]);
    const off = engine.projectBodyToScreen(sc.sim, sc.body.id);
    assert.equal(off.onScreen, false, 'body far to the side is off-screen');
    assert.ok(off.edgeNx >= 0.06 && off.edgeNx <= 0.94, `side edgeNx clamped (${off.edgeNx})`);
    assert.ok(off.edgeNy >= 0.14 && off.edgeNy <= 0.86, `side edgeNy clamped (${off.edgeNy})`);
    const atEdge = [
      [off.edgeNx, 0.06], [off.edgeNx, 0.94], [off.edgeNy, 0.14], [off.edgeNy, 0.86],
    ].some(([value, bound]) => Math.abs(value - bound) < 1e-9);
    assert.ok(atEdge, 'off-screen arrow lands on the clamped safe-area boundary');
    assert.ok(Number.isFinite(off.angleRad), 'off-screen arrow angleRad is finite');
  } finally {
    engine.dispose();
  }
});
