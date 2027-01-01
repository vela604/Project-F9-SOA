// ZADS Simulation Pro: mission presentation page for a general audience.
import * as THREE from 'three';
import { createScenario, SCENARIO_IDS } from '../../src/sim/scenarios.js';
import { createSitesRegistry } from '../../src/world/sites.js';
import { loadSitesData } from '../../src/world/sites-store.js';
import { loadViewpointsData } from '../../src/world/viewpoints-store.js';
import { createEphemeris, julianDate } from '../../src/world/ephemeris.js';
import { windAt, windBearingFromDeg, windCompassLabel, windForecastAt } from '../../src/world/wind.js';
import { createRenderEngine } from '../../src/render/scene.js';
import { createMissionController } from '../../src/ui/controller.js';
import { createGncFactory } from '../../src/gnc/missions/registry.js';
import { createSensorModel } from '../../src/sensors/models.js';
import { createGuidancePanel, FULL_DIFFICULTY_NOISE } from './sim-pro-guidance.js';
import { loadLaunchHandoff, createControllerFromHandoff, orbitApsides, describeTargetOrbit } from '../../src/ui/fleet/mission-store.js';
import { loadZadsFont } from '../../src/ui/zads-font.js';
import { loadHardwareOverrides } from '../../src/config/hardware-specs.js';
import { SIM_HZ, EARTH } from '../../src/config/constants.js';
import { el } from '../../src/ui/panels/dom.js';
import { createSimAudioSourceAdapter, extractListenerEcef } from '../../src/ui/audio/source-adapter.js';
import { createRocketAudioEngine } from '../../src/ui/audio/engine.js';
import { readExtendedTelemetry, readEngineBasalSnapshot, getBodiesSummary } from '../../src/ui/telemetry-store.js';
import { drawHud, hudLayout, mmss, ARC_SPAN_S, UNITS } from './sim-pro-hud.js';
import { createPopovers, createSmartMenu, createCycle, decorate, wheelPixels } from './sim-pro-chrome.js';
import { createReportDialog, flightEvents } from './sim-pro-report.js';
import { createReplayRecorder, primedSim, snapshotTrails, restoreTrails } from './sim-pro-replay.js';
import { createMissionCatalog, FLEET_STORAGE_KEY } from './sim-pro-mission.js';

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
const REPLAY_SPEEDS = [0.25, 0.5, 1, 2];
const REPLAY_PRESETS = [[10, '10 s'], [30, '30 s'], [60, '60 s'], [120, '2 min']];
const QUICK_REPLAY_S = 15;
const SKIP_PRESETS = [[10, '+10 s'], [30, '+30 s'], [120, '+2 min'], [600, '+10 min']];
const AUTO_VIEW_UP_M = 120000;
const AUTO_VIEW_DOWN_M = 100000;
const COMMAND_LOCKED = 'Return to live to command the rocket';
/** mm:ss.s, rounded once so 59.96 s reads 01:00.0. */
const clock = (s) => {
  const tenths = Math.round(Math.abs(s) * 10);
  return `${mmss(Math.floor(tenths / 10))}.${tenths % 10}`;
};
/** Extra screens are extra WebGL contexts: cap them so four can run without exhausting the GPU. */
function paneQuality(index, count, wanted, mobile) {
  if (index === 0) return wanted;
  const cap = mobile ? 'low' : (count >= 3 ? 'medium' : 'high');
  return QUALITY_ORDER[Math.min(QUALITY_ORDER.indexOf(wanted), QUALITY_ORDER.indexOf(cap))] ?? cap;
}
const roleLabel = (role) => String(role || 'body').toLowerCase().replace(/^./, (c) => c.toUpperCase());
const CAMERA_LABELS = { chase: 'Chase', cinematic: 'Cinematic', pad: 'Pad', onboard: 'Onboard', 'booster-follow': 'Booster follow', droneship: 'Droneship', orbit: 'Orbit' };

const cameraOptions = (seats) => [...Object.entries(CAMERA_LABELS), ['auto', 'Auto camera'],
  ...seats.map((v) => [`seat:${v.id}`, `Seat: ${v.name ?? v.id}`])];

