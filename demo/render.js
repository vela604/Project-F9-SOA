// S16/S17 render-core demo: F9B5 standing on the pad at the launch site, drawn by the real render
// modules with the real vehicle data. This is a verification harness for the render core, not the
// sim UI (S18) or the base scenery (S21): no simulation is stepped and no panels are built.
//
// S17 adds the camera rig registry, the constrained local view (drag/wheel) and the planet view
// (arrows, trail, osculating orbit, ground/atmosphere markers).

import * as quat from '../src/math/quat.js';
import * as mat3 from '../src/math/mat3.js';
import { earthRotationAngle, siteToEci, siteToEciVelocity, siteToEciVector } from '../src/frames/frames.js';
import { buildVehicle } from '../src/vehicle/stack-builder.js';
import { createSitesRegistry } from '../src/world/sites.js';
import { createEphemeris } from '../src/world/ephemeris.js';
import { createRenderWorld, createRenderer, startRenderLoop } from '../src/render/scene.js';
import { CAMERA_RIG_IDS, applyCameraPose, siteFrameAtEci } from '../src/render/camera-rigs.js';
import { createLocalView } from '../src/render/local-view.js';

const DATA = {
  vehicles: '/data/vehicles/f9-vehicles.json',
  structures: '/data/parts/f9b5-structures.json',
  sites: '/data/sites.json',
};

const params = new URLSearchParams(location.search);
const quality = params.get('quality') ?? 'low';
const requestedMode = params.get('camera') ?? 'pad';
const modeIsRig = CAMERA_RIG_IDS.includes(requestedMode);
let mode = requestedMode === 'local' || modeIsRig ? requestedMode : 'pad';

function fail(error) {
  const box = document.getElementById('error');
  box.style.display = 'grid';
  box.querySelector('pre').textContent = `render demo: ${error?.stack ?? error}`;
  console.error(error);
}

async function loadJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

function syncCameraButtons() {
  for (const button of document.querySelectorAll('button[data-camera]')) {
    button.setAttribute('aria-pressed', String(button.dataset.camera === mode));
  }
  const planetButton = document.querySelector('button[data-planet]');
  planetButton?.setAttribute('aria-pressed', String(world?.planet.visible === true));
}

let world = null;

