// S17 Frontier: osculating two-body orbits, the nine-camera rig, local/planet view, trails and
// fast-forward updates.
//
// The render layer takes THREE by injection, so these tests run on the shared zero-dependency stub.
import { test, assert } from '../harness.mjs';
import { EARTH, TICKS } from '../../src/config/constants.js';
import { fastForward } from '../../src/sim/fastforward.js';
import { createScenario } from '../../src/sim/scenarios.js';
import { createEphemeris } from '../../src/world/ephemeris.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';
import { loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { createRenderEngine } from '../../src/render/scene.js';
import { computeOsculatingOrbit, sampleOsculatingOrbit } from '../../src/render/orbit-math.js';
import { CAMERA_MODES, VIEW_MODES } from '../../src/render/cameras.js';
import { createPlanetView } from '../../src/render/planet-view.js';
import { THREE, Scene } from './three-stub.mjs';

const DATA = loadVehicleData();
const SITES = loadSitesFile();

const scenario = (id, extra = {}) => createScenario(id, { data: DATA, sites: SITES, ...extra });
const norm = (v) => Math.hypot(v[0], v[1], v[2]);

function makeEngine(extra = {}) {
  return createRenderEngine({
    THREE,
    canvas: {},
    quality: 'low',
    ephemeris: createEphemeris(),
    sites: SITES,
    ...extra,
  });
}

// ---------------------------------------------------------------------------------------------------
// 1. Two-body osculating elements for circular, suborbital, hyperbolic and degenerate states.

test('S17 orbit math: circular, suborbital, hyperbolic and degenerate states solve exactly', () => {
  // Circular LEO at 250 km.
  const leoR = EARTH.a + 250000;
  const leoV = Math.sqrt(EARTH.GM / leoR);
  const leo = computeOsculatingOrbit([leoR, 0, 0], [0, leoV, 0]);
  assert.equal(leo.kind, 'elliptic');
  assert.ok(leo.valid);
  assert.ok(leo.e < 1e-9, `circular eccentricity must be ~0, got ${leo.e}`);
  assert.ok(Math.abs(leo.a - leoR) < 1e-3, `semi-major axis ${leo.a} vs ${leoR}`);
  assert.ok(Math.abs(leo.ra - leo.rp) < 1e-3, 'circular orbit must have equal apsides');
  assert.equal(leo.groundIntersections, null);
  assert.equal(leo.atmosphereIntersections, null);

  // Suborbital lob at 150 km: the conic must pierce the 100 km atmosphere and the ground.
  const subR = EARTH.a + 150000;
  const sub = computeOsculatingOrbit([subR, 0, 0], [0, 1000, 0]);
  assert.equal(sub.kind, 'elliptic');
  assert.ok(sub.rp < EARTH.a, `periapsis ${sub.rp} must be below the ground`);
  const atmoRadius = EARTH.a + 100000;
  assert.ok(sub.atmosphereIntersections, 'suborbital orbit must cross the atmosphere top');
  assert.ok(sub.groundIntersections, 'suborbital orbit must cross the ground');
  for (const branch of ['ascending', 'descending']) {
    const atmo = sub.atmosphereIntersections[branch].rEci;
    const ground = sub.groundIntersections[branch].rEci;
    assert.ok(Math.abs(norm(atmo) - atmoRadius) < 1e-3, `atmosphere ${branch} radius ${norm(atmo)}`);
    assert.ok(Math.abs(norm(ground) - EARTH.a) < 1e-3, `ground ${branch} radius ${norm(ground)}`);
  }

  // Hyperbolic escape: v = 1.2 x escape speed.
  const escR = EARTH.a + 300000;
  const escape = Math.sqrt((2 * EARTH.GM) / escR);
  const hyper = computeOsculatingOrbit([escR, 0, 0], [0, 1.2 * escape, 0]);
  assert.equal(hyper.kind, 'hyperbolic');
  assert.ok(hyper.e > 1, `hyperbolic eccentricity ${hyper.e}`);
  assert.ok(hyper.a < 0, `hyperbolic semi-major axis must be negative, got ${hyper.a}`);
  assert.equal(hyper.apoapsis, null);
  const sampled = sampleOsculatingOrbit(hyper, { samples: 64, maxRadiusM: 2e8 });
  assert.equal(sampled.closed, false);
  assert.ok(sampled.points.length > 10, 'hyperbola must produce a bounded arc');
  for (const point of sampled.points) {
    assert.ok(Number.isFinite(point[0]) && Number.isFinite(point[1]) && Number.isFinite(point[2]));
    assert.ok(norm(point) <= 2e8 * 1.001, 'hyperbola sample must stay inside the radial cap');
  }

  // Degenerate pad rest: no orbital plane, no NaNs anywhere.
  const radial = computeOsculatingOrbit([EARTH.a, 0, 0], [0, 0, 0]);
  assert.equal(radial.valid, false);
  assert.equal(radial.kind, 'radial');
  for (const key of ['r', 'v', 'h', 'altitudeM', 'e', 'p', 'energy']) {
    assert.ok(!Number.isNaN(radial[key]), `radial ${key} must not be NaN`);
  }
  assert.equal(Math.hypot(radial.r, radial.v, radial.h), radial.r);
});

// ---------------------------------------------------------------------------------------------------
// 2. All nine camera modes resolve a finite, distinct viewpoint; booster-follow and free behave.

test('S17 all nine camera modes resolve finite, distinct viewpoints', () => {
  const sc = scenario('mid-ascent');
  sc.session.separateStage('s1');
  sc.session.splitFairing();
  const focus = sc.session.activeBody;
  const rootId = sc.body.id;
  assert.ok(focus && focus.id !== rootId, 'staging must leave the root booster and an upper stage');

  const engine = makeEngine();
  try {
    engine.setFocusBody(focus.id);
    engine.sync(sc.sim, sc.session);

    const positions = new Map();
    for (const mode of CAMERA_MODES) {
      assert.equal(engine.setCameraMode(mode), mode);
      engine.sync(sc.sim, sc.session);
      const p = engine.camera.position;
      assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z), `${mode} camera position must be finite`);
      positions.set(mode, [p.x, p.y, p.z]);
    }
    assert.equal(positions.size, CAMERA_MODES.length);

    const apart = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    for (const [a, b] of [['pad', 'droneship'], ['pad', 'onboard'], ['droneship', 'onboard'], ['onboard', 'chase']]) {
      assert.ok(apart(positions.get(a), positions.get(b)) > 1, `${a} and ${b} must be distinct viewpoints`);
    }

    // booster-follow must track the original booster even while the focus is the upper stage.
    engine.setCameraMode('booster-follow');
    engine.sync(sc.sim, sc.session);
    assert.equal(engine.cameraRig.lastTargetBodyId, rootId, 'booster-follow must resolve the root booster');

    // free mode must respond to moveFree.
    engine.setCameraMode('free');
    engine.sync(sc.sim, sc.session);
    const before = [engine.camera.position.x, engine.camera.position.y, engine.camera.position.z];
    engine.cameraRig.moveFree(10, 0, 0);
    engine.sync(sc.sim, sc.session);
    const after = [engine.camera.position.x, engine.camera.position.y, engine.camera.position.z];
    assert.ok(Math.abs(after[0] - before[0] - 10) < 1e-6, `moveFree dx ${after[0] - before[0]}`);

    assert.throws(() => engine.setCameraMode('nope'), /unknown camera mode/);
  } finally {
    engine.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------
// 3. Local vs planet view: zoom clamps, orbit lines/markers, and per-body elements.

test('S17 local/planet view switches zoom limits, orbit lines and markers', () => {
  const sc = scenario('orbit');
  const engine = makeEngine();
  try {
    engine.sync(sc.sim, sc.session);
    assert.equal(engine.getStats().viewMode, 'local');
    assert.equal(engine.planetView.orbitGroup.visible, false, 'orbit lines are hidden in local view');
    assert.equal(engine.planetView.markerGroup.visible, false);
    assert.ok(engine.cameraRig.setDistance(1e6) <= 50000, 'local view must clamp zoom to 50 km');

    engine.setViewMode('planet');
    assert.equal(engine.getStats().viewMode, 'planet');
    assert.equal(engine.planetView.orbitGroup.visible, true, 'planet view shows orbit lines');
    assert.equal(engine.planetView.markerGroup.visible, true, 'planet view shows markers');
    assert.ok(engine.cameraRig.setDistance(1e6) > 50000, 'planet view unlocks 50 km+ zoom');

    engine.sync(sc.sim, sc.session);
    for (const body of sc.sim.state.bodies.values()) {
      const elements = engine.getOrbitElements(body.id);
      assert.ok(elements?.valid, `body ${body.id} must have osculating elements in planet view`);
    }
    const focusElements = engine.getOrbitElements(sc.body.id);
    assert.equal(focusElements.kind, 'elliptic');
    assert.ok(engine.planetView.markers.get('periapsis').visible, 'the periapsis marker must be visible');
    assert.ok(engine.planetView.getTrailSamples(sc.body.id).length >= 1, 'a trail sample must be recorded');
    assert.ok(engine.planetView.orbitLines.size >= 1);
    assert.throws(() => engine.setViewMode('nope'), /unknown view mode/);
  } finally {
    engine.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------
// 4. Fast-forward feeds trail samples and refreshes the osculating elements.

test('S17 planet view records trails and elements during fast-forward', () => {
  const sc = scenario('orbit');
  const engine = makeEngine();
  try {
    engine.setViewMode('planet');
    engine.sync(sc.sim, sc.session);
    const before = engine.getOrbitElements(sc.body.id);
    assert.ok(before?.valid);
    const anomalyBefore = before.trueAnomalyRad;

    const result = fastForward(sc.session, {
      maxTicks: TICKS(60),
      onProgress: () => engine.planetView.recordSample(sc.sim),
    });
    assert.equal(result.ticksRun, TICKS(60));

    engine.sync(sc.sim, sc.session);
    const samples = engine.planetView.getTrailSamples(sc.body.id);
    assert.ok(samples.length > 5, `trail must accumulate samples during fast-forward, got ${samples.length}`);
    const moving = samples.some((sample) => norm([
      sample[0] - samples[0][0],
      sample[1] - samples[0][1],
      sample[2] - samples[0][2],
    ]) > 1);
    assert.ok(moving, 'fast-forward trail samples must span a real arc');

    const after = engine.getOrbitElements(sc.body.id);
    assert.ok(after?.valid, 'elements must refresh after fast-forward');
    assert.ok(Math.abs(after.trueAnomalyRad - anomalyBefore) > 1e-3,
      `true anomaly must advance, ${anomalyBefore} -> ${after.trueAnomalyRad}`);
    assert.ok(engine.getStats().orbitKind === 'elliptic');
  } finally {
    engine.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------
// 5. Governance: frozen mode registries and a standalone planet-view factory.

test('S17 registries are frozen and planet-view works without the master engine', () => {
  assert.equal(CAMERA_MODES.length, 9);
  assert.deepEqual([...CAMERA_MODES], ['chase', 'pad', 'booster-follow', 'onboard', 'ground-tracking', 'droneship', 'orbit', 'free', 'cinematic']);
  assert.deepEqual([...VIEW_MODES], ['local', 'planet']);
  assert.ok(Object.isFrozen(CAMERA_MODES));
  assert.ok(Object.isFrozen(VIEW_MODES));

  const planetView = createPlanetView({ THREE, scene: new Scene() });
  assert.equal(planetView.viewMode, 'local');
  assert.equal(planetView.setViewMode('planet'), 'planet');
  assert.equal(planetView.orbitGroup.visible, true);
  assert.ok(Object.isFrozen(planetView.viewModes));
  planetView.dispose();
});
