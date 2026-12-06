import { test, assert } from '../harness.mjs';
import { EARTH } from '../../src/config/constants.js';
import { createLocalView } from '../../src/render/local-view.js';
import { near, vecNear } from '../math/approx.mjs';

const R = EARTH.meanRadius;

test('local view: zoom is clamped to the local range and the pose orbits the focus', () => {
  const view = createLocalView({ distanceM: 100, minDistanceM: 20, maxDistanceM: 500, azimuthRad: 0, elevationRad: 0 });
  assert.equal(view.setDistance(5), 20);
  assert.equal(view.setDistance(900), 500);
  assert.equal(view.zoomBy(10), 500);
  assert.equal(view.zoomBy(0.001), 20);
  assert.equal(view.distanceM, 20);

  const focus = Float64Array.of(R, 0, 0);
  const pose = view.pose({ focus });
  near(Math.hypot(...pose.position), 20, 1e-9, 'distance from the focus');
  vecNear(pose.target, [0, 0, 0], 1e-12, 'targets the render origin');
  vecNear(pose.up, [1, 0, 0], 1e-12, 'local vertical is up');
  vecNear(pose.position, [0, 20, 0], 1e-9, 'azimuth 0 lies east');

  // Body form is accepted too (the focus point is the body position).
  const fromBody = view.pose({ body: { r: focus } });
  vecNear(fromBody.position, pose.position, 1e-12, 'body focus');
  assert.throws(() => view.pose({}), /needs focus/);
});

test('local view: dragging swings the camera, elevation is clamped and a reset restores defaults', () => {
  const view = createLocalView({ distanceM: 120, azimuthRad: Math.PI / 2, elevationRad: 0, minDistanceM: 10, maxDistanceM: 600 });
  const focus = Float64Array.of(0, R, 0); // north pole: east fallback is +X
  const before = view.pose({ focus });
  const orbit = view.orbit(Math.PI / 2, 0.25);
  near(orbit.azimuthRad, Math.PI, 1e-12, 'azimuth moves');
  near(orbit.elevationRad, 0.25, 1e-12, 'elevation moves');
  const after = view.pose({ focus });
  assert.ok(Math.hypot(...after.position.map((value, i) => value - before.position[i])) > 1, 'the camera moved');

  const clamped = view.orbit(0, 100);
  near(clamped.elevationRad, 1.35, 1e-12, 'elevation clamps to the upper limit');
  near(view.orbit(0, -100).elevationRad, -1.35, 1e-12, 'elevation clamps to the lower limit');

  const saved = view.snapshot();
  view.orbit(1, 0.4);
  view.setDistance(400);
  view.restore(saved);
  near(view.distanceM, saved.distanceM, 1e-12, 'restore distance');
  near(view.azimuthRad, saved.azimuthRad, 1e-12, 'restore azimuth');
  near(view.elevationRad, saved.elevationRad, 1e-12, 'restore elevation');

  view.reset();
  near(view.distanceM, 120, 1e-12, 'reset distance');
  near(view.azimuthRad, Math.PI / 2, 1e-12, 'reset azimuth');
  near(view.elevationRad, 0, 1e-12, 'reset elevation');
});

test('local view: bad options and inputs fail with clear errors', () => {
  assert.throws(() => createLocalView({ minDistanceM: 0 }), /minDistanceM/);
  assert.throws(() => createLocalView({ maxDistanceM: 5, minDistanceM: 10 }), /minDistanceM <= maxDistanceM/);
  assert.throws(() => createLocalView({ fovDeg: 180 }), /fovDeg/);
  const view = createLocalView();
  assert.throws(() => view.setDistance(Number.NaN), /distance/);
  assert.throws(() => view.zoomBy(0), /zoom factor/);
  assert.throws(() => view.orbit(Number.NaN), /orbit deltas/);
  assert.throws(() => view.restore(null), /restore/);
});
