// ZADS Simulation: boot and frame loop. The vehicle is driven only through the mission controller.
import { SIM_HZ } from '../../src/config/constants.js';
import { loadHardwareOverrides } from '../../src/config/hardware-specs.js';
import { createScenario } from '../../src/sim/scenarios.js';
import { createSitesRegistry } from '../../src/world/sites.js';
import { loadSitesData } from '../../src/world/sites-store.js';
import { loadViewpointsData } from '../../src/world/viewpoints-store.js';
import { createEphemeris, julianDate } from '../../src/world/ephemeris.js';
import { createRenderEngine } from '../../src/render/scene.js';
import { createPanelRegistry } from '../../src/ui/panel-registry.js';
import { DEFAULT_PANELS } from '../../src/ui/panels/index.js';
import { createLayoutManager } from '../../src/ui/layouts.js';
import { createMissionController } from '../../src/ui/controller.js';
import { mountControlRoom } from '../../src/ui/dom-shell.js';
import { loadLaunchHandoff, createControllerFromHandoff } from '../../src/ui/fleet/mission-store.js';
import { mountShell } from '../shared/z2-theme.js';
import { enhanceChrome } from './sim-chrome.js';
import { mountBubbles } from './sim-bubbles.js';
import { mountPopovers } from './sim-popovers.js';
import { mountFinPad } from './sim-finpad.js';
import { polishPanel } from './sim-polish.js';
import { isEarthFixed, onSpeedFrame } from './sim-honest.js';
import { mountTerms } from './sim-terms.js';
import { mountFloating } from './sim-float.js';
import { createSimAudio } from './sim-audio.js';
import { bindShortcuts } from './sim-shortcuts.js';
import { engineClusterPanel } from './panels/sim-panel-engines.js';
import { tankGaugePanel } from './panels/sim-panel-tanks.js';
import { honestHistory, stripChartPanel } from './panels/sim-panel-graphs.js';
import { spectatorPanel } from './panels/sim-panel-spectator.js';
import { flightDataPanel } from './panels/sim-panel-flightdata.js';
import { mountHonestHud, readoutsPanel } from './sim-telemetry.js';
import { honestBodiesPanel } from './panels/sim-panel-bodies.js';

const LAYOUT_KEY = 'f9soa.layout.simulation.v1';
const PHONE_BREAKPOINT_PX = 900;

const safeStorage = {
  getItem(key) { try { return globalThis.localStorage?.getItem(key) ?? null; } catch { return null; } },
  setItem(key, value) { try { globalThis.localStorage?.setItem(key, value); } catch { /* private mode */ } },
  removeItem(key) { try { globalThis.localStorage?.removeItem(key); } catch { /* private mode */ } },
};

async function readJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

/** The default panel set, with the fueling and graph panels upgraded in place. */
function buildRegistry() {
  const replacements = new Map([
    [tankGaugePanel.id, tankGaugePanel],
    [stripChartPanel.id, stripChartPanel],
    [readoutsPanel.id, readoutsPanel],
    [honestBodiesPanel.id, honestBodiesPanel],
  ]);
  const registry = createPanelRegistry();
  for (const panel of DEFAULT_PANELS) registry.register(replacements.get(panel.id) ?? polishPanel(panel));
  for (const panel of [engineClusterPanel, spectatorPanel, flightDataPanel]) registry.register(panel);
  return registry;
}

function createEngine(options) {
  try {
    return createRenderEngine(options);
  } catch (error) {
    window.f9ShowError?.(error);
    throw error;
  }
}

