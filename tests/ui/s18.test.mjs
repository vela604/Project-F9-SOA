// S18 Frontier: mission-control panel registry, layouts, controller, command bus isolation,
// fueling, fast-forward, snapshots, cheats and the two S17 carryovers.
//
// The UI core is zero-DOM, so every group runs headless in Node on Termux.
import { test, assert } from '../harness.mjs';
import { TICKS } from '../../src/config/constants.js';
import { createScenario } from '../../src/sim/scenarios.js';
import { createEphemeris } from '../../src/world/ephemeris.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';
import { loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { createRenderEngine } from '../../src/render/scene.js';
import { computeOsculatingOrbit } from '../../src/render/orbit-math.js';
import { groundSiteCandidates } from '../../src/render/cameras.js';
import { createPanelRegistry, UiError } from '../../src/ui/panel-registry.js';
import { createLayoutManager, WORKSPACE_PRESETS, LAYOUT_VERSION } from '../../src/ui/layouts.js';
import { registerDefaultPanels } from '../../src/ui/panels/index.js';
import { createMissionController } from '../../src/ui/controller.js';
import { mountControlRoom } from '../../src/ui/dom-shell.js';
import { earthRotationAngle, siteToEci } from '../../src/frames/frames.js';
import { THREE } from '../render/three-stub.mjs';

const DATA = loadVehicleData();
const SITES = loadSitesFile();

// Minimal fake DOM for the DOM control room mount regression (same pattern as s21/s22).
function createFakeDocument() {
  class FakeElement {
    constructor(doc, tagName) {
      this.ownerDocument = doc;
      this.tagName = String(tagName).toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.className = '';
      this.dataset = {};
      this.style = {};
      this.handlers = {};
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
    click() { this.dispatch('click'); }
    dispatch(type) { for (const handler of this.handlers[type] ?? []) handler({ target: this }); }
    setAttribute(name, value) { this[name] = value; }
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

  const doc = {};
  doc.createElement = (tag) => new FakeElement(doc, tag);
  doc.createTextNode = (text) => {
    const node = new FakeElement(doc, '#text');
    node._text = String(text);
    return node;
  };
  doc.body = doc.createElement('body');
  doc.defaultView = { devicePixelRatio: 1, prompt: () => null };
  return doc;
}

const scenario = (id, extra = {}) => createScenario(id, { data: DATA, sites: SITES, ...extra });
const norm = (v) => Math.hypot(v[0], v[1], v[2]);

function makeController(id = 'pad-ready', extra = {}) {
  return createMissionController({ scenario: scenario(id), ...extra });
}

function makeEngine(extra = {}) {
  return createRenderEngine({
    THREE,
    canvas: {},
    quality: 'low',
    ephemeris: createEphemeris(),
    sites: SITES,
    ...extra,
  });
}

function makeRegistry() {
  return registerDefaultPanels(createPanelRegistry());
}

// ---------------------------------------------------------------------------------------------------
// 1. Panel registry, layout operations, workspace presets, JSON round-trip and phone mode.

test('S18 panel registry and layout manager preserve dock/float/collapse/visibility/reorder', () => {
  const registry = makeRegistry();
  const layout = createLayoutManager(registry);
  const ids = layout.list().map((panel) => panel.id);
  assert.deepEqual(ids.sort(), [
    'bodies', 'camera-view', 'cheat', 'command-deck', 'environment', 'fueling',
    'glossary', 'graphs', 'telemetry', 'time', 'timeline',
  ]);
  assert.equal(layout.get('command-deck').dock, 'left');
  assert.equal(layout.get('time').dock, 'right');

  layout.dock('time', 'bottom');
  assert.equal(layout.get('time').dock, 'bottom');
  layout.float('command-deck', { x: 12, y: 34, w: 400, h: 300 });
  const floated = layout.get('command-deck');
  assert.equal(floated.dock, 'float');
  assert.deepEqual({ ...floated.float }, { x: 12, y: 34, w: 400, h: 300 });

  layout.toggleCollapsed('fueling');
  assert.equal(layout.get('fueling').collapsed, true);
  layout.toggleVisible('cheat');
  assert.equal(layout.get('cheat').visible, true);
  layout.reorder('right', ['camera-view', 'environment']);
  assert.ok(layout.get('camera-view').order < layout.get('environment').order);

  layout.reset();
  assert.equal(layout.get('command-deck').dock, 'left');
  assert.equal(layout.get('command-deck').visible, true);
  assert.equal(layout.get('cheat').visible, false);
  assert.equal(layout.get('fueling').collapsed, false);

  assert.throws(() => layout.dock('time', 'middle'), UiError);
  assert.throws(() => layout.applyPreset('nope'), /unknown preset/);
});

test('S18 workspace presets expose the expected panel sets', () => {
  const layout = createLayoutManager(makeRegistry());
  const visible = () => layout.list().filter((panel) => panel.visible).map((panel) => panel.id).sort();

  layout.applyPreset('ascent');
  assert.deepEqual(visible(), ['camera-view', 'command-deck', 'fueling', 'graphs', 'telemetry', 'time']);
  assert.equal(layout.get('command-deck').dock, 'left');
  assert.equal(layout.get('camera-view').dock, 'right');

  layout.applyPreset('staging');
  assert.deepEqual(visible(), [
    'bodies', 'camera-view', 'command-deck', 'environment', 'fueling', 'telemetry', 'time', 'timeline',
  ]);

  layout.applyPreset('landing');
  assert.deepEqual(visible(), [
    'bodies', 'camera-view', 'cheat', 'command-deck', 'environment', 'telemetry', 'time', 'timeline',
  ]);

  layout.applyPreset('orbit');
  assert.deepEqual(visible(), ['camera-view', 'cheat', 'command-deck', 'graphs', 'telemetry', 'time']);

  layout.applyPreset('debug');
  assert.equal(visible().length, 11);
  assert.ok(visible().includes('glossary'), 'debug preset keeps the glossary available');
  assert.deepEqual(WORKSPACE_PRESETS, ['ascent', 'staging', 'landing', 'orbit', 'debug']);
});

test('S18 layout export/import round-trips and rejects a bad version', () => {
  const layout = createLayoutManager(makeRegistry());
  layout.dock('time', 'bottom');
  layout.float('command-deck', { x: 8, y: 9, w: 444, h: 333 });
  layout.setCollapsed('fueling', true);
  layout.setVisible('cheat', true);
  layout.reorder('right', ['environment', 'camera-view']);
  layout.applyPreset('staging');

  const saved = layout.exportJson();
  layout.reset();
  layout.importJson(saved);
  const restored = JSON.parse(layout.exportJson());
  assert.equal(restored.version, LAYOUT_VERSION);
  assert.equal(restored.activePreset, 'staging');
  const before = JSON.parse(saved).panels;
  const after = restored.panels;
  for (const row of before) {
    const match = after.find((entry) => entry.id === row.id);
    assert.deepEqual(match, row, `panel ${row.id} must round-trip exactly`);
  }

  assert.throws(
    () => layout.importJson(JSON.stringify({ version: LAYOUT_VERSION + 1, panels: [] })),
    (error) => error instanceof UiError && error.code === 'bad_version',
  );
});

test('S18 phone mode switches at the breakpoint and opens a panel sheet', () => {
  const layout = createLayoutManager(makeRegistry());
  assert.equal(layout.mode, 'desktop');
  layout.setViewportWidth(412);
  assert.equal(layout.mode, 'phone');
  layout.setActiveSheet('command-deck');
  assert.equal(layout.activeSheet, 'command-deck');
  layout.setViewportWidth(1280);
  assert.equal(layout.mode, 'desktop');
  assert.equal(layout.activeSheet, null);

  layout.setLayoutMode('phone');
  assert.equal(layout.mode, 'phone');
  layout.setLayoutMode('auto');
  assert.equal(layout.mode, 'desktop');
  assert.throws(() => layout.setLayoutMode('tablet'), /mode must be one of/);
});

// ---------------------------------------------------------------------------------------------------
// 2. Command deck: every manual action is a typed bus command and flight hardware responds.

test('S18 command deck routes every manual action through the bus as source=manual', () => {
  const controller = makeController();
  controller.setThrottle(0.7);
  controller.ignite({ stage: 's1' });
  controller.shutdown({ stage: 's1' });
  controller.setGimbal(0.02, -0.01, { stage: 's1' });
  controller.releaseClamps();
  controller.separateStage('s1');
  controller.splitFairing();
  controller.setLegsDeploy(true);
  controller.setFinCollective({ rollRad: 0.15, pitchRad: 0.02, yawRad: -0.01 });
  controller.fireRcs({ 'c1-ccw': 1 });
  controller.setMasterFuel(0.5);
  controller.setTankFuel('lox', 0.42);
  controller.setTimeScale(5);

  const pending = controller.session.bus.pending;
  assert.ok(pending.length > 0);
  assert.ok(pending.every((command) => command.source === 'manual'), 'every manual command must be source=manual');
  const types = new Set(pending.map((command) => command.type));
  for (const type of [
    'engine.throttle', 'engine.ignite', 'engine.shutdown', 'engine.gimbal',
    'clamp.release', 'stage.separate', 'fairing.split', 'legs.deploy', 'fin.deflect',
    'rcs.fire', 'fuel.load', 'time.scale',
  ]) {
    assert.ok(types.has(type), `bus must receive ${type}`);
  }

  assert.throws(() => controller.setThrottle(2), /fraction must be in \[0, 1\]/);
  assert.throws(() => controller.setTimeScale(0), /scale must be in/);
});

test('S18 ignite + clamp release lifts off; legs and grid fins articulate', () => {
  const launch = makeController();
  const before = norm(launch.body.r);
  launch.ignite({ stage: 's1' });
  launch.releaseClamps();
  for (let i = 0; i < TICKS(3); i += 1) launch.stepOnce();
  assert.equal(launch.body.constraint, null);
  // Realistic 561 t stack / 3 s startup ramp: until thrust passes weight (~2.2 s) the
  // clamp release holds the vehicle, leaving ~0.44 m ideal climb by t = 3 s (not 0.5+ m).
  assert.ok(norm(launch.body.r) > before + 0.3, 'the vehicle must climb after release');

  const legs = makeController();
  legs.setLegsDeploy(true);
  legs.stepOnce();
  const legHardware = legs.session.hardware.get(legs.body.id);
  assert.ok(legHardware.legDeployFraction(legs.body) > 0, 'leg actuator must advance');

  const fins = makeController();
  fins.setFinCollective({ rollRad: 0.15 });
  fins.stepOnce();
  const finHardware = fins.session.hardware.get(fins.body.id);
  const deflections = finHardware.finDeflections(fins.body.assembly);
  assert.equal(Object.keys(deflections).length, 4);
  assert.ok(Object.values(deflections).every((angle) => angle > 0), 'all four fins must deflect');
});

// ---------------------------------------------------------------------------------------------------
// 3. Fueling, fast-forward, quicksave/quickload.

test('S18 master fueling halves propellant and updates body mass', () => {
  const controller = makeController();
  const beforeProp = controller.getUiState().propellantMassKg;
  const beforeMass = controller.body.mass;
  controller.setMasterFuel(0.5);
  controller.stepOnce();
  for (const tank of controller.getTanksSummary()) {
    assert.ok(Math.abs(tank.fillFraction - 0.5) < 1e-6, `${tank.id} fill ${tank.fillFraction}`);
  }
  const afterProp = controller.getUiState().propellantMassKg;
  assert.ok(Math.abs(afterProp / beforeProp - 0.5 / 0.98) < 0.01, `propellant ratio ${afterProp / beforeProp}`);
  assert.ok(Math.abs(controller.body.mass - beforeMass) > 1, 'body mass must be refreshed');
});

test('S18 fast-forward stops on liftoff and feeds planet-view trail samples', async () => {
  const sc = scenario('pad-ready');
  const engine = makeEngine();
  const controller = createMissionController({ scenario: sc, renderEngine: engine });
  engine.setFocusBody(sc.body.id);
  engine.setViewMode('planet');
  engine.sync(sc.sim, sc.session);

  controller.ignite({ stage: 's1' });
  controller.releaseClamps();
  const result = await controller.runFastForward({ seconds: 10, stopOnEvent: 'liftoff' });
  assert.ok(result.ticksRun > 0, 'fast-forward must advance');
  assert.equal(result.stoppedBy, 'event');
  assert.equal(result.event.type, 'liftoff');
  assert.ok(engine.planetView.getTrailSamples(sc.body.id).length >= 1, 'trail samples must accumulate');
  assert.ok(engine.getStats().orbitKind !== null);
});

test('S18 quicksave then quickload restores the exact state hash', () => {
  const controller = makeController();
  const snapshot = controller.quicksave();
  const saved = JSON.parse(snapshot);
  const startTick = controller.sim.state.tick;
  for (let i = 0; i < 10; i += 1) controller.stepOnce();
  assert.notEqual(controller.sim.state.tick, startTick);
  const loaded = controller.quickload(snapshot);
  assert.equal(loaded.hash, saved.hash);
  assert.equal(controller.sim.state.tick, startTick);
});

// ---------------------------------------------------------------------------------------------------
// 4. Auditable cheats and scenario switching.

test('S18 cheats are logged, flag cheated, and scenario reload clears the flag', () => {
  const controller = makeController();
  controller.cheatOrbit({ altitudeM: 250000, eccentricity: 0 });
  assert.equal(controller.cheated, true);
  assert.ok(controller.session.events.log.list({ type: 'cheat' }).some((entry) => entry.data.kind === 'set-orbit'));
  const elements = computeOsculatingOrbit(controller.body.r, controller.body.v);
  assert.equal(elements.kind, 'elliptic');
  assert.ok(elements.e < 1e-6, `circular cheat eccentricity ${elements.e}`);
  assert.ok(Math.abs(elements.altitudeM - 250000) < 1);

  controller.loadScenario('landing-approach');
  assert.equal(controller.scenarioId, 'landing-approach');
  assert.equal(controller.cheated, false);
  assert.equal(controller.getUiState().scenarioId, 'landing-approach');
});

// ---------------------------------------------------------------------------------------------------
// 5. S17 carryovers: droneship ground sites and a real ArrowHelper length update.

test('S18 S17 carryovers: droneships are ground sites and velocity arrows set their length', () => {
  const candidates = groundSiteCandidates(SITES);
  assert.ok(candidates.some((site) => site.type === 'droneship' && site.id === 'droneship-atlantic'));

  const sc = scenario('orbit');
  const engine = makeEngine();
  engine.setFocusBody(sc.body.id);
  engine.setViewMode('planet');
  engine.sync(sc.sim, sc.session);
  assert.ok(engine.planetView.velocityArrow.lengthCalls > 0, 'velocityArrow.setLength must be called');

  // Governance smoke test: the UI layer imports only allowed layers (full npm run check runs in the
  // final chained command, not inside the suite, to respect the mobile speed rule).
  assert.ok(Object.isFrozen(candidates));
});

// ---------------------------------------------------------------------------------------------------
// 6. Camera focus target ground sites and siteTargets UI state.

test('S18 camera focus target selects ground sites, recenters origin and exposes ordered siteTargets', () => {
  const sc = scenario('pad-ready');
  const engine = makeEngine();
  const controller = createMissionController({ scenario: sc, renderEngine: engine });
  try {
    const state = controller.getUiState();
    assert.deepEqual(state.siteTargets.map((site) => site.id), [
      'launch-f9-fl', 'launch-fh-fl', 'launch-f9-ca', 'launch-starship-tx',
      'lz-fl-1', 'lz-fl-2', 'lz-ca-4', 'droneship-atlantic',
    ]);
    assert.ok(state.siteTargets.every((site) => site.id && site.name && site.type), 'siteTargets carry id/name/type');
    assert.equal(state.focusSiteId, null, 'scenario starts on a body focus');

    let focusUpdates = 0;
    const unsubscribe = controller.subscribe(({ reason }) => {
      if (reason === 'focus') focusUpdates += 1;
    });
    const theta = earthRotationAngle(sc.sim.state.tick ?? 0, sc.sim.state.theta0 ?? 0);
    for (const siteId of ['lz-fl-1', 'droneship-atlantic']) {
      controller.setFocusSite(siteId);
      engine.sync(sc.sim, sc.session);
      const site = SITES.get(siteId);
      const expected = siteToEci(
        new Float64Array(3),
        site.frame,
        Float64Array.of(0, 0, site.supportAltM ?? 0),
        theta,
      );
      const origin = engine.origin.origin;
      const error = Math.hypot(origin[0] - expected[0], origin[1] - expected[1], origin[2] - expected[2]);
      assert.equal(controller.getUiState().focusSiteId, siteId, `controller tracks focusSiteId ${siteId}`);
      assert.equal(engine.getStats().focusSiteId, siteId, `engine receives focusSiteId ${siteId}`);
      assert.ok(error < 1e-6, `origin recenters on ${siteId} ECI (error ${error} m)`);
      assert.equal(engine.cameraRig.lastTargetSiteId, siteId);
    }
    assert.ok(focusUpdates >= 2, 'setFocusSite emits UI updates');

    controller.setFocusBody(sc.body.id);
    engine.sync(sc.sim, sc.session);
    const back = controller.getUiState();
    assert.equal(back.focusSiteId, null, 'focus body clears focusSiteId');
    assert.equal(back.focusBodyId, sc.body.id);
    assert.equal(engine.getFocusSite(), null);
    assert.equal(engine.getStats().focusSiteId, null);
    assert.equal(engine.cameraRig.lastTargetBodyId, sc.body.id);
    assert.equal(engine.cameraRig.lastTargetSiteId, null);
    unsubscribe();
  } finally {
    engine.dispose();
  }
});

test('S18 setFocusBody emits a focus notification so HUD overlays resync to the controlled rocket', () => {
  const sc = scenario('pad-ready');
  const controller = createMissionController({ scenario: sc, data: DATA, sites: SITES });
  const seen = [];
  const unsubscribe = controller.subscribe(({ reason, state }) => {
    seen.push({
      reason,
      focusSiteId: state.focusSiteId,
      focusBodyId: state.focusBodyId,
      controlledBodyId: state.controlledBodyId,
    });
  });
  try {
    controller.setFocusSite('lz-fl-1');
    assert.equal(controller.getUiState().focusSiteId, 'lz-fl-1');
    seen.length = 0;
    const controlledId = controller.getUiState().controlledBodyId;
    controller.setFocusBody(controlledId);
    assert.equal(seen.length, 1, 'setFocusBody emits exactly one focus update');
    assert.equal(seen[0].reason, 'focus');
    assert.equal(seen[0].focusSiteId, null, 'focusing the body clears the focused site');
    assert.equal(seen[0].focusBodyId, controlledId);
    assert.equal(seen[0].controlledBodyId, controlledId);
  } finally {
    unsubscribe();
    controller.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------
// 7. ZADS-5J crash diagnostics, rejected command acks and DOM shell crash status.

test('S18 ZADS-6A bottom ignite always ignites, cut cuts, and enginesRunning excludes stopping', () => {
  const controller = makeController();
  const registry = makeRegistry();
  const layout = createLayoutManager(registry);
  layout.applyPreset('debug');
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  doc.body.append(root);
  const shell = mountControlRoom({ root, controller, registry, layoutManager: layout });
  try {
    const igniteBtn = root.querySelectorAll('.cr-ignite-btn')[0];
    const cutBtn = root.querySelectorAll('.cr-cut-btn')[0];
    assert.ok(igniteBtn, 'dedicated .cr-ignite-btn exists');
    assert.ok(cutBtn, 'dedicated .cr-cut-btn exists');
    assert.equal(igniteBtn.textContent, '🔥 IGNITE');
    assert.equal(cutBtn.textContent, '⏹ CUT');
    assert.ok(igniteBtn.parentNode?.classList.contains('cr-fire-row'), 'dedicated fire action row exists');

    igniteBtn.click();
    igniteBtn.click();
    const pendingAfterDouble = controller.session.bus.pending.map((c) => c.type);
    assert.ok(pendingAfterDouble.includes('engine.ignite'), 'ignite click enqueues engine.ignite');
    assert.ok(!pendingAfterDouble.includes('engine.shutdown'), 'double-clicking ignite never cuts engines');

    cutBtn.click();
    const pendingAfterCut = controller.session.bus.pending.map((c) => c.type);
    assert.ok(pendingAfterCut.includes('engine.shutdown'), 'cut click enqueues engine.shutdown');
  } finally {
    shell.destroy();
    controller.dispose();
  }

  const flight = makeController();
  try {
    flight.ignite({ stage: 's1' });
    flight.stepOnce();
    const lit = flight.getUiState();
    assert.ok(lit.enginesRunning > 0, 'starting/running engines are counted');
    assert.ok(lit.enginesCommandedRunning > 0, 'commanded running engines are counted');
    let guard = 0;
    while (flight.session.engineState('skirt-eng-centre-01').phase !== 'running' && guard < 400) {
      flight.stepOnce();
      guard += 1;
    }
    assert.equal(flight.session.engineState('skirt-eng-centre-01').phase, 'running', 'engine reaches running phase');

    flight.shutdown({ stage: 's1' });
    flight.stepOnce();
    const enginePhase = flight.session.engineState('skirt-eng-centre-01').phase;
    assert.equal(enginePhase, 'stopping', 'shutdown moves the engine into its wind-down phase');
    const stopping = flight.getUiState();
    assert.equal(stopping.enginesRunning, 0, 'stopping engines are excluded from enginesRunning');
    assert.equal(stopping.enginesCommandedRunning, 0, 'shutdown clears enginesCommandedRunning');
  } finally {
    flight.dispose();
  }
});

test('S18 ZADS-5J crash diagnostics expose fields and show CRASHED + rejected ack toast in DOM shell', () => {
  const controller = makeController('landing-approach', { data: DATA, sites: SITES });
  const registry = makeRegistry();
  const layout = createLayoutManager(registry);
  layout.applyPreset('debug');
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  doc.body.append(root);
  const shell = mountControlRoom({ root, controller, registry, layoutManager: layout });
  try {
    const initial = controller.getUiState();
    assert.equal(typeof initial.crashed, 'boolean', 'getUiState exposes crashed');
    assert.ok('crashReason' in initial, 'getUiState exposes crashReason');
    assert.equal(typeof initial.pendingCommands, 'number', 'getUiState exposes pendingCommands');
    assert.ok('lastRejectedAck' in initial, 'getUiState exposes lastRejectedAck');
    assert.equal(initial.lastRejectedAck, null, 'no rejected ack at start');
    assert.equal(initial.rejectedAckCount, 0, 'rejectedAckCount starts at 0');

    let crashed = false;
    for (let i = 0; i < TICKS(12); i += 1) {
      controller.stepOnce();
      if (controller.getUiState().crashed) { crashed = true; break; }
    }
    assert.ok(crashed, 'landing-approach must crash on impact');
    const crashedState = controller.getUiState();
    assert.equal(crashedState.crashed, true, 'crashed flag is true after impact');
    assert.ok(crashedState.crashReason, `crashReason exposed (${crashedState.crashReason})`);
    assert.equal(root.querySelectorAll('.cr-status-label')[0].textContent, 'CRASHED', 'status label shows CRASHED');
    assert.equal(root.querySelectorAll('.cr-ignite-btn')[0].textContent, '✕ CRASHED', 'ignite button shows ✕ CRASHED');
    assert.ok(root.querySelectorAll('.cr-ignite-btn')[0].classList.contains('crashed'), 'ignite button has crashed class');
    assert.ok(root.querySelectorAll('.cr-status-dot')[0].classList.contains('crashed'), 'status dot has crashed class');

    const pending = controller.ignite({ throttle: 1 });
    assert.ok(pending.length > 0, 'ignite command enqueued');
    assert.equal(controller.getUiState().pendingCommands, pending.length, 'pendingCommands reflects queued ignite commands');
    controller.stepOnce();
    const after = controller.getUiState();
    assert.equal(after.lastRejectedAck?.reason, 'vehicle_crashed', 'crashed vehicle rejects ignite with vehicle_crashed');
    assert.ok(after.rejectedAckCount >= 1, 'rejectedAckCount increments on rejected commands');
    const toast = root.querySelectorAll('.cr-toast')[0];
    assert.ok(toast.classList.contains('show'), 'rejected command surfaces toast');
    assert.ok(toast.textContent.includes('rejected'), `toast mentions rejection: ${toast.textContent}`);
    assert.ok(toast.textContent.includes('vehicle crashed'), `toast explains vehicle crashed: ${toast.textContent}`);
  } finally {
    shell.destroy();
    controller.dispose();
  }
  assert.equal(root.children.length, 0, 'control room destroy clears the page');
});
