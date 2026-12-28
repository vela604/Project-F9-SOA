// sim-minimal boot and shell, plus live audio and smooth sub-tick rendering.
import * as THREE from 'three';
import { createScenario } from '../src/sim/scenarios.js';
import { createSitesRegistry } from '../src/world/sites.js';
import { loadSitesData } from '../src/world/sites-store.js';
import { createEphemeris, julianDate } from '../src/world/ephemeris.js';
import { createRenderEngine } from '../src/render/scene.js';
import { createMissionController } from '../src/ui/controller.js';
import { mountMinimalShell } from '../src/ui/minimal-shell.js';
import { loadLaunchHandoff, createControllerFromHandoff } from '../src/ui/fleet/mission-store.js';
import { loadZadsFont } from '../src/ui/zads-font.js';

import { createSimAudioSourceAdapter, extractListenerEcef } from '../src/ui/audio/source-adapter.js';
import { createRocketAudioEngine } from '../src/ui/audio/engine.js';
import { loadHardwareOverrides } from '../src/config/hardware-specs.js';
import { SIM_HZ } from '../src/config/constants.js';

const canvas = document.getElementById('view');
const root = document.getElementById('ui');

async function readJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

const safeStorage = {
  getItem(key) { try { return globalThis.localStorage?.getItem(key) ?? null; } catch { return null; } },
  setItem(key, value) { try { globalThis.localStorage?.setItem(key, value); } catch { /* private mode */ } },
};

loadHardwareOverrides(safeStorage);
const vehicleId = new URLSearchParams(location.search).get('vehicle') === 'fh' ? 'fh' : 'f9b5';
const vehicleName = vehicleId === 'fh' ? 'FALCON HEAVY' : 'FALCON 9';

const [, vehicles, structuresFile, sitesFile] = await Promise.all([
  loadZadsFont(),
  readJson('../data/vehicles/f9-vehicles.json'),
  readJson('../data/parts/f9b5-structures.json'),
  readJson('../data/sites.json'),
]);
const data = { vehicles, structures: structuresFile.parts };
const sites = createSitesRegistry(loadSitesData(sitesFile, safeStorage));
const ephemeris = createEphemeris({ jd0: julianDate(2026, 6, 21, 15, 0, 0) });

let engine;
try {
  engine = createRenderEngine({
    THREE,
    canvas,
    quality: 'high',
    ephemeris,
    sites,
    earthTextureUrl: '../data/textures/earth-day.jpg',
    earthNightUrl: '../data/textures/earth-night.jpg',
    sceneryOptions: { enabled: true, showoffVehicles: true, cullAltitudeM: 150000 },
  });
} catch (error) {
  document.body.insertAdjacentHTML('beforeend', `<pre style="position:fixed;inset:60px 10px auto;z-index:99;color:#ff8787;white-space:pre-wrap">${String(error?.message ?? error)}</pre>`);
  throw error;
}

const launch = new URLSearchParams(location.search).get('launch');
let controller, scenario, missionTitle;

if (launch === '1') {
  const handoff = loadLaunchHandoff(safeStorage);
  controller = createControllerFromHandoff(handoff, { sites, renderEngine: engine, ephemeris });
  missionTitle = `FALCON 9 · ${String(handoff.missionName ?? 'LAUNCH').toUpperCase()}`;
} else {
  scenario = createScenario('pad-ready', { data, sites, vehicleId, ephemeris });
  controller = createMissionController({ scenario, data, sites, renderEngine: engine });
  missionTitle = `${vehicleName} · LAUNCH`;
}

engine.setCameraMode('cinematic');
engine.setFocusBody(controller.session.activeBodyId ?? scenario?.body?.id ?? null);
engine.sync(controller.sim, controller.session);

const shell = mountMinimalShell({
  root,
  controller,
  renderEngine: engine,
  initialMissionTitle: missionTitle,
});

// Same controls as sim-minimal; only the page links point at the Z2 workbench pages.
const pages = { 'sim-full.html': 'simulation.html', 'fleet.html': 'zads-fleet.html', 'bases.html': 'zads-bases.html' };
for (const link of root.querySelectorAll('.minimal-link')) {
  link.href = pages[link.getAttribute('href')] ?? link.href;
}
const home = Object.assign(document.createElement('a'), { className: 'minimal-btn minimal-link', href: 'index.html', textContent: 'Home' });
root.querySelector('.minimal-view-nav')?.prepend(home);

const audioAdapter = createSimAudioSourceAdapter();
const audio = createRocketAudioEngine();
let muted = false;
const soundBtn = Object.assign(document.createElement('button'), { type: 'button', className: 'minimal-btn pro-sound', textContent: 'Sound off' });
root.querySelector('.minimal-controls').prepend(soundBtn);
const showSound = () => { soundBtn.textContent = audio.getStatus().unlocked && !muted ? 'Sound on' : 'Sound off'; };
soundBtn.addEventListener('click', async () => {
  muted = audio.getStatus().unlocked && !muted;
  audio.setMuted(muted);
  if (!muted) await audio.unlock();
  showSound();
});
// Mobile browsers only start audio after a tap.
const unlock = (event) => {
  if (muted || event.target === soundBtn || audio.getStatus().unlocked) return;
  audio.unlock().then(showSound, () => {});
};
for (const type of ['pointerup', 'touchend', 'click', 'keydown']) {
  window.addEventListener(type, unlock, { capture: true, passive: true });
}
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

const resize = () => {
  engine.resize(canvas.clientWidth || window.innerWidth, canvas.clientHeight || window.innerHeight);
};
window.addEventListener('resize', resize);
resize();

let lastFrameMs = performance.now();
document.addEventListener('visibilitychange', () => {
  lastFrameMs = performance.now();
  if (document.hidden && !controller.paused) {
    controller.pause();
  }
});
function frame(now) {
  if (document.hidden) {
    lastFrameMs = now;
    requestAnimationFrame(frame);
    return;
  }
  const dt = Math.min(0.25, Math.max(0, (now - lastFrameMs) / 1000));
  lastFrameMs = now;
  try {
    controller.advanceFrame(dt, { sync: false });
    audio.record(audioAdapter.extract(controller.sim, controller.session));
    const timeS = controller.sim.state.tick / SIM_HZ;
    const bodyId = controller.getUiState().controlledBodyId;
    const listener = extractListenerEcef({ ...engine.getAudioListenerState(), bodyId }, controller.sim) ?? {};
    const sound = audio.update({
      simTimeS: timeS, ...listener, onboardBodyId: listener.onboardBodyId ?? bodyId,
      cinematicFx: engine.quality?.preset ?? 'medium', warp: controller.timeScale,
      paused: controller.paused, userMuted: muted,
    });
    engine.sync(controller.sim, controller.session, {
      dtS: dt, timeS, timeScale: controller.timeScale,
      interpAccS: controller.getRenderAlphaS(),
      acousticShakeLevel: sound.shakeLevel,
      reducedMotion: reducedMotion.matches,
    });
  } catch (error) {
    window.f9ShowError?.(error);
    return;
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

window.simPro = { THREE, engine, controller, shell, scenario };