async function boot() {
  // Imported here so the module graph also loads under Node, where the CDN import map is absent.
  const THREE = await import('three');
  const canvas = document.getElementById('view');
  const root = document.getElementById('ui');
  await mountShell(document.querySelector('.z-top'), 'simulation.html');

  // Component Library overrides apply before any vehicle is built.
  loadHardwareOverrides(safeStorage);

  const [vehicles, structuresFile, sitesFile, viewpointsFile] = await Promise.all([
    readJson('../data/vehicles/f9-vehicles.json'),
    readJson('../data/parts/f9b5-structures.json'),
    readJson('../data/sites.json'),
    readJson('../data/viewpoints.json'),
  ]);
  const data = { vehicles, structures: structuresFile.parts };
  const sites = createSitesRegistry(loadSitesData(sitesFile, safeStorage));
  const ephemeris = createEphemeris({ jd0: julianDate(2026, 6, 21, 15, 0, 0) });
  const engine = createEngine({
    THREE,
    canvas,
    quality: 'medium',
    ephemeris,
    sites,
    viewpoints: loadViewpointsData(viewpointsFile, safeStorage),
    earthTextureUrl: '../data/textures/earth-day.jpg',
    earthNightUrl: '../data/textures/earth-night.jpg',
  });

  const params = new URLSearchParams(location.search);
  let controller = null;
  let handoffProblem = '';
  if (params.get('launch') === '1') {
    try {
      controller = createControllerFromHandoff(loadLaunchHandoff(safeStorage), { sites, renderEngine: engine, ephemeris });
    } catch (error) {
      handoffProblem = `Launch handoff not loaded (${error.message}). Flying the default pad scenario.`;
    }
  }
  if (!controller) {
    const vehicleId = ['f9b5', 'fh', 'legacy'].includes(params.get('vehicle')) ? params.get('vehicle') : 'f9b5';
    const scenario = createScenario(params.get('scenario') || 'pad-ready', { data, sites, vehicleId, ephemeris });
    controller = createMissionController({ scenario, data, sites, renderEngine: engine });
  }

  const registry = buildRegistry();
  const layout = createLayoutManager(registry, {
    storage: safeStorage,
    storageKey: LAYOUT_KEY,
    mobileBreakpointPx: PHONE_BREAKPOINT_PX,
  });
  layout.setViewportWidth(window.innerWidth);
  for (const panel of layout.list()) layout.setVisible(panel.id, false);
  layout.setActiveSheet(null);
  engine.setFocusBody(controller.session.activeBodyId ?? controller.getUiState().controlledBodyId);
  engine.sync(controller.sim, controller.session);
  // Predicted trajectory on in local view; set before the shell mounts so its chip reads active.
  controller.setOrbitVisible(true);
  const applyFrame = () => engine.planetView.setTrajectoryFrame(isEarthFixed() ? 'earth' : 'inertial');
  onSpeedFrame(applyFrame);
  applyFrame();

  const shell = mountControlRoom({ root, controller, registry, layoutManager: layout, canvas });
  mountHonestHud({ root, controller });
  honestHistory(controller);
  const chrome = enhanceChrome({ root, controller, layout, shell });
  mountBubbles({ root, controller, layout });
  mountPopovers({ root, controller, registry, layout, shell });
  mountFinPad({ root, controller });
  const audio = createSimAudio({ controller, engine, host: root.querySelector('.cr-transport'), flash: shell.flash });
  bindShortcuts({ root, controller, layout, shell, audio });
  mountTerms(root);
  mountFloating(root);
  if (handoffProblem) shell.flash(handoffProblem);

  const resize = () => {
    layout.setViewportWidth(window.innerWidth);
    engine.resize(canvas.clientWidth || window.innerWidth, canvas.clientHeight || window.innerHeight);
  };
  window.addEventListener('resize', resize);
  // The header can change height (font load, rotation) without a window resize.
  new ResizeObserver(() => engine.resize(canvas.clientWidth, canvas.clientHeight)).observe(canvas);
  resize();
  document.getElementById('sim-loading').remove();

  let lastFrameMs = performance.now();
  document.addEventListener('visibilitychange', () => {
    lastFrameMs = performance.now();
    if (document.hidden && !controller.paused) controller.pause();
  });

  const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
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
      const shakeLevel = audio.frame();
      engine.sync(controller.sim, controller.session, {
        dtS: dt,
        timeScale: controller.timeScale,
        interpAccS: controller.getRenderAlphaS(),
        acousticShakeLevel: shakeLevel,
        reducedMotion: motionQuery.matches,
        timeS: controller.sim.state.tick / SIM_HZ,
      });
    } catch (error) {
      window.f9ShowError?.(error);
      return;
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  window.simulation = { engine, controller, registry, layout, shell, chrome, audio };
}

if (typeof document !== 'undefined') boot().catch((error) => window.f9ShowError?.(error));
