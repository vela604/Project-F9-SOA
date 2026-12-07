import { test, assert } from '../harness.mjs';
import { EARTH, TICKS } from '../../src/config/constants.js';
import * as THREE from 'three';
import { createEphemeris } from '../../src/world/ephemeris.js';
import { createEarthView, createOceanView } from '../../src/render/earth.js';
import { createSkyView } from '../../src/render/sky.js';
import { createRenderWorld, createRenderer, startRenderLoop } from '../../src/render/scene.js';
import { QUALITY_IDS, applyQualityToRenderer, pixelRatioFor, resolveQuality } from '../../src/render/quality.js';
import { createScenarioWorld, runStagedAscent } from '../../src/sim/runner-node.js';

test('quality: presets scale resolution, shadows and effects, and clamp the pixel ratio', () => {
  assert.deepEqual([...QUALITY_IDS], ['low', 'medium', 'high']);
  assert.equal(resolveQuality('low').shadows, false);
  assert.equal(resolveQuality('high').shadows, true);
  assert.ok(resolveQuality('high').earthSegments > resolveQuality('low').earthSegments);
  assert.equal(pixelRatioFor(resolveQuality('low'), 3), 1.5);
  assert.equal(pixelRatioFor(resolveQuality('medium'), 1), 1);
  assert.equal(pixelRatioFor(resolveQuality('high'), 3), 3);
  assert.throws(() => resolveQuality('ultra'), /unknown preset/);
  assert.throws(() => pixelRatioFor(resolveQuality('low'), 0), /devicePixelRatio/);

  const calls = [];
  const fake = {
    setPixelRatio(value) { calls.push(value); },
    shadowMap: { enabled: false, type: 0 },
  };
  const applied = applyQualityToRenderer(fake, resolveQuality('medium'), 2);
  assert.equal(applied.pixelRatio, 2);
  assert.equal(applied.shadows, true);
  assert.equal(fake.shadowMap.enabled, true);
  assert.equal(fake.shadowMap.type, 2);
  assert.deepEqual(calls, [2]);
});

test('earth: sphere and atmosphere are centred on the geocentre in render space', () => {
  const earth = createEarthView({ quality: 'low' });
  assert.equal(earth.mesh.geometry.parameters.radius, EARTH.meanRadius);
  const atmosphereRadius = earth.atmosphere.geometry.parameters.radius;
  assert.ok(atmosphereRadius > EARTH.meanRadius && atmosphereRadius < EARTH.meanRadius * 1.1);
  const focus = Float64Array.of(1e6, -2e6, 3e6);
  const sun = Float64Array.of(1, 0, 0);
  earth.update(focus, sun);
  assert.deepEqual([...earth.object.position], [-1e6, 2e6, -3e6]);
  assert.deepEqual([...earth.atmosphere.material.uniforms.uSun.value], [1, 0, 0]);
  assert.equal(earth.texture, null);

  const texture = new THREE.Texture();
  earth.setTexture(texture);
  assert.equal(earth.texture, texture);
  assert.equal(earth.mesh.material.map, texture);
  earth.setTexture(null);
  assert.equal(earth.mesh.material.map, null);
  earth.dispose();
});

test('ocean: a tangent plane at the sub-focus point, hidden from orbit', () => {
  const ocean = createOceanView({ quality: 'low' });
  const distance = EARTH.meanRadius + 10e3;
  const focus = Float64Array.of(distance, 0, 0);
  ocean.update(focus);
  assert.equal(ocean.object.visible, true);
  assert.ok(Math.abs(ocean.object.position.length() - 10e3) < 1e-6, `plane ${ocean.object.position.length()} m below the focus`);
  assert.ok(ocean.object.position.x < 0, 'the surface point is opposite the focus');
  const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(ocean.object.quaternion);
  assert.ok(Math.abs(normal.x - 1) < 1e-9, 'the plane normal points at the focus');

  ocean.update(Float64Array.of(EARTH.meanRadius + 1e6, 0, 0));
  assert.equal(ocean.object.visible, false);
  ocean.dispose();
});

