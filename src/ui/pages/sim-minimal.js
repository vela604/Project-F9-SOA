// sim-minimal (S21, Plan §9.1): dark, public-style telemetry view.
//
// The same simulation world and render core as sim-full, with no panels: T+, altitude, speed, mass,
// stage status, clean cameras and resolution options. The only control is a launch button (release
// clamps + ignite stage 1), a pause/step and the camera set, matching the "minimal telemetry" brief.

import { earthRotationAngle } from '../../frames/frames.js';
import { CAMERA_RIG_INFO, CAMERA_RIG_IDS, siteFrameAtEci } from '../../render/camera-rigs.js';
import { createRenderer, createRenderWorld, startRenderLoop } from '../../render/scene.js';
import { createSceneryView } from '../../render/scenery.js';
import { createEphemeris } from '../../world/ephemeris.js';
import { createSitesRegistry } from '../../world/sites.js';
import { createCommandDeck } from '../command-deck.js';
import { button, el, num, select } from '../dom.js';
import { missionContext, resolveRun } from '../mission.js';
import { createSimWorld } from '../sim-world.js';
import { createTimePanel } from '../time-panel.js';

const DATA = Object.freeze({
  vehicles: '/data/vehicles/f9-vehicles.json',
  structures: '/data/parts/f9b5-structures.json',
  sites: '/data/sites.json',
});

function fail(error) {
  const box = document.getElementById('error');
  box.style.display = 'grid';
  box.querySelector('pre').textContent = `sim-minimal: ${error?.stack ?? error}`;
  console.error(error);
}

async function loadJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

function missionTime(seconds) {
  const sign = seconds < 0 ? '-' : '+';
  const total = Math.abs(seconds);
  const minutes = Math.floor(total / 60);
  const rest = total - minutes * 60;
  return `T${sign}${String(minutes).padStart(2, '0')}:${rest.toFixed(1).padStart(4, '0')}`;
}

