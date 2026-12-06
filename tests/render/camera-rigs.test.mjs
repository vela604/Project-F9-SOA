import { test, assert } from '../harness.mjs';
import { EARTH } from '../../src/config/constants.js';
import * as THREE from 'three';
import { createScenarioWorld } from '../../src/sim/runner-node.js';
import { createRenderWorld } from '../../src/render/scene.js';
import {
  CAMERA_RIG_IDS,
  CAMERA_RIG_INFO,
  applyCameraPose,
  bodyFrame,
  cameraRigLabels,
  rigPose,
  siteFrameAtEci,
} from '../../src/render/camera-rigs.js';
import { near, vecNear } from '../math/approx.mjs';

const R = EARTH.meanRadius;

function orbitalBody(id = 'orbiter', altitude = 200e3, speedFactor = 1) {
  const radius = R + altitude;
  return {
    id,
    r: Float64Array.of(radius, 0, 0),
    v: Float64Array.of(0, speedFactor * Math.sqrt(EARTH.GM / radius), 0),
    q: Float64Array.of(1, 0, 0, 0),
  };
}

test('camera rigs: the registry names the nine planned cameras with labels', () => {
  assert.deepEqual([...CAMERA_RIG_IDS], [
    'chase',
    'pad',
    'booster-follow',
    'onboard',
    'ground',
    'droneship',
    'orbit',
    'free',
    'cinematic',
  ]);
  for (const id of CAMERA_RIG_IDS) {
    assert.equal(CAMERA_RIG_INFO[id].id, id);
    assert.ok(CAMERA_RIG_INFO[id].label.length > 0);
  }
  assert.equal(cameraRigLabels().pad, 'Pad');
  assert.equal(cameraRigLabels()['booster-follow'], 'Booster follow');
  assert.throws(() => rigPose('selfie', {}), /unknown camera rig/);
});

test('camera rigs: every rig computes a finite pose from a complete context', () => {
  const body = orbitalBody('booster', 200e3);
  const other = orbitalBody('core', 210e3);
  const site = {
    position: Float64Array.of(R + 10, 0, 0),
    east: Float64Array.of(0, 1, 0),
    north: Float64Array.of(0, 0, 1),
    up: Float64Array.of(1, 0, 0),
  };
  const context = {
    focus: body.r,
    body,
    bodies: new Map([['booster', body], ['core', other]]),
    targetBody: other,
    site,
    free: { position: Float64Array.of(R + 500, 0, 0), target: body.r, up: Float64Array.of(1, 0, 0) },
    timeS: 3,
  };
  for (const id of CAMERA_RIG_IDS) {
    const pose = rigPose(id, context);
    for (const key of ['position', 'target', 'up']) {
      assert.equal(pose[key].length, 3, `${id} ${key} length`);
      assert.ok(pose[key].every((value) => Number.isFinite(value)), `${id} ${key} finite`);
    }
    near(Math.hypot(...pose.up), 1, 1e-12, `${id} unit up`);
    assert.ok(pose.fovDeg > 0 && pose.fovDeg < 180, `${id} fov`);
  }
});

test('camera rigs: pad and ground cameras sit at the site and track the body', () => {
  const pad = createScenarioWorld({ scenarioId: 'pad' });
  const site = siteFrameAtEci(pad.site, 0);
  const padPose = rigPose('pad', { focus: pad.body.r, body: pad.body, site });
  const siteOffset = padPose.position.map((value, i) => value - (site.position[i] - pad.body.r[i]));
  const upOffset = siteOffset[0] * site.up[0] + siteOffset[1] * site.up[1] + siteOffset[2] * site.up[2];
  near(upOffset, 22, 1e-6, 'pad camera height');
  assert.ok(Math.hypot(siteOffset[0], siteOffset[1], siteOffset[2]) > 100, 'the camera keeps a horizontal stand-off');
  near(Math.hypot(...padPose.target), 20, 1e-6, 'pad target aims above the COM');
  vecNear(padPose.up, Array.from(site.up), 1e-12, 'pad camera up follows the site vertical');

  const ground = rigPose('ground', { focus: pad.body.r, body: pad.body, site }, { heightM: 8 });
  const groundUp = ground.position.reduce((sum, value, i) => sum + (value - (site.position[i] - pad.body.r[i])) * site.up[i], 0);
  near(groundUp, 8, 1e-6, 'ground camera height');
  near(Math.hypot(...ground.target), 0, 1e-6, 'ground camera looks at the body (focus origin)');

  const droneship = rigPose('droneship', { focus: pad.body.r, body: pad.body, site });
  assert.equal(droneship.fovDeg, 62);
  assert.throws(() => rigPose('pad', { focus: pad.body.r, body: pad.body }), /needs context.site/);
  assert.throws(() => rigPose('ground', { focus: pad.body.r, body: pad.body }), /needs context.site/);
  assert.throws(() => rigPose('droneship', { focus: pad.body.r, body: pad.body }), /needs context.site/);
});