test('sky: sun and moon discs, light and dome follow the ephemeris', () => {
  const eph = createEphemeris({ jd0: 2451545 });
  const sky = createSkyView({ quality: 'low' });
  const info = sky.update(eph, 0);
  const sun = sky.sunDirection;
  assert.ok(Math.abs(Math.hypot(...sun) - 1) < 1e-12);
  const moon = sky.moonDirection;
  assert.ok(Math.abs(Math.hypot(...moon) - 1) < 1e-12);
  assert.ok(info.sunDistanceM > 1.4e11 && info.sunDistanceM < 1.6e11, 'the ephemeris still reports the real distance');
  assert.ok(info.sunAngularRadiusRad > 0.004 && info.sunAngularRadiusRad < 0.006);
  assert.ok(sky.sunMesh.position.length() > 1e5);
  assert.ok(Math.abs(sky.sunMesh.position.clone().normalize().dot(new THREE.Vector3(...sun)) - 1) < 1e-9);
  assert.ok(sky.moonMesh.position.length() > 1e5);
  assert.ok(sky.sunLight.position.clone().normalize().dot(new THREE.Vector3(...sun)) > 0.999);
  assert.equal(sky.sunLight.castShadow, false, 'low quality has no shadows');
  assert.ok(sky.object.getObjectByName('sky-dome'));
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(0, 10, 0);
  sky.faceCamera(camera);
  sky.dispose();
});

test('render world: one scene with fleet, planet, sky and ocean, synced to a pad body', () => {
  const world = createRenderWorld({ quality: 'low', ephemeris: createEphemeris({ jd0: 2451545 }) });
  assert.ok(world.scene.isScene);
  assert.ok(world.camera.isPerspectiveCamera);
  assert.equal(world.origin.focus.length, 3);

  const pad = createScenarioWorld({ scenarioId: 'pad' });
  world.sync({ bodies: pad.sim.state.bodies, tick: 0, camera: world.camera });
  assert.equal(world.focusBodyId, 'f9b5');
  assert.equal(world.origin.focus[0], pad.body.r[0]);
  assert.equal(world.fleet.size, 1);
  const group = world.fleet.groups.get('f9b5');
  // The COM is the render origin; the mesh group is placed at the root (aft) origin one COM offset
  // below it, so the vehicle stands on the ground instead of floating above it.
  const comOffset = new THREE.Vector3(...pad.body.comRoot)
    .applyQuaternion(new THREE.Quaternion(pad.body.q[1], pad.body.q[2], pad.body.q[3], pad.body.q[0]));
  assert.ok(group.position.distanceTo(comOffset.clone().negate()) < 1e-6, 'the group is the vehicle root');

  const description = world.describe();
  assert.ok(description.meshes > 15, `meshes ${description.meshes}`);
  assert.ok(description.triangles > 1000, `triangles ${description.triangles}`);
  assert.equal(description.bodies, 1);
  assert.equal(description.focusBodyId, 'f9b5');

  world.resize(800, 600);
  assert.equal(world.camera.aspect, 800 / 600);
  assert.throws(() => world.resize(0, 600), /width and height/);
  world.dispose();
});

test('render world: staging gives every separated body its own mesh group', () => {
  const world = createRenderWorld({ quality: 'medium' });
  const staged = runStagedAscent({ vehicleId: 'f9b5', maxTicks: TICKS(170), withInternals: true });
  world.sync({ bodies: staged.internals.sim.state.bodies, tick: staged.ticks });
  assert.equal(world.fleet.size, 4);
  assert.equal(world.focusBodyId, 'f9b5');
  assert.equal(world.describe().bodies, 4);
  assert.equal(world.describe().quality, 'medium');
  world.dispose();
});

test('frame loop: renders with an injected clock and stops cleanly', () => {
  const pad = createScenarioWorld({ scenarioId: 'pad' });
  const world = createRenderWorld({ quality: 'low' });
  world.sync({ bodies: pad.sim.state.bodies, tick: 0 });
  const rendered = [];
  const renderer = { render(scene, camera) { rendered.push([scene, camera]); } };
  const queue = [];
  const requestFrame = (callback) => { queue.push(callback); };
  const times = [];
  const loop = startRenderLoop({
    renderer,
    world,
    requestFrame,
    onFrame: ({ timeS, frames }) => times.push([timeS, frames]),
  });
  assert.equal(queue.length, 1);
  queue.shift()(1000);
  queue.shift()(1016);
  queue.shift()(1032);
  assert.equal(loop.frames, 3);
  assert.equal(rendered.length, 3);
  assert.equal(rendered[0][0], world.scene);
  assert.deepEqual(times.map(([t]) => t), [1, 1.016, 1.032]);
  loop.stop();
  assert.equal(loop.running, false);
  world.dispose();
});

test('renderer: refuses a missing canvas and reports the preset', () => {
  assert.throws(() => createRenderer({}), /canvas/);
});
