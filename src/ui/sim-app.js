// sim-full control room (S18/S19, Plan §9.2, D10).
//
// Wires one simulation world to the render world, the panel layout and every panel model. The page
// (pages/sim-full.html) only supplies the canvas and the shell elements; this module owns behaviour.
//
// Phase-aware behaviour: when a separation creates a new body, the bodies and graphs panels are
// revealed and the command deck is rebuilt for the new body set. A cheated run keeps its flag in the
// quicksave/cheat panels and in the world's event log.

import { SECONDS } from '../config/constants.js';
import { DEG } from '../config/units.js';
import { earthRotationAngle } from '../frames/frames.js';
import { refreshMassProperties } from '../sim/state.js';
import { createEphemeris } from '../world/ephemeris.js';
import { createSitesRegistry } from '../world/sites.js';
import { applyCameraPose, CAMERA_RIG_IDS, siteFrameAtEci } from '../render/camera-rigs.js';
import { createLocalView } from '../render/local-view.js';
import { createRenderer, createRenderWorld, startRenderLoop } from '../render/scene.js';
import { createSceneryView, sceneryDeckHeightM } from '../render/scenery.js';
import { focusPointOf } from '../render/floating-origin.js';
import { createBodyCards } from './body-cards.js';
import { createCheatPanel } from './cheat-panel.js';
import { createCommandDeck } from './command-deck.js';
import { button, el, num } from './dom.js';
import { createEnvironmentPanel } from './environment-panel.js';
import { createEventTimeline } from './event-timeline.js';
import { downloadText, layoutText } from './export.js';
import { createFuelingPanel } from './fueling-panel.js';
import { createGraphPanel } from './graphs.js';
import { createLayout } from './layout.js';
import { missionContext, resolveRun } from './mission.js';
import { PANEL_VIEWS, UI_REFRESH_MS } from './panel-views.js';
import { createQuicksavePanel } from './quicksave-panel.js';
import { createSimWorld } from './sim-world.js';
import { SIM_WORKSPACES, createSimPanelRegistry } from './sim-panels.js';
import { createTelemetryModel } from './telemetry.js';
import { themeCss } from './theme.js';
import { createTimePanel } from './time-panel.js';

const DATA_URLS = Object.freeze({
  vehicles: '/data/vehicles/f9-vehicles.json',
  structures: '/data/parts/f9b5-structures.json',
  sites: '/data/sites.json',
});

// v2: the mission shell changed the panel rails and the default workspace, so a layout saved
// before it would re-open with every panel stacked into the rails.
const LAYOUT_KEY = 'f9.layout.sim-full.v2';

async function loadJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

function storedJson(key) {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null');
  } catch {
    return null;
  }
}

/** Stage-drop groups in burn order, e.g. FH `[['sl-b', 'sr-b'], ['core']]`; fairings split separately. */
function separationGroupsFor(data, vehicleId) {
  const vehicle = data.vehicles.find((entry) => entry.id === vehicleId);
  const groups = [];
  for (const burn of vehicle?.burns ?? []) {
    const tags = (burn.dropBefore ?? []).filter((tag) => tag !== 'fairing');
    if (tags.length === 0) continue;
    if (groups.some((group) => group.length === tags.length && group.every((tag, index) => tag === tags[index]))) continue;
    groups.push([...tags]);
  }
  return groups;
}

function fail(error) {
  const box = document.getElementById('error');
  if (!box) return;
  box.style.display = 'grid';
  box.querySelector('pre').textContent = `sim-full: ${error?.stack ?? error}`;
  console.error(error);
}

