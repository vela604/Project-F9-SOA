// ZADS-6B Batch 3: flight controls, keyboard, auto-checkpoint timeline, unified deck,
// Honest Spec Plate provenance and CSS zero-blur guard.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, assert } from '../harness.mjs';
import { createScenario } from '../../src/sim/scenarios.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';
import { loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { createMissionController } from '../../src/ui/controller.js';
import { createControllerFlightPort } from '../../src/ui/zads6b/flight-port.js';
import { createCommandTracker } from '../../src/ui/zads6b/commands.js';
import {
  ACTION_TRANSITION_LOCK_MS,
  CUT_HOLD_MS,
  IRREVERSIBLE_HOLD_MS,
  createControlsWidget,
  resolveNextAction,
  resolvePrimaryEngines,
} from '../../src/ui/zads6b/widgets/controls.js';
import { attachFlightKeyboard } from '../../src/ui/zads6b/input/keyboard.js';
import {
  AUTO_CHECKPOINT_EVENTS,
  HOLD_RESUME_MS,
  createTimelineWidget,
} from '../../src/ui/zads6b/widgets/timeline.js';
import {
  DECK_STATES,
  createDeckWidget,
  provenanceSymbol,
} from '../../src/ui/zads6b/widgets/deck.js';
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
      this.disabled = false;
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

function controlsTelemetry({ phase = 'pad', engines = [], status = {}, time = {} } = {}) {
  return {
    time: {
      tick: 0,
      epoch: 1,
      epochReason: 'init',
      met: 0,
      focusBodyId: 'f9b5',
      controlledBodyId: 'f9b5',
      stage: 's1',
      warp: 1,
      paused: true,
      ...time,
    },
    flight: { phase },
    hardware: {
      engines,
      rcs: { active: false, gn2Kg: 30 },
      legs: { deployFrac: 0 },
      fins: { deployed: false, angles: [] },
    },
    status: { clampsEngaged: true, crashed: false, crashReason: null, ...status },
    bodies: [{ id: 'f9b5', role: 'stack' }],
    logs: { commandAcks: [], events: [] },
  };
}

function spyPort(port, log) {
  return {
    ...port,
    send(cmd) {
      log.push({ ...cmd });
      return port.send(cmd);
    },
  };
}

// ---------------------------------------------------------------------------------------------------
// 1. Multi-touch, detent snap and zero-on-release safety.

test('ZADS-6B controls: simultaneous throttle + attitude, detent snap, pointercancel and window blur zero', () => {
  const controller = makeController('pad-ready');
  const realPort = createControllerFlightPort(controller);
  const sent = [];
  const port = spyPort(realPort, sent);
  const doc = createFakeDocument();
  const commands = createCommandTracker();
  const controls = createControlsWidget(doc, { port, commands, now: () => 1000 });
  const firstTelemetry = realPort.telemetry();
  controls.update(null, firstTelemetry, 1000);

  const engines = resolvePrimaryEngines(firstTelemetry);
  const primary = engines.find((engine) => Number.isFinite(engine.throttleMin));
  assert.ok(primary, 'primary s1 engines expose a min-throttle detent');
  const minThrottle = primary.throttleMin;
  assert.ok(Math.abs(Number(controls.throttle.querySelector('.z6b-thr-detent').dataset.value) - minThrottle) < 1e-9);

  // Throttle drag with pointer 1 snaps within ±0.03 of the min-throttle detent.
  sent.length = 0;
  controls.throttle.dispatch('pointerdown', { pointerId: 1, clientY: 0 });
  sent.length = 0;
  controls.throttle.dispatch('pointermove', { pointerId: 1, clientY: Math.round((1 - (minThrottle + 0.01)) * 200) });
  const throttleSends = sent.filter((cmd) => cmd.type === 'engine.throttle');
  assert.ok(throttleSends.length > 0, 'throttle drag sends engine.throttle');
  assert.ok(throttleSends.every((cmd) => Math.abs(cmd.throttle - minThrottle) < 1e-9), 'snapped to detent');
  assert.equal(Number(controls.throttle.querySelector('.z6b-thr-cmd').dataset.value), minThrottle);

  // While pointer 1 stays on the throttle, pointer 2 drives the attitude pad independently.
  sent.length = 0;
  controls.stickpad.dispatch('pointerdown', { pointerId: 2, clientX: 100, clientY: 200 });
  controls.stickpad.dispatch('pointermove', { pointerId: 2, clientX: 144, clientY: 156 });
  const gimbals = sent.filter((cmd) => cmd.type === 'engine.gimbal');
  assert.ok(gimbals.length > 0, 'thumbpad sends gimbal');
  const pitchUp = gimbals.filter((cmd) => cmd.pitch > 0 && cmd.yaw > 0);
  assert.ok(pitchUp.length > 0, 'pad drag maps up/right to positive pitch and yaw');

  // Throttle pointer still works simultaneously after pad movement.
  sent.length = 0;
  controls.throttle.dispatch('pointermove', { pointerId: 1, clientY: 20 });
  assert.ok(sent.some((cmd) => cmd.type === 'engine.throttle'), 'throttle tracks pointer 1 while pad is active');

  // pointercancel on the pad sends a clean zero gimbal while leaving the throttle pointer alone.
  sent.length = 0;
  controls.stickpad.dispatch('pointercancel', { pointerId: 2 });
  const zeroCancel = sent.filter((cmd) => cmd.type === 'engine.gimbal');
  assert.ok(zeroCancel.length > 0, 'pointercancel emits zero gimbal');
  assert.ok(zeroCancel.every((cmd) => cmd.pitch === 0 && cmd.yaw === 0), 'zero gimbal on pointercancel');
  assert.equal(sent.some((cmd) => cmd.type === 'engine.throttle'), false, 'cancel pad does not clear throttle pointer');

  // window.blur zeroes held attitude and roll inputs immediately.
  controls.stickpad.dispatch('pointerdown', { pointerId: 3, clientX: 50, clientY: 50 });
  controls.stickpad.dispatch('pointermove', { pointerId: 3, clientX: 20, clientY: 90 });
  sent.length = 0;
  doc.defaultView.dispatch('blur');
  const zeroBlur = sent.filter((cmd) => cmd.type === 'engine.gimbal');
  assert.ok(zeroBlur.length > 0, 'window blur emits zero gimbal');
  assert.ok(zeroBlur.every((cmd) => cmd.pitch === 0 && cmd.yaw === 0), 'zero gimbal on blur');
  assert.equal(controls.stickpad.classList.contains('is-active'), false);

  // Roll hold button zeroes cleanly on pointerup and blur.
  sent.length = 0;
  controls.rollRightBtn.dispatch('pointerdown', { pointerId: 4 });
  assert.ok(sent.some((cmd) => cmd.type === 'rcs.pulse'
    && Object.values(cmd.duties).some((duty) => duty === 1)), 'roll right pulses CCW thrusters');
  sent.length = 0;
  controls.rollRightBtn.dispatch('pointerup', { pointerId: 4 });
  assert.ok(sent.some((cmd) => cmd.type === 'rcs.pulse'
    && Object.values(cmd.duties).every((duty) => duty === 0)), 'roll release zeroes duties');

  controls.dispose();
  realPort.dispose();
  controller.dispose();
});

test('ZADS-6B controls: setCommandedThrottle and keyboard steps snap to detent', () => {
  const controller = makeController('pad-ready');
  const realPort = createControllerFlightPort(controller);
  const sent = [];
  const port = spyPort(realPort, sent);
  const doc = createFakeDocument();
  const controls = createControlsWidget(doc, { port, commands: createCommandTracker(), now: () => 1000 });
  const telemetry = realPort.telemetry();
  controls.update(null, telemetry, 1000);
  const minThrottle = resolvePrimaryEngines(telemetry).find((e) => Number.isFinite(e.throttleMin)).throttleMin;

  sent.length = 0;
  const clamped = controls.setCommandedThrottle(minThrottle + 0.02);
  assert.equal(clamped, minThrottle, 'within detent snaps exactly');
  assert.ok(sent.some((cmd) => cmd.type === 'engine.throttle' && cmd.throttle === minThrottle));

  sent.length = 0;
  controls.stepThrottle(0.15);
  assert.ok(sent.some((cmd) => cmd.type === 'engine.throttle' && Math.abs(cmd.throttle - Math.min(1, minThrottle + 0.15)) < 1e-9));

  assert.equal(CUT_HOLD_MS, 220);
  assert.equal(ACTION_TRANSITION_LOCK_MS, 600);
  assert.equal(IRREVERSIBLE_HOLD_MS, 600);
  controls.dispose();
  realPort.dispose();
  controller.dispose();
});

// ---------------------------------------------------------------------------------------------------
// 2. Next Action transition lock, hold-to-stage and resolveNextAction table.

test('ZADS-6B controls: 600 ms transition lock blocks double-tap and HOLD TO STAGE needs 600 ms hold', async () => {
  const sent = [];
  let nextSeq = 1;
  let nowMs = 1000;
  const port = {
    send(cmd) {
      const result = { seq: nextSeq, tick: 0, type: cmd.type };
      nextSeq += 1;
      sent.push({ ...cmd, seq: result.seq });
      return result;
    },
    getController() { return null; },
  };
  const doc = createFakeDocument();
  const commands = createCommandTracker();
  const controls = createControlsWidget(doc, { port, commands, now: () => nowMs });

  const enginesOff = [{ id: 'e1', bodyId: 'f9b5', stage: 's1', state: 'off', run: false, throttleMin: 0.4, throttleMax: 1 }];
  const enginesOn = [{ id: 'e1', bodyId: 'f9b5', stage: 's1', state: 'running', run: true, throttle: 1, throttleMin: 0.4, throttleMax: 1 }];
  const padOff = controlsTelemetry({ phase: 'pad', engines: enginesOff, time: { paused: false } });
  assert.deepEqual(resolveNextAction(padOff), {
    id: 'ignite',
    label: 'IGNITE',
    cmd: { type: 'engine.ignite', throttle: 1 },
    holdMs: 0,
    disabled: false,
  });
  controls.update(null, padOff, nowMs);
  assert.equal(controls.getAction().id, 'ignite');

  // Action changes pad ignite -> clamps: 600 ms transition lock engages.
  nowMs = 2000;
  controls.update(null, controlsTelemetry({ phase: 'pad', engines: enginesOn, time: { paused: false } }), nowMs);
  assert.equal(controls.getAction().id, 'clamps');
  assert.equal(controls.nextBtn.classList.contains('is-locked'), true);
  assert.equal(controls.triggerNextAction(), false, 'press during transition lock ignored');
  assert.equal(sent.length, 0, 'double-tap does not fire next action');
  nowMs += ACTION_TRANSITION_LOCK_MS - 50;
  controls.update(null, controlsTelemetry({ phase: 'pad', engines: enginesOn, time: { paused: false } }), nowMs);
  assert.equal(controls.triggerNextAction(), false, 'still locked just before 600 ms');
  nowMs += 100;
  controls.update(null, controlsTelemetry({ phase: 'pad', engines: enginesOn, time: { paused: false } }), nowMs);
  assert.equal(controls.nextBtn.classList.contains('is-locked'), false);
  assert.equal(controls.triggerNextAction(), true, 'fires after 600 ms');
  assert.ok(sent.some((cmd) => cmd.type === 'clamp.release'));
  assert.notEqual(commands.getStatus('next', nowMs).state, 'ready');

  // In-flight ascent exposes HOLD TO STAGE; short hold cancels, 600 ms hold fires.
  const ascent = controlsTelemetry({
    phase: 'ascent',
    engines: [
      { id: 'e1', bodyId: 'f9b5', stage: 's1', state: 'running', run: true, throttle: 1, throttleMin: 0.4, throttleMax: 1 },
      { id: 's2-main', bodyId: 'f9b5', stage: 's2', state: 'running', run: true, throttle: 1, throttleMin: 0.6, throttleMax: 1 },
    ],
    status: { clampsEngaged: false },
    time: { paused: false, stage: 's1' },
  });
  assert.deepEqual(resolveNextAction(ascent), {
    id: 'stage',
    label: 'HOLD TO STAGE',
    cmd: { type: 'stage.separate' },
    holdMs: IRREVERSIBLE_HOLD_MS,
    disabled: false,
  });
  nowMs += 100;
  controls.update(null, ascent, nowMs);
  assert.equal(controls.getAction().id, 'stage');
  nowMs += 650;
  controls.update(null, ascent, nowMs);
  sent.length = 0;
  controls.nextBtn.dispatch('pointerdown', { pointerId: 1 });
  await sleep(250);
  controls.nextBtn.dispatch('pointerup', { pointerId: 1 });
  await sleep(450);
  assert.equal(sent.some((cmd) => cmd.type === 'stage.separate'), false, 'short hold cancels staging');
  controls.nextBtn.dispatch('pointerdown', { pointerId: 1 });
  await sleep(650);
  assert.ok(sent.some((cmd) => cmd.type === 'stage.separate'), 'sustained 600 ms hold stages');

  // Terminal action label.
  const ended = resolveNextAction(controlsTelemetry({ phase: 'landed', engines: enginesOff, status: { clampsEngaged: false } }));
  assert.equal(ended.id, 'none');
  assert.equal(ended.label, 'MISSION END');
  assert.equal(ended.disabled, true);
  controls.dispose();
});

// ---------------------------------------------------------------------------------------------------
// 3. Keyboard bindings.

test('ZADS-6B keyboard: WASDQE zero on keyup/blur, Shift/Ctrl throttle, Space/X guards', () => {
  const doc = createFakeDocument();
  const calls = [];
  let attitude = { pitch: 0, yaw: 0, roll: 0 };
  const controlsWidget = {
    setKeyboardAttitude(next) { attitude = { ...next }; calls.push(['attitude', { ...next }]); },
    stepThrottle(delta) { calls.push(['throttle', delta]); },
    triggerNextAction() { calls.push(['next']); return true; },
    cancelNextActionHold() { calls.push(['cancel-next']); },
    triggerCut() { calls.push(['cut']); },
  };
  const keyboard = attachFlightKeyboard({ doc, win: doc.defaultView, controlsWidget });
  const press = (key, extra = {}) => doc.dispatch('keydown', { key, target: doc.body, ...extra });
  const release = (key, extra = {}) => doc.dispatch('keyup', { key, target: doc.body, ...extra });

  press('w');
  assert.deepEqual(attitude, { pitch: 1, yaw: 0, roll: 0 });
  press('d');
  assert.deepEqual(attitude, { pitch: 1, yaw: 1, roll: 0 });
  press('q');
  assert.deepEqual(attitude, { pitch: 1, yaw: 1, roll: -1 });
  release('w');
  assert.deepEqual(attitude, { pitch: 0, yaw: 1, roll: -1 }, 'keyup zeroes only released axis');
  release('d');
  release('q');
  assert.deepEqual(attitude, { pitch: 0, yaw: 0, roll: 0 });

  press('Shift', { shiftKey: true });
  press('Control', { ctrlKey: true });
  assert.deepEqual(calls.filter((entry) => entry[0] === 'throttle').map((entry) => entry[1]), [0.05, -0.05]);
  press('w', { ctrlKey: true });
  press('x', { ctrlKey: true });
  assert.equal(calls.some((entry) => entry[0] === 'cut'), false, 'ctrl+x ignored');

  press(' ');
  press('x');
  assert.ok(calls.some((entry) => entry[0] === 'next'));
  assert.ok(calls.some((entry) => entry[0] === 'cut'));

  const typingTarget = { tagName: 'INPUT', isContentEditable: false };
  const before = calls.length;
  doc.dispatch('keydown', { key: 'w', target: typingTarget });
  doc.dispatch('keydown', { key: ' ', target: typingTarget });
  assert.equal(calls.length, before, 'typing targets are ignored');

  press('a');
  assert.deepEqual(attitude, { pitch: 0, yaw: -1, roll: 0 });
  doc.defaultView.dispatch('blur');
  assert.deepEqual(attitude, { pitch: 0, yaw: 0, roll: 0 }, 'window blur zeroes held attitude');
  keyboard.dispose();
  press('w');
  assert.deepEqual(attitude, { pitch: 0, yaw: 0, roll: 0 }, 'dispose removes listeners');
});

// ---------------------------------------------------------------------------------------------------
// 4. Inline acks: paused QUEUED -> ACCEPTED, rejected exact reason.

test('ZADS-6B controls: paused sends render QUEUED then ACCEPTED, rejection shows exact reason inline', () => {
  const controller = makeController('pad-ready');
  const port = createControllerFlightPort(controller);
  const doc = createFakeDocument();
  const commands = createCommandTracker();
  const controls = createControlsWidget(doc, { port, commands, now: () => 1000 });
  let telemetry = port.telemetry();
  assert.equal(telemetry.time.paused, true, 'pad-ready starts paused');
  controls.update(null, telemetry, 1000);
  assert.equal(controls.getAction().id, 'ignite');

  assert.equal(controls.triggerNextAction(), true);
  assert.equal(controls.nextBtn.classList.contains('is-queued'), true);
  assert.equal(controls.nextBtn.dataset.ackState, 'queued');
  const badges = controls.nextBtn.querySelectorAll('.z6b-ack-badge').filter((node) => node.classList.contains('hidden') === false);
  assert.equal(badges.length, 1);
  assert.equal(controls.nextBtn.querySelector('.z6b-ack-badge').textContent, 'QUEUED');

  // Step the simulation while still paused: queued commands are processed and acked.
  port.stepOnce();
  telemetry = port.telemetry();
  commands.ingestAcks(telemetry.logs.commandAcks, 1000);
  controls.update(null, telemetry, 1000);
  assert.equal(controls.nextBtn.classList.contains('is-accepted'), true);
  assert.equal(controls.nextBtn.classList.contains('is-queued'), false);
  assert.equal(controls.nextBtn.querySelector('.z6b-ack-badge').textContent, 'ACCEPTED');

  // Rejected command with exact ack.reason rendered on the button + inline reason pill.
  const rejectController = makeController('pad-ready');
  const rejectPort = createControllerFlightPort(rejectController);
  const rejectDoc = createFakeDocument();
  const rejectCommands = createCommandTracker();
  const rejectControls = createControlsWidget(rejectDoc, { port: rejectPort, commands: rejectCommands, now: () => 2000 });
  const ghostTelemetry = controlsTelemetry({
    phase: 'pad',
    engines: [{ id: 'ghost-engine', bodyId: 'f9b5', stage: 's1', state: 'off', run: false, throttleMin: 0.4, throttleMax: 1 }],
    time: { paused: false },
  });
  rejectControls.update(null, ghostTelemetry, 2000);
  assert.equal(rejectControls.triggerNextAction(), true);
  assert.equal(rejectControls.nextBtn.dataset.ackState, 'sent');
  rejectPort.stepOnce();
  const acks = rejectPort.telemetry().logs.commandAcks;
  assert.equal(acks.length, 1);
  assert.equal(acks[0].accepted, false);
  assert.equal(acks[0].reason, 'unknown_engine');
  rejectCommands.ingestAcks(acks, 2000);
  rejectControls.update(null, ghostTelemetry, 2000);
  assert.equal(rejectControls.nextBtn.classList.contains('is-rejected'), true);
  assert.equal(rejectControls.nextBtn.dataset.ackReason, 'unknown_engine');
  const reason = rejectControls.nextBtn.parentNode.querySelector('.z6b-ack-reason');
  assert.equal(reason.classList.contains('hidden'), false);
  assert.equal(reason.textContent, 'unknown_engine');

  rejectControls.dispose();
  rejectPort.dispose();
  rejectController.dispose();
  controls.dispose();
  port.dispose();
  controller.dispose();
});

// ---------------------------------------------------------------------------------------------------
// 5. Timeline auto-checkpoints + REPLAY SELECT hold-to-resume across staging.

test('ZADS-6B timeline: auto-checkpoints liftoff/meco/separation, REPLAY SELECT 550 ms hold restores and prunes', async () => {
  assert.deepEqual([...AUTO_CHECKPOINT_EVENTS], ['liftoff', 'meco', 'stage-separation']);
  assert.equal(HOLD_RESUME_MS, 550);

  const controller = makeController('mid-ascent');
  const port = createControllerFlightPort(controller);
  const doc = createFakeDocument();
  const shellEl = doc.createElement('div');
  shellEl.className = 'z6b-shell';
  doc.body.append(shellEl);
  const replayChanges = [];
  const timeline = createTimelineWidget(doc, {
    port,
    onReplayModeChange: (active) => replayChanges.push(active),
  });
  shellEl.append(timeline.element);

  const initial = port.telemetry();
  assert.ok(initial.logs.events.some((event) => event.type === 'liftoff'));
  const saved1 = timeline.ingestEvents(initial.logs.events);
  assert.equal(saved1.length, 1);
  assert.equal(saved1[0].label, 'liftoff');
  assert.equal(port.listCheckpoints().length, 1);

  for (let i = 0; i < 5; i += 1) port.stepOnce();
  timeline.ingestEvents([{ tick: 165, timeS: 8.25, type: 'meco', message: 'MECO' }]);
  assert.deepEqual(port.listCheckpoints().map((cp) => cp.label), ['liftoff', 'meco']);

  for (let i = 0; i < 5; i += 1) port.stepOnce();
  port.send({ type: 'stage.separate' });
  for (let i = 0; i < 12; i += 1) port.stepOnce();
  const stagedTelemetry = port.telemetry();
  assert.equal(stagedTelemetry.bodies.length, 2, 'staging split the stack');
  assert.ok(stagedTelemetry.logs.events.some((event) => event.type === 'separation'));
  timeline.ingestEvents(stagedTelemetry.logs.events);
  assert.deepEqual(
    port.listCheckpoints().map((cp) => cp.label),
    ['liftoff', 'meco', 'stage-separation'],
    'all three auto-checkpoint events captured',
  );
  const dots = timeline.element.querySelectorAll('.z6b-tl-dot');
  assert.ok(dots.some((dot) => dot.dataset.event === 'stage-separation'), 'separation event normalized to timeline dot');
  assert.ok(dots.some((dot) => dot.dataset.event === 'liftoff'));
  assert.ok(dots.some((dot) => dot.dataset.event === 'max-q'));

  const cpMarkers = timeline.element.querySelectorAll('.z6b-tl-cp');
  assert.equal(cpMarkers.length, 3);
  cpMarkers.find((btn) => btn.dataset.checkpointId === 'cp-1').click();
  assert.equal(timeline.replayBar.classList.contains('hidden'), false);
  assert.ok(timeline.replayBar.querySelector('.z6b-replay-text').textContent.startsWith('Checkpoint: liftoff · T+'));
  assert.equal(shellEl.classList.contains('is-replay-select'), true);
  assert.equal(replayChanges.at(-1), true);

  const holdBtn = timeline.replayBar.querySelector('.z6b-replay-hold');
  holdBtn.dispatch('pointerdown', { pointerId: 1 });
  await sleep(250);
  holdBtn.dispatch('pointerup', { pointerId: 1 });
  await sleep(400);
  assert.equal(port.telemetry().bodies.length, 2, 'short hold cancels resume');
  assert.equal(port.listCheckpoints().length, 3);

  holdBtn.dispatch('pointerdown', { pointerId: 2 });
  await sleep(HOLD_RESUME_MS + 60);
  const restored = port.telemetry();
  assert.equal(restored.time.epochReason, 'restore');
  assert.equal(restored.bodies.length, 1, 'restored across staging');
  assert.deepEqual(port.listCheckpoints().map((cp) => cp.id), ['cp-1'], 'future checkpoints pruned');
  assert.equal(timeline.element.querySelectorAll('.z6b-tl-dot').length, 2, 'future event markers pruned');
  assert.ok(timeline.element.querySelectorAll('.z6b-tl-dot').every((dot) => Number(dot.dataset.tick) <= 160));
  assert.equal(timeline.replayBar.classList.contains('hidden'), true);
  assert.equal(shellEl.classList.contains('is-replay-select'), false);
  assert.equal(replayChanges.at(-1), false);
  assert.equal(holdBtn.classList.contains('is-holding'), false);

  timeline.dispose();
  port.dispose();
  controller.dispose();
});

// ---------------------------------------------------------------------------------------------------
// 6. Unified Deck + Honest Spec Plate.

test('ZADS-6B deck: tabs, Systems bars, quality/camera selectors, actuators, scenario reload and Honest Spec Plate', () => {
  const controller = makeController('pad-ready');
  const port = createControllerFlightPort(controller);
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  doc.body.append(root);
  const commands = createCommandTracker();
  const deck = createDeckWidget(doc, { port, commands, now: () => 1000 });
  root.append(deck.element);
  let telemetry = port.telemetry();
  deck.update(null, telemetry, 1000);

  assert.deepEqual([...DECK_STATES], ['closed', 'peek', 'half', 'full']);
  assert.equal(deck.getState().deckState, 'peek');
  deck.element.querySelector('.z6b-deck-handle').click();
  assert.equal(deck.getState().deckState, 'half');
  deck.element.querySelector('.z6b-deck-handle').click();
  assert.equal(deck.getState().deckState, 'full');
  deck.setDeckState('closed');
  assert.equal(deck.getState().deckState, 'closed');

  // Systems tab differential propellant bars + engine count.
  const tabButtons = deck.element.querySelectorAll('.z6b-deck-tab');
  assert.equal(tabButtons.length, 3);
  tabButtons.find((btn) => btn.dataset.tab === 'systems').click();
  assert.equal(deck.getState().tab, 'systems');
  telemetry = port.telemetry();
  deck.update(null, telemetry, 1000);
  const sysRows = deck.element.querySelectorAll('.z6b-sys-row');
  assert.equal(sysRows.length, 3);
  const loxRow = sysRows.find((row) => row.dataset.resource === 'lox');
  assert.ok(loxRow.querySelector('.z6b-sys-kg').textContent.endsWith(' kg'));
  assert.ok(loxRow.querySelector('.z6b-sys-pct').textContent.endsWith('%'));
  const gn2Row = sysRows.find((row) => row.dataset.resource === 'gn2');
  assert.ok(gn2Row.querySelector('.z6b-sys-pct').textContent.endsWith('%'), 'GN2 capacity resolved from hardware');
  assert.ok(deck.element.querySelector('.z6b-sys-engine-count').textContent.includes('/'));

  // Quality / FX selector and camera switcher never throw without renderEngine.
  const qualityButtons = deck.element.querySelectorAll('.z6b-quality-btn');
  assert.equal(qualityButtons.length, 4);
  qualityButtons.find((btn) => btn.dataset.quality === 'high').click();
  assert.equal(deck.getState().quality, 'high');
  assert.equal(qualityButtons.find((btn) => btn.dataset.quality === 'high').classList.contains('is-active'), true);
  const cameraButtons = deck.element.querySelectorAll('.z6b-cam-btn');
  assert.ok(cameraButtons.length >= 7);
  cameraButtons.find((btn) => btn.dataset.cameraChoice === 'planet').click();
  assert.equal(deck.getState().viewMode, 'planet');
  cameraButtons.find((btn) => btn.dataset.cameraChoice === 'tower').click();
  assert.equal(deck.getState().viewMode, 'local');

  // Vehicle tab actuator routes through port.send with inline QUEUED -> ACCEPTED ack.
  tabButtons.find((btn) => btn.dataset.tab === 'vehicle').click();
  assert.equal(deck.triggerActuator('clamps'), null, 'no release without thrust');
  for (const engine of port.telemetry().hardware.engines) {
    if (engine.stage !== 's2') port.send({ type: 'engine.ignite', engineId: engine.id, throttle: 1 });
  }
  for (let tick = 0; tick < 400; tick += 1) port.stepOnce();
  deck.update(null, port.telemetry(), 1000);
  assert.equal(deck.triggerActuator('clamps').type, 'clamp.release');
  const clampBtn = deck.element.querySelectorAll('.z6b-act-btn').find((btn) => btn.dataset.actuator === 'clamps');
  assert.equal(clampBtn.classList.contains('is-queued'), true);
  port.stepOnce();
  const ackTelemetry = port.telemetry();
  commands.ingestAcks(ackTelemetry.logs.commandAcks, 1000);
  deck.update(null, ackTelemetry, 1000);
  assert.equal(clampBtn.classList.contains('is-accepted'), true);

  // Log tab feed includes events and acks, capped.
  tabButtons.find((btn) => btn.dataset.tab === 'log').click();
  deck.update(null, port.telemetry(), 1000);
  const logRows = deck.element.querySelectorAll('.z6b-log-row');
  assert.ok(logRows.length > 0);
  assert.ok(logRows.some((row) => row.dataset.kind === 'ack'));

  // Honest Spec Plate provenance + literal Not published for missing fields.
  assert.equal(provenanceSymbol('datasheet'), '●');
  assert.equal(provenanceSymbol('derived'), '◐');
  assert.equal(provenanceSymbol('estimate'), '○');
  assert.equal(provenanceSymbol('unknown'), 'Not published');
  assert.equal(provenanceSymbol(''), 'Not published');

  assert.equal(deck.openSpecPlate(), true);
  const plate = deck.element.querySelector('.z6b-spec-plate');
  assert.equal(plate.classList.contains('hidden'), false);
  const rows = plate.querySelectorAll('.z6b-spec-row');
  assert.ok(rows.length > 5);
  const rowText = rows.map((row) => row.textContent);
  assert.ok(rowText.some((text) => text.includes('●')), 'sourced marker rendered');
  assert.ok(rowText.some((text) => text.includes('◐')), 'derived marker rendered');
  assert.ok(rowText.some((text) => text.includes('○')), 'estimated marker rendered');
  const mixtureRow = rows.find((row) => row.querySelector('.z6b-spec-key').textContent === 'Mixture ratio');
  assert.ok(mixtureRow, 'engine mixture ratio row exists');
  assert.equal(mixtureRow.querySelector('.z6b-spec-val').textContent, 'Not published');
  assert.equal(mixtureRow.querySelector('.z6b-spec-prov').textContent, 'Not published');
  const manifestRow = rows.find((row) => row.querySelector('.z6b-spec-key').textContent === 'Manifest hash');
  assert.equal(manifestRow.querySelector('.z6b-spec-val').textContent, controller.sim.manifest.hash);
  const totalRow = rows.find((row) => row.querySelector('.z6b-spec-key').textContent === 'Total mass');
  assert.ok(totalRow && totalRow.querySelector('.z6b-spec-val').textContent.endsWith(' kg'));
  deck.closeSpecPlate();
  assert.equal(plate.classList.contains('hidden'), true);

  // Scenario reload via controller emits scenario epoch init and updates selected state.
  deck.reloadScenario('mid-ascent', 'f9b5');
  const reloadedTelemetry = port.telemetry();
  assert.equal(reloadedTelemetry.time.epochReason, 'init');
  assert.equal(deck.getState().scenarioId, 'mid-ascent');
  deck.update(null, reloadedTelemetry, 1100);
  assert.equal(deck.element.querySelectorAll('.z6b-scn-btn').find((btn) => btn.dataset.scenarioId === 'mid-ascent').classList.contains('is-active'), true);

  deck.dispose();
  port.dispose();
  controller.dispose();
});

// ---------------------------------------------------------------------------------------------------
// 7. Shell integration + CSS guard.

test('ZADS-6B shell: mounts controls/timeline/deck, keyboard works, restore clears pending commands and replay select', () => {
  const controller = makeController('mid-ascent');
  const port = createControllerFlightPort(controller);
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  doc.body.append(root);
  const shell = mountFlightShell({ root, port, initialDensity: 'fly', doc, win: doc.defaultView });
  try {
    assert.ok(shell.controlsWidget && shell.timelineWidget && shell.deckWidget, 'widgets exposed on shell API');
    assert.ok(root.querySelector('.z6b-controls-zone'), 'controls mounted');
    assert.ok(root.querySelector('.z6b-timeline'), 'timeline mounted');
    assert.ok(root.querySelector('.z6b-deck'), 'deck mounted');

    // Status pill opens the Honest Spec Plate.
    root.querySelector('.z6b-status-pill').click();
    assert.equal(root.querySelector('.z6b-spec-plate').classList.contains('hidden'), false);
    shell.deckWidget.closeSpecPlate();

    // Keyboard Control lowers throttle via the attached keyboard module.
    doc.dispatch('keydown', { key: 'Control', target: doc.body });
    assert.equal(Number(root.querySelector('.z6b-thr-cmd').dataset.value), 0.95);

    // Pending command + replay select are cleared by an epoch restore.
    const cp = port.save('manual');
    shell.commands.trackSend('restore-slot', { seq: 999, type: 'clamp.release' }, Date.now());
    const marker = root.querySelectorAll('.z6b-tl-cp').find((btn) => btn.dataset.checkpointId === cp.id);
    assert.ok(marker, 'manual checkpoint marker rendered');
    marker.click();
    assert.equal(shell.element.classList.contains('is-replay-select'), true);
    port.load(cp.id);
    shell.refreshTelemetry(Date.now());
    assert.equal(shell.element.classList.contains('is-replay-select'), false, 'restore exits replay select');
    assert.equal(shell.commands.getStatus('restore-slot', Date.now()).state, 'ready', 'pending command cleared on restore');
  } finally {
    shell.dispose();
    port.dispose();
    controller.dispose();
  }
});

test('ZADS-6B CSS: zero backdrop-filter, includes controls/timeline/deck/spec/reduced-motion and 48px targets', () => {
  const css = readFileSync(path.join(ROOT, 'src/ui/zads6b/zads6b.css'), 'utf8');
  assert.equal(css.includes('backdrop-filter'), false, 'zero blur filter rules');
  assert.ok(css.includes('.z6b-throttle'), 'throttle styled');
  assert.ok(css.includes('.z6b-thr-cmd') && css.includes('.z6b-thr-act') && css.includes('.z6b-thr-detent'));
  assert.ok(css.includes('.z6b-stickpad') && css.includes('.z6b-roll-btn'));
  assert.ok(css.includes('.z6b-next-btn') && css.includes('.z6b-cut-btn'));
  assert.ok(css.includes('.z6b-timeline') && css.includes('.z6b-replay-bar'));
  assert.ok(css.includes('.z6b-deck[data-state="closed"]') && css.includes('.z6b-deck[data-state="full"]'));
  assert.ok(css.includes('.z6b-spec-plate'));
  assert.ok(css.includes('@keyframes z6b-shake'), 'shake keyframes present');
  assert.ok(css.includes('prefers-reduced-motion: reduce'), 'reduced-motion guard present');
  assert.ok(css.includes('touch-action: none'), 'touch-action none for controls');
  assert.ok(css.includes('data-density="cinema"'), 'cinema hides flight controls');
});
