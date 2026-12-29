// ZADS Simulation Pro: mission presentation page for a general audience.
import * as THREE from 'three';
import { createScenario, SCENARIO_IDS } from '../src/sim/scenarios.js';
import { createSitesRegistry } from '../src/world/sites.js';
import { loadSitesData } from '../src/world/sites-store.js';
import { loadViewpointsData } from '../src/world/viewpoints-store.js';
import { createEphemeris, julianDate } from '../src/world/ephemeris.js';
import { createRenderEngine } from '../src/render/scene.js';
import { createMissionController } from '../src/ui/controller.js';
import { loadLaunchHandoff, createControllerFromHandoff } from '../src/ui/fleet/mission-store.js';
import { loadZadsFont } from '../src/ui/zads-font.js';
import { loadHardwareOverrides } from '../src/config/hardware-specs.js';
import { SIM_HZ } from '../src/config/constants.js';
import { el } from '../src/ui/panels/dom.js';
import { createSimAudioSourceAdapter, extractListenerEcef } from '../src/ui/audio/source-adapter.js';
import { createRocketAudioEngine } from '../src/ui/audio/engine.js';
import { drawHud, UNITS } from './sim-pro-hud.js';

const VIEWPOINTS_STORAGE_KEY = 'f9soa.viewpoints.v1';
const SCENARIO_LABELS = Object.freeze({
  'pad-ready': 'Pad Ready',
  'mid-ascent': 'Mid Ascent',
  'staging-gate': 'Staging Gate',
  apogee: 'Apogee',
  'entry-interface': 'Entry Interface',
  orbit: 'Orbit',
  'landing-approach': 'Landing Approach',
});

const vehicleDisplayName = (id) => (id === 'fh' ? 'Falcon Heavy' : 'Falcon 9');

async function readJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

const safeStorage = {
  getItem(key) { try { return globalThis.localStorage?.getItem(key) ?? null; } catch { return null; } },
  setItem(key, value) { try { globalThis.localStorage?.setItem(key, value); } catch { /* private mode */ } },
};

/** Validate localStorage f9soa.viewpoints.v1 and fall back to the shipped file on any failure. */
function readViewpoints(baseFile, storage = safeStorage) {
  try {
    return loadViewpointsData(baseFile, storage, VIEWPOINTS_STORAGE_KEY);
  } catch {
    const viewpoints = Array.isArray(baseFile?.viewpoints)
      ? baseFile.viewpoints.map((entry) => ({ ...entry }))
      : [];
    return { schema: 1, viewpoints };
  }
}

function isMobileViewport() {
  try {
    return (globalThis.innerWidth ?? 0) <= 760
      || globalThis.matchMedia?.('(pointer:coarse)')?.matches === true;
  } catch {
    return false;
  }
}

const CAMERA_LABELS = { cinematic: 'Cinematic', chase: 'Chase', pad: 'Pad', onboard: 'Onboard', 'booster-follow': 'Booster follow', droneship: 'Droneship', orbit: 'Orbit' };
const EVENT_NAMES = { liftoff: 'Liftoff', 'max-q': 'Max-Q', meco: 'MECO', apogee: 'Apogee', separation: 'Stage separation', 'fairing-split': 'Fairing', landed: 'Landing' };

