// S16 render-core demo: F9B5 standing on the pad at the launch site, drawn by the real render
// modules with the real vehicle data. This is a verification harness for the render core, not the
// sim UI (S18) or the base scenery (S21): no simulation is stepped and no panels are built.

import * as quat from '../src/math/quat.js';
import * as mat3 from '../src/math/mat3.js';
import { earthRotationAngle, siteToEci, siteToEciVelocity, siteToEciVector } from '../src/frames/frames.js';
import { buildVehicle } from '../src/vehicle/stack-builder.js';
import { createSitesRegistry } from '../src/world/sites.js';
import { createEphemeris } from '../src/world/ephemeris.js';
import { createRenderWorld, createRenderer, startRenderLoop } from '../src/render/scene.js';

const DATA = {
  vehicles: '/data/vehicles/f9-vehicles.json',
  structures: '/data/parts/f9b5-structures.json',
  sites: '/data/sites.json',
};

const params = new URLSearchParams(location.search);
const quality = params.get('quality') ?? 'low';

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

  const body = { id: 'f9b5', assembly: built.assembly, r, v, q, legsDeploy: 0 };
  const bodies = new Map([[body.id, body]]);

  const canvas = document.getElementById('view');
  const { renderer, pixelRatio } = createRenderer({ canvas, quality, devicePixelRatio: window.devicePixelRatio });
  const world = createRenderWorld({ quality, ephemeris: createEphemeris({ jd0: 2451545 }) });
  world.resize(window.innerWidth, window.innerHeight, renderer);
  world.sync({ bodies, tick: 0, camera: world.camera });

  // Camera in the body frame (metres): behind and above the aft quarter, looking at the vehicle.
  const height = built.info.heightM;
  const cameraBody = Float64Array.of(95, -150, 42);
  const targetBody = Float64Array.of(0, 0, height * 0.45 - com[2]);
  const cameraEci = quat.rotate(new Float64Array(3), q, cameraBody);
  const targetEci = quat.rotate(new Float64Array(3), q, targetBody);
  const upEci = quat.rotate(new Float64Array(3), q, Float64Array.of(0, 0, 1));
  world.camera.position.set(cameraEci[0], cameraEci[1], cameraEci[2]);
  world.camera.up.set(upEci[0], upEci[1], upEci[2]);
  world.camera.lookAt(targetEci[0], targetEci[1], targetEci[2]);

  const hud = document.getElementById('hud');
  let fpsFrames = 0;
  let fpsTime = performance.now();
  let fps = 0;

  // Debug handle for the render-core check (read-only inspection from the browser console).
  window.__f9Render = { world, bodies, body, camera: world.camera, renderer, built };

  const loop = startRenderLoop({
    renderer,
    world,
    onFrame: ({ timeS }) => {
      world.sync({ bodies, tick: 0, camera: world.camera });
      fpsFrames += 1;
      const now = performance.now();
      if (now - fpsTime > 500) {
        fps = (fpsFrames * 1000) / (now - fpsTime);
        fpsFrames = 0;
        fpsTime = now;
        const description = world.describe();
        hud.innerHTML = [
          `<b>F9B5 · pad</b>`,
          `quality: ${quality} · pixel ratio ${pixelRatio.toFixed(2)}`,
          `parts: ${description.meshes} meshes · ${description.triangles.toLocaleString()} triangles`,
          `bodies: ${description.bodies} · focus: ${description.focusBodyId}`,
          `fps: ${fps.toFixed(0)} · t=${timeS.toFixed(1)}s`,
        ].join('<br>');
      }
    },
  });

  window.addEventListener('resize', () => world.resize(window.innerWidth, window.innerHeight, renderer));
  window.addEventListener('beforeunload', () => {
    loop.stop();
    world.dispose();
    renderer.dispose();
  });

  document.getElementById('controls').addEventListener('click', (event) => {
    const next = event.target?.dataset?.quality;
    if (!next || next === quality) return;
    const url = new URL(location.href);
    url.searchParams.set('quality', next);
    location.href = url.toString();
  });
}

main().catch(fail);
