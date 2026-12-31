// ZADS-6B Batch 2: store, command tracker, pure selectors, shell DOM behaviour,
// zero-blur CSS and unified web/flight.html boot guard.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, assert } from '../harness.mjs';
import { createScenario } from '../../src/sim/scenarios.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';
import { loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { createMissionController } from '../../src/ui/controller.js';
import { createControllerFlightPort } from '../../src/ui/zads6b/flight-port.js';
import { DENSITIES, normalizeDensity, createFlightStore } from '../../src/ui/zads6b/store.js';
import { createCommandTracker } from '../../src/ui/zads6b/commands.js';
import {
  formatMetric,
  formatMet,
  shortBodyLabel,
  selectDisplayModel,
} from '../../src/ui/zads6b/select.js';
import { mountFlightShell } from '../../src/ui/zads6b/shell.js';

const DATA = loadVehicleData();
const SITES = loadSitesFile();
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeController(id = 'pad-ready') {
  const scenario = createScenario(id, { data: DATA, sites: SITES });
  return createMissionController({ scenario, data: DATA, sites: SITES });
}

function createFakeDocument() {
  class FakeElement {
    constructor(doc, tagName) {
      this.ownerDocument = doc;
      this.tagName = String(tagName).toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.className = '';
      this.dataset = {};
      this.style = {
        setProperty: (name, value) => { this.style[name] = String(value); },
        getPropertyValue: (name) => this.style[name] ?? '',
      };
      this.handlers = {};
      this._attrs = {};
      this._text = null;
      this.value = '';
      this.checked = false;
      this.hidden = false;
      const read = () => new Set(String(this.className).split(/\s+/).filter(Boolean));
      const write = (set) => { this.className = [...set].join(' '); };
      this.classList = {
        contains: (name) => read().has(name),
        add: (...names) => { const set = read(); names.forEach((name) => set.add(name)); write(set); },
        remove: (...names) => { const set = read(); names.forEach((name) => set.delete(name)); write(set); },
        toggle: (name, force) => {
          const set = read();
          const want = force === undefined ? !set.has(name) : Boolean(force);
          if (want) set.add(name); else set.delete(name);
          write(set);
          return want;
        },
      };
    }

    get lastChild() { return this.children[this.children.length - 1] ?? null; }
    get textContent() {
      return this._text !== null ? this._text : this.children.map((child) => child.textContent).join('');
    }
    set textContent(value) {
      this._text = String(value);
      this.children.forEach((child) => { child.parentNode = null; });
      this.children = [];
    }
    append(...nodes) {
      for (const node of nodes) {
        const child = typeof node === 'string' ? this.ownerDocument.createTextNode(node) : node;
        if (child.parentNode) child.remove();
        child.parentNode = this;
        this.children.push(child);
      }
    }
    replaceChildren(...nodes) {
      this.children.forEach((child) => { child.parentNode = null; });
      this.children = [];
      this.append(...nodes);
    }
    remove() {
      if (!this.parentNode) return;
      const index = this.parentNode.children.indexOf(this);
      if (index >= 0) this.parentNode.children.splice(index, 1);
      this.parentNode = null;
    }
    addEventListener(type, handler) { (this.handlers[type] ??= []).push(handler); }
    removeEventListener(type, handler) {
      const list = this.handlers[type];
      if (!list) return;
      const index = list.indexOf(handler);
      if (index >= 0) list.splice(index, 1);
    }
    click() { this.dispatch('click'); }
    dispatch(type, extra = {}) {
      const event = {
        type,
        target: this,
        preventDefault() {},
        stopPropagation() {},
        ...extra,
      };
      for (const handler of [...(this.handlers[type] ?? [])]) handler(event);
    }
    setAttribute(name, value) {
      this._attrs[name] = String(value);
      if (name === 'class') this.className = String(value);
      else this[name] = String(value);
    }
    getAttribute(name) {
      if (name in this._attrs) return this._attrs[name];
      return name in this ? String(this[name]) : null;
    }
    matchesSimple(node, sel) {
      if (sel.startsWith('.')) return !!node.classList && node.classList.contains(sel.slice(1));
      return node.tagName === sel.toUpperCase();
    }
    matchesSelector(node, selector) {
      const parts = selector.trim().split(/\s+/);
      if (parts.length === 1) return this.matchesSimple(node, parts[0]);
      if (!this.matchesSimple(node, parts[parts.length - 1])) return false;
      let ancestor = node.parentNode;
      for (let i = parts.length - 2; i >= 0; i -= 1) {
        let found = false;
        while (ancestor) {
          if (this.matchesSimple(ancestor, parts[i])) {
            found = true;
            ancestor = ancestor.parentNode;
            break;
          }
          ancestor = ancestor.parentNode;
        }
        if (!found) return false;
      }
      return true;
    }
    querySelectorAll(selector) {
      const found = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (child.tagName === '#TEXT') continue;
          found.push(child);
          walk(child);
        }
      };
      walk(this);
      const selectors = selector.split(',').map((part) => part.trim()).filter(Boolean);
      return found.filter((node) => selectors.some((sel) => this.matchesSelector(node, sel)));
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  }

  const doc = {
    handlers: {},
    createElement(tag) { return new FakeElement(doc, tag); },
    createTextNode(text) {
      const node = new FakeElement(doc, '#text');
      node._text = String(text);
      return node;
    },
    addEventListener(type, handler) { (doc.handlers[type] ??= []).push(handler); },
    removeEventListener(type, handler) {
      const list = doc.handlers[type];
      if (!list) return;
      const index = list.indexOf(handler);
      if (index >= 0) list.splice(index, 1);
    },
    dispatch(type, extra = {}) {
      const event = { type, target: doc.body, preventDefault() {}, stopPropagation() {}, ...extra };
      for (const handler of [...(doc.handlers[type] ?? [])]) handler(event);
    },
  };
  doc.body = doc.createElement('body');
  const win = {
    devicePixelRatio: 1,
    handlers: {},
    addEventListener(type, handler) { (win.handlers[type] ??= []).push(handler); },
    removeEventListener(type, handler) {
      const list = win.handlers[type];
      if (!list) return;
      const index = list.indexOf(handler);
      if (index >= 0) list.splice(index, 1);
    },
    dispatch(type, extra = {}) {
      const event = { type, target: win, ...extra };
      for (const handler of [...(win.handlers[type] ?? [])]) handler(event);
    },
  };
  doc.defaultView = win;
  return doc;
}