async function main() {
  document.head.append(el('style', { text: themeCss(':root') }));
  const params = new URLSearchParams(location.search);
  const [vehiclesJson, structuresJson, sitesJson] = await Promise.all([
    loadJson(DATA_URLS.vehicles),
    loadJson(DATA_URLS.structures),
    loadJson(DATA_URLS.sites),
  ]);
  const sites = createSitesRegistry(sitesJson);
  const structures = structuresJson.parts;
  const mission = missionContext(params);
  const run = resolveRun(params, { data: vehiclesJson, sites, mission });
  const { vehicleId, siteId, scenarioId, data } = run;
  const quality = params.get('quality') ?? 'low';
  const deckHeightM = sceneryDeckHeightM(sites, siteId);
  const vehicleName = data.vehicles.find((entry) => entry.id === vehicleId)?.name ?? vehicleId;
  const siteName = sites.get(siteId)?.name ?? siteId;

  const registry = createSimPanelRegistry();
  const layout = createLayout({ registry, presets: SIM_WORKSPACES });
  const savedLayout = storedJson(LAYOUT_KEY);
  let restored = false;
  if (savedLayout) {
    try {
      layout.load(savedLayout);
      restored = true;
    } catch {
      layout.reset();
    }
  }
  // A first visit opens on the Ascent workspace instead of all fourteen panels at once.
  if (!restored) layout.applyPreset('Ascent');

  const canvas = document.getElementById('view');
  const { renderer, pixelRatio } = createRenderer({ canvas, quality, devicePixelRatio: window.devicePixelRatio });
  const renderWorld = createRenderWorld({ quality, ephemeris: createEphemeris() });
  renderWorld.resize(window.innerWidth, window.innerHeight, renderer);
  const scenery = createSceneryView({ scene: renderWorld.scene, sites, quality });

  const local = createLocalView({ distanceM: 180, maxDistanceM: 3000 });
  const deckCache = new Map();
  let currentEnv = null;

  const state = {
    focusBodyId: vehicleId,
    cameraMode: 'local',
    quality,
    graphChannel: 'altitude',
    phoneTab: null,
    workspace: 'Ascent',
    showVehicles: false,
  };

  let world;
  let models;

  const app = {
    state,
    layout,
    render: renderWorld,
    scenery,
    get world() { return world; },
    get models() { return models; },
    commandDeck,
    launchSequence,
    toast,
    setFocus,
    followBody,
    setBodyCamera,
    setCameraMode,
    togglePlanet,
    toggleScenery,
    toggleShowVehicles,
    setTimeScale,
    togglePause,
    stepOnce,
    fastForward,
    loadMaster,
    loadTank,
    refreshMass,
    bodyLegs,
    restartWorld,
    applyWorkspace,
    setPanelDock,
    togglePanelHidden,
    movePanel,
    layoutChanged,
    exportLayout,
    importLayout,
    setQuality,
    invalidatePanel,
  };

  function createWorld() {
    const env = currentEnv ?? { wind: null, deltaT: 0, sloshEnabled: false };
    world = createSimWorld({
      data,
      structures,
      sites,
      vehicleId,
      siteId,
      scenarioId,
      padHeightM: deckHeightM,
      wind: env.wind && env.wind.mode !== 'none' ? env.wind : null,
      deltaT: env.deltaT,
    });
    state.focusBodyId = vehicleId;
    deckCache.clear();
    models = {
      telemetry: createTelemetryModel({ recorder: world.recorder }),
      graphs: createGraphPanel({ recorder: world.recorder }),
      timeline: createEventTimeline({ events: world.events }),
      cards: createBodyCards(),
      fueling: createFuelingPanel({ feed: world.feed, onLoad: () => app.refreshMass() }),
      environment: createEnvironmentPanel({ initial: { mode: env.wind?.mode ?? 'none', speedMps: env.wind?.steady?.speed ?? 0, fromDeg: (env.wind?.steady?.from ?? 0) / DEG, temperatureOffsetK: env.deltaT, sloshEnabled: env.sloshEnabled } }),
      time: createTimePanel({ sim: world.sim }),
      cheat: createCheatPanel({ cheat: world.cheat }),
      quicksave: createQuicksavePanel({ quicksave: world.quicksave }),
    };
    models.environment.markApplied();
  }

  function commandDeck() {
    const body = world.bodyFor(state.focusBodyId);
    if (!body?.assembly) throw new Error(`body "${state.focusBodyId}" has no assembly`);
    let deck = deckCache.get(state.focusBodyId);
    if (!deck) {
      deck = createCommandDeck({
        assembly: body.assembly,
        bodyId: body.id,
        separationGroups: separationGroupsFor(data, vehicleId),
        send: (type, payload, options) => world.bus.send(type, payload, options),
      });
      deckCache.set(state.focusBodyId, deck);
    }
    return deck;
  }

  let toastTimer = 0;
  function toast(message) {
    const box = document.getElementById('toast');
    if (!box) return;
    box.textContent = message;
    box.classList.add('show');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => box.classList.remove('show'), 4000);
  }

  function setFocus(bodyId) {
    world.bodyFor(bodyId);
    state.focusBodyId = bodyId;
    models.cards.focus(bodyId);
    invalidatePanel('command-deck');
  }

  function setCameraMode(mode) {
    if (mode === 'local') {
      renderWorld.clearCameraRig();
      state.cameraMode = 'local';
      return;
    }
    if (!CAMERA_RIG_IDS.includes(mode)) throw new RangeError(`unknown camera "${mode}"`);
    renderWorld.setCameraRig(mode);
    state.cameraMode = mode;
  }

  function followBody(bodyId) {
    setFocus(bodyId);
    setCameraMode('chase');
  }

  function setBodyCamera(bodyId, rigId) {
    setFocus(bodyId);
    setCameraMode(rigId);
  }

  function togglePlanet() {
    renderWorld.planet.setVisible(!renderWorld.planet.visible);
  }

  function toggleScenery() {
    scenery.setVisible(!scenery.visible);
  }

  function toggleShowVehicles() {
    state.showVehicles = scenery.setShowVehicles(!scenery.vehiclesVisible);
  }

  function setTimeScale(value) {
    try {
      models.time.setScale(value);
    } catch (error) {
      toast(error.message);
    }
  }

  function togglePause() {
    models.time.togglePause();
  }

  function stepOnce() {
    models.time.step();
  }

  function fastForward(seconds, stopType = '') {
    try {
      const result = models.time.fastForward({
        durationSeconds: seconds,
        stopOn: stopType ? [stopType] : [],
        onSample: (sample) => renderWorld.planet.ingestSamples([sample]),
      });
      const stop = result.stopEvent ? ` at ${result.stopEvent.type}` : '';
      toast(`Fast-forward ${result.ticks} ticks → T+${result.seconds.toFixed(1)} s${stop}`);
    } catch (error) {
      toast(error.message);
    }
  }

  function refreshMass() {
    for (const body of world.bodies().values()) if (body.assembly) refreshMassProperties(body);
  }

  function loadMaster(value) {
    try {
      models.fueling.setMaster(value);
      refreshMass();
    } catch (error) {
      toast(error.message);
    }
  }

  function loadTank(tankId, value) {
    try {
      models.fueling.setTank(tankId, value);
      refreshMass();
    } catch (error) {
      toast(error.message);
    }
  }

  function bodyLegs() {
    return world.bodyFor(state.focusBodyId)?.legsDeploy ?? 0;
  }

  function restartWorld() {
    const env = models.environment.simConfig();
    currentEnv = { wind: { mode: env.wind.mode, steady: { speed: env.wind.steady.speed, from: env.wind.steady.from } }, deltaT: env.deltaT, sloshEnabled: env.sloshEnabled };
    createWorld();
    for (const id of [...panelEls.keys()]) invalidatePanel(id);
    renderShell();
    toast('Simulation restarted with the new environment.');
  }

  function applyWorkspace(id) {
    layout.applyPreset(id);
    state.workspace = id;
    renderMissionBar();
    layoutChanged();
  }

  /**
   * One-click launch through the deck and the bus: ignite the first engine stage and release the
   * clamps when the body is still held. Nothing here bypasses a command.
   */
  function launchSequence() {
    try {
      const deck = commandDeck();
      const stage = deck.describe().stages[0]?.stage;
      if (!stage) throw new Error('this body has no engine stage to ignite');
      deck.igniteStage(stage, 1);
      if (world.bodyFor(state.focusBodyId)?.constraint) deck.releaseClamps();
      toast(`Stage ${stage} ignition · clamps released`);
      refreshHud();
    } catch (error) {
      toast(error.message);
    }
  }

  function layoutChanged() {
    try {
      localStorage.setItem(LAYOUT_KEY, layout.exportJSON());
    } catch {
      // Storage can be unavailable; the layout still works for this session.
    }
    renderShell();
  }

  function setPanelDock(id, dock) {
    layout.setDock(id, dock);
    layoutChanged();
  }

  function togglePanelHidden(id) {
    layout.toggleHidden(id);
    layoutChanged();
  }

  function movePanel(id, delta) {
    layout.move(id, delta);
    layoutChanged();
  }

  function exportLayout() {
    try {
      downloadText('f9-layout.json', layoutText(layout));
      toast('Layout exported.');
    } catch (error) {
      toast(error.message);
    }
  }

  function importLayout(text) {
    const result = layout.importJSON(text);
    layoutChanged();
    return result;
  }

  // ---------------------------------------------------------------- mission bar

  function phaseLabel() {
    const latest = world.events.list().at(-1);
    if (!latest) return 'PRE-LAUNCH';
    if (['touchdown', 'landed'].includes(latest.type)) return 'LANDED';
    if (latest.type === 'separation') return 'STAGING';
    if (latest.type === 'liftoff' || latest.type === 'max_q') return 'ASCENT';
    return 'PRE-LAUNCH';
  }

  function renderMissionBar() {
    const vehicle = document.getElementById('mission-vehicle');
    const site = document.getElementById('mission-site');
    const phase = document.getElementById('mission-phase');
    if (vehicle) vehicle.textContent = vehicleName;
    if (site) site.textContent = siteName;
    if (phase) phase.textContent = `${phaseLabel()} · ${state.workspace}`;
    const nav = document.getElementById('workspaces');
    if (nav) {
      nav.replaceChildren(...layout.listPresets().map((preset) => el('button', {
        type: 'button',
        text: preset.title,
        title: preset.description,
        'aria-pressed': String(preset.id === state.workspace),
        onclick: () => applyWorkspace(preset.id),
      })));
    }
  }

  function refreshHud() {
    const flight = world.flight(state.focusBodyId);
    const status = models.time.status();
    const set = (id, text) => {
      const node = document.getElementById(id);
      if (node) node.textContent = text;
    };
    set('flight-alt', `${num((flight.altitudeM ?? 0) / 1000, 2)} km`);
    set('flight-speed', `${num(flight.speedMps ?? 0, 0)} m/s`);
    set('flight-vs', `${num(flight.verticalSpeedMps ?? 0, 0)} m/s`);
    set('flight-mass', `${num((world.bodyFor(state.focusBodyId)?.mass ?? 0) / 1000, 1)} t`);
    set('mission-clock', `T+${status.seconds.toFixed(1)} s`);
    const phase = document.getElementById('mission-phase');
    if (phase) phase.textContent = `${phaseLabel()} · ${state.workspace}`;
    const launch = document.getElementById('launch-button');
    if (launch) launch.disabled = !world.bodyFor(state.focusBodyId)?.constraint;
  }

  function setQuality(id) {
    const url = new URL(location.href);
    url.searchParams.set('quality', id);
    location.href = url.toString();
  }

  function invalidatePanel(id) {
    const node = panelEls.get(id);
    if (node) node.remove();
    panelEls.delete(id);
  }

  // ---------------------------------------------------------------- shell

  const panelEls = new Map();
  const rails = document.getElementById('rails');
  const floats = document.getElementById('floats');

  function panelElement(id) {
    const existing = panelEls.get(id);
    if (existing) return existing;
    const definition = registry.get(id);
    const view = (PANEL_VIEWS[id] ?? (() => ({ el: el('div', { class: 'panel-note', text: 'No view for this panel.' }) })))(app);
    const header = el('div', { class: 'panel-head' }, [
      el('span', { class: 'panel-title', text: definition.title, title: definition.description }),
      el('span', { class: 'panel-tools' }, [
        button('–', () => toggleCollapse(id), { 'aria-label': 'collapse' }),
        button('□', () => setPanelDock(id, 'float'), { 'aria-label': 'float' }),
        button('↑', () => movePanel(id, -1), { 'aria-label': 'move up' }),
        button('↓', () => movePanel(id, 1), { 'aria-label': 'move down' }),
        button('×', () => togglePanelHidden(id), { 'aria-label': 'hide' }),
      ]),
    ]);
    const body = el('div', { class: 'panel-body' }, [view.el]);
    const root = el('section', { class: 'panel', dataset: { panel: id } }, [header, body]);
    root.__view = view;
    if (layout.panel(id).collapsed) root.classList.add('collapsed');
    panelEls.set(id, root);
    return root;
  }

  function toggleCollapse(id) {
    layout.toggleCollapsed(id);
    const node = panelEls.get(id);
    node?.classList.toggle('collapsed', layout.panel(id).collapsed);
    try {
      localStorage.setItem(LAYOUT_KEY, layout.exportJSON());
    } catch {
      // ignore storage limits
    }
  }

  function applyFloatRect(node, rect) {
    if (!rect) return;
    node.style.left = `${rect.x}px`;
    node.style.top = `${rect.y}px`;
    node.style.width = `${rect.width}px`;
    node.style.height = `${rect.height}px`;
  }

  function makeDraggable(node, handle, id) {
    if (handle.dataset.draggable === '1') return;
    handle.dataset.draggable = '1';
    handle.addEventListener('pointerdown', (event) => {
      if (event.target.closest('button')) return;
      const panel = layout.panel(id);
      if (panel.dock !== 'float' || !panel.rect) return;
      const start = { x: event.clientX, y: event.clientY, rect: { ...panel.rect } };
      handle.setPointerCapture(event.pointerId);
      const move = (moveEvent) => {
        const rect = {
          x: Math.max(0, start.rect.x + moveEvent.clientX - start.x),
          y: Math.max(0, start.rect.y + moveEvent.clientY - start.y),
          width: start.rect.width,
          height: start.rect.height,
        };
        layout.setRect(id, rect);
        applyFloatRect(node, rect);
      };
      const end = () => {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', end);
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', end);
    });
  }

  function renderShell() {
    rails.replaceChildren();
    floats.replaceChildren();
    if (layout.isPhone(window.innerWidth)) {
      rails.append(renderPhone());
      return;
    }
    for (const dock of ['left', 'right', 'bottom']) {
      const zone = el('div', { class: `rail ${dock}` });
      for (const panel of layout.visibleZone(dock)) {
        const node = panelElement(panel.id);
        node.classList.remove('floating');
        node.style.left = '';
        node.style.top = '';
        node.style.width = '';
        node.style.height = '';
        zone.append(node);
      }
      if (zone.childElementCount > 0) rails.append(zone);
    }
    for (const panel of layout.zone('float')) {
      if (panel.hidden) continue;
      const node = panelElement(panel.id);
      node.classList.add('floating');
      applyFloatRect(node, panel.rect);
      makeDraggable(node, node.querySelector('.panel-head'), panel.id);
      floats.append(node);
    }
  }

  function renderPhone() {
    const tabs = layout.phoneTabs();
    if (tabs.length === 0) return el('div', { class: 'panel-note', text: 'Every panel is hidden.' });
    const active = tabs.some((tab) => tab.id === state.phoneTab) ? state.phoneTab : tabs[0].id;
    state.phoneTab = active;
    const sheet = el('div', { class: 'phone-sheet' });
    for (const id of tabs.find((tab) => tab.id === active).panelIds) {
      const node = panelElement(id);
      node.classList.remove('floating');
      sheet.append(node);
    }
    return el('div', { class: 'phone-shell' }, [
      sheet,
      el('div', { class: 'tabbar' }, tabs.map((tab) => el('button', {
        type: 'button',
        text: tab.label,
        'aria-pressed': String(tab.id === active),
        onclick: () => {
          state.phoneTab = tab.id;
          renderShell();
        },
      }))),
    ]);
  }

  // ---------------------------------------------------------------- models + loop

  createWorld();

  document.getElementById('launch-button')?.addEventListener('click', launchSequence);
  document.getElementById('restart-button')?.addEventListener('click', restartWorld);

  function flightMap() {
    const map = new Map();
    for (const body of world.bodies().values()) {
      const flight = world.flight(body.id);
      map.set(body.id, { altitudeM: flight.altitudeM, speedMps: flight.speedMps });
    }
    return map;
  }

  function refreshPanels() {
    const sync = models.cards.sync(world.bodies(), { flight: flightMap() });
    if (sync.newlyOpened.length > 0) {
      layout.setHidden('bodies', false);
      layout.setHidden('graphs', false);
      invalidatePanel('command-deck');
      invalidatePanel('bodies');
      layoutChanged();
      toast(`New body: ${sync.newlyOpened.join(', ')}`);
    }
    if (!world.bodies().has(state.focusBodyId) && world.bodies().size > 0) {
      state.focusBodyId = world.bodies().keys().next().value;
    }
    for (const [id, node] of panelEls) {
      const view = node.__view;
      if (!view?.update || node.classList.contains('collapsed') || layout.panel(id).hidden) continue;
      try {
        view.update();
      } catch (error) {
        console.error(`panel ${id} update failed`, error);
      }
    }
    refreshHud();
  }

  renderShell();
  renderMissionBar();
  refreshHud();
  renderWorld.setCameraRig(null);
  renderWorld.sync({ bodies: world.bodies(), focusBodyId: state.focusBodyId, tick: 0, camera: renderWorld.camera });

  let lastUi = 0;
  let fpsFrames = 0;
  let fpsTime = performance.now();
  let fps = 0;

  const loop = startRenderLoop({
    renderer,
    world: renderWorld,
    onFrame: ({ dtS }) => {
      if (!document.hidden) models.time.advance(Math.min(dtS, 0.25));
      const tick = world.sim.state.tick;
      const theta = earthRotationAngle(tick, world.sim.state.theta0);
      const siteEci = siteFrameAtEci(world.site, theta);
      renderWorld.setCameraContext({ site: siteEci, timeS: SECONDS(tick) });
      // One focus update per frame, before both the ground and the vehicles: letting the scenery use
      // last frame's origin while the fleet used this frame's made the pad slide against the rocket.
      const focusId = world.bodies().has(state.focusBodyId) ? state.focusBodyId : world.bodies().keys().next().value;
      renderWorld.origin.setFocus(focusPointOf(world.bodies(), focusId));
      scenery.sync({ origin: renderWorld.origin, theta });
      renderWorld.sync({ bodies: world.bodies(), focusBodyId: state.focusBodyId, tick, camera: renderWorld.camera });
      if (state.cameraMode === 'local') applyCameraPose(renderWorld.camera, local.pose({ focus: renderWorld.origin.focus }));

      const now = performance.now();
      if (now - lastUi >= UI_REFRESH_MS) {
        lastUi = now;
        refreshPanels();
      }
      fpsFrames += 1;
      if (now - fpsTime > 1000) {
        fps = (fpsFrames * 1000) / (now - fpsTime);
        fpsFrames = 0;
        fpsTime = now;
      }
    },
  });

  const hud = document.getElementById('hud');
  const hudTimer = window.setInterval(() => {
    if (!hud) return;
    const status = models.time.status();
    const description = renderWorld.describe();
    hud.textContent = `T+${status.seconds.toFixed(1)} s · ${status.scale}x${status.paused ? ' · paused' : ''} · ${fps.toFixed(0)} fps · ${description.meshes} meshes · ${pixelRatio.toFixed(2)} px · focus ${description.focusBodyId}`;
  }, 1000);

  window.addEventListener('resize', () => {
    renderWorld.resize(window.innerWidth, window.innerHeight, renderer);
    renderShell();
  });
  window.addEventListener('beforeunload', () => {
    loop.stop();
    window.clearInterval(hudTimer);
    scenery.dispose();
    renderWorld.dispose();
    renderer.dispose();
  });

  // Local-view input: drag orbits, wheel zooms (clamped by local-view).
  let drag = null;
  canvas.addEventListener('pointerdown', (event) => {
    if (state.cameraMode !== 'local') return;
    drag = { x: event.clientX, y: event.clientY };
    canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener('pointermove', (event) => {
    if (!drag || state.cameraMode !== 'local') return;
    local.orbit(-(event.clientX - drag.x) * 0.006, (event.clientY - drag.y) * 0.004);
    drag = { x: event.clientX, y: event.clientY };
  });
  canvas.addEventListener('pointerup', () => { drag = null; });
  canvas.addEventListener('pointercancel', () => { drag = null; });
  canvas.addEventListener('wheel', (event) => {
    if (state.cameraMode !== 'local') return;
    event.preventDefault();
    local.zoomBy(Math.exp(event.deltaY * 0.0012));
  }, { passive: false });

  window.__f9App = { app, world, renderWorld, layout, state, get models() { return models; } };
}

main().catch(fail);