function mountShell({ root, controller, engine, flights, audio = null, audioState, makeEngine, sites = null, isMobile = false, recorder }) {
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
  /** A many-item picker with its own menu. */
  const picker = (parent, name, options, fn, value) => {
    const b = add(parent, 'button', { class: 'pp-btn', type: 'button', title: name });
    return createSmartMenu(popovers, b, { name, options, value, onPick: (v) => guard(() => fn(v))() });
  };
  /** A short list stepped by click, wheel or right-click. */
  const cycle = (parent, name, options, get, set, hint = name) => {
    const b = add(parent, 'button', { class: 'pp-btn', type: 'button', title: `${hint}. Click or scroll to change.` });
    const control = createCycle(b, { name, options, get, set: (v) => guard(() => set(v))() });
    control.paint();
    return Object.assign(control, { button: b });
  };

  // Two slim bars: the mission and its screens on top, time and picture below.
  const dock = add(root, 'header', { class: 'pp-dock pp-bar' });
  const bar = add(root, 'section', { class: 'pp-replay', 'aria-label': 'Replay controls' });
  bar.hidden = true;
  /** Null while live; otherwise the clip being watched. */
  let replay = null;
  const grid = add(root, 'main', { class: 'pp-grid' });
  const footBar = add(root, 'footer', { class: 'pp-foot-bar pp-bar' });
  const popovers = createPopovers(root);
  const group = (name, label, parent = dock) => add(parent, 'div', { class: `pp-group pp-group-${name}`, role: 'group', 'aria-label': label });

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
  const missionSel = picker(brand, 'Mission', flights.options(), (v) => load(v), flights.selected());
  missionSel.anchor.classList.add('pp-mission');
  const cue = add(brand, 'div', { class: 'pp-cue' });
  const cueTitle = add(cue, 'b');
  const cuePhase = add(cue, 'span');

  const flight = group('flight', 'Flight controls');
  const mainBtn = button(flight, '', () => {
    if (replay) togglePlay();
    else if (controller.getUiState().clampsEngaged) {
      // Guidance owns ignition and clamp release when engaged; Launch then only runs or pauses time.
      if (controller.getGuidanceState?.().engaged) controller.togglePause();
      else { controller.ignite({ throttle: 1 }); controller.releaseClamps(); controller.play(); }
    } else controller.togglePause();
  }, 'Launch / pause (Space)');
  mainBtn.classList.add('pp-primary');
  const resetBtn = button(flight, '', () => load(), 'Restart the mission (R)');
  decorate(resetBtn, 'reset', 'Reset');
  resetBtn.setAttribute('aria-label', 'Restart the mission');
  const guideBtn = add(flight, 'button', { class: 'pp-btn pp-guide', type: 'button', title: 'Guidance' });
  decorate(guideBtn, 'caret', 'Guidance');
  flight.prepend(guideBtn);
  const guidePanel = popovers.attach(guideBtn, 'Guidance', () => guidanceUi.sync());
  const guidanceUi = createGuidancePanel({
    panel: guidePanel,
    anchorBtn: guideBtn,
    storage: safeStorage,
    notify: (msg) => status(msg),
    getContext: () => {
      const bodyId = controller.session?.activeBodyId ?? null;
      let descriptor = null;
      if (bodyId && typeof controller.session?.effectorDescriptor === 'function') {
        try { descriptor = controller.session.effectorDescriptor(bodyId); } catch { descriptor = null; }
      }
      return {
        vehicleId: flights.current.vehicleId,
        vehicleName: flights.current.vehicleName,
        descriptor,
        guidanceState: controller.getGuidanceState?.() ?? { engaged: false, id: null, phase: null },
        clampsEngaged: Boolean(controller.getUiState?.().clampsEngaged),
        targetOrbit: flights.current.targetOrbit,
      };
    },
    onEngage: ({ missionId, params: gncParams, noisySensors }) => {
      controller.engageGuidance?.({
        factory: createGncFactory(missionId, { params: gncParams }),
        config: { targetOrbit: flights.current.targetOrbit },
        ...(noisySensors ? { sensorModel: createSensorModel(FULL_DIFFICULTY_NOISE) } : {}),
      });
      if (controller.getUiState().clampsEngaged) controller.play();
      refresh();
    },
    onDisengage: () => {
      controller.disengageGuidance?.();
      refresh();
    },
  });
  const syncGuidanceUi = () => guidanceUi.sync();
  const time = group('time', 'Time', footBar);
  const warp = cycle(time, 'Time warp', [[1, '1×'], [2, '2×'], [5, '5×'], [10, '10×']],
    () => controller.timeScale, (v) => controller.setTimeScale(v));
  const skipBtn = add(time, 'button', { class: 'pp-btn', type: 'button', title: 'Skip ahead' });
  decorate(skipBtn, 'skip', 'Skip');
  const skipMenu = popovers.attach(skipBtn, 'Skip ahead', () => refreshSkipMenu());
  skipMenu.classList.add('pp-skip-menu');
  add(skipMenu, 'b', { text: 'Skip ahead' });
  const skipChips = add(skipMenu, 'div', { class: 'pp-row' });
  const skipButtons = SKIP_PRESETS.map(([seconds, label]) => button(skipChips, label, () => skip(seconds), `Skip ${label}`));
  const skipRow = add(skipMenu, 'div', { class: 'pp-row' });
  const skipInput = add(skipRow, 'input', { type: 'number', min: '1', max: '3600', step: '1', inputmode: 'numeric', 'aria-label': 'Seconds to skip' });
  skipInput.value = '60';
  add(skipRow, 'span', { class: 'soft', text: 'seconds' });
  const skipCustom = () => skip(Math.min(3600, Math.max(1, Math.round(Number(skipInput.value)) || 60)));
  const skipGo = button(skipRow, 'Skip', skipCustom, 'Skip that many seconds');
  skipInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); guard(skipCustom)(); } });
  const skipHint = add(skipMenu, 'p', { class: 'soft' });
  function refreshSkipMenu() {
    const busy = Boolean(controller.getUiState().fastForwarding);
    const off = busy || Boolean(replay);
    for (const b of [...skipButtons, skipGo]) b.disabled = off;
    skipInput.disabled = off;
    skipHint.textContent = replay ? COMMAND_LOCKED : (busy ? 'Skipping ahead…' : 'Skipped flight can still be replayed.');
  }
  function skip(seconds) {
    if (replay || controller.getUiState().fastForwarding) return;
    popovers.close();
    // The recorder follows the skip chunk by chunk, so skipped flight can be replayed too.
    const flight = controller;
    const onProgress = () => { if (flight === controller) recorder.capture(flight.sim, flight.session, flight.feed); };
    flight.runFastForward({ seconds, autoPlanetView: false, onProgress }).then(onProgress).catch((e) => status(e.message));
  }
  const replayBtn = add(time, 'button', { class: 'pp-btn', type: 'button', title: 'Replay previous flight (P: last 15 s)' });
  decorate(replayBtn, 'replay', 'Replay');
  const replayMenu = popovers.attach(replayBtn, 'Replay previous', () => refreshReplayMenu());
  replayMenu.classList.add('pp-replay-menu');
  add(replayMenu, 'b', { text: 'Last seconds' });
  const chips = add(replayMenu, 'div', { class: 'pp-row' });
  const presetButtons = REPLAY_PRESETS.map(([seconds, label]) => button(chips, label, () => replayLast(seconds), `Replay the last ${label}`));
  const custom = add(replayMenu, 'div', { class: 'pp-row' });
  const customInput = add(custom, 'input', { type: 'number', min: '2', max: '300', step: '1', inputmode: 'numeric', 'aria-label': 'Seconds to replay' });
  customInput.value = '20';
  add(custom, 'span', { class: 'soft', text: 'seconds' });
  const watchCustom = () => replayLast(Math.min(300, Math.max(2, Number(customInput.value) || 20)));
  const watchBtn = button(custom, 'Watch', watchCustom, 'Replay that many seconds');
  customInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); guard(watchCustom)(); } });
  const replayHint = add(replayMenu, 'p', { class: 'soft' });
  add(replayMenu, 'b', { text: 'Events and phases' });
  const clipList = add(replayMenu, 'div', { class: 'pp-clips' });
  const clipNote = add(replayMenu, 'p', { class: 'soft' });

  const launchTimeS = () => (controller.getEvents?.() ?? []).find((e) => e.type === 'liftoff')?.timeS ?? null;
  const flightStamp = (timeS, launch) => `T${timeS < launch - 0.05 ? '−' : '+'}${mmss(Math.abs(timeS - launch))}`;
  function refreshReplayMenu() {
    const ready = Boolean(recorder.lastSeconds(1));
    const skipping = Boolean(controller.getUiState().fastForwarding);
    for (const b of [...presetButtons, watchBtn]) b.disabled = !ready || skipping;
    customInput.disabled = !ready || skipping;
    const range = recorder.range();
    replayHint.textContent = skipping ? 'Wait for the skip to finish.'
      : (ready ? `${Math.floor(range.durationS)} s recorded (up to 5 min is kept).` : 'Launch and fly a few seconds to record replay.');
    const clips = recorder.getClips(controller.getEvents?.() ?? []);
    const launch = launchTimeS() ?? range?.startS ?? 0;
    const signature = JSON.stringify([skipping, clips.map((c) => [c.id, flightStamp(c.startTimeS, launch), flightStamp(c.endTimeS, launch)])]);
    if (clipList.dataset.sig !== signature) {
      clipList.dataset.sig = signature;
      clipList.replaceChildren();
      for (const c of clips) {
        const b = button(clipList, '', () => enterReplay(c.startTimeS, c.endTimeS, c.label), `Replay ${c.label}`);
        b.classList.add('pp-clip');
        b.disabled = skipping;
        add(b, 'span', { text: c.label });
        add(b, 'span', { class: 'num', text: `${flightStamp(c.startTimeS, launch)} – ${flightStamp(c.endTimeS, launch)}` });
      }
    }
    clipNote.textContent = clips.length ? '' : 'No events recorded yet. Flight events will be listed here.';
    clipNote.hidden = Boolean(clips.length);
  }

  const barInfo = add(bar, 'div', { class: 'pp-replay-info' });
  add(barInfo, 'span', { class: 'pp-replay-badge', text: 'REPLAY' });
  const barLabel = add(barInfo, 'b');
  const barTime = add(barInfo, 'span', { class: 'num' });
  const barControls = add(bar, 'div', { class: 'pp-replay-controls' });
  const playBtn = button(barControls, '', () => togglePlay(), 'Play or pause the replay (Space)');
  const restartBtn = button(barControls, '', () => { seek(replay.startS); replay.playing = true; }, 'Restart the clip');
  decorate(restartBtn, 'reset');
  restartBtn.setAttribute('aria-label', 'Restart the clip');
  const loopBtn = button(barControls, 'Loop', () => { replay.loop = !replay.loop; }, 'Loop the clip');
  const speeds = add(barControls, 'div', { class: 'pp-group pp-seg', role: 'group', 'aria-label': 'Replay speed' });
  const speedButtons = REPLAY_SPEEDS.map((speed) => button(speeds, `${speed}×`, () => { replay.speed = speed; },
    speed > 1 ? `${speed}× replay (sound is silent above 1×)` : `${speed}× replay`));
  const range = add(bar, 'input', { type: 'range', class: 'pp-replay-range', step: 'any', 'aria-label': 'Replay position' });
  const liveReturn = button(bar, 'Return to Live', () => exitReplay(), 'Return to the live flight (Esc)');
  liveReturn.classList.add('pp-primary', 'pp-replay-return');
  range.addEventListener('pointerdown', () => { if (replay) replay.scrubbing = true; });
  for (const type of ['pointerup', 'pointercancel', 'change', 'blur']) range.addEventListener(type, () => { if (replay) replay.scrubbing = false; });
  range.addEventListener('input', () => seek(Number(range.value)));
  range.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -5, PageUp: 5 }[e.key];
    if (step && replay) { e.preventDefault(); seek(replay.cursorS + step); }
  });

  function refreshBar() {
    if (!replay) return;
    const launch = replay.launchS;
    const stamp = (s) => (launch === null ? clock(s - replay.startS) : `T${s < launch - 0.05 ? '−' : '+'}${clock(s - launch)}`);
    const time = `${stamp(replay.cursorS)} / ${launch === null ? clock(replay.endS - replay.startS) : stamp(replay.endS)}`;
    if (barTime.textContent !== time) barTime.textContent = time;
    barLabel.textContent = replay.label;
    decorate(playBtn, replay.playing ? 'pause' : 'play', replay.playing ? 'Pause' : 'Play');
    loopBtn.setAttribute('aria-pressed', String(replay.loop));
    speedButtons.forEach((b, i) => b.setAttribute('aria-pressed', String(REPLAY_SPEEDS[i] === replay.speed)));
    range.value = String(replay.cursorS);
    range.setAttribute('aria-valuetext', time);
  }

  /** Move the playhead. The next rendered frame rebuilds trails and effects from there. */
  function seek(timeS) {
    if (!replay) return;
    replay.cursorS = Math.min(replay.endS, Math.max(replay.startS, timeS));
    replay.frame = recorder.buildReplayFrame(replay.cursorS);
    replay.jumped = true;
    refreshBar();
  }
  function togglePlay() {
    if (!replay) return;
    if (!replay.playing && replay.cursorS >= replay.endS - 1e-3) seek(replay.startS);
    replay.playing = !replay.playing;
    refreshBar();
  }
  function enterReplay(startS, endS, label) {
    if (controller.getUiState().fastForwarding) { status('Wait for the skip to finish'); return; }
    popovers.close();
    if (!replay) {
      refresh(); // one last live frame, so the flight record is complete
      controller.pause();
      for (const p of panes) p.resetScrub();
      replay = { speed: 1, loop: true, saved: snapshotTrails(panes) };
      bar.hidden = false;
    }
    Object.assign(replay, { startS, endS, label, cursorS: startS, playing: true, scrubbing: false, launchS: launchTimeS() });
    range.min = String(startS);
    range.max = String(endS);
    seek(startS);
    refresh();
  }
  function replayLast(seconds) {
    const clip = recorder.lastSeconds(seconds);
    if (!clip) { status('Not enough flight recorded yet'); return; }
    enterReplay(clip.startS, clip.endS, `Last ${Math.round(clip.endS - clip.startS)} s`);
  }
  function closeReplayUi() {
    replay = null;
    bar.hidden = true;
    for (const p of panes) { p.focus = ''; p.resetScrub(); }
  }
  /** Back to the paused live flight, with each screen's own trail as it was. */
  function exitReplay() {
    if (!replay) return;
    const { saved } = replay;
    closeReplayUi();
    refresh();
    // Prime first: restoring afterwards keeps the earlier tick from touching the live trails.
    const early = primedSim(controller.sim);
    for (const p of panes.slice(0, count)) p.engine.sync(early, controller.session, { dtS: 0 });
    restoreTrails(panes, saved, controller.sim);
    for (const p of panes.slice(0, count)) p.engine.sync(controller.sim, controller.session, { dtS: 0 });
    status('Back to live. Press Resume to fly on.');
  }
  /** Advance the playhead by wall time and return what this frame should draw, or null when live. */
  function replayStep(dt) {
    if (!replay) return null;
    if (replay.playing && !replay.scrubbing) {
      let next = replay.cursorS + dt * replay.speed;
      if (next >= replay.endS) {
        // Hold the last instant for one frame, then loop.
        if (replay.loop && replay.cursorS >= replay.endS) { next = replay.startS; replay.jumped = true; }
        else { next = replay.endS; replay.playing = replay.loop; }
      }
      replay.cursorS = next;
      replay.frame = recorder.buildReplayFrame(next);
    }
    const ids = [...replay.frame.sim.state.bodies.keys()].join();
    const changed = ids !== replay.ids;
    replay.ids = ids;
    const jumped = replay.jumped;
    replay.jumped = false;
    if (jumped) for (const p of panes) p.focus = '';
    if (jumped || changed || !replay.playing) refresh();
    refreshBar();
    return { ...replay.frame, playing: replay.playing && !replay.scrubbing, speed: replay.speed, jumped };
  }
  /** After a jump: settle one-shot effects and redraw each screen's trail up to the playhead. */
  function primeReplay(frame) {
    const early = primedSim(frame.sim);
    for (const p of panes.slice(0, count)) {
      p.engine.sync(early, frame.session, { dtS: 0 });
      recorder.seedTrails(p.engine.planetView, frame.timeS);
    }
  }

  const setup = group('setup', 'Frame and picture', footBar);
  let frame = 'earth';
  let unit = 'km/h';
  const frameBtn = button(setup, 'Earth FoR', () => { frame = frame === 'earth' ? 'inertial' : 'earth'; }, 'Frame of reference (E)');
  const units = cycle(setup, 'Speed unit', Object.keys(UNITS).map((u) => [u, u]), () => unit, (v) => { unit = v; }, 'Speed unit (U)');
  const displayBtn = add(setup, 'button', { class: 'pp-btn', type: 'button', title: 'Display settings' });
  decorate(displayBtn, 'caret', 'Display');
  const displayPanel = popovers.attach(displayBtn, 'Display settings');
  let hour = '12';
  const hourCycle = cycle(displayPanel, 'Pad local time', [['12', 'Pad 12:00'], ['18', 'Pad 18:00'], ['21', 'Pad 21:00'], ['6', 'Pad 06:00']], () => hour, (v) => {
    hour = v;
    for (const p of panes) p.engine.setLocalSolarHour(Number(v));
    hourCycle.paint();
  });
  let quality = engine.quality?.preset ?? 'medium';
  const qualityCycle = cycle(displayPanel, 'Quality', QUALITY_ORDER.map((q) => [q, q[0].toUpperCase() + q.slice(1) + ' quality']), () => quality, (v) => {
    quality = v;
    applyQuality();
    qualityCycle.paint();
  });
  let windPreset = controller.sim.config.wind?.mode ?? 'none';
  const windCycle = cycle(displayPanel, 'Wind', [['none', 'Wind: Off'], ['stochastic', 'Wind: Stochastic'], ['profile', 'Wind: Profile'], ['steady', 'Wind: Steady 15 m/s']], () => windPreset, (v) => {
    windPreset = v;
    controller.setEnvironment(v === 'steady' ? { windMode: 'steady', windSpeedMps: 15, windAzimuthDeg: 270 } : { windMode: v });
    windCycle.paint();
  });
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
    const { vehicleId } = flights.current;
    const used = Math.max(0, (stats.startPropellantKg ?? 0) - stats.propellantKg);
    return {
      vehicle: flights.current.vehicleName, vehicleId,
      mission: flights.current.title,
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
    const p = { box, canvas, engine: paneEngine, quality: paneEngine.quality?.preset ?? null, want: 'rocket', bodyId: null, view: 'local', camera: 'chase', trail: true, traj: false, eng: true, data: false, offset: 0, focus: '' };
    p.hud = add(box, 'canvas', { class: 'pp-hud' });
    const tools = add(box, 'div', { class: 'pp-tools' });
    p.tools = tools;
    p.subject = picker(tools, 'Follow', [['rocket', 'Rocket']], (v) => { p.want = v; });
    p.viewCycle = cycle(tools, 'View', [['local', 'Local'], ['planet', 'Planet'], ['auto', 'Auto view']],
      () => p.view, (v) => { p.view = v; }, 'View. Auto goes to Planet high above the ground');
    p.cameraSel = picker(tools, 'Camera', cameraOptions([]), (v) => { p.camera = v; }, p.camera);
    button(tools, '−', () => p.engine.zoomBy(1.25), 'Zoom out').classList.add('pp-zoom');
    button(tools, '+', () => p.engine.zoomBy(0.8), 'Zoom in').classList.add('pp-zoom');
    p.toggles = [['trail', 'Trail'], ['traj', 'Trajectory'], ['eng', 'Engines'], ['data', 'Telemetry']].map(([key, label]) => [key, button(tools, label, () => { p[key] = !p[key]; })]);
    p.soundBtn = button(tools, '', () => {
      if (!audio) return;
      focusSound(soundPane === index ? -1 : index);
    }, 'Sound from this screen');
    p.soundBtn.classList.add('pp-sound');
    // The camera rig zooms on wheel events over its own canvas. Everything else over the screen
    // (timeline strip, Live button, gaps between tools) and non-pixel wheels are passed to it.
    box.addEventListener('wheel', (e) => {
      if (e.target.closest?.('button') && tools.contains(e.target)) return;
      e.preventDefault();
      if (e.target === p.canvas && e.deltaMode === 0 && !e.ctrlKey) return;
      e.stopPropagation();
      // A trackpad pinch arrives as a Ctrl-wheel with tiny deltas.
      p.canvas.dispatchEvent(new globalThis.WheelEvent('wheel', { deltaY: wheelPixels(e) * (e.ctrlKey ? 8 : 1), cancelable: true }));
    }, { capture: true, passive: false });
    addScrubber(p);
    p.observer = new globalThis.ResizeObserver(() => p.engine.resize(canvas.clientWidth || 1, canvas.clientHeight || 1));
    p.observer.observe(canvas);
    panes.push(p);
    return p;
  }
  addPane(engine, doc.getElementById('view'));

  function paint(p) {
    if (!p.last) return;
    const badgeInset = root.classList.contains('pp-clean') ? 56 : 0; // clear of the restore button
    drawHud(p.hud, { ...p.last, badgeInset, offset: p.last.replay ? 0 : Math.max(-p.last.t, p.offset) });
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
      drag = { x: e.clientX, y: e.clientY, offset: p.offset, moved: false };
      p.strip.setPointerCapture(e.pointerId);
    });
    p.strip.addEventListener('pointermove', (e) => {
      e.stopPropagation();
      if (!drag) return;
      const { side, half } = hudLayout(p.hud.clientWidth, p.hud.clientHeight, p.tools.offsetHeight);
      const travel = side ? drag.y - e.clientY : e.clientX - drag.x;
      if (Math.abs(travel) > 3) drag.moved = true;
      p.offset = limit(drag.offset - (travel * ARC_SPAN_S) / half);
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
      const delta = { ArrowLeft: -5, ArrowRight: 5, ArrowDown: -5, ArrowUp: 5 }[e.key];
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
    const { side, apex, half, rise, mid, apexX } = hudLayout(W, H, p.tools.offsetHeight);
    const box = (side ? [apexX - 22, mid - half, rise + 34, half * 2] : [W / 2 - half, apex - 14, half * 2, rise + 26]).map((v) => `${Math.round(v)}px`).join(' ');
    p.strip.classList.toggle('pp-side', side);
    p.strip.setAttribute('aria-orientation', side ? 'vertical' : 'horizontal');
    if (p.strip.dataset.box === box) return;
    p.strip.dataset.box = box;
    const [left, topPx, width, height] = box.split(' ');
    Object.assign(p.strip.style, { left, top: topPx, width, height });
    p.liveBtn.style.top = `${Math.max(0, side ? H - 62 : apex - 50)}px`;
    p.liveBtn.style.left = side ? `${W - 44}px` : '';
  }
  // Each extra screen is its own renderer on the same simulation, created on first use.
  function setLayout(n) {
    while (panes.length < n) {
      const canvas = doc.createElement('canvas');
      const extra = makeEngine(canvas, paneQuality(panes.length, n, quality, isMobile));
      if (hour !== '12') extra.setLocalSolarHour(Number(hour));
      extra.planetView?.setTrajectoryFrame?.(frame);
      const p = addPane(extra, canvas);
      if (panes.length === 2) p.view = 'planet';
      p.viewCycle.paint();
    }
    count = n;
    if (replay) {
      snapshotTrails(panes, replay.saved); // a screen opened mid-replay has an empty live trail
      replay.jumped = true;
    }
    grid.dataset.n = String(n);
    orient();
    panes.forEach((p, i) => { p.box.hidden = i >= n; });
    applyQuality();
    if (soundPane >= n) focusSound(0);
    for (const [i, b] of layoutButtons.entries()) b.setAttribute('aria-pressed', String(i + 1 === n));
  }
  /** The screens split along whichever side of the viewing area is longer. */
  function orient() {
    const next = grid.clientHeight > grid.clientWidth ? 'portrait' : 'landscape';
    if (grid.dataset.orient === next) return false;
    grid.dataset.orient = next;
    return true;
  }
  // Canvases resize through their own observers; the HUDs are redrawn once the new split is laid out.
  const reorient = () => { if (orient()) globalThis.requestAnimationFrame(() => refresh()); };
  const gridWatch = new globalThis.ResizeObserver(reorient);
  gridWatch.observe(grid);
  globalThis.addEventListener?.('resize', reorient);
  globalThis.addEventListener?.('orientationchange', reorient);
  const layoutButtons = [1, 2, 3, 4].map((n) => button(layoutGroup, String(n), () => setLayout(n), `${n} screen layout`));
  setLayout(1);

  /** Fly a mission from the picker, or restart the current one when no key is given. */
  function load(key) {
    let next;
    try {
      next = flights.open(key);
    } catch (error) {
      missionSel.value = flights.selected();
      throw error;
    }
    if (replay) closeReplayUi();
    recorder.reset();
    controller = next;
    for (const p of panes) {
      p.focus = ''; p.want = 'rocket'; p.resetScrub(); p.camera = 'chase'; p.cameraSel.value = 'chase';
      p.high = false;
      p.engine.setViewpoint(null);
      p.engine.setFocusSite?.(null);
      // Meshes are keyed by part ids: two missions can share ids and differ in size.
      p.engine.vehicles?.disposeAll();
      p.engine.planetView?.clearTrails?.();
    }
    missionSel.value = flights.selected();
    stats = freshStats();
    guidanceUi.onVehicleChange();
    }
  function refreshMissions() {
    missionSel.setOptions(flights.options());
    missionSel.value = flights.selected();
  }

  /** Points a screen at its chosen subject and returns the body whose numbers it should show. */
  function applyPane(p, shown) {
    const { cards, siteTargets, rocketId, onPad } = shown;
    const boosters = cards.filter((b) => b.id !== rocketId && /BOOSTER|STAGE 1/.test(b.role ?? ''));
    const options = [['rocket', 'Rocket'],
      ...(boosters.length || p.want === 'booster' ? [['booster', 'Booster']] : []),
      ...cards.map((b, i) => [`body:${b.id}`, `${roleLabel(b.role)} ${cards.length > 1 ? i + 1 : ''}`.trim()]),
      ...siteTargets.map((t) => [`site:${t.id}`, t.name ?? t.id])];
    p.subject.setOptions(options);
    // Keep the choice even while the body is not in the picture (for example before separation).
    p.subject.value = options.some((o) => o[0] === p.want) ? p.want : 'rocket';
    const seats = p.engine.listViewpoints?.() ?? [];
    p.cameraSel.setOptions(cameraOptions(seats));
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
    let view = p.view;
    if (view === 'auto') {
      // Hysteresis, so a flight hovering at the threshold does not flip back and forth.
      const body = shown.sim.state.bodies.get(bodyId);
      const altitude = body ? Math.hypot(...body.r) - EARTH.a : 0;
      p.high = p.high ? altitude > AUTO_VIEW_DOWN_M : altitude > AUTO_VIEW_UP_M;
      view = p.high ? 'planet' : 'local';
    }
    p.viewCycle.paint();
    if (p.engine.getViewMode() !== view) p.engine.setViewMode(view);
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

  /** What the screens are showing right now: the live flight, or the replayed instant. */
  function shownFrame() {
    const state = controller.getUiState();
    const past = replay?.frame ?? null;
    const { sim, session, feed } = past ?? controller;
    const events = past ? past.events : controller.getEvents?.() ?? [];
    const liftoff = events.find((e) => e.type === 'liftoff');
    const timeS = past ? past.timeS : controller.getTelemetryLatest?.()?.timeS ?? state.timeS ?? 0;
    const clamped = past ? Boolean(session.activeBody?.constraint) : state.clampsEngaged;
    return {
      sim, session, feed, state, events, liftoff, timeS, replay: Boolean(past),
      cards: getBodiesSummary(sim, session, feed),
      siteTargets: state.siteTargets ?? [],
      rocketId: session.activeBodyId,
      onPad: !liftoff && clamped,
      crashed: past ? Boolean(session.contactStatus(session.activeBodyId)?.crashLogged) : state.crashed,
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
    const shown = shownFrame();
    const { state, events, liftoff, onPad } = shown;
    // Scenarios that start in the air have no liftoff: their clock counts from the start point.
    const airborneStart = !liftoff && controller.scenarioId !== 'pad-ready';
    const flying = Boolean(liftoff) || airborneStart;
    const t = liftoff ? Math.max(0, shown.timeS - liftoff.timeS) : (airborneStart ? Math.max(0, shown.timeS) : 0);
    const target = orbitApsides(flights.current.targetOrbit);
    const targetLabel = describeTargetOrbit(flights.current.targetOrbit);
    const marks = flightEvents(events);
    const phase = shown.crashed ? 'Vehicle lost' : (onPad ? 'Standing by' : (marks.at(-1)?.label ?? (airborneStart ? 'In flight' : 'Ignition')));
    const cache = new Map();
    const read = (id) => cache.get(id) ?? cache.set(id, readBody(shown, id)).get(id);
    if (!shown.replay) track(shown, read(shown.rocketId).ext);
    panes.slice(0, count).forEach((p, i) => {
      const { ext, engines } = read(applyPane(p, shown));
      const data = [['Apogee', km(ext.apogeeM)], ['Perigee', ext.perigeeM < 0 ? 'Below ground' : km(ext.perigeeM)], ['Downrange', km(ext.downrangeM)], ['G-force', num(ext.accelG, 2, ' g')], ['Dynamic pressure', num(ext.dynamicPressurePa / 1000, 1, ' kPa')], ['TWR', num(ext.twrLive, 2, '')]];
      const altM = Math.max(0, ext.baseAltitudeM ?? 0);
      const windModel = shown.sim?.config?.wind ?? controller.sim.config?.wind;
      const wScale = Number.isFinite(shown.sim?.config?.windScale)
        ? shown.sim.config.windScale
        : (Number.isFinite(controller.sim.config?.windScale) ? controller.sim.config.windScale : 1);
      const rangeInfo = windForecastAt(windModel, altM, wScale);
      const wVec = new Float64Array(3);
      if (windModel) windAt(wVec, windModel, altM, shown.timeS);
      const wEast = wVec[0] * wScale;
      const wNorth = wVec[1] * wScale;
      const wSpeed = Math.hypot(wEast, wNorth);
      const wFromDeg = windBearingFromDeg(wEast, wNorth);
      const showWind = p.data || rangeInfo.mode !== 'none';
      const windPanel = showWind ? {
        mode: rangeInfo.mode,
        altitudeM: altM,
        minSpeedMps: rangeInfo.minSpeedMps,
        maxSpeedMps: rangeInfo.maxSpeedMps,
        currentSpeedMps: wSpeed,
        currentFromDeg: wFromDeg,
        currentCompass: windCompassLabel(wFromDeg),
      } : null;
      p.last = {
        heading: p.engine.getViewMode() === 'planet' ? null : p.engine.getCameraHeadingDeg?.() ?? null,
        t, flying, marks, phase, unit, target, targetLabel, replay: shown.replay, showEngines: p.eng, more: p.data ? data : [], engines,
        wind: windPanel,
        frameTag: frame === 'earth' ? 'EF' : 'ECI', topInset: p.tools.offsetHeight, siteName: p.siteName,
        speed: (frame === 'earth' ? ext.speedRelativeMps : ext.speedInertialMps) ?? 0,
        altitude: ext.baseAltitudeM ?? 0, fuel: ext.tankFillFraction ?? 0, fuelKg: ext.propellantKg ?? 0,
      };
      p.strip.hidden = shown.replay;
      placeScrubber(p);
      paint(p);
      const on = soundPane === i;
      decorate(p.soundBtn, on ? 'soundOn' : 'soundOff', on ? 'Sound on' : '');
      p.soundBtn.setAttribute('aria-pressed', String(on));
      p.soundBtn.setAttribute('aria-label', on ? 'Sound on. Turn off' : 'Play sound from this screen');
    });
    const liveAction = state.clampsEngaged && !flying ? 'Launch' : (state.paused ? 'Resume' : 'Pause');
    const action = shown.replay ? (replay.playing ? 'Pause' : 'Play') : liveAction;
    decorate(mainBtn, action === 'Pause' ? 'pause' : 'play', action);
    mainBtn.title = shown.replay ? 'Play or pause the replay (Space)' : 'Launch / pause (Space)';
    for (const [control, title] of [[skipBtn, 'Skip ahead'], [warp.button, 'Time warp. Click or scroll to change.']]) {
      control.disabled = shown.replay;
      control.title = shown.replay ? COMMAND_LOCKED : title;
    }
    if (!replayMenu.hidden) refreshReplayMenu();
    if (!skipMenu.hidden) refreshSkipMenu();
    cueTitle.textContent = flights.current.vehicleName;
    cuePhase.textContent = phase;
    units.paint();
    warp.paint();
    qualityCycle.paint();
    windPreset = controller.sim.config.wind?.mode ?? 'none';
    windCycle.paint();
    syncGuidanceUi();
    frameBtn.textContent = frame === 'earth' ? 'Earth FoR' : 'Inertial FoR';
  }

  const keys = {
    ' ': () => mainBtn.click(), r: () => resetBtn.click(), e: () => frameBtn.click(), d: () => debriefBtn.click(),
    f: () => toggleFullscreen(), h: () => setClean(!root.classList.contains('pp-clean')), '?': () => helpBtn.click(),
    u: () => { const all = Object.keys(UNITS); unit = all[(all.indexOf(unit) + 1) % all.length]; refresh(); },
    p: () => replayLast(QUICK_REPLAY_S),
    1: () => setLayout(1), 2: () => setLayout(2), 3: () => setLayout(3), 4: () => setLayout(4),
  };
  function onKeydown(event) {
    if (event.key === 'Escape') {
      if (popovers.close()) return;
      if (replay && !dialog.isOpen) { event.preventDefault(); exitReplay(); }
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey || dialog.isOpen) return;
    const tag = event.target?.tagName;
    // The replay slider is an input, but the page shortcuts still apply while it has focus.
    if (event.target !== range && /SELECT|INPUT|TEXTAREA/.test(tag)) return;
    // Space and Enter already activate a focused button or link.
    if (/BUTTON|^A$/.test(tag) && (event.key === ' ' || event.key === 'Enter')) return;
    const key = event.key.toLowerCase();
    // Shift+R must be read before plain R, which resets the flight.
    const run = event.shiftKey && key === 'r' ? keys.p : keys[key];
    if (!run) return;
    event.preventDefault();
    if (!event.repeat) run();
  }
  // Scrollable rows fade at whichever end has more to show.
  const fadeBar = (bar) => {
    const x = bar.scrollWidth - bar.clientWidth;
    const y = bar.scrollHeight - bar.clientHeight;
    const [at, room] = x > 1 ? [bar.scrollLeft, x] : [bar.scrollTop, Math.max(0, y)];
    bar.dataset.more = room <= 1 ? '' : `${at > 1 ? 'start ' : ''}${at < room - 1 ? 'end' : ''}`.trim();
  };
  const bars = [dock, footBar];
  const barWatch = new globalThis.ResizeObserver(() => bars.forEach(fadeBar));
  for (const bar of bars) {
    bar.addEventListener('scroll', () => { popovers.close(); fadeBar(bar); }, { passive: true });
    barWatch.observe(bar);
    for (const child of bar.children) barWatch.observe(child);
  }

  doc.addEventListener('keydown', onKeydown);
  const timer = globalThis.setInterval(refresh, 80);
  timer?.unref?.();
  refresh();

  return {
    refresh,
    refreshMissions,
    status,
    replayStep,
    primeReplay,
    listener: () => (panes[soundPane] ?? panes[0]).engine,
    listenerBodyId: () => (panes[soundPane] ?? panes[0]).bodyId,
    syncPanes(sim, session, options) { for (const p of panes.slice(1, count)) p.engine.sync(sim, session, options); },
    dispose() {
      globalThis.clearInterval(timer);
      doc.removeEventListener('keydown', onKeydown);
      popovers.dispose();
      barWatch.disconnect();
      gridWatch.disconnect();
      globalThis.removeEventListener?.('resize', reorient);
      globalThis.removeEventListener?.('orientationchange', reorient);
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

  // Everything that can be flown: catalog missions, a Fleet launch handoff, or a ?scenario= link.
  const catalog = createMissionCatalog({ vehiclesFile, structuresFile, sites, storage: safeStorage });
  let controller = null;
  let handoff = null;
  let launchNotice = '';
  if (launchParam === '1') {
    try {
      handoff = loadLaunchHandoff(safeStorage);
    } catch (error) {
      launchNotice = 'Launch handoff unavailable - loaded pad-ready';
      console.warn('[sim-pro] launch handoff fallback:', error?.message ?? error);
    }
  }
  const linked = scenarioParam !== null && SCENARIO_IDS.includes(scenarioParam) && launchParam !== '1';

  function build(key) {
    if (key === 'handoff') {
      return {
        key,
        missionId: handoff.missionId,
        vehicleId: handoff.vehicleId,
        title: String(handoff.missionName ?? 'Launch').trim() || 'Launch',
        targetOrbit: handoff.targetOrbit,
        controller: createControllerFromHandoff(handoff, { sites, renderEngine: engine, ephemeris }),
      };
    }
    if (key === 'scenario') {
      const id = linked ? scenarioParam : requestedScenario;
      const scenario = createScenario(id, { data, sites, vehicleId: vehicleParam, ephemeris });
      return {
        key,
        missionId: null,
        vehicleId: vehicleParam,
        title: SCENARIO_LABELS[id] ?? id,
        targetOrbit: { altitudeKm: 250, inclinationDeg: 28.5, eccentricity: 0 },
        controller: createMissionController({ scenario, data, sites, renderEngine: engine }),
      };
    }
    const next = catalog.handoff(key);
    return {
      key,
      missionId: next.missionId,
      vehicleId: next.vehicleId,
      title: next.missionName,
      targetOrbit: next.targetOrbit,
      controller: createControllerFromHandoff(next, { sites, renderEngine: engine, ephemeris }),
    };
  }

  let current = null;
  const flights = {
    get current() { return current; },
    options() {
      const list = catalog.list().map((m) => [m.id, m.name]);
      if (handoff && !catalog.has(handoff.missionId)) list.push(['handoff', handoff.missionName ?? 'Fleet launch']);
      if (linked) list.push(['scenario', `Scenario: ${SCENARIO_LABELS[scenarioParam] ?? scenarioParam}`]);
      return list;
    },
    selected() { return current.missionId && catalog.has(current.missionId) ? current.missionId : current.key; },
    open(key) {
      // Picking the handoff's mission again flies the catalog's version; Reset keeps the handoff.
      const next = build(key ?? current.key);
      next.vehicleName = catalog.vehicleName(next.vehicleId);
      controller?.dispose?.();
      current = next;
      controller = next.controller;
      return controller;
    },
  };

  const fallbackKey = vehicleParam === 'fh' ? 'fh-gto-heavy' : 'f9-leo-starlink';
  const asked = params.get('mission');
  let firstKey = asked && catalog.has(asked) ? asked : fallbackKey;
  if (handoff) firstKey = 'handoff';
  else if (linked || launchParam === '1') firstKey = 'scenario';
  try {
    flights.open(firstKey);
  } catch (error) {
    // A stale handoff or a broken saved vehicle must not stop the page.
    handoff = null;
    launchNotice = `Could not load that flight: ${error.message}`;
    flights.open('scenario');
  }

  engine.setCameraMode('chase');
  const initialBodyId = controller.session?.activeBodyId
    ?? controller.getUiState().activeBodyId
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
  const recorder = createReplayRecorder();

  const shell = mountShell({
    root,
    controller,
    engine,
    flights,
    audio,
    audioState,
    makeEngine,
    sites,
    isMobile,
    recorder,
  });

  if (launchNotice) shell.status(launchNotice);
  // Missions edited in Vehicle Control in another tab show up without a reload.
  globalThis.addEventListener?.('storage', (event) => {
    if (event.key !== null && event.key !== FLEET_STORAGE_KEY) return;
    catalog.reload();
    shell.refreshMissions();
  });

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
      const past = shell.replayStep(dt);
      if (!past) {
        controller.advanceFrame(dt, { sync: false });
        recorder.capture(controller.sim, controller.session, controller.feed);
      }
      const { sim, session } = past ?? controller;
      const warp = past ? past.speed : controller.timeScale;
      audio.record(audioAdapter.extract(sim, session));
      const timeS = sim.state.tick / SIM_HZ;
      const bodyId = shell.listenerBodyId() ?? session.activeBodyId;
      const listener = extractListenerEcef(
        { ...shell.listener().getAudioListenerState(), bodyId },
        sim,
      ) ?? {};
      const sound = audio.update({
        simTimeS: timeS,
        ...listener,
        onboardBodyId: listener.onboardBodyId ?? bodyId,
        cinematicFx: engine.quality?.preset ?? 'medium',
        warp,
        paused: past ? !past.playing : controller.paused,
        userMuted: audioState.userMuted,
      });
      const options = {
        dtS: dt, timeS, timeScale: warp,
        interpAccS: past ? 0 : controller.getRenderAlphaS?.() ?? 0,
        acousticShakeLevel: sound.shakeLevel, reducedMotion: reducedMotion.matches,
      };
      if (past?.jumped) shell.primeReplay(past);
      engine.sync(sim, session, options);
      shell.syncPanes(sim, session, options);
    } catch (error) {
      try { controller.pause(); } catch { /* already stopped */ }
      window.f9ShowError?.(error);
      return;
    }
    globalThis.requestAnimationFrame(frame);
  }
  globalThis.requestAnimationFrame(frame);

  window.simPro = {
    THREE, engine, shell, flights,
    get controller() { return controller; },
  };
  globalThis.addEventListener?.('pagehide', () => {
    resizeObserver?.disconnect?.();
    shell.dispose?.();
    audio.dispose?.();
  }, { once: true });
}

if (typeof document !== 'undefined') {
  boot().catch((error) => {
    globalThis.f9ShowError?.(error);
  });
}