async function main() {
  const [vehicles, structures, sitesJson] = await Promise.all([
    loadJson(DATA.vehicles),
    loadJson(DATA.structures),
    loadJson(DATA.sites),
  ]);
  const built = buildVehicle(vehicles, 'f9b5', { structureDefinitions: structures.parts });
  const siteEntry = createSitesRegistry(sitesJson).get('launch-f9-fl');
  const site = siteEntry.frame;
  const theta = earthRotationAngle(0, 0);
  // The body state is the centre of mass; lift it so the root (engine plane) sits on the pad.
  const com = built.assembly.massProperties().centerOfMass;
  const enu = Float64Array.of(0, 0, com[2]);
  const r = siteToEci(new Float64Array(3), site, enu, theta);
  const v = siteToEciVelocity(new Float64Array(3), site, new Float64Array(3), enu, theta);

  // Body attitude: body +Z up, +X east, +Y north (the core's pad convention).
  const c1 = siteToEciVector(new Float64Array(3), site, Float64Array.of(1, 0, 0), theta);
  const c2 = siteToEciVector(new Float64Array(3), site, Float64Array.of(0, 1, 0), theta);
  const c3 = siteToEciVector(new Float64Array(3), site, Float64Array.of(0, 0, 1), theta);
  const q = quat.fromMat3(new Float64Array(4), mat3.fromColumns(new Float64Array(9), c1, c2, c3));

  // comRoot keeps the mesh group on the root (aft) plane: the renderer places the root at
  // r - R(q) comRoot, so the vehicle stands on the pad instead of floating one COM above it.
  const body = { id: 'f9b5', assembly: built.assembly, r, v, q, comRoot: com, legsDeploy: 0 };
  const bodies = new Map([[body.id, body]]);
  const siteEci = siteFrameAtEci(site, theta);

  const canvas = document.getElementById('view');
  const { renderer, pixelRatio } = createRenderer({ canvas, quality, devicePixelRatio: window.devicePixelRatio });
  world = createRenderWorld({ quality, ephemeris: createEphemeris({ jd0: 2451545 }) });
  world.resize(window.innerWidth, window.innerHeight, renderer);
  world.setCameraContext({ site: siteEci });
  world.setCameraRig(mode === 'local' ? null : mode);
  world.sync({ bodies, tick: 0, camera: world.camera });

  // Local view: a constrained orbit camera around the vehicle (drag + wheel).
  const local = createLocalView({ distanceM: 160, maxDistanceM: 1500, azimuthRad: Math.PI * 0.75, elevationRad: 0.2 });

  const hud = document.getElementById('hud');
  let fpsFrames = 0;
  let fpsTime = performance.now();
  let fps = 0;

  // Debug handle for the render-core check (read-only inspection from the browser console).
  window.__f9Render = { world, bodies, body, camera: world.camera, renderer, built, local, getMode: () => mode };

  const loop = startRenderLoop({
    renderer,
    world,
    onFrame: ({ timeS }) => {
      world.setCameraContext({ site: siteEci, timeS });
      world.sync({ bodies, tick: 0, camera: world.camera });
      if (mode === 'local') applyCameraPose(world.camera, local.pose({ focus: world.origin.focus }));
      fpsFrames += 1;
      const now = performance.now();
      if (now - fpsTime > 500) {
        fps = (fpsFrames * 1000) / (now - fpsTime);
        fpsFrames = 0;
        fpsTime = now;
        const description = world.describe();
        const planet = world.planet.describe();
        hud.innerHTML = [
          `<b>F9B5 · pad</b>`,
          `camera: ${mode}${mode === 'local' ? ` · ${local.distanceM.toFixed(0)} m${' · drag/wheel'}` : ''}`,
          `planet view: ${planet.visible ? `on · ${planet.bodies} body · ${planet.trailPoints} trail points` : 'off'}`,
          `quality: ${quality} · pixel ratio ${pixelRatio.toFixed(2)}`,
          `parts: ${description.meshes} meshes · ${description.triangles.toLocaleString()} triangles`,
          `bodies: ${description.bodies} · focus: ${description.focusBodyId}`,
          `fps: ${fps.toFixed(0)} · t=${timeS.toFixed(1)}s`,
        ].join('<br>');
      }
    },
  });

  function setMode(next) {
    mode = next;
    world.clearCameraRig();
    if (next !== 'local') world.setCameraRig(next);
    syncCameraButtons();
  }
  syncCameraButtons();

  window.addEventListener('resize', () => world.resize(window.innerWidth, window.innerHeight, renderer));
  window.addEventListener('beforeunload', () => {
    loop.stop();
    world.dispose();
    renderer.dispose();
  });

  document.getElementById('controls').addEventListener('click', (event) => {
    const target = event.target;
    const nextQuality = target?.dataset?.quality;
    if (nextQuality && nextQuality !== quality) {
      const url = new URL(location.href);
      url.searchParams.set('quality', nextQuality);
      location.href = url.toString();
      return;
    }
    const nextCamera = target?.dataset?.camera;
    if (nextCamera) {
      setMode(nextCamera);
      return;
    }
    if (target?.dataset?.planet) {
      world.planet.setVisible(!world.planet.visible);
      syncCameraButtons();
    }
  });

  // Local view input: one-finger/left-drag orbits, wheel/pinch zooms (both clamped).
  let drag = null;
  canvas.addEventListener('pointerdown', (event) => {
    if (mode !== 'local') return;
    drag = { x: event.clientX, y: event.clientY };
    canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener('pointermove', (event) => {
    if (!drag || mode !== 'local') return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    drag = { x: event.clientX, y: event.clientY };
    local.orbit(-dx * 0.006, dy * 0.004);
  });
  canvas.addEventListener('pointerup', () => { drag = null; });
  canvas.addEventListener('pointercancel', () => { drag = null; });
  canvas.addEventListener('wheel', (event) => {
    if (mode !== 'local') return;
    event.preventDefault();
    local.zoomBy(Math.exp(event.deltaY * 0.0012));
  }, { passive: false });
}

main().catch(fail);