test('camera rigs: chase, booster-follow, onboard and cinematic follow frames', () => {
  const body = orbitalBody('orbiter');
  const chase = rigPose('chase', { focus: body.r, body }, { distanceM: 100, heightM: 20 });
  vecNear(chase.position, [20, -100, 0], 1e-9, 'behind the velocity, above the body');
  vecNear(chase.target, [0, 12, 0], 1e-9, 'looks slightly ahead');
  vecNear(chase.up, [1, 0, 0], 1e-12, 'body vertical is up');

  const follower = orbitalBody('fh-sb-left', 250e3);
  const bodies = new Map([['orbiter', body], ['fh-sb-left', follower]]);
  const follow = rigPose('booster-follow', { focus: body.r, body, bodies, targetBody: follower }, { distanceM: 200, heightM: 40 });
  const followerOffset = Array.from(follower.r, (value, i) => value - body.r[i]);
  vecNear(follow.target, followerOffset, 1e-9, 'booster-follow targets the booster');
  near(Math.hypot(...follow.position.map((value, i) => value - followerOffset[i])), Math.hypot(200, 40), 1e-9, 'booster-follow stand-off');
  const byId = rigPose('booster-follow', { focus: body.r, body, bodies }, { targetBodyId: 'fh-sb-left' });
  vecNear(byId.target, follow.target, 1e-9, 'targetBodyId selects the same booster');
  assert.throws(() => rigPose('booster-follow', { focus: body.r, body, bodies }, { targetBodyId: 'nope' }), /no body "nope"/);

  const aboard = rigPose('onboard', { focus: body.r, body }, { offsetM: [0, -3, 26], lookAheadM: 100 });
  vecNear(aboard.position, [0, -3, 26], 1e-9, 'body-frame camera offset');
  vecNear(aboard.target, [0, -3, 126], 1e-9, 'looks along the nose');
  vecNear(aboard.up, [0, 1, 0], 1e-12, 'body +Y is up');

  const phase0 = rigPose('cinematic', { focus: body.r, body }, { phaseRad: 0, distanceM: 100, elevationRad: 0 });
  const phase90 = rigPose('cinematic', { focus: body.r, body }, { phaseRad: Math.PI / 2, distanceM: 100, elevationRad: 0 });
  vecNear(phase0.position, [0, 100, 0], 1e-9, 'cinematic phase 0 is east');
  vecNear(phase90.position, [0, 0, 100], 1e-9, 'cinematic phase pi/2 is north');
  for (const pose of [phase0, phase90]) near(Math.hypot(...pose.position), 100, 1e-9, 'cinematic radius');
});

test('camera rigs: orbit, free and pose application', () => {
  const body = orbitalBody();
  const orbit = rigPose('orbit', { focus: body.r, body }, { distanceM: 5e6, elevationRad: 0, azimuthRad: 0 });
  near(Math.hypot(...orbit.position), 5e6, 1e-6, 'orbit distance');
  near(Math.hypot(...orbit.target), 0, 1e-12, 'orbit targets the focus body');

  const free = { position: [R + 500, 0, 0], target: [R, 0, 0], up: [1, 0, 0], fovDeg: 30 };
  const freePose = rigPose('free', { focus: [R, 0, 0], free });
  vecNear(freePose.position, [500, 0, 0], 1e-12, 'free position is focus-relative');
  vecNear(freePose.target, [0, 0, 0], 1e-12, 'free target');
  assert.equal(freePose.fovDeg, 30);
  assert.throws(() => rigPose('free', { focus: [R, 0, 0] }), /needs context.free/);

  const camera = new THREE.PerspectiveCamera(50, 1, 0.5, 1e6);
  const pose = rigPose('chase', { focus: body.r, body }, { distanceM: 100, heightM: 20, fovDeg: 65 });
  applyCameraPose(camera, pose);
  near(camera.position.length(), Math.hypot(100, 20), 1e-9, 'camera position');
  assert.equal(camera.fov, 65);
  camera.updateMatrixWorld(true);
  const forward = camera.getWorldDirection(new THREE.Vector3());
  const expected = new THREE.Vector3(pose.target[0] - pose.position[0], pose.target[1] - pose.position[1], pose.target[2] - pose.position[2]).normalize();
  assert.ok(forward.dot(expected) > 0.999999, `camera looks at the pose target (${forward.dot(expected)})`);
  assert.throws(() => applyCameraPose({}, pose), /needs a camera/);

  // A body with no velocity falls back to its +X axis, which the pad convention points east.
  const frame = bodyFrame({ r: Float64Array.of(R, 0, 0), v: Float64Array.of(0, 0, 0), q: Float64Array.of(1, 0, 0, 0) });
  vecNear(frame.forward, [0, 1, 0], 1e-12, 'fallback forward (east)');
  vecNear(frame.up, [1, 0, 0], 1e-12, 'up');
});

test('render world: rigs drive the camera and the planet view draws the focused body', () => {
  const world = createRenderWorld({ quality: 'low' });
  const pad = createScenarioWorld({ scenarioId: 'pad' });
  world.sync({ bodies: pad.sim.state.bodies, tick: 0 });
  assert.equal(world.describe().cameraRig, null);

  world.setCameraContext({ site: siteFrameAtEci(pad.site, 0) });
  world.setCameraRig('pad');
  world.sync({ bodies: pad.sim.state.bodies, tick: 0 });
  assert.equal(world.cameraRig, 'pad');
  assert.equal(world.describe().cameraRig, 'pad');
  assert.ok(world.camera.position.length() > 50, 'the pad camera is not the default scene camera');

  world.setCameraRig('orbit', { distanceM: 2e7 });
  world.sync({ bodies: pad.sim.state.bodies, tick: 0 });
  near(world.camera.position.length(), 2e7, 1, 'orbit rig distance');

  world.planet.setVisible(true);
  world.sync({ bodies: pad.sim.state.bodies, tick: 0 });
  assert.equal(world.describe().planetVisible, true);
  assert.equal(world.planet.describe().bodies, 1);
  assert.ok(world.planet.describe().trailPoints >= 1);

  world.clearCameraRig();
  assert.equal(world.cameraRig, null);
  assert.throws(() => world.setCameraRig('selfie'), /unknown rig/);
  assert.throws(() => world.updateCamera(), /no camera rig/);

  world.dispose();
  assert.equal(world.planet.visible, false);
});
