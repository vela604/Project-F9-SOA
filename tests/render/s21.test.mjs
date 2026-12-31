// S21 Frontier: data-driven base scenery (launch pads, landing zones, droneships) wired into the
// render engine, plus the SpaceX-minimal broadcast shell and the S20 carryover regression.
//
// Everything runs headless: the render layer takes THREE by injection (shared zero-dependency stub),
// and the shell is mounted against a tiny fake DOM (same pattern as the S19/S20 mount regressions).
import { test, assert } from '../harness.mjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TICKS } from '../../src/config/constants.js';
import { createScenario } from '../../src/sim/scenarios.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';
import { loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { createEphemeris } from '../../src/world/ephemeris.js';
import { createRenderEngine } from '../../src/render/scene.js';
import { createSceneryManager, SCENERY_DEFAULT_OPTIONS } from '../../src/render/scenery.js';
import { createMissionController } from '../../src/ui/controller.js';
import { mountMinimalShell } from '../../src/ui/minimal-shell.js';
import { createFleetStore } from '../../src/ui/fleet/mission-store.js';
import { mountFleetPage } from '../../src/ui/fleet/fleet-shell.js';
import { THREE, Scene } from './three-stub.mjs';

const DATA = loadVehicleData();
const SITES = loadSitesFile();

const scenario = (id, extra = {}) => createScenario(id, { data: DATA, sites: SITES, ...extra });
const makeController = (id = 'pad-ready') => createMissionController({
  scenario: scenario(id),
  data: DATA,
  sites: SITES,
});
const makeEngine = (extra = {}) => createRenderEngine({
  THREE,
  canvas: {},
  quality: 'low',
  ephemeris: createEphemeris(),
  sites: SITES,
  ...extra,
});

// ---------------------------------------------------------------------------------------------------
// Minimal fake DOM for the mount regressions (attachment, class lists, descendant selectors).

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
      return this._text !== null ? this._text : this.children.map((c) => c.textContent).join('');
    }
    set textContent(value) {
      this._text = String(value);
      this.children.forEach((c) => { c.parentNode = null; });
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
      this.children.forEach((c) => { c.parentNode = null; });
      this.children = [];
      this.append(...nodes);
    }
    remove() {
      if (!this.parentNode) return;
      const i = this.parentNode.children.indexOf(this);
      if (i >= 0) this.parentNode.children.splice(i, 1);
      this.parentNode = null;
    }
    addEventListener(type, handler) {
      (this.handlers[type] ??= []).push(handler);
    }
    click() { this.dispatch('click'); }
    dispatch(type) {
      for (const handler of this.handlers[type] ?? []) handler({ target: this });
    }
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
      const selectors = selector.split(',').map((s) => s.trim()).filter(Boolean);
      return found.filter((n) => selectors.some((sel) => this.matchesSelector(n, sel)));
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

// ---------------------------------------------------------------------------------------------------
// 1. Data-driven scenery construction.