function mountShell({ root, controller, engine, audio = null, audioState, makeEngine }) {
  const doc = root.ownerDocument;
  doc.documentElement.dataset.theme = 'dark';
  root.className = 'sp-root';
  root.replaceChildren();
  const add = (parent, tag, attrs = {}) => { const n = el(parent, tag, attrs); parent.append(n); return n; };
  const guard = (fn) => () => { try { fn(); } catch (error) { status(error.message); } refresh(); };
  const button = (parent, text, fn, title = text) => {
    const b = add(parent, 'button', { class: 'pp-btn', type: 'button', text, title });
    b.addEventListener('click', guard(fn));
    return b;
  };
  const fill = (select, options) => {
    const signature = options.map((o) => o[0]).join();
    if (select.dataset.sig === signature) return;
    const previous = select.value;
    select.dataset.sig = signature;
    select.replaceChildren();
    for (const [value, text] of options) add(select, 'option', { value, text });
    if (options.some((o) => o[0] === previous)) select.value = previous;
  };
  const picker = (parent, title, options, fn) => {
    const s = add(parent, 'select', { class: 'pp-btn', title, 'aria-label': title });
    fill(s, options);
    s.addEventListener('change', guard(() => fn(s.value)));
    return s;
  };

  const dock = add(root, 'header', { class: 'pp-dock' });
  const grid = add(root, 'main', { class: 'pp-grid' });
  add(dock, 'a', { class: 'pp-mark', href: 'index.html', text: 'ZADS' });
  const vehicleSel = picker(dock, 'Vehicle', [['f9b5', 'Falcon 9'], ['fh', 'Falcon Heavy']], (v) => load(v));
  const mainBtn = button(dock, 'Launch', () => {
    if (controller.getUiState().clampsEngaged) { controller.ignite({ throttle: 1 }); controller.releaseClamps(); controller.play(); } else controller.togglePause();
  }, 'Launch / pause (Space)');
  button(dock, 'Reset', () => load(controller.getUiState().vehicleId), 'Reset on pad (R)');
  const warpSel = picker(dock, 'Time warp', [['1', '1×'], ['2', '2×'], ['5', '5×'], ['10', '10×']], (v) => controller.setTimeScale(Number(v)));
  const ffSel = picker(dock, 'Fast-forward', [['', 'Skip ahead'], ['30', '+30 s'], ['120', '+2 min'], ['600', '+10 min']], (v) => {
    ffSel.value = '';
    if (v) controller.runFastForward({ seconds: Number(v), autoPlanetView: false }).catch((e) => status(e.message));
  });
  let frame = 'earth';
  let unit = 'km/h';
  const frameBtn = button(dock, 'Earth FoR', () => { frame = frame === 'earth' ? 'inertial' : 'earth'; }, 'Frame of reference (E)');
  picker(dock, 'Speed unit', Object.keys(UNITS).map((u) => [u, u]), (v) => { unit = v; });
  picker(dock, 'Pad local time', [['12', '12:00'], ['18', '18:00'], ['21', '21:00'], ['6', '06:00']], (v) => {
    for (const p of panes) p.engine.setLocalSolarHour(Number(v));
    hour = Number(v);
  });
  let hour = null;
  let quality = engine.quality?.preset ?? 'medium';
  picker(dock, 'Quality', ['low', 'medium', 'high', 'ultra'].map((q) => [q, `${q[0].toUpperCase()}${q.slice(1)} quality`]), (v) => {
    quality = v;
    for (const p of panes) p.engine.setQuality(v);
  }).value = quality;
  button(dock, 'Fullscreen', () => {
    if (doc.fullscreenElement) doc.exitFullscreen(); else doc.documentElement.requestFullscreen?.();
  }, 'Fullscreen (F)');
  const dialog = add(root, 'dialog', { class: 'pp-dialog' });
  const heading = add(dialog, 'h2');
  const list = add(dialog, 'div', { class: 'pp-list' });
  const foot = add(dialog, 'div', { class: 'pp-foot' });
  button(foot, 'Copy', () => globalThis.navigator.clipboard.writeText(list.innerText).then(() => status('Copied'), () => status('Copy failed')));
  button(foot, 'Close', () => dialog.close());
  const show = (title, rows) => {
    heading.textContent = title;
    list.replaceChildren();
    for (const [a, b] of rows) { const row = add(list, 'p'); add(row, 'span', { text: a }); add(row, 'b', { text: b }); }
    dialog.showModal();
  };
  let peaks = { altitude: 0, speed: 0, q: 0, g: 0 };
  let log = [];
  button(dock, 'Debrief', () => show('Flight debrief', [
    ['Peak altitude', `${(peaks.altitude / 1000).toFixed(1)} km`],
    ['Peak speed (Earth FoR)', `${Math.round(peaks.speed * 3.6)} km/h`],
    ['Peak dynamic pressure', `${(peaks.q / 1000).toFixed(1)} kPa`],
    ['Peak G-force', `${peaks.g.toFixed(2)} g`],
    ...log.map((m) => [`T+${Math.round(m.t)} s`, m.label]),
  ]), 'Flight debrief (D)');
  button(dock, '?', () => show('Shortcuts', [['Space', 'Launch / pause'], ['R', 'Reset'], ['1 to 4', 'Screens'], ['E', 'Frame of reference'], ['D', 'Debrief'], ['F', 'Fullscreen'], ['H', 'Hide controls'], ['Drag the arc', 'Look back'], ['Scroll', 'Zoom']]), 'Shortcuts');
  const note = add(root, 'div', { class: 'pp-note', role: 'status' });
  let noteTimer = 0;
  function status(message) {
    note.textContent = String(message ?? '');
    globalThis.clearTimeout(noteTimer);
    noteTimer = globalThis.setTimeout(() => { note.textContent = ''; }, 2500);
  }

  const panes = [];
  let count = 1;
  let soundPane = -1;
  function addPane(paneEngine, canvas) {
    const index = panes.length;
    const box = add(grid, 'section', { class: 'pp-pane', 'aria-label': `Screen ${index + 1}` });
    box.append(canvas);
    const p = { box, canvas, engine: paneEngine, view: 'local', camera: 'auto', trail: true, traj: false, eng: true, data: false, offset: 0, focus: '' };
    p.hud = add(box, 'canvas', { class: 'pp-hud' });
    const tools = add(box, 'div', { class: 'pp-tools' });
    p.subject = picker(tools, 'Follow', [['rocket', 'Rocket']], () => {});
    picker(tools, 'View', [['local', 'Local'], ['planet', 'Planet']], (v) => { p.view = v; });
    p.cameraSel = picker(tools, 'Camera', [['auto', 'Auto camera']], (v) => { p.camera = v; });
    button(tools, '−', () => p.engine.zoomBy(1.25), 'Zoom out');
    button(tools, '+', () => p.engine.zoomBy(0.8), 'Zoom in');
    p.toggles = [['trail', 'Trail'], ['traj', 'Trajectory'], ['eng', 'Engines'], ['data', 'Data']].map(([key, label]) => [key, button(tools, label, () => { p[key] = !p[key]; })]);
    p.soundBtn = button(tools, 'Sound', () => {
      if (!audio) return;
      soundPane = soundPane === index ? -1 : index;
      audioState.userMuted = soundPane < 0;
      audio.setMuted(audioState.userMuted);
      if (!audioState.userMuted) audio.unlock().catch(() => status('Sound is unavailable'));
    }, 'Sound from this screen');
    p.canvas.addEventListener('wheel', (e) => { e.preventDefault(); p.engine.zoomBy(e.deltaY > 0 ? 1.1 : 0.9); }, { passive: false });
    let dragX = null;
    box.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.pp-tools') || e.clientY < box.getBoundingClientRect().bottom - 110) return;
      dragX = e.clientX;
      box.setPointerCapture(e.pointerId);
    });
    box.addEventListener('pointermove', (e) => {
      if (dragX !== null) p.offset = Math.min(0, -(e.clientX - dragX) / Math.max(2, box.clientWidth / 200));
    });
    const release = () => { dragX = null; p.offset = 0; };
    box.addEventListener('pointerup', release);
    box.addEventListener('pointercancel', release);
    p.observer = new globalThis.ResizeObserver(() => p.engine.resize(canvas.clientWidth || 1, canvas.clientHeight || 1));
    p.observer.observe(canvas);
    panes.push(p);
    return p;
  }
  addPane(engine, doc.getElementById('view'));
  // Each extra screen is its own renderer on the same simulation, created on first use.
  function setLayout(n) {
    while (panes.length < n) {
      const canvas = doc.createElement('canvas');
      const extra = makeEngine(canvas, 'low');
      if (hour !== null) extra.setLocalSolarHour(hour);
      const p = addPane(extra, canvas);
      if (panes.length === 2) p.view = 'planet';
      p.box.querySelector('select[title="View"]').value = p.view;
    }
    count = n;
    grid.dataset.n = String(n);
    panes.forEach((p, i) => { p.box.hidden = i >= n; });
    if (soundPane >= n) { soundPane = -1; audioState.userMuted = true; audio?.setMuted(true); }
    for (const [i, b] of layoutButtons.entries()) b.setAttribute('aria-pressed', String(i + 1 === n));
  }
  const layoutButtons = [1, 2, 3, 4].map((n) => button(dock, String(n), () => setLayout(n), `${n} screen layout`));
  setLayout(1);

  function load(vehicleId) {
    const vid = vehicleId === 'fh' ? 'fh' : 'f9b5';
    controller.loadScenario('pad-ready', { vehicleId: vid });
    for (const p of panes) { p.focus = ''; p.engine.setViewpoint(null); p.engine.planetView?.clearTrails?.(); }
    peaks = { altitude: 0, speed: 0, q: 0, g: 0 };
    log = [];
  }

  function applyPane(p, state, cards, onPad) {
    const booster = cards.find((b) => /BOOSTER|STAGE 1/.test(b.role ?? ''));
    const sites = state.siteTargets ?? [];
    fill(p.subject, [['rocket', 'Rocket'], ...(booster ? [['booster', 'Booster']] : []), ...cards.map((b) => [`body:${b.id}`, b.role || b.id]), ...sites.map((s) => [`site:${s.id}`, s.name ?? s.id])]);
    const seats = p.engine.listViewpoints?.() ?? [];
    fill(p.cameraSel, [['auto', 'Auto camera'], ...Object.entries(CAMERA_LABELS), ...seats.map((v) => [`seat:${v.id}`, `Seat: ${v.name ?? v.id}`])]);
    const v = p.subject.value;
    const controlled = state.controlledBodyId ?? state.activeBodyId;
    const focus = v.startsWith('site:') || v.startsWith('body:') ? v : `body:${v === 'booster' && booster ? booster.id : controlled}`;
    if (focus !== p.focus) {
      p.focus = focus;
      const id = focus.slice(5);
      if (focus.startsWith('site:')) p.engine.setFocusSite(id); else p.engine.setFocusBody(id);
    }
    if (p.engine.getViewMode() !== p.view) p.engine.setViewMode(p.view);
    const seat = p.camera.startsWith('seat:') ? p.camera.slice(5) : null;
    if ((p.engine.getViewpoint()?.id ?? null) !== seat) p.engine.setViewpoint(seat);
    const mode = p.camera === 'auto' ? (onPad ? 'cinematic' : 'chase') : p.camera;
    if (!seat && p.engine.getCameraMode() !== mode) p.engine.setCameraMode(mode);
    p.engine.planetView?.setTrajectoryFrame?.(frame);
    p.engine.setTrailsVisible(p.trail);
    p.engine.setOrbitVisible(p.traj);
    for (const [key, b] of p.toggles) b.setAttribute('aria-pressed', String(p[key]));
  }

  function refresh() {
    if (doc.hidden) return;
    const state = controller.getUiState();
    const events = controller.getEvents?.() ?? [];
    const ext = controller.getExtendedTelemetry?.() ?? {};
    const latest = controller.getTelemetryLatest?.() ?? {};
    const cards = controller.getBodiesSummary?.() ?? [];
    const liftoff = events.find((e) => e.type === 'liftoff');
    const flying = Boolean(liftoff);
    const t = flying ? Math.max(0, (latest.timeS ?? state.timeS ?? 0) - liftoff.timeS) : 0;
    const marks = flying ? events.filter((e) => EVENT_NAMES[e.type]).map((e) => ({ t: e.timeS - liftoff.timeS, label: EVENT_NAMES[e.type] })) : [];
    const onPad = !flying && state.clampsEngaged;
    const phase = state.crashed ? 'Vehicle lost' : (onPad ? 'Standing by' : (marks.at(-1)?.label ?? 'Ignition'));
    const engines = controller.getEngineBasalSnapshot?.()?.engines ?? [];
    const km = (m) => (Number.isFinite(m) ? `${(m / 1000).toFixed(1)} km` : '–');
    const num = (x, digits, suffix) => (Number.isFinite(x) ? `${x.toFixed(digits)}${suffix}` : '–');
    const data = [['Apogee', km(ext.apogeeM)], ['Perigee', km(ext.perigeeM)], ['Downrange', km(ext.downrangeM)], ['G-force', num(ext.accelG, 2, ' g')], ['Dynamic pressure', num(ext.dynamicPressurePa / 1000, 1, ' kPa')], ['TWR', num(ext.twrLive, 2, '')]];
    log = marks;
    peaks = { altitude: Math.max(peaks.altitude, ext.baseAltitudeM || 0), speed: Math.max(peaks.speed, ext.speedRelativeMps || 0), q: Math.max(peaks.q, ext.dynamicPressurePa || 0), g: Math.max(peaks.g, ext.accelG || 0) };
    panes.slice(0, count).forEach((p) => {
      applyPane(p, state, cards, onPad);
      drawHud(p.hud, {
        t, flying, marks, phase, unit, offset: Math.max(-t, p.offset), showEngines: p.eng, more: p.data ? data : [], engines,
        speed: (frame === 'earth' ? ext.speedRelativeMps : ext.speedInertialMps) ?? 0,
        altitude: ext.baseAltitudeM ?? 0, fuel: ext.tankFillFraction ?? 0, fuelKg: ext.propellantKg ?? 0,
      });
      const i = panes.indexOf(p);
      p.soundBtn.textContent = soundPane === i ? 'Sound on' : 'Sound';
      p.soundBtn.setAttribute('aria-pressed', String(soundPane === i));
    });
    mainBtn.textContent = state.clampsEngaged && !flying ? 'Launch' : (state.paused ? 'Resume' : 'Pause');
    vehicleSel.value = state.vehicleId === 'fh' ? 'fh' : 'f9b5';
    warpSel.value = String(controller.timeScale);
    frameBtn.textContent = frame === 'earth' ? 'Earth FoR' : 'Inertial FoR';
  }

  const keys = { d: () => dock.querySelector('[title="Flight debrief (D)"]').click(), 1: () => setLayout(1), 2: () => setLayout(2), 3: () => setLayout(3), 4: () => setLayout(4), r: () => load(controller.getUiState().vehicleId), e: () => frameBtn.click(), f: () => doc.documentElement.requestFullscreen?.(), h: () => root.classList.toggle('pp-clean'), ' ': () => mainBtn.click() };
  function onKeydown(event) {
    if (event.ctrlKey || event.metaKey || event.altKey || /SELECT|INPUT|BUTTON/.test(event.target?.tagName)) return;
    const run = keys[event.key.toLowerCase()];
    if (run) { event.preventDefault(); run(); }
  }
  doc.addEventListener('keydown', onKeydown);
  const timer = globalThis.setInterval(refresh, 80);
  timer?.unref?.();
  refresh();

  return {
    refresh,
    status,
    listener: () => (panes[soundPane] ?? panes[0]).engine,
    syncPanes(sim, session, options) { for (const p of panes.slice(1, count)) p.engine.sync(sim, session, options); },
    dispose() {
      globalThis.clearInterval(timer);
      doc.removeEventListener('keydown', onKeydown);
      for (const p of panes) p.observer.disconnect();
      for (const p of panes.slice(1)) p.engine.dispose?.();
    },
  };
}