function telemetryFixture({ phase = 'pad', flight = {}, status = {}, resources = {}, time = {}, bodies = [] } = {}) {
  return {
    time: {
      tick: 120,
      epoch: 2,
      epochReason: 'topology',
      met: 1.5,
      focusBodyId: 'f9b5',
      controlledBodyId: 'f9b5',
      stage: 's1',
      warp: 1,
      paused: false,
      ...time,
    },
    flight: {
      alt: 0,
      vVert: 0,
      vHoriz: 0,
      speedInertial: 0,
      mach: 0,
      qPa: 0,
      gLoad: 1,
      headingRad: Math.PI / 2,
      pitchLocalRad: Math.PI / 4,
      rollLocalRad: 0,
      phase,
      ...flight,
    },
    bodies,
    resources: {
      loxKg: 50,
      rp1Kg: 25,
      loxCapKg: 100,
      rp1CapKg: 50,
      gn2Kg: 10,
      ...resources,
    },
    hardware: { engines: [], rcs: { active: false, gn2Kg: 10 }, legs: { deployFrac: 0 }, fins: { deployed: false, angles: [] } },
    status: { clampsEngaged: false, crashed: false, crashReason: null, ...status },
    logs: { commandAcks: [], events: [], lastEventSeq: -1, lastAckSeq: -1 },
    hashes: null,
  };
}

// ---------------------------------------------------------------------------------------------------
// 1. Store & density.