test('S21 scenery builds every site from data: pads with strongback/masts/tank farm/showoff, LZ targets, droneship deck', () => {
  const scene = new Scene();
  const manager = createSceneryManager({ THREE, scene, sites: SITES });

  assert.ok(SCENERY_DEFAULT_OPTIONS && Object.isFrozen(SCENERY_DEFAULT_OPTIONS), 'default options are frozen');
  assert.equal(SCENERY_DEFAULT_OPTIONS.showoffVehicles, false);
  assert.equal(SCENERY_DEFAULT_OPTIONS.cullAltitudeM, 150000);

  const ids = manager.listSiteIds();
  assert.ok(ids.length >= 5, `expected >= 5 built sites, got ${ids.length}`);
  assert.equal(ids.length, SITES.sites.length, 'every site in the registry gets a group');
  assert.ok(scene.children.includes(manager.rootGroup), 'root group attached to the scene');

  let pads = 0;
  let zones = 0;
  let ships = 0;
  for (const site of SITES.sites) {
    const group = manager.getSiteGroup(site.id);
    assert.ok(group, `site ${site.id} must have a group`);
    assert.equal(group.userData.siteId, site.id);
    assert.equal(group.userData.siteType, site.type);
    if (site.type === 'launchPad') {
      pads += 1;
      const parts = group.userData.parts;
      assert.ok(parts.strongback, `${site.id} strongback`);
      assert.equal(parts.masts.length, 4, `${site.id} has 4 lightning masts`);
      assert.ok(parts.tankFarm, `${site.id} tank farm`);
      assert.ok(parts.showoff, `${site.id} showoff group`);
      assert.equal(parts.showoff.visible, false, 'showoff vehicle hidden by default');
      assert.ok(parts.pedestal, `${site.id} launch pedestal`);
    } else if (site.type === 'landingZone') {
      zones += 1;
      const parts = group.userData.parts;
      assert.ok(parts.targetRing, `${site.id} painted target ring`);
      assert.equal(parts.cross.length, 2, `${site.id} target X bars`);
      assert.equal(parts.floodlights.length, 4, `${site.id} floodlights`);
    } else if (site.type === 'droneship') {
      ships += 1;
      const parts = group.userData.parts;
      assert.ok(parts.hull, `${site.id} barge hull`);
      assert.equal(parts.hazardStrips.length, 4, `${site.id} hazard deck strips`);
      assert.ok(parts.targetRing, `${site.id} deck target ring`);
      assert.equal(parts.containers.length, 4, `${site.id} corner containers`);
      assert.ok(parts.blastShield, `${site.id} blast-shield wall`);
      assert.equal(parts.hull.geometry.parameters.depth, group.userData.deckLengthM, 'barge long axis follows the deck length');
      assert.equal(parts.hull.geometry.parameters.width, group.userData.deckWidthM, 'barge width follows the deck width');
    }
  }
  assert.ok(pads >= 2 && zones >= 2 && ships >= 1, `expected pads/zones/ship, got ${pads}/${zones}/${ships}`);

  // Showoff is a live toggle, not a rebuild.
  manager.setOptions({ showoffVehicles: true });
  const showoff = manager.getSiteGroup('launch-f9-fl').userData.showoffGroup;
  assert.equal(showoff.visible, true, 'showoff group becomes visible without rebuilding');
  manager.setOptions({ showoffVehicles: false });
  assert.equal(showoff.visible, false);

  manager.dispose();
  assert.ok(!scene.children.includes(manager.rootGroup), 'dispose detaches the root group');
});

// ---------------------------------------------------------------------------------------------------
// 2. Floating-origin placement, heading alignment and altitude culling through the scene engine.

