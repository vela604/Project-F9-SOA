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
import { readExtendedTelemetry, readEngineBasalSnapshot, getBodiesSummary } from '../src/ui/telemetry-store.js';
import { drawHud, hudLayout, ARC_SPAN_S, UNITS } from './sim-pro-hud.js';
import { createPopovers, decorate } from './sim-pro-chrome.js';
import { createReportDialog, flightEvents } from './sim-pro-report.js';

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

const SITE_LINKS = Object.freeze([
  ['index.html', 'Home'], ['simulation.html', 'Control Room'], ['simulation-pro.html', 'Simulation Pro'],
  ['zads-fleet.html', 'Vehicle Control'], ['zads-bases.html', 'Ground Control'], ['components.html', 'Components'],
]);
const QUALITY_ORDER = ['low', 'medium', 'high', 'ultra'];
/** Extra screens are extra WebGL contexts: cap them so four can run without exhausting the GPU. */
function paneQuality(index, count, wanted, mobile) {
  if (index === 0) return wanted;
  const cap = mobile ? 'low' : (count >= 3 ? 'medium' : 'high');
  return QUALITY_ORDER[Math.min(QUALITY_ORDER.indexOf(wanted), QUALITY_ORDER.indexOf(cap))] ?? cap;
}
const roleLabel = (role) => String(role || 'body').toLowerCase().replace(/^./, (c) => c.toUpperCase());
const CAMERA_LABELS = { cinematic: 'Cinematic', chase: 'Chase', pad: 'Pad', onboard: 'Onboard', 'booster-follow': 'Booster follow', droneship: 'Droneship', orbit: 'Orbit' };