test('ZADS-6B store: density cycle, decoupled lens/stick and stale never triggers while paused', () => {
  assert.deepEqual(DENSITIES, ['cinema', 'fly', 'engineer']);
  assert.equal(normalizeDensity('bogus'), 'fly');
  assert.equal(normalizeDensity(undefined), 'fly');
  assert.equal(normalizeDensity('engineer'), 'engineer');

  const store = createFlightStore({ density: 'cinema', stickId: 'f9b5' });
  assert.equal(store.getState().density, 'cinema');
  assert.deepEqual(store.getState().lens, { kind: 'body', id: 'f9b5' });
  assert.equal(store.cycleDensity(), 'fly');
  assert.equal(store.cycleDensity(), 'engineer');
  assert.equal(store.cycleDensity(), 'cinema');
  assert.equal(store.setDensity('nope'), 'fly');

  let notifications = 0;
  const unsubscribe = store.subscribe(() => { notifications += 1; });
  store.setLens({ kind: 'site', id: 'lz-fl-1' });
  assert.deepEqual(store.getState().lens, { kind: 'site', id: 'lz-fl-1' });
  assert.equal(store.getState().stickId, 'f9b5', 'setLens never mutates stickId');
  store.setLens({ kind: 'body', id: 'f9b5:s2-skirt' });
  assert.equal(store.getState().stickId, 'f9b5', 'body lens never mutates stickId');
  assert.ok(notifications >= 2);

  store.ingestTelemetry(telemetryFixture({
    time: { controlledBodyId: 'f9b5:s2-skirt', paused: false },
  }), 1000);
  assert.equal(store.getState().stickId, 'f9b5:s2-skirt');
  assert.deepEqual(store.getState().lens, { kind: 'body', id: 'f9b5:s2-skirt' }, 'lens stays decoupled');
  assert.equal(store.getState().stale, false);
  assert.equal(store.checkStale(1500, 500), false, 'exactly threshold is not stale');
  assert.equal(store.checkStale(1501, 500), true, '> 500 ms while running is stale');
  assert.equal(store.getState().stale, true);

  store.ingestTelemetry(telemetryFixture({ time: { paused: true } }), 2000);
  assert.equal(store.checkStale(999999, 500), false, 'stale never triggers while paused');
  assert.equal(store.getState().stale, false);

  unsubscribe();
  const countAfterUnsub = notifications;
  store.setDensity('cinema');
  assert.equal(notifications, countAfterUnsub, 'unsubscribe stops notifications');
});

// ---------------------------------------------------------------------------------------------------
// 2. Command tracker lifecycle + epochReason rules.

test('ZADS-6B command tracker: seq-matched READY/SENT/ACCEPTED/REJECTED and epoch rules', () => {
  const tracker = createCommandTracker({ acceptDisplayMs: 1500, rejectDisplayMs: 4000 });
  assert.deepEqual(tracker.getStatus('ignite', 1000), { state: 'ready', reason: null, seq: null });

  tracker.trackSend('ignite', { seq: 11, type: 'engine.ignite' }, 1000);
  assert.deepEqual(tracker.getStatus('ignite', 1000), { state: 'sent', reason: null, seq: 11 });
  tracker.trackSend('cut', { seq: 12, type: 'engine.shutdown', paused: true }, 1000);
  assert.equal(tracker.getStatus('cut', 1000).state, 'queued');

  tracker.ingestAcks([
    { seq: 11, accepted: true },
    { seq: 99, accepted: true },
    { seq: 12, accepted: false, reason: 'no-engines' },
  ], 1100);
  assert.deepEqual(tracker.getStatus('ignite', 1100), { state: 'accepted', reason: null, seq: 11 });
  assert.deepEqual(tracker.getStatus('cut', 1100), { state: 'rejected', reason: 'no-engines', seq: 12 });
  assert.equal(tracker.getStatus('ignite', 1100 + 1501).state, 'ready', 'accepted expires after acceptDisplayMs');
  assert.equal(tracker.getStatus('cut', 1100 + 4000).state, 'rejected', 'rejected still shown at display window edge');
  assert.equal(tracker.getStatus('cut', 1100 + 4001).state, 'ready', 'rejected expires after rejectDisplayMs');

  tracker.trackSend('stage', { seq: 21, type: 'stage.separate' }, 5000);
  tracker.onEpochChange('topology');
  assert.deepEqual(tracker.getStatus('stage', 5000), { state: 'sent', reason: null, seq: 21 }, 'topology preserves pending commands');
  tracker.ingestAcks([{ seq: 21, accepted: true }], 5100);
  assert.equal(tracker.getStatus('stage', 5100).state, 'accepted');

  tracker.trackSend('restore-slot', { seq: 22, type: 'clamp.release' }, 6000);
  tracker.onEpochChange('restore');
  assert.equal(tracker.getStatus('restore-slot', 6000).state, 'ready', 'restore clears pending and active commands');

  tracker.trackSend('init-slot', { seq: 23, type: 'engine.ignite' }, 7000);
  tracker.onEpochChange('init');
  assert.equal(tracker.getStatus('init-slot', 7000).state, 'ready', 'init clears pending and active commands');

  tracker.trackSend('manual', { seq: 24, type: 'engine.gimbal' }, 8000);
  tracker.clearAll();
  assert.equal(tracker.getStatus('manual', 8000).state, 'ready');
});

