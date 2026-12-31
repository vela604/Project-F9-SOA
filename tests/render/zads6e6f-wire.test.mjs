// ZADS-6E + ZADS-6F integration wire: spectator viewpoints / telephoto tracking / read-only
// interpolation / acoustic shake and the flight.html audio + viewpoints wiring.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, assert } from '../harness.mjs';
import { EARTH } from '../../src/config/constants.js';
import { earthRotationAngle, siteToEci } from '../../src/frames/frames.js';
import { createFloatingOrigin } from '../../src/render/floating-origin.js';
import { CAMERA_MODES, createCameraRig } from '../../src/render/cameras.js';
import { createRenderEngine } from '../../src/render/scene.js';
import { createScenario } from '../../src/sim/scenarios.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';
import { hashState } from '../../src/sim/state.js';
import { createEphemeris } from '../../src/world/ephemeris.js';
import { loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { findImports } from '../../tools/check-boundaries.mjs';
import { THREE } from './three-stub.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const load = (name) => JSON.parse(readFileSync(path.join(ROOT, 'data', name), 'utf8'));
const SITES = loadSitesFile();
const VIEWPOINTS = load('viewpoints.json');
const DATA = loadVehicleData();

function makeSimBody({ r, v = [0, 0, 0] } = {}) {
  const state = {
    tick: 0,
    theta0: 0,
    bodies: new Map([[
      'f9b5',
      {
        id: 'f9b5',
        r: Float64Array.from(r),
        v: Float64Array.from(v),
        q: Float64Array.from([1, 0, 0, 0]),
        w: Float64Array.from([0, 0, 0]),
        mass: 500000,
        comRoot: Float64Array.from([0, 0, 0]),
        inertia: Float64Array.from([1, 0, 0, 0, 1, 0, 0, 0, 1]),
      },
    ]]),
  };
  return { sim: { state }, body: state.bodies.get('f9b5') };
}

function bodyAtSite(siteId) {
  const site = SITES.get(siteId);
  const theta = earthRotationAngle(0, 0);
  const r = siteToEci(new Float64Array(3), site.frame, Float64Array.of(0, 0, 0), theta);
  return makeSimBody({ r });
}

function makeRig({ viewpoints = VIEWPOINTS, sim, body, initialMode = 'chase' } = {}) {
  const camera = new THREE.PerspectiveCamera(55, 16 / 9, 0.2, 5e8);
  const origin = createFloatingOrigin();
  if (body) origin.setOrigin(body.r);
  const rig = createCameraRig({
    camera,
    origin,
    sites: SITES,
    viewpoints,
    initialMode,
  });
  return { camera, origin, rig, sim, body };
}

test('spectator viewpoint hard-cuts on frame 1, preserves orbit state and restores mode/near', () => {
  const beforeModes = [...CAMERA_MODES];
  const { rig, camera, sim, body } = makeRig({
    ...bodyAtSite('launch-f9-fl'),
    initialMode: 'orbit',
  });
  const vp = rig.listViewpoints().find((entry) => entry.id === 'pad-remote-f9') ?? rig.listViewpoints()[0];
  assert.ok(vp, 'viewpoints resolve from data/viewpoints.json');
  const yawBefore = rig.state.yaw;
  const pitchBefore = rig.state.pitch;
  const distanceBefore = rig.state.distance;

  rig.setViewpoint(vp.id);
  assert.equal(rig.getViewpoint()?.id, vp.id);
  const first = rig.update(sim, body, { dtS: 1 / 60, timeS: 0 });
  assert.equal(first.activeViewpointId, vp.id);
  assert.equal(typeof first.belowHorizon, 'boolean');
  assert.ok(Math.abs(camera.fov - first.zoomFovDeg) < 1e-9, 'first frame resets the zoom spring (hard cut)');
  assert.ok(camera.near > 0.2, 'telephoto near plane is raised');
  assert.equal(rig.state.yaw, yawBefore, 'spectator never mutates yaw');
  assert.equal(rig.state.pitch, pitchBefore, 'spectator never mutates pitch');
  assert.equal(rig.state.distance, distanceBefore, 'spectator never mutates distance');
  assert.deepEqual([...CAMERA_MODES], beforeModes, 'all nine camera modes remain intact');
  assert.equal(CAMERA_MODES.length, 9);

  // Wheel/pinch changes fillMultiplier only, never state.distance.
  const canvas = {
    style: {},
    listeners: {},
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
    removeEventListener() {},
  };
  const withCanvas = createCameraRig({
    camera: new THREE.PerspectiveCamera(55, 16 / 9, 0.2, 5e8),
    origin: createFloatingOrigin(),
    sites: SITES,
    canvas,
    viewpoints: VIEWPOINTS,
  });
  withCanvas.setViewpoint(vp.id);
  const distance0 = withCanvas.state.distance;
  canvas.listeners.wheel[0]({ deltaY: -120, preventDefault() {} });
  assert.ok(withCanvas.fillMultiplier > 1.0, 'wheel adjusts fill multiplier');
  assert.equal(withCanvas.state.distance, distance0, 'pixel gestures never mutate state.distance');

  rig.setViewpoint(null);
  assert.equal(rig.getViewpoint(), null);
  assert.equal(camera.near, 0.2, 'leaving spectator restores the default near plane');
  const restored = rig.update(sim, body, { dtS: 1 / 60 });
  assert.equal(restored.mode, 'orbit', 'leaving spectator restores the active CAMERA_MODES mode');
  assert.equal(restored.activeViewpointId, null);
  assert.equal(rig.mode, 'orbit');
});

test('audio listener state reports ground / onboard / cinematic from viewpoints and modes', () => {
  const engine = createRenderEngine({
    THREE,
    canvas: {},
    quality: 'low',
    ephemeris: createEphemeris(),
    sites: SITES,
    viewpoints: VIEWPOINTS,
  });
  const sc = createScenario('pad-ready', { data: DATA, sites: SITES });
  try {
    engine.setFocusBody(sc.body.id);
    engine.sync(sc.sim, sc.session);
    const vp = engine.listViewpoints()[0];
    engine.setViewpoint(vp.id);
    engine.sync(sc.sim, sc.session, { dtS: 1 / 60, timeS: 0 });
    const ground = engine.getAudioListenerState();
    assert.equal(ground.mode, 'ground');
    assert.equal(ground.posEcef.length, 3);
    assert.ok(ground.posEcef.every(Number.isFinite));
    assert.ok(Math.hypot(...ground.posEcef) > 6e6);

    engine.setViewpoint(null);
    engine.setCameraMode('onboard');
    engine.sync(sc.sim, sc.session);
    assert.equal(engine.getAudioListenerState().mode, 'onboard');

    engine.setCameraMode('chase');
    engine.sync(sc.sim, sc.session);
    assert.equal(engine.getAudioListenerState().mode, 'cinematic');
  } finally {
    engine.dispose();
  }
});

test('read-only render interpolation moves the spectator target linearly without mutating state', () => {
  const site = SITES.get('launch-f9-fl');
  const theta = earthRotationAngle(0, 0);
  const r = siteToEci(new Float64Array(3), site.frame, Float64Array.of(0, 0, 0), theta);
  const base = makeSimBody({ r, v: [100, -20, 5] });
  const lookAtAcc = (interpAccS) => {
    const ctx = makeRig(base);
    const vp = ctx.rig.listViewpoints().find((entry) => entry.id === 'cape-press-f9') ?? ctx.rig.listViewpoints()[0];
    const rBefore = [...ctx.body.r];
    const hashBefore = hashState(ctx.sim.state);
    ctx.rig.setViewpoint(vp.id);
    ctx.rig.update(ctx.sim, ctx.body, { dtS: 1 / 60, interpAccS, timeS: 0 });
    assert.deepEqual([...ctx.body.r], rBefore, 'body.r is not mutated');
    assert.equal(hashState(ctx.sim.state), hashBefore, 'hashState remains bit-identical');
    return [ctx.camera.lookTarget.x, ctx.camera.lookTarget.y, ctx.camera.lookTarget.z];
  };
  const baseLook = lookAtAcc(0);
  const lookA = lookAtAcc(0.006);
  const lookB = lookAtAcc(0.012);
  const da = [lookA[0] - baseLook[0], lookA[1] - baseLook[1], lookA[2] - baseLook[2]];
  const db = [lookB[0] - baseLook[0], lookB[1] - baseLook[1], lookB[2] - baseLook[2]];
  assert.ok(Math.hypot(...da) > 0.1, 'interpolation advances the camera target');
  for (let i = 0; i < 3; i += 1) {
    assert.ok(Math.abs(db[i] - 2 * da[i]) < 1e-6, 'target offset is linear in interpAccS');
  }
});

test('acoustic shake rotates the spectator lens and is disabled by reducedMotion', () => {
  const run = ({ shake, reducedMotion = false }) => {
    const ctx = makeRig(bodyAtSite('launch-f9-fl'));
    const vp = ctx.rig.listViewpoints().find((entry) => entry.id === 'pad-remote-f9') ?? ctx.rig.listViewpoints()[0];
    ctx.rig.setViewpoint(vp.id);
    const out = ctx.rig.update(ctx.sim, ctx.body, {
      dtS: 1 / 60,
      timeS: 0.37,
      acousticShakeLevel: shake,
      reducedMotion,
    });
    return { out, look: [ctx.camera.lookTarget.x, ctx.camera.lookTarget.y, ctx.camera.lookTarget.z] };
  };
  const quiet = run({ shake: 0 });
  const shaken = run({ shake: 0.9 });
  const reduced = run({ shake: 0.9, reducedMotion: true });
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  assert.ok(dist(quiet.look, shaken.look) > 1e-6, 'acousticShakeLevel rotates the camera target');
  assert.ok(dist(quiet.look, reduced.look) < 1e-9, 'reducedMotion suppresses acoustic shake exactly');
  assert.equal(quiet.out.fov, shaken.out.fov);
});

test('render never imports UI and flight.html wires viewpoints + retarded-time audio + interpolation', () => {
  const walk = (dir) => {
    const out = [];
    for (const entry of readdirSync(dir)) {
      const abs = path.join(dir, entry);
      if (statSync(abs).isDirectory()) out.push(...walk(abs));
      else if (/\.(?:mjs|js)$/.test(entry)) out.push(abs);
    }
    return out;
  };
  const uiRoot = path.join(ROOT, 'src', 'ui') + path.sep;
  for (const file of walk(path.join(ROOT, 'src', 'render'))) {
    const source = readFileSync(file, 'utf8');
    for (const entry of findImports(source)) {
      assert.ok(entry.specifier !== null, `${path.relative(ROOT, file)}:${entry.line} literal import`);
      const resolved = path.resolve(path.dirname(file), entry.specifier);
      assert.ok(!resolved.startsWith(uiRoot), `${path.relative(ROOT, file)}:${entry.line} must not import src/ui/`);
    }
  }

  const html = readFileSync(path.join(ROOT, 'web/legacy/flight.html'), 'utf8');
  assert.ok(html.includes('../data/viewpoints.json'), 'flight.html loads viewpoints.json');
  assert.ok(html.includes('viewpoints,'), 'viewpoints passed into createRenderEngine');
  assert.ok(html.includes('../src/ui/audio/source-adapter.js'), 'flight.html imports the audio source adapter');
  assert.ok(html.includes('../src/ui/audio/engine.js'), 'flight.html imports the audio engine');
  assert.ok(html.includes('createSimAudioSourceAdapter'), 'adapter instantiated');
  assert.ok(html.includes('createRocketAudioEngine'), 'audio engine instantiated');
  assert.ok(html.includes('acousticShakeLevel'), 'acousticShakeLevel fed into engine.sync');
  assert.ok(html.includes('interpAccS'), 'interpAccS fed into engine.sync');
  assert.ok(html.includes('getRenderAlphaS'), 'render alpha read from controller');
  assert.ok(html.includes('getAudioListenerState'), 'listener state read from render engine');
  assert.ok(html.includes('audioEngine'), 'audioEngine exposed on flightApp');
  assert.ok(html.includes('pointerdown'), 'one-time gesture unlock listener present');
});