function mountShell({ root, controller, engine, initialMissionTitle, audio = null, audioState, makeEngine, sites = null, isMobile = false }) {
  const doc = root.ownerDocument;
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
  const popovers = createPopovers(root);
  const group = (name, label) => add(dock, 'div', { class: `pp-group pp-group-${name}`, role: 'group', 'aria-label': label });

  const brand = group('brand', 'Site and mission');
  const markBtn = add(brand, 'button', { class: 'pp-mark', type: 'button', title: 'ZADS menu', 'aria-label': 'ZADS menu' });
  decorate(markBtn, 'caret');
  add(markBtn, 'span', { text: 'ZADS' });
  const menu = popovers.attach(markBtn, 'ZADS pages');
  menu.classList.add('pp-menu');
  for (const [href, text] of SITE_LINKS) {
    const link = add(menu, 'a', { href, text });
    if (href === 'simulation-pro.html') link.setAttribute('aria-current', 'page');
  }
  const vehicleSel = picker(brand, 'Vehicle', [['f9b5', 'Falcon 9'], ['fh', 'Falcon Heavy']], (v) => load(v));
  const cue = add(brand, 'div', { class: 'pp-cue' });
  const cueTitle = add(cue, 'b');
  const cuePhase = add(cue, 'span');
  let missionTitle = initialMissionTitle ?? '';

  const flight = group('flight', 'Flight controls');
  const mainBtn = button(flight, '', () => {
    if (controller.getUiState().clampsEngaged) { controller.ignite({ throttle: 1 }); controller.releaseClamps(); controller.play(); } else controller.togglePause();
  }, 'Launch / pause (Space)');
  mainBtn.classList.add('pp-primary');
  const resetBtn = button(flight, '', () => load(controller.getUiState().vehicleId), 'Reset on pad (R)');
  decorate(resetBtn, 'reset', 'Reset');
  resetBtn.setAttribute('aria-label', 'Reset on pad');
  const seqBtn = add(flight, 'button', { class: 'pp-btn', type: 'button', title: 'Trigger flight events by hand' });
  decorate(seqBtn, 'caret', 'Flight sequence');
  const seqPanel = popovers.attach(seqBtn, 'Flight sequence', () => refresh());
  const partsOf = (body) => [...(body.assembly?.nodes.values() ?? [])];
  const stagesOn = (body) => new Set(partsOf(body).map((part) => part.capabilities?.stage));
  const bodies = () => [...controller.sim.state.bodies.values()];
  // Commands go to whichever body really owns the hardware: after separation the controller
  // keeps "control" of the booster while the fairing rides on the upper stage.
  const send = (command) => {
    controller.session.bus.enqueue({ ...command, source: 'manual' });
    status(controller.paused ? 'Queued. It happens when the flight resumes.' : 'Command sent');
  };
  const nextStaging = () => {
    for (const body of bodies()) {
      const stages = stagesOn(body);
      const sides = ['sr-b', 'sl-b'].filter((s) => stages.has(s));
      if (sides.length && stages.has('core')) return { body, stages: sides, label: 'Separate side boosters' };
      if (stages.has('s2')) {
        const lower = ['core', 's1'].find((s) => stages.has(s));
        if (lower) return { body, stages: [lower], label: 'Separate stage' };
      }
    }
    return null;
  };
  const fairingBody = () => bodies().find((body) => stagesOn(body).has('s2') && partsOf(body).some((part) => part.kind === 'fairing'));
  const legBodies = () => bodies().filter((body) => (controller.session.hardware?.get(body.id)?.legActuators.size ?? 0) > 0);
  const sepBtn = button(seqPanel, 'Separate stage', () => {
    const next = nextStaging();
    if (next) for (const stageId of next.stages) send({ type: 'stage.separate', bodyId: next.body.id, stageId, impulseNs: 15000 });
  });
  const fairingBtn = button(seqPanel, 'Jettison fairing', () => {
    const body = fairingBody();
    if (body) send({ type: 'fairing.split', bodyId: body.id, impulseNs: 1500 });
  });
  let legsDown = false;
  const legsBtn = button(seqPanel, 'Deploy landing legs', () => {
    legsDown = !legsDown;
    for (const body of legBodies()) send({ type: 'legs.deploy', bodyId: body.id, deploy: legsDown });
  });
  const seqHint = add(seqPanel, 'p', { class: 'soft' });
  function refreshSequence(state) {
    const held = state.clampsEngaged;
    const next = nextStaging();
    sepBtn.textContent = next?.label ?? 'Stages separated';
    sepBtn.disabled = held || !next;
    fairingBtn.disabled = held || !fairingBody();
    legsBtn.textContent = legsDown ? 'Stow landing legs' : 'Deploy landing legs';
    legsBtn.disabled = held || legBodies().length === 0;
    seqHint.textContent = held ? 'Launch first. These stay locked while the clamps hold.' : 'Flown by hand. There is no autopilot here.';
  }

  const time = group('time', 'Time');
  const warpSel = picker(time, 'Time warp', [['1', '1×'], ['2', '2×'], ['5', '5×'], ['10', '10×']], (v) => controller.setTimeScale(Number(v)));
  const ffSel = picker(time, 'Skip ahead', [['', 'Skip ahead'], ['30', '+30 s'], ['120', '+2 min'], ['600', '+10 min']], (v) => {
    ffSel.value = '';
    if (v) controller.runFastForward({ seconds: Number(v), autoPlanetView: false }).catch((e) => status(e.message));
  });

  const setup = group('setup', 'Frame and picture');
  let frame = 'earth';
  let unit = 'km/h';
  const frameBtn = button(setup, 'Earth FoR', () => { frame = frame === 'earth' ? 'inertial' : 'earth'; }, 'Frame of reference (E)');
  const unitSel = picker(setup, 'Speed unit', Object.keys(UNITS).map((u) => [u, u]), (v) => { unit = v; });
  let hour = null;
  picker(setup, 'Pad local time', [['12', 'Pad 12:00'], ['18', 'Pad 18:00'], ['21', 'Pad 21:00'], ['6', 'Pad 06:00']], (v) => {
    hour = Number(v);
    for (const p of panes) p.engine.setLocalSolarHour(hour);
  });
  let quality = engine.quality?.preset ?? 'medium';
  picker(setup, 'Quality', ['low', 'medium', 'high', 'ultra'].map((q) => [q, `${q[0].toUpperCase()}${q.slice(1)} quality`]), (v) => {
    quality = v;
    applyQuality();
  }).value = quality;
  function applyQuality() {
    panes.slice(0, count).forEach((p, i) => {
      const next = paneQuality(i, count, quality, isMobile);
      if (p.quality !== next) { p.quality = next; p.engine.setQuality(next); }
    });
  }

  const layoutGroup = group('layout', 'Number of screens');
  layoutGroup.classList.add('pp-seg');

  const view = group('view', 'Report and display');
  const debriefBtn = button(view, 'Debrief', () => openDebrief(), 'Flight debrief (D)');
  const helpBtn = button(view, '?', () => openHelp(), 'Shortcuts');
  const fullBtn = button(view, '', () => toggleFullscreen(), 'Fullscreen (F)');
  decorate(fullBtn, 'full');
  fullBtn.setAttribute('aria-label', 'Fullscreen');
  const cleanBtn = button(view, '', () => setClean(true), 'Hide controls (H)');
  decorate(cleanBtn, 'eyeOff', 'Clean');
  const restore = add(root, 'button', { class: 'pp-restore', type: 'button', title: 'Show controls (H)', 'aria-label': 'Show controls' });
  decorate(restore, 'eye');
  restore.addEventListener('click', () => setClean(false));
  function setClean(on) {
    popovers.close();
    root.classList.toggle('pp-clean', on);
  }
  function toggleFullscreen() {
    const request = doc.fullscreenElement ? doc.exitFullscreen?.() : doc.documentElement.requestFullscreen?.();
    request?.catch?.(() => status('Fullscreen is not available here'));
  }
  const freshStats = () => ({ altitude: 0, speedEarth: 0, speedInertial: 0, q: 0, g: 0, apogee: null, startPropellantKg: null, propellantKg: 0, downrange: 0, apogeeNow: null, perigeeNow: null, durationS: 0 });
  let stats = freshStats();
  // Flight record of the mission stage. Only live frames feed it.
  function track(shown, ext) {
    const total = (shown.feed?.snapshot?.().tanks ?? []).reduce((sum, tank) => sum + (tank.propellantMassKg || 0), 0);
    stats.startPropellantKg ??= total;
    stats.propellantKg = total;
    stats.altitude = Math.max(stats.altitude, ext.baseAltitudeM || 0);
    stats.speedEarth = Math.max(stats.speedEarth, ext.speedRelativeMps || 0);
    stats.speedInertial = Math.max(stats.speedInertial, ext.speedInertialMps || 0);
    stats.q = Math.max(stats.q, ext.dynamicPressurePa || 0);
    stats.g = Math.max(stats.g, ext.accelG || 0);
    stats.downrange = ext.downrangeM || 0;
    stats.apogeeNow = ext.apogeeM;
    stats.perigeeNow = ext.perigeeM;
    if (shown.liftoff) {
      stats.apogee = Math.max(stats.apogee ?? ext.apogeeM, ext.apogeeM);
      stats.durationS = Math.max(0, shown.timeS - shown.liftoff.timeS);
    }
  }
  function report() {
    const events = controller.getEvents?.() ?? [];
    const contact = controller.session.contactStatus?.(controller.session.activeBodyId);
    const vehicleId = controller.getUiState().vehicleId;
    const used = Math.max(0, (stats.startPropellantKg ?? 0) - stats.propellantKg);
    return {
      vehicle: vehicleDisplayName(vehicleId), vehicleId,
      mission: missionTitle.split(' · ').slice(1).join(' · ') || 'Launch',
      status: contact?.crashLogged ? 'Vehicle lost' : contact?.landedLogged ? 'Landed' : events.some((e) => e.type === 'liftoff') ? 'In flight' : 'Standing by',
      unit, frame,
      durationS: stats.durationS, peakAltitudeM: stats.altitude, peakSpeedEarthMps: stats.speedEarth, peakSpeedInertialMps: stats.speedInertial,
      apogeeM: stats.apogeeNow, perigeeM: stats.perigeeNow, peakApogeeM: stats.apogee, downrangeM: stats.downrange,
      maxQPa: stats.q, peakG: stats.g,
      propellantUsedKg: used, propellantUsedPct: stats.startPropellantKg ? (used / stats.startPropellantKg) * 100 : 0,
      events: flightEvents(events).map(({ type, kind, label, t }) => ({ type, kind, label, t })),
    };
  }
  const dialog = createReportDialog(root, { getReport: () => { refresh(); return report(); }, status: (m) => status(m) });
  const openDebrief = () => dialog.showDebrief();
  const openHelp = () => dialog.showGuide();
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
  // One screen at a time owns the sound; -1 is silence.
  function focusSound(next) {
    soundPane = next;
    const muted = next < 0;
    if (audioState.userMuted === muted) return;
    audioState.userMuted = muted;
    audio?.setMuted(muted);
    if (!muted) audio?.unlock().catch(() => status('Sound is unavailable'));
  }
  function addPane(paneEngine, canvas) {
    const index = panes.length;
    const box = add(grid, 'section', { class: 'pp-pane', 'aria-label': `Screen ${index + 1}` });
    box.append(canvas);
    const p = { box, canvas, engine: paneEngine, quality: paneEngine.quality?.preset ?? null, want: 'rocket', bodyId: null, view: 'local', camera: 'auto', trail: true, traj: false, eng: true, data: false, offset: 0, focus: '' };
    p.hud = add(box, 'canvas', { class: 'pp-hud' });
    const tools = add(box, 'div', { class: 'pp-tools' });
    p.tools = tools;
    p.subject = picker(tools, 'Follow', [['rocket', 'Rocket']], (v) => { p.want = v; });
    picker(tools, 'View', [['local', 'Local'], ['planet', 'Planet']], (v) => { p.view = v; });
    p.cameraSel = picker(tools, 'Camera', [['auto', 'Auto camera']], (v) => { p.camera = v; });
    button(tools, '−', () => p.engine.zoomBy(1.25), 'Zoom out');
    button(tools, '+', () => p.engine.zoomBy(0.8), 'Zoom in');
    p.toggles = [['trail', 'Trail'], ['traj', 'Trajectory'], ['eng', 'Engines'], ['data', 'Data']].map(([key, label]) => [key, button(tools, label, () => { p[key] = !p[key]; })]);
    p.soundBtn = button(tools, '', () => {
      if (!audio) return;
      focusSound(soundPane === index ? -1 : index);
    }, 'Sound from this screen');
    p.soundBtn.classList.add('pp-sound');
    p.canvas.addEventListener('wheel', (e) => { e.preventDefault(); p.engine.zoomBy(e.deltaY > 0 ? 1.1 : 0.9); }, { passive: false });
    addScrubber(p);
    p.observer = new globalThis.ResizeObserver(() => p.engine.resize(canvas.clientWidth || 1, canvas.clientHeight || 1));
    p.observer.observe(canvas);
    panes.push(p);
    return p;
  }
  addPane(engine, doc.getElementById('view'));

  function paint(p) {
    if (!p.last) return;
    drawHud(p.hud, { ...p.last, offset: Math.max(-p.last.t, p.offset) });
    p.liveBtn.hidden = !(p.pinned && p.offset < 0);
    p.strip.setAttribute('aria-valuenow', String(Math.round(Math.max(0, p.last.t + p.offset))));
  }
  // A hit area over the arc only, so looking back never orbits the 3D camera.
  function addScrubber(p) {
    p.pinned = false;
    p.offset = 0;
    p.strip = add(p.box, 'div', { class: 'pp-scrub', role: 'slider', 'aria-label': 'Timeline. Drag or use arrow keys to look back.', title: 'Drag to look back. Double-click to hold.' });
    p.strip.tabIndex = 0;
    p.liveBtn = add(p.box, 'button', { class: 'pp-btn pp-live', type: 'button', text: 'Live' });
    p.liveBtn.hidden = true;
    let drag = null;
    let easing = 0;
    const stop = () => { globalThis.cancelAnimationFrame(easing); easing = 0; };
    const goLive = () => {
      stop();
      p.pinned = false;
      const step = () => {
        p.offset *= 0.8;
        if (p.offset > -0.1) p.offset = 0;
        paint(p);
        easing = p.offset ? globalThis.requestAnimationFrame(step) : 0;
      };
      step();
    };
    const limit = (v) => Math.max(-(p.last?.t ?? 0), Math.min(0, v));
    p.strip.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      e.preventDefault();
      stop();
      drag = { x: e.clientX, offset: p.offset, moved: false };
      p.strip.setPointerCapture(e.pointerId);
    });
    p.strip.addEventListener('pointermove', (e) => {
      e.stopPropagation();
      if (!drag) return;
      if (Math.abs(e.clientX - drag.x) > 3) drag.moved = true;
      const half = hudLayout(p.hud.clientWidth, p.hud.clientHeight, p.tools.offsetHeight).half;
      p.offset = limit(drag.offset - ((e.clientX - drag.x) * ARC_SPAN_S) / half);
      paint(p);
    });
    const release = (e) => {
      e.stopPropagation();
      if (!drag) return;
      drag = null;
      if (!p.pinned) goLive();
    };
    p.strip.addEventListener('pointerup', release);
    p.strip.addEventListener('pointercancel', release);
    p.strip.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      if (p.pinned) { goLive(); return; }
      stop();
      p.pinned = true;
      p.offset = limit(p.offset || -10);
      paint(p);
    });
    p.strip.addEventListener('keydown', (e) => {
      const delta = { ArrowLeft: -5, ArrowRight: 5 }[e.key];
      if (delta) { e.preventDefault(); stop(); p.offset = limit(p.offset + delta); p.pinned = p.offset < 0; paint(p); }
      if (e.key === 'End' || e.key === 'Escape') goLive();
    });
    p.liveBtn.addEventListener('click', goLive);
    p.goLive = goLive;
    p.resetScrub = () => { stop(); drag = null; p.pinned = false; p.offset = 0; };
  }
  function placeScrubber(p) {
    const W = p.hud.clientWidth, H = p.hud.clientHeight;
    if (!W || !H) return;
    const { apex, half, rise } = hudLayout(W, H, p.tools.offsetHeight);
    const box = `${Math.round(W / 2 - half)}px ${Math.round(apex - 14)}px ${Math.round(half * 2)}px ${Math.round(rise + 26)}px`;
    if (p.strip.dataset.box === box) return;
    p.strip.dataset.box = box;
    const [left, topPx, width, height] = box.split(' ');
    Object.assign(p.strip.style, { left, top: topPx, width, height });
    p.liveBtn.style.top = `${Math.max(0, apex - 50)}px`;
  }
  // Each extra screen is its own renderer on the same simulation, created on first use.
  function setLayout(n) {
    while (panes.length < n) {
      const canvas = doc.createElement('canvas');
      const extra = makeEngine(canvas, paneQuality(panes.length, n, quality, isMobile));
      if (hour !== null) extra.setLocalSolarHour(hour);
      extra.planetView?.setTrajectoryFrame?.(frame);
      const p = addPane(extra, canvas);
      if (panes.length === 2) p.view = 'planet';
      p.box.querySelector('select[title="View"]').value = p.view;
    }
    count = n;
    grid.dataset.n = String(n);
    panes.forEach((p, i) => { p.box.hidden = i >= n; });
    applyQuality();
    if (soundPane >= n) focusSound(0);
    for (const [i, b] of layoutButtons.entries()) b.setAttribute('aria-pressed', String(i + 1 === n));
  }
  const layoutButtons = [1, 2, 3, 4].map((n) => button(layoutGroup, String(n), () => setLayout(n), `${n} screen layout`));
  setLayout(1);

  function load(vehicleId) {
    const vid = vehicleId === 'fh' ? 'fh' : 'f9b5';
    controller.loadScenario('pad-ready', { vehicleId: vid });
    missionTitle = `${vehicleDisplayName(vid)} · Pad Ready`;
    legsDown = false;
    for (const p of panes) { p.focus = ''; p.want = 'rocket'; p.resetScrub(); p.camera = 'auto'; p.cameraSel.value = 'auto'; p.engine.setViewpoint(null); p.engine.planetView?.clearTrails?.(); }
    stats = freshStats();
  }

  /** Points a screen at its chosen subject and returns the body whose numbers it should show. */
  function applyPane(p, shown) {
    const { cards, siteTargets, rocketId, onPad } = shown;
    const boosters = cards.filter((b) => b.id !== rocketId && /BOOSTER|STAGE 1/.test(b.role ?? ''));
    const options = [['rocket', 'Rocket'],
      ...(boosters.length || p.want === 'booster' ? [['booster', 'Booster']] : []),
      ...cards.map((b, i) => [`body:${b.id}`, `${roleLabel(b.role)} ${cards.length > 1 ? i + 1 : ''}`.trim()]),
      ...siteTargets.map((t) => [`site:${t.id}`, t.name ?? t.id])];
    fill(p.subject, options);
    // Keep the choice even while the body is not in the picture (for example before separation).
    p.subject.value = options.some((o) => o[0] === p.want) ? p.want : 'rocket';
    const seats = p.engine.listViewpoints?.() ?? [];
    fill(p.cameraSel, [['auto', 'Auto camera'], ...Object.entries(CAMERA_LABELS), ...seats.map((v) => [`seat:${v.id}`, `Seat: ${v.name ?? v.id}`])]);
    const site = p.want.startsWith('site:') ? siteTargets.find((t) => `site:${t.id}` === p.want) : null;
    let bodyId = rocketId;
    if (p.want === 'booster' && boosters.length) bodyId = boosters[0].id;
    else if (p.want.startsWith('body:') && cards.some((b) => `body:${b.id}` === p.want)) bodyId = p.want.slice(5);
    p.bodyId = bodyId;
    p.siteName = site ? (site.name ?? site.id) : '';
    const focus = site ? p.want : `body:${bodyId}`;
    // The renderer silently refocuses when a body disappears, so re-apply when the body set changes.
    const key = `${focus}|${cards.map((b) => b.id).join()}`;
    if (key !== p.focus) {
      p.focus = key;
      if (site) p.engine.setFocusSite(site.id); else p.engine.setFocusBody(bodyId);
    }
    if (p.engine.getViewMode() !== p.view) p.engine.setViewMode(p.view);
    const seat = p.camera.startsWith('seat:') ? p.camera.slice(5) : null;
    if ((p.engine.getViewpoint()?.id ?? null) !== seat) p.engine.setViewpoint(seat);
    const mode = p.camera === 'auto' ? (onPad ? 'cinematic' : 'chase') : p.camera;
    if (!seat && p.engine.getCameraMode() !== mode) p.engine.setCameraMode(mode);
    p.engine.planetView?.setTrajectoryFrame?.(frame);
    p.engine.setTrailsVisible(p.trail);
    p.engine.setOrbitVisible(p.traj);
    for (const [name, b] of p.toggles) b.setAttribute('aria-pressed', String(p[name]));
    return bodyId;
  }

  /** What the screens are showing right now. */
  function liveFrame() {
    const state = controller.getUiState();
    const { sim, session, feed } = controller;
    const events = controller.getEvents?.() ?? [];
    const liftoff = events.find((e) => e.type === 'liftoff');
    const timeS = controller.getTelemetryLatest?.()?.timeS ?? state.timeS ?? 0;
    return {
      sim, session, feed, state, events, liftoff, timeS,
      cards: getBodiesSummary(sim, session, feed),
      siteTargets: state.siteTargets ?? [],
      rocketId: session.activeBodyId,
      onPad: !liftoff && state.clampsEngaged,
    };
  }

  const km = (m) => (Number.isFinite(m) ? `${(m / 1000).toFixed(1)} km` : '–');
  const num = (x, digits, suffix) => (Number.isFinite(x) ? `${x.toFixed(digits)}${suffix}` : '–');
  function readBody(shown, bodyId) {
    const body = shown.sim.state.bodies.get(bodyId) ?? null;
    return {
      ext: readExtendedTelemetry(shown.sim, shown.session, shown.feed, sites, body),
      engines: readEngineBasalSnapshot(shown.sim, shown.session, body).engines,
    };
  }

  function refresh() {
    if (doc.hidden) return;
    const shown = liveFrame();
    const { state, events, liftoff, onPad } = shown;
    const flying = Boolean(liftoff);
    const t = flying ? Math.max(0, shown.timeS - liftoff.timeS) : 0;
    const marks = flightEvents(events);
    const phase = state.crashed ? 'Vehicle lost' : (onPad ? 'Standing by' : (marks.at(-1)?.label ?? 'Ignition'));
    const cache = new Map();
    const read = (id) => cache.get(id) ?? cache.set(id, readBody(shown, id)).get(id);
    track(shown, read(shown.rocketId).ext);
    panes.slice(0, count).forEach((p, i) => {
      const { ext, engines } = read(applyPane(p, shown));
      const data = [['Apogee', km(ext.apogeeM)], ['Perigee', ext.perigeeM < 0 ? 'Below ground' : km(ext.perigeeM)], ['Downrange', km(ext.downrangeM)], ['G-force', num(ext.accelG, 2, ' g')], ['Dynamic pressure', num(ext.dynamicPressurePa / 1000, 1, ' kPa')], ['TWR', num(ext.twrLive, 2, '')]];
      p.last = {
        t, flying, marks, phase, unit, showEngines: p.eng, more: p.data ? data : [], engines,
        frameTag: frame === 'earth' ? 'EF' : 'ECI', topInset: p.tools.offsetHeight, siteName: p.siteName,
        speed: (frame === 'earth' ? ext.speedRelativeMps : ext.speedInertialMps) ?? 0,
        altitude: ext.baseAltitudeM ?? 0, fuel: ext.tankFillFraction ?? 0, fuelKg: ext.propellantKg ?? 0,
      };
      placeScrubber(p);
      paint(p);
      const on = soundPane === i;
      decorate(p.soundBtn, on ? 'soundOn' : 'soundOff', on ? 'Sound on' : '');
      p.soundBtn.setAttribute('aria-pressed', String(on));
      p.soundBtn.setAttribute('aria-label', on ? 'Sound on. Turn off' : 'Play sound from this screen');
    });
    const action = state.clampsEngaged && !flying ? 'Launch' : (state.paused ? 'Resume' : 'Pause');
    decorate(mainBtn, action === 'Pause' ? 'pause' : 'play', action);
    cueTitle.textContent = missionTitle;
    cuePhase.textContent = phase;
    refreshSequence(state);
    unitSel.value = unit;
    vehicleSel.value = state.vehicleId === 'fh' ? 'fh' : 'f9b5';
    warpSel.value = String(controller.timeScale);
    frameBtn.textContent = frame === 'earth' ? 'Earth FoR' : 'Inertial FoR';
  }

  const keys = {
    ' ': () => mainBtn.click(), r: () => resetBtn.click(), e: () => frameBtn.click(), d: () => debriefBtn.click(),
    f: () => toggleFullscreen(), h: () => setClean(!root.classList.contains('pp-clean')), '?': () => helpBtn.click(),
    u: () => { const all = Object.keys(UNITS); unit = all[(all.indexOf(unit) + 1) % all.length]; refresh(); },
    1: () => setLayout(1), 2: () => setLayout(2), 3: () => setLayout(3), 4: () => setLayout(4),
  };
  function onKeydown(event) {
    if (event.key === 'Escape' && popovers.close()) return;
    if (event.ctrlKey || event.metaKey || event.altKey || dialog.isOpen) return;
    const tag = event.target?.tagName;
    if (/SELECT|INPUT|TEXTAREA/.test(tag)) return;
    // Space and Enter already activate a focused button or link.
    if (/BUTTON|^A$/.test(tag) && (event.key === ' ' || event.key === 'Enter')) return;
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
    listenerBodyId: () => (panes[soundPane] ?? panes[0]).bodyId,
    syncPanes(sim, session, options) { for (const p of panes.slice(1, count)) p.engine.sync(sim, session, options); },
    dispose() {
      globalThis.clearInterval(timer);
      doc.removeEventListener('keydown', onKeydown);
      popovers.dispose();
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
    sites,
    isMobile,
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
      const bodyId = shell.listenerBodyId() ?? controller.session.activeBodyId;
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