// ---------------------------------------------------------------------------------------------------
// 3. Pure selectors.

test('ZADS-6B selectors: metric formatting, phase-aware hero slots and Lens-vs-Stick header', () => {
  assert.equal(formatMetric(null, 'alt'), '—');
  assert.equal(formatMetric(undefined, 'alt'), '—');
  assert.equal(formatMetric(Number.NaN, 'speed'), '—');
  assert.equal(formatMetric(499, 'alt'), '499 m');
  assert.equal(formatMetric(1500, 'alt'), '1.50 km');
  assert.equal(formatMetric(120000, 'alt'), '120.0 km');
  assert.equal(formatMetric(343.2, 'speed'), '343.2 m/s');
  assert.equal(formatMetric(7800, 'speed'), '7.80 km/s');
  assert.equal(formatMetric(5, 'vspeed'), '+5.0 m/s');
  assert.equal(formatMetric(-2.5, 'vspeed'), '-2.5 m/s');
  assert.equal(formatMetric(101325, 'kpa'), '101.3 kPa');
  assert.equal(formatMetric(1.5, 'mach'), 'M 1.50');
  assert.equal(formatMetric(1.234, 'g'), '1.23 g');
  assert.equal(formatMetric(150, 'pct'), '100%');
  assert.equal(formatMetric(-5, 'pct'), '0%');
  assert.equal(formatMetric(90.4, 'deg'), '90°');
  assert.equal(formatMet(Number.NaN), 'T+—');
  assert.equal(formatMet(0), 'T+00:00.0');
  assert.equal(formatMet(65.25), 'T+01:05.2');
  assert.equal(formatMet(3661), 'T+01:01:01');

  assert.equal(shortBodyLabel('f9b5', 'stack'), 'S1');
  assert.equal(shortBodyLabel('f9b5:s2-skirt', 'upper'), 'S2');
  assert.equal(shortBodyLabel('sl-b'), 'SL-B');
  assert.equal(shortBodyLabel('sr-b'), 'SR-B');
  assert.equal(shortBodyLabel('fairing-carrier', 'fairing'), 'FAIR');
  assert.equal(shortBodyLabel('custom-body'), 'CUSTOM-BODY');

  const padModel = selectDisplayModel(telemetryFixture({ phase: 'pad', status: { clampsEngaged: true } }));
  assert.equal(padModel.met, 'T+00:01.5');
  assert.equal(padModel.phaseLabel, 'PAD');
  assert.deepEqual(padModel.hero.map((slot) => slot.id), ['prop', 'hold', 'alt']);
  assert.equal(padModel.hero[0].value, '50%');
  assert.equal(padModel.hero[1].value, 'LOCKED');
  assert.equal(padModel.tapeMode, 'HDG');
  assert.equal(padModel.headingDeg, 90);
  assert.equal(padModel.pitchLocalDeg, 45);

  const ascent = selectDisplayModel(telemetryFixture({
    phase: 'ascent',
    flight: { alt: 1500, speedInertial: 400, qPa: 30000 },
  }));
  assert.deepEqual(ascent.hero.map((slot) => slot.id), ['alt', 'vel', 'q']);
  assert.equal(ascent.hero[0].value, '1.50 km');
  assert.equal(ascent.hero[2].value, '30.0 kPa');
  assert.equal(ascent.hero[2].alert, true);
  assert.equal(ascent.tapeMode, 'PITCH+HDG');

  const coast = selectDisplayModel(telemetryFixture({
    phase: 'coast',
    flight: { alt: 120000, speedInertial: 7000, vVert: -2.5 },
  }));
  assert.deepEqual(coast.hero.map((slot) => slot.id), ['alt', 'vel', 'vs']);
  assert.equal(coast.hero[1].value, '7.00 km/s');
  assert.equal(coast.hero[2].value, '-2.5 m/s');

  const reentry = selectDisplayModel(telemetryFixture({
    phase: 'reentry',
    flight: { alt: 40000, mach: 5.2, gLoad: 5.1 },
  }));
  assert.deepEqual(reentry.hero.map((slot) => slot.id), ['alt', 'mach', 'g']);
  assert.equal(reentry.hero[1].value, 'M 5.20');
  assert.equal(reentry.hero[2].alert, true);
  assert.equal(reentry.tapeMode, 'AOA');

  const landing = selectDisplayModel(telemetryFixture({
    phase: 'landing',
    flight: { alt: 50, vVert: -50, vHoriz: 6 },
  }));
  assert.deepEqual(landing.hero.map((slot) => slot.id), ['alt', 'vs', 'vh']);
  assert.equal(landing.hero[0].label, 'RADAR');
  assert.equal(landing.hero[0].alert, true);
  assert.equal(landing.hero[1].alert, true);
  assert.equal(landing.hero[2].alert, true);
  assert.equal(landing.tapeMode, 'DRIFT');

  const crashed = selectDisplayModel(telemetryFixture({
    phase: 'crashed',
    status: { crashed: true, crashReason: 'impact' },
  }));
  assert.deepEqual(crashed.hero.map((slot) => slot.id), ['status', 'alt', 'vel']);
  assert.equal(crashed.hero[0].value, 'CRASHED');
  assert.equal(crashed.hero[0].alert, true);
  assert.equal(crashed.crashed, true);
  assert.equal(crashed.crashReason, 'impact');

  const nullProp = selectDisplayModel(telemetryFixture({
    phase: 'pad',
    resources: { loxCapKg: null, rp1CapKg: null },
  }));
  assert.equal(nullProp.hero[0].value, '—', 'missing tank capacities never report 0%');

  const bodies = [
    { id: 'f9b5', role: 'stack', controllable: true, alt: 95, vVert: 0, speed: 0, crashed: false },
    { id: 'f9b5:s2-skirt', role: 'upper', controllable: true, alt: 300, vVert: 0, speed: 0, crashed: false },
  ];
  const split = selectDisplayModel(telemetryFixture({
    phase: 'coast',
    bodies,
    time: { controlledBodyId: 'f9b5:s2-skirt' },
  }), { lens: { kind: 'body', id: 'f9b5' }, sites: [{ id: 'lz-fl-1', label: 'LZ-1', kind: 'landingZone' }] });
  assert.equal(split.flyingLabel, 'S2');
  assert.equal(split.viewingLabel, 'S1');
  assert.equal(split.lensDiffersFromStick, true);
  assert.equal(split.lensControllableBody?.id, 'f9b5');
  assert.equal(split.rosterBodies.find((b) => b.id === 'f9b5').label, 'S1');
  assert.equal(split.rosterBodies.find((b) => b.id === 'f9b5').isLens, true);
  assert.equal(split.rosterBodies.find((b) => b.id === 'f9b5:s2-skirt').isStick, true);

  const siteLens = selectDisplayModel(telemetryFixture({ phase: 'coast', bodies }), {
    lens: { kind: 'site', id: 'lz-fl-1' },
    sites: [{ id: 'lz-fl-1', label: 'Florida landing zone 1', kind: 'landingZone' }],
  });
  assert.equal(siteLens.viewingLabel, 'Florida landing zone 1');
  assert.equal(siteLens.lensDiffersFromStick, true);
  assert.equal(siteLens.lensControllableBody, null);
});