async function boot() {
  const canvas = document.getElementById('view');
  const root = document.getElementById('ui');
  if (!canvas || !root) throw new Error('simulation-pro: missing #view canvas or #ui root');

  loadHardwareOverrides(safeStorage);

  const params = new URLSearchParams(globalThis.location?.search ?? '');
  const launchParam = params.get('launch');
  const vehicleParam = params.get('vehicle') === 'fh' ? 'fh' : 'f9b5';
  const scenarioParam = params.get('scenario');
  const requestedScenario = SCENARIO_IDS.includes(scenarioParam ?? '') ? scenarioParam : 'pad-ready';

  const [, vehiclesFile, structuresFile, sitesFile, viewpointsFile] = await Promise.all([
    loadZadsFont().catch(() => false),
    readJson('../data/vehicles/f9-vehicles.json'),
    readJson('../data/parts/f9b5-structures.json'),
    readJson('../data/sites.json'),
    readJson('../data/viewpoints.json'),
  ]);
  const data = { vehicles: vehiclesFile, structures: structuresFile.parts };
  const sites = createSitesRegistry(loadSitesData(sitesFile, safeStorage));
  const viewpoints = readViewpoints(viewpointsFile, safeStorage);
  const ephemeris = createEphemeris({ jd0: julianDate(2026, 6, 21, 15, 0, 0) });
  const isMobile = isMobileViewport();
  const defaultQuality = isMobile ? 'medium' : 'high';

  const makeEngine = (canvas, quality) => createRenderEngine({
    THREE,
    canvas,
    quality,
    ephemeris,
    sites,
    viewpoints,
    earthTextureUrl: '../data/textures/earth-day.jpg',
    earthNightUrl: '../data/textures/earth-night.jpg',
    sceneryOptions: { enabled: true, showoffVehicles: false, cullAltitudeM: 150000 },
    isMobile,
  });
  const engine = makeEngine(canvas, defaultQuality);

  let controller = null;
  let handoff = null;
  let launchNotice = '';
  if (launchParam === '1') {
    try {
      const loaded = loadLaunchHandoff(safeStorage);
      controller = createControllerFromHandoff(loaded, { sites, renderEngine: engine, ephemeris });
      handoff = loaded;
    } catch (error) {
      launchNotice = 'Launch handoff unavailable - loaded pad-ready';
      console.warn('[sim-pro] launch handoff fallback:', error?.message ?? error);
    }
  }

  let scenario;
  let missionTitle;
  if (controller) {
    scenario = controller.scenario ?? null;
    const vehicleName = handoff.vehicleId === 'fh' ? 'Falcon Heavy' : 'Falcon 9';
    const missionName = String(handoff.missionName ?? 'Launch').trim() || 'Launch';
    missionTitle = `${vehicleName} · ${missionName}`;
  } else {
    const fallbackScenario = launchParam === '1' ? 'pad-ready' : requestedScenario;
    scenario = createScenario(fallbackScenario, { data, sites, vehicleId: vehicleParam, ephemeris });
    controller = createMissionController({ scenario, data, sites, renderEngine: engine });
    missionTitle = `${vehicleDisplayName(vehicleParam)} · ${SCENARIO_LABELS[fallbackScenario] ?? fallbackScenario}`;
  }

  engine.setCameraMode('cinematic');
  const initialBodyId = controller.session?.activeBodyId
    ?? controller.getUiState().activeBodyId
    ?? scenario?.body?.id
    ?? null;
  if (initialBodyId) {
    try { controller.setFocusBody(initialBodyId); } catch { /* keep scenario default focus */ }
  }
  engine.sync(controller.sim, controller.session);

  const audio = createRocketAudioEngine();
  const audioAdapter = createSimAudioSourceAdapter();
  const audioState = { userMuted: true };
  audio.setMuted(true);
  const reducedMotion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)') ?? { matches: false };

  const shell = mountShell({
    root,
    controller,
    engine,
    initialMissionTitle: missionTitle,
    audio,
    audioState,
    makeEngine,
  });

  if (launchNotice) shell.status(launchNotice);

  const doc = root.ownerDocument ?? document;

  const resize = () => {
    try {
      engine.resize(
        canvas.clientWidth || globalThis.innerWidth || 1,
        canvas.clientHeight || globalThis.innerHeight || 1,
      );
    } catch (error) {
      window.f9ShowError?.(error);
    }
  };
  globalThis.addEventListener?.('resize', resize);
  let resizeObserver = null;
  if (typeof globalThis.ResizeObserver === 'function') {
    resizeObserver = new globalThis.ResizeObserver(resize);
    resizeObserver.observe(canvas);
  }
  resize();

  let lastFrameMs = globalThis.performance?.now?.() ?? Date.now();
  doc.addEventListener('visibilitychange', () => {
    lastFrameMs = globalThis.performance?.now?.() ?? Date.now();
    if (doc.hidden && !controller.paused) {
      try {
        controller.pause();
        shell.refresh();
      } catch (error) {
        window.f9ShowError?.(error);
      }
    }
  });

  function frame(now) {
    if (doc.hidden) {
      lastFrameMs = now;
      globalThis.requestAnimationFrame(frame);
      return;
    }
    const dt = Math.min(0.25, Math.max(0, (now - lastFrameMs) / 1000));
    lastFrameMs = now;
    try {
      controller.advanceFrame(dt, { sync: false });
      audio.record(audioAdapter.extract(controller.sim, controller.session));
      const timeS = controller.sim.state.tick / SIM_HZ;
      const bodyId = controller.getUiState().controlledBodyId;
      const listener = extractListenerEcef(
        { ...shell.listener().getAudioListenerState(), bodyId },
        controller.sim,
      ) ?? {};
      const sound = audio.update({
        simTimeS: timeS,
        ...listener,
        onboardBodyId: listener.onboardBodyId ?? bodyId,
        cinematicFx: engine.quality?.preset ?? 'medium',
        warp: controller.timeScale,
        paused: controller.paused,
        userMuted: audioState.userMuted,
      });
      const options = {
        dtS: dt, timeS, timeScale: controller.timeScale,
        interpAccS: controller.getRenderAlphaS?.() ?? 0,
        acousticShakeLevel: sound.shakeLevel, reducedMotion: reducedMotion.matches,
      };
      engine.sync(controller.sim, controller.session, options);
      shell.syncPanes(controller.sim, controller.session, options);
    } catch (error) {
      try { controller.pause(); } catch { /* already stopped */ }
      window.f9ShowError?.(error);
      return;
    }
    globalThis.requestAnimationFrame(frame);
  }
  globalThis.requestAnimationFrame(frame);

  window.simPro = { THREE, engine, controller, shell, scenario };
  globalThis.addEventListener?.('pagehide', () => {
    resizeObserver?.disconnect?.();
    shell.dispose?.();
    audio.dispose?.();
  }, { once: true });
}

boot().catch((error) => {
  window.f9ShowError?.(error);
});