test('S21 scenery follows the floating origin, aligns to site heading and culls above the altitude cap', () => {
  const sc = scenario('pad-ready');
  const engine = makeEngine();
  let disposed = false;
  try {
    engine.setFocusBody(sc.body.id);
    const stats = engine.sync(sc.sim, sc.session);
    assert.ok(stats.scenerySites >= 5, `getStats exposes scenerySites (${stats.scenerySites})`);

    const pad = engine.scenery.getSiteGroup('launch-f9-fl');
    assert.ok(pad.visible, 'active launch pad must be visible on the pad');
    const padDistance = Math.hypot(pad.position.x, pad.position.y, pad.position.z);
    assert.ok(padDistance < 50, `active pad must sit near the floating origin, got ${padDistance} m`);
    assert.ok(pad.quaternion.from && pad.quaternion.to, 'site group orientation must be set from the local Up basis');

    const ship = engine.scenery.getSiteGroup('droneship-atlantic');
    assert.ok(ship.visible, 'droneship is visible near the ground');
    const shipDistance = Math.hypot(ship.position.x, ship.position.y, ship.position.z);
    assert.ok(Number.isFinite(shipDistance) && shipDistance > 100000, `distant droneship must be far, got ${shipDistance}`);
    assert.equal(ship.userData.headingRad, SITES.get('droneship-atlantic').heading, 'droneship uses the data heading');
    assert.ok(Math.abs(ship.userData.headingRad - Math.PI / 2) < 1e-12, 'droneship heading is 90 degrees');

    // Toggles update visibility immediately.
    engine.setSceneryOptions({ showoffVehicles: true });
    assert.equal(pad.userData.showoffGroup.visible, true, 'showoff toggle is immediate');
    engine.setSceneryOptions({ enabled: false });
    assert.equal(engine.scenery.rootGroup.visible, false, 'enabled=false hides all scenery');
    engine.setSceneryOptions({ enabled: true, showoffVehicles: false });
    assert.equal(engine.scenery.rootGroup.visible, true);

    // Orbit: altitude 250 km > cullAltitudeM (150 km).
    const orbit = scenario('orbit');
    engine.setFocusBody(orbit.body.id);
    engine.sync(orbit.sim, orbit.session);
    assert.equal(engine.scenery.rootGroup.visible, false, 'scenery is culled on orbit');

    engine.dispose();
    disposed = true;
    assert.ok(!engine.scene.children.includes(engine.scenery.rootGroup), 'engine.dispose detaches scenery');
  } finally {
    if (!disposed) engine.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------
// 3. SpaceX-minimal broadcast shell (headless DOM stub).

test('S21 mountMinimalShell attaches brand, controls and telemetry bar; Launch routes manual bus commands', () => {
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  doc.body.append(root);

  const controller = makeController('pad-ready');
  const engine = makeEngine();
  controller.attachRenderEngine(engine);

  const shell = mountMinimalShell({
    root,
    controller,
    renderEngine: engine,
    initialMissionTitle: 'FALCON 9 · TEST',
  });

  assert.ok(root.querySelectorAll('.minimal-brand')[0], 'brand strip attached');
  assert.ok(root.querySelectorAll('.minimal-controls')[0], 'controls pill attached');
  const bottom = root.querySelectorAll('.minimal-bottom')[0];
  assert.ok(bottom, 'broadcast telemetry bar attached');
  const barText = bottom.textContent;
  assert.ok(barText.includes('SPEED'), `telemetry bar shows SPEED: ${barText}`);
  assert.ok(barText.includes('ALTITUDE'), `telemetry bar shows ALTITUDE: ${barText}`);
  assert.match(barText, /T[+-] \d\d:\d\d:\d\d/, 'telemetry bar shows a T+/T- mission clock');
  const milestones = root.querySelectorAll('.minimal-milestone');
  assert.equal(milestones.length, 6, 'six SpaceX milestone pills');

  const buttons = root.querySelectorAll('.minimal-controls button');
  const byText = (needle) => buttons.find((button) => button.textContent.includes(needle));
  const launch = byText('Launch');
  assert.ok(launch, 'Launch button attached');
  launch.click();
  const pending = controller.session.bus.pending;
  assert.ok(pending.some((command) => command.type === 'engine.ignite' && command.source === 'manual'), 'Launch enqueues engine.ignite as manual');
  assert.ok(pending.some((command) => command.type === 'clamp.release' && command.source === 'manual'), 'Launch enqueues clamp.release as manual');

  const selects = root.querySelectorAll('.minimal-controls select');
  assert.equal(selects.length, 2, 'camera and quality selectors');
  const [cameraSelect, qualitySelect] = selects;
  qualitySelect.value = 'high';
  qualitySelect.dispatch('change');
  assert.equal(engine.quality.preset, 'high', 'quality switch reaches the render engine');
  cameraSelect.value = 'droneship';
  cameraSelect.dispatch('change');
  assert.equal(engine.getCameraMode(), 'droneship', 'camera switch reaches the render engine');

  assert.equal(byText('Scenery'), undefined, 'Scenery toggle is removed: scenery is always on');
  assert.notEqual(engine.getSceneryOptions().enabled, false, 'scenery stays enabled by default');
  const showoffBtn = byText('Showoff');
  showoffBtn.click();
  assert.equal(engine.getSceneryOptions().showoffVehicles, true, 'showoff toggle reaches the render engine');

  shell.setHudVisible(false);
  assert.equal(shell.isHudVisible(), false);
  const hud = root.querySelectorAll('.minimal-hud')[0];
  assert.ok(hud.classList.contains('minimal-hud-hidden'), 'HUD collapse class applied');
  shell.setHudVisible(true);
  assert.equal(shell.isHudVisible(), true);

  const snapshot = shell.refresh();
  assert.ok(typeof snapshot.phase === 'string' && snapshot.phase.length > 0, 'refresh returns a phase');
  assert.ok(typeof snapshot.clock === 'string' && snapshot.clock.includes(':'), 'refresh returns the clock');
  assert.ok(snapshot.milestoned >= 0);

  shell.destroy();
  assert.equal(root.children.length, 0, 'destroy clears the mounted page');
});

test('S21 ZADS-5I minimal shell mounts compass tape and controlled-body target HUD with focus switching', () => {
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  doc.body.append(root);
  const sc = scenario('pad-ready');
  const controller = createMissionController({ scenario: sc, data: DATA, sites: SITES });
  const engine = makeEngine();
  controller.attachRenderEngine(engine);
  const shell = mountMinimalShell({ root, controller, renderEngine: engine });
  try {
    const compass = root.querySelectorAll('.zads-compass-tape')[0];
    const target = root.querySelectorAll('.zads-target-indicator')[0];
    assert.ok(compass, 'minimal shell mounts the sliding compass tape');
    assert.ok(target, 'minimal shell mounts the controlled-body target indicator');
    assert.ok(!compass.classList.contains('hidden'), 'compass tape visible in local view');
    assert.ok(Number.isFinite(Number(compass.dataset.heading)), 'compass heading is finite');
    assert.ok(target.classList.contains('hidden'), 'target HUD hidden while focused on the controlled rocket');
    assert.equal(target.dataset.mode, 'hidden');

    controller.setFocusSite('lz-fl-1');
    engine.sync(sc.sim, sc.session);
    shell.refresh();
    assert.ok(!target.classList.contains('hidden'), 'target HUD shows when focused on lz-fl-1');
    const mode = target.dataset.mode;
    assert.ok(mode === 'onscreen' || mode === 'offscreen', `target HUD enters a visible mode (${mode})`);
    const reticle = target.querySelectorAll('.zads-target-reticle')[0];
    const edge = target.querySelectorAll('.zads-target-edge')[0];
    assert.ok(reticle && edge, 'target HUD carries both reticle and edge arrow');
    if (mode === 'onscreen') {
      assert.ok(!reticle.classList.contains('hidden') && edge.classList.contains('hidden'), 'reticle shown for on-screen target');
    } else {
      assert.ok(reticle.classList.contains('hidden') && !edge.classList.contains('hidden'), 'edge arrow shown for off-screen target');
    }

    const controlledId = controller.getUiState().controlledBodyId;
    controller.setFocusBody(controlledId);
    engine.sync(sc.sim, sc.session);
    shell.refresh();
    assert.ok(target.classList.contains('hidden'), 'target HUD hides when focused back on the controlled rocket');
    assert.equal(target.dataset.mode, 'hidden');
    assert.ok(!compass.classList.contains('hidden'), 'compass tape stays visible after returning focus');
  } finally {
    shell.destroy();
    controller.dispose();
    engine.dispose();
  }
  assert.equal(root.children.length, 0, 'minimal shell destroy clears the page');
});

// ---------------------------------------------------------------------------------------------------
// 4. S20 carryover regression: no duplicate slide panels; string <select> values survive Save Part.

test('S21 S20 carryover: row clicks replace (not append) the slide panel and select ids survive Save Part', () => {
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  doc.body.append(root);

  const store = createFleetStore({
    baseData: {
      vehicles: DATA.vehicles.vehicles,
      structures: DATA.structures,
      templates: DATA.vehicles.templates,
      engineEnvelopes: DATA.vehicles.engineEnvelopes,
    },
    sites: SITES,
  });

  const interstage = DATA.structures.find((part) => part.id === 'f9b5-interstage');
  store.savePart({ ...interstage, id: 'test-part', name: 'Test Part' });

  const shell = mountFleetPage({ root, store, sites: SITES });
  shell.setSlide('parts');

  const slideContainer = root.querySelectorAll('.fleet-slide-container')[0];
  assert.ok(slideContainer, 'slide container attached');
  const rows = slideContainer.querySelectorAll('.fleet-part-row');
  assert.ok(rows.length >= 1, 'custom part listed');
  rows[0].click();
  assert.equal(slideContainer.querySelectorAll('.fleet-parts').length, 1, 'clicking a part must not append a second panel');
  assert.equal(slideContainer.querySelectorAll('.fleet-part-row').length, rows.length, 'part list must not be duplicated');

  // The schema form renders a material <select>; save it with a different catalog id.
  const formSelects = slideContainer.querySelectorAll('.fleet-col-part-form select');
  const materialSelect = formSelects.find((select) => select.value === interstage.params.material.default);
  assert.ok(materialSelect, `material select present (values: ${formSelects.map((s) => s.value).join(', ')})`);
  materialSelect.value = 'al-li-2195';
  const saveBtn = slideContainer.querySelectorAll('.fleet-col-part-form button').find((button) => button.textContent.includes('Save Part'));
  assert.ok(saveBtn, 'Save Part button present');
  saveBtn.click();

  const saved = store.listParts().get('test-part');
  assert.equal(saved.params.material.default, 'al-li-2195', 'select string id survives Save Part');
  assert.equal(typeof saved.params.material.default, 'string', 'catalog id is not coerced to NaN');
  assert.ok(Number.isFinite(saved.params.radius.default), 'numeric defaults stay finite');
  assert.ok(!String(slideContainer.textContent).includes('NaN'), 'no NaN leaks into the rendered slide');

  // Stack slide: selecting a stack node replaces the panel too.
  shell.setSlide('stack');
  const stackNodes = slideContainer.querySelectorAll('.fleet-stack-node');
  assert.ok(stackNodes.length >= 1, 'stack tree rendered');
  stackNodes[0].click();
  assert.equal(slideContainer.querySelectorAll('.fleet-stack').length, 1, 'clicking a stack node must not append a second panel');

  shell.destroy();
  assert.equal(root.children.length, 0, 'fleet destroy clears the page');
});

// ---------------------------------------------------------------------------------------------------
// 5. Governance: injected THREE only, read-only scenery, and the minimal page wiring.

test('S21 governance: scenery injects THREE, never imports ui, and the minimal page links the three apps', () => {
  const here = fileURLToPath(new URL('../../', import.meta.url));
  const scenerySource = readFileSync(`${here}src/render/scenery.js`, 'utf8');
  const shellSource = readFileSync(`${here}src/ui/minimal-shell.js`, 'utf8');
  const pageSource = readFileSync(`${here}web/legacy/sim-minimal.html`, 'utf8');
  const cssSource = readFileSync(`${here}src/ui/minimal.css`, 'utf8');

  assert.ok(!/from\s+['"]three['"]/.test(scenerySource), 'scenery must not import three directly');
  assert.ok(!/from\s+['"]\.\.\/ui\//.test(scenerySource), 'scenery must not import the ui layer');
  assert.ok(!/from\s+['"]three['"]/.test(shellSource), 'minimal-shell must not import three directly');

  assert.ok(pageSource.includes('sim-minimal') || pageSource.includes('S21 Minimal'), 'minimal page title/identity');
  assert.ok(pageSource.includes('minimal.css'), 'minimal page loads the broadcast theme');
  assert.ok(pageSource.includes('minimal-shell.js'), 'minimal page mounts the minimal shell');
  assert.ok(pageSource.includes("get('launch')") && pageSource.includes("launch === '1'"), 'minimal page handles the ?launch=1 handoff');
  assert.ok(pageSource.includes('loadLaunchHandoff') && pageSource.includes('createControllerFromHandoff'), 'minimal page rebuilds from the fleet handoff');
  assert.ok(cssSource.includes('backdrop-filter') && cssSource.includes('tabular-nums'), 'broadcast theme uses glass + tabular numbers');

  // The fleet page and the full control room both link to the minimal page.
  const fleetSource = readFileSync(`${here}src/ui/fleet/fleet-shell.js`, 'utf8');
  const domShellSource = readFileSync(`${here}src/ui/dom-shell.js`, 'utf8');
  assert.ok(fleetSource.includes('sim-minimal.html'), 'fleet page links to the minimal page');
  assert.ok(domShellSource.includes('sim-minimal.html'), 'control room links to the minimal page');
  assert.ok(shellSource.includes('simulation.html') && shellSource.includes('fleet.html'), 'minimal shell links back to both apps');

  // Scenery is read-only on sim.state: it only touches groups, never bodies.
  assert.ok(!/state\.bodies/.test(scenerySource), 'scenery must not touch sim.state.bodies');
  assert.ok(!/\.r\s*=/.test(scenerySource), 'scenery must not write body positions');
});

// ---------------------------------------------------------------------------------------------------
// 6. ZADS-5J minimal broadcast crash phase.

test('S21 ZADS-5J minimal shell shows CRASHED in .minimal-phase when vehicle crashes', () => {
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  doc.body.append(root);
  const controller = makeController('landing-approach');
  const shell = mountMinimalShell({ root, controller });
  try {
    let crashed = false;
    for (let i = 0; i < TICKS(12); i += 1) {
      controller.stepOnce();
      if (controller.getUiState().crashed) { crashed = true; break; }
    }
    assert.ok(crashed, 'landing-approach must crash on impact');
    const snapshot = shell.refresh();
    assert.equal(root.querySelectorAll('.minimal-phase')[0].textContent, 'CRASHED', 'phase pill shows CRASHED');
    assert.equal(snapshot.phase, 'CRASHED', 'refresh snapshot reports CRASHED phase');
  } finally {
    shell.destroy();
    controller.dispose();
  }
  assert.equal(root.children.length, 0, 'minimal shell destroy clears the page');
});