// ---------------------------------------------------------------------------------------------------
// 4. Shell + roster + readouts DOM tests over a real controller FlightPort.

test('ZADS-6B shell: lens latch, split bar, hold-to-take-control, differential DOM, density and commands', async () => {
  const controller = makeController();
  const setupPort = createControllerFlightPort(controller);
  setupPort.send({ type: 'engine.ignite', engineId: 'skirt-eng-centre-01', throttle: 1 });
  setupPort.send({ type: 'clamp.release' });
  for (let i = 0; i < 80; i += 1) setupPort.stepOnce();
  setupPort.send({ type: 'stage.separate', stageId: 's1' });
  for (let i = 0; i < 40; i += 1) setupPort.stepOnce();
  setupPort.dispose();

  const port = createControllerFlightPort(controller);
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  doc.body.append(root);
  const shell = mountFlightShell({ root, port, initialDensity: 'fly', doc, win: doc.defaultView });
  try {
    const shellEl = root.querySelector('.z6b-shell');
    assert.ok(shellEl, '.z6b-shell mounted');
    assert.equal(shellEl.dataset.density, 'fly');
    let chips = root.querySelectorAll('.z6b-chip');
    assert.equal(chips.length, 2, 'two live bodies in roster');
    const boosterChip = chips.find((chip) => chip.dataset.bodyId === 'f9b5');
    const upperChip = chips.find((chip) => chip.dataset.bodyId === 'f9b5:s2-skirt');
    assert.ok(boosterChip && upperChip, 'roster shows both bodies');
    assert.equal(root.querySelector('.z6b-split-bar').classList.contains('hidden'), true);

    // Single-tap body chip changes the lens only.
    upperChip.click();
    assert.deepEqual(port.lens(), { kind: 'body', id: 'f9b5:s2-skirt' });
    assert.equal(controller.getUiState().controlledBodyId, 'f9b5', 'lens tap never steals control');
    const splitBar = root.querySelector('.z6b-split-bar');
    assert.equal(splitBar.classList.contains('hidden'), false, 'split bar appears when lens differs');
    assert.equal(root.querySelector('.z6b-split-text').textContent, 'Viewing S2 · Flying S1');
    const header = root.querySelector('.z6b-hero-header');
    assert.equal(header.classList.contains('hidden'), false);
    assert.equal(header.textContent, 'Flying S1');

    // + Sites picker opens and selects a site lens without touching control.
    const sitesBtn = root.querySelector('.z6b-sites-btn');
    sitesBtn.click();
    assert.equal(shell.store.getState().sitesMenuOpen, true);
    const sitesMenu = root.querySelector('.z6b-sites-menu');
    assert.equal(sitesMenu.classList.contains('hidden'), false);
    const siteBtn = root.querySelectorAll('.z6b-site-btn').find((btn) => btn.dataset.siteId === 'lz-fl-1');
    assert.ok(siteBtn, 'lz-fl-1 listed in site picker');
    siteBtn.click();
    assert.deepEqual(port.lens(), { kind: 'site', id: 'lz-fl-1' });
    assert.equal(controller.getUiState().controlledBodyId, 'f9b5');
    assert.equal(sitesMenu.classList.contains('hidden'), true, 'site picker closes after selection');
    assert.equal(root.querySelector('.z6b-split-text').textContent, 'Viewing Florida landing zone 1 · Flying S1');

    // Back to the upper stage as lens, then verify hold-to-take-control.
    root.querySelectorAll('.z6b-chip').find((chip) => chip.dataset.bodyId === 'f9b5:s2-skirt').click();
    assert.deepEqual(port.lens(), { kind: 'body', id: 'f9b5:s2-skirt' });
    const holdBtn = root.querySelector('.z6b-hold-btn');
    assert.equal(holdBtn.classList.contains('hidden'), false, 'controllable lens body exposes hold button');
    assert.equal(holdBtn.textContent, 'Hold to fly S2');

    holdBtn.dispatch('pointerdown');
    await sleep(60);
    holdBtn.dispatch('pointerup');
    await sleep(40);
    assert.equal(controller.getUiState().controlledBodyId, 'f9b5', 'short tap does not take control');
    assert.deepEqual(port.lens(), { kind: 'body', id: 'f9b5:s2-skirt' }, 'lens unchanged after cancelled hold');

    holdBtn.dispatch('pointerdown');
    await sleep(650);
    assert.equal(controller.getUiState().controlledBodyId, 'f9b5:s2-skirt', 'sustained hold takes control');
    assert.deepEqual(port.lens(), { kind: 'body', id: 'f9b5:s2-skirt' });
    assert.equal(root.querySelector('.z6b-split-bar').classList.contains('hidden'), true, 'split bar clears after control');
    assert.equal(root.querySelector('.z6b-hero-header').classList.contains('hidden'), true);

    // Telemetry command-ack ingest through the shell command tracker.
    const sent = port.send({ type: 'engine.gimbal', bodyId: 'f9b5', engineId: 'skirt-eng-centre-01', pitch: 0.01, yaw: 0 });
    shell.commands.trackSend('gimbal', { seq: sent.seq, type: sent.type }, Date.now());
    port.stepOnce();
    shell.refreshTelemetry(Date.now());
    assert.equal(shell.commands.getStatus('gimbal', Date.now()).state, 'accepted');

    // Differential hero DOM writes: two refreshes with identical telemetry write zero textContent.
    shell.refreshTelemetry(Date.now());
    const heroTextNodes = [
      ...root.querySelectorAll('.z6b-hero-value'),
      ...root.querySelectorAll('.z6b-hero-label'),
      ...root.querySelectorAll('.z6b-hero-header'),
    ];
    assert.equal(heroTextNodes.length, 7);
    let textMutations = 0;
    for (const node of heroTextNodes) {
      let current = node.textContent;
      Object.defineProperty(node, 'textContent', {
        configurable: true,
        enumerable: true,
        get() { return current; },
        set(value) { textMutations += 1; current = String(value); },
      });
    }
    shell.refreshTelemetry(Date.now());
    shell.refreshTelemetry(Date.now());
    assert.equal(textMutations, 0, 'identical telemetry produces zero redundant hero textContent writes');

    // Density cycle via button and hotkey; engineer inspector populates live diagnostics.
    const densityBtn = root.querySelector('.z6b-density-btn');
    densityBtn.click();
    assert.equal(shellEl.dataset.density, 'engineer');
    const engValues = root.querySelectorAll('.z6b-eng-value');
    assert.ok(engValues.length >= 8);
    const tickNode = engValues.find((node) => node.dataset.field === 'tick');
    assert.equal(tickNode.textContent, '121');
    assert.ok(root.querySelector('.z6b-engineer-zone'), 'engineer zone exists');
    doc.dispatch('keydown', { key: 'c', target: doc.body });
    assert.equal(shellEl.dataset.density, 'cinema');
    assert.equal(root.querySelector('.z6b-density-btn').textContent, 'Cinema');
    shell.setDensity('fly');
    assert.equal(shellEl.dataset.density, 'fly');

    // Tab cycles the lens across live bodies without moving control.
    shell.setDensity('fly');
    port.setLens({ kind: 'body', id: 'f9b5:s2-skirt' });
    shell.refreshTelemetry(Date.now());
    doc.dispatch('keydown', { key: 'Tab', target: doc.body });
    assert.deepEqual(port.lens(), { kind: 'body', id: 'f9b5' });
    assert.equal(controller.getUiState().controlledBodyId, 'f9b5:s2-skirt', 'Tab only moves the lens');
  } finally {
    shell.dispose();
    port.dispose();
    controller.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------
// 5. CSS & boot smoke guard.

test('ZADS-6B CSS is zero-blur and web/flight.html boots the unified shell without legacy theme', () => {
  const css = readFileSync(path.join(ROOT, 'src/ui/zads6b/zads6b.css'), 'utf8');
  assert.equal(css.includes('backdrop-filter'), false, 'zero blur filter rules');
  assert.ok(css.includes('--plate: rgb(8 12 18 / 0.72)'), '--plate token present');
  assert.ok(css.includes('--plate-strong: rgb(8 12 18 / 0.88)'), '--plate-strong token present');
  assert.ok(css.includes('--hit: 48px'), '48px hit target token present');
  assert.ok(css.includes('--go: #4ADE9B'));
  assert.ok(css.includes('--caution: #FFB547'));
  assert.ok(css.includes('--abort: #FF5A52'));
  assert.ok(css.includes('--data: #6CCBFF'));
  assert.ok(css.includes('@media'), 'responsive media queries present');
  assert.ok(css.includes('data-density="cinema"'), 'cinema density rules present');
  assert.ok(css.includes('data-density="engineer"'), 'engineer density rules present');
  assert.ok(css.includes('.zads-compass-tape'), 'shared compass tape styled locally');
  assert.ok(css.includes('.zads-target-indicator'), 'shared target reticle styled locally');
  assert.ok(css.includes('env(safe-area-inset-top)'), 'safe-area padding present');

  const html = readFileSync(path.join(ROOT, 'web/legacy/flight.html'), 'utf8');
  assert.ok(html.includes('../src/ui/zads6b/flight-port.js'), 'flight.html imports FlightPort');
  assert.ok(html.includes('../src/ui/zads6b/shell.js'), 'flight.html imports shell');
  assert.ok(html.includes('../src/ui/zads6b/zads6b.css'), 'flight.html loads zads6b.css');
  assert.ok(html.includes('visibilitychange'), 'visibilitychange handler present');
  assert.ok(html.includes('controller.pause()'), 'tab hidden auto-pauses');
  assert.ok(html.includes('loadLaunchHandoff'), 'launch handoff supported');
  assert.ok(html.includes('createControllerFromHandoff'), 'launch handoff supported');
  assert.ok(html.includes('window.flightApp'), 'window.flightApp exposed');
  assert.ok(html.includes('?density=') || html.includes("params.get('density')"), 'density URL parameter read');
  assert.equal(html.includes('dom-shell.js'), false, 'no legacy dom-shell import');
  assert.equal(html.includes('theme.css'), false, 'no legacy theme.css import');
});