async function main() {
  const params = new URLSearchParams(location.search);
  const [vehiclesJson, structuresJson, sitesJson] = await Promise.all([
    loadJson(DATA.vehicles),
    loadJson(DATA.structures),
    loadJson(DATA.sites),
  ]);
  const sites = createSitesRegistry(sitesJson);
  const mission = missionContext(params);
  const run = resolveRun(params, { data: vehiclesJson, sites, mission });
  const { vehicleId, siteId, scenarioId, data } = run;
  const quality = params.get('quality') ?? 'low';

  const world = createSimWorld({
    data,
    structures: structuresJson.parts,
    sites,
    vehicleId,
    siteId,
    scenarioId,
  });
  const time = createTimePanel({ sim: world.sim });
  let launched = false;

  const canvas = document.getElementById('view');
  const { renderer } = createRenderer({ canvas, quality, devicePixelRatio: window.devicePixelRatio });
  const renderWorld = createRenderWorld({ quality, ephemeris: createEphemeris() });
  renderWorld.resize(window.innerWidth, window.innerHeight, renderer);
  const scenery = createSceneryView({ scene: renderWorld.scene, sites, quality });

  const state = { cameraMode: 'pad', planet: false };
  const controls = document.getElementById('controls');
  function setCamera(mode) {
    if (!CAMERA_RIG_IDS.includes(mode)) return;
    renderWorld.setCameraRig(mode);
    state.cameraMode = mode;
    renderControls();
  }

  function deck() {
    const body = world.bodyFor(vehicleId);
    return createCommandDeck({
      assembly: body.assembly,
      bodyId: body.id,
      send: (type, payload, options) => world.bus.send(type, payload, options),
    });
  }

  function launch() {
    if (launched) return;
    try {
      const commandDeck = deck();
      if (world.bodyFor(vehicleId).constraint) commandDeck.releaseClamps();
      const stages = commandDeck.stages();
      if (stages.length > 0) commandDeck.igniteStage(stages[0].stage, 1);
      launched = true;
      time.resume();
      setCamera('chase');
      document.getElementById('status').textContent = 'engines ignited';
    } catch (error) {
      document.getElementById('status').textContent = error.message;
    }
    renderControls();
  }

  function renderControls() {
    const paused = time.status().paused;
    controls.replaceChildren(
      button(launched ? 'Flying' : 'Launch', launch, { disabled: launched }),
      el('span', { class: 'sep' }),
      button(paused ? 'Resume' : 'Pause', () => { time.togglePause(); renderControls(); }),
      button('Step', () => { time.step(); }),
      select({
        options: time.scales().map((scale) => ({ value: String(scale), label: `${scale}x` })),
        value: String(time.status().scale),
        onChange: (value) => { time.setScale(Number(value)); },
      }),
      el('span', { class: 'sep' }),
      ...CAMERA_RIG_IDS.filter((id) => ['pad', 'chase', 'onboard', 'ground', 'orbit', 'cinematic'].includes(id)).map((id) => button(CAMERA_RIG_INFO[id].label, () => setCamera(id), {
        'aria-pressed': String(state.cameraMode === id),
      })),
      button('Planet', () => {
        state.planet = renderWorld.planet.setVisible(!renderWorld.planet.visible);
        renderControls();
      }, { 'aria-pressed': String(state.planet) }),
      el('span', { class: 'sep' }),
      select({
        options: ['low', 'medium', 'high'].map((id) => ({ value: id, label: id })),
        value: quality,
        onChange: (value) => {
          const url = new URL(location.href);
          url.searchParams.set('quality', value);
          location.href = url.toString();
        },
      }),
    );
  }
  setCamera('pad');
  renderControls();

  document.getElementById('vehicle').textContent = vehicleId.toUpperCase();
  document.getElementById('mission').textContent = mission?.mission?.name
    ? mission.mission.name.toUpperCase()
    : `FALCON 9 · ${siteId.toUpperCase()}`;

  function hud() {
    const body = world.bodyFor(vehicleId);
    const flight = world.flight(vehicleId);
    document.getElementById('clock').textContent = missionTime(time.status().seconds);
    document.getElementById('state').textContent = time.status().paused ? 'HOLD' : (launched ? 'FLIGHT' : 'READY');
    document.getElementById('alt').textContent = num(flight.altitudeM / 1000, 1);
    document.getElementById('speed').textContent = num(flight.speedMps, 0);
    document.getElementById('vs').textContent = num(flight.verticalSpeedMps, 0);
    document.getElementById('mass').textContent = num((world.bodies().size > 1 ? flight.massKg ?? body.mass : body.mass) / 1000, 0);
    const stages = new Set();
    for (const part of body.assembly?.nodes?.values?.() ?? []) {
      if (part.capabilities?.stage) stages.add(part.capabilities.stage);
    }
    const bodies = world.bodies().size;
    document.getElementById('stage').textContent = bodies > 1
      ? `${bodies} BODIES · ${[...stages].join(' + ').toUpperCase()}`
      : `${[...stages].join(' + ').toUpperCase() || 'VEHICLE'}`;
  }

  let lastHud = 0;
  const loop = startRenderLoop({
    renderer,
    world: renderWorld,
    onFrame: ({ dtS }) => {
      if (!document.hidden) time.advance(Math.min(dtS, 0.25));
      const tick = world.sim.state.tick;
      const theta = earthRotationAngle(tick, world.sim.state.theta0);
      renderWorld.setCameraContext({ site: siteFrameAtEci(world.site, theta), timeS: tick / 1 });
      scenery.sync({ origin: renderWorld.origin, theta });
      renderWorld.sync({ bodies: world.bodies(), focusBodyId: vehicleId, tick, camera: renderWorld.camera });
      const now = performance.now();
      if (now - lastHud > 100) {
        lastHud = now;
        hud();
      }
    },
  });

  window.addEventListener('resize', () => renderWorld.resize(window.innerWidth, window.innerHeight, renderer));
  window.addEventListener('beforeunload', () => {
    loop.stop();
    scenery.dispose();
    renderWorld.dispose();
    renderer.dispose();
  });

  window.__f9Minimal = { world, renderWorld, time, state };
}

main().catch(fail);
