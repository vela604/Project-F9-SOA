// S20 Frontier: Fleet Pages — parts editor, stack builder, payloads, missions, "Fly This".
// Pure headless Node tests plus a DOM-stub mount regression (G22 guard).
import { test, assert } from '../harness.mjs';
import { DT } from '../../src/config/constants.js';
import { loadVehicleFile } from '../../src/sim/runner-node.js';
import { loadStructureDefinitionsNode } from '../../src/sim/runner-node.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';
import { createRenderEngine } from '../../src/render/scene.js';
import { createPanelRegistry } from '../../src/ui/panel-registry.js';
import { createLayoutManager } from '../../src/ui/layouts.js';
import { registerDefaultPanels } from '../../src/ui/panels/index.js';
import { createMissionController } from '../../src/ui/controller.js';
import { mountControlRoom } from '../../src/ui/dom-shell.js';
import {
  buildSchemaFields,
  validatePartParams,
  previewPartMass,
  FleetError,
} from '../../src/ui/fleet/part-editor.js';
import {
  cloneVehicleData,
  listStackTree,
  mutateStack,
  injectPayloadIntoVehicle,
  evaluateVehicleStack,
} from '../../src/ui/fleet/stack-editor.js';
import {
  createFleetStore,
  loadLaunchHandoff,
  createControllerFromHandoff,
  FLEET_VERSION,
  LAUNCH_HANDOFF_KEY,
} from '../../src/ui/fleet/mission-store.js';
import { mountFleetPage } from '../../src/ui/fleet/fleet-shell.js';
import { THREE } from '../render/three-stub.mjs';

const DATA = loadVehicleFile();
const STRUCTS = loadStructureDefinitionsNode();
const SITES = loadSitesFile();

const baseData = {
  vehicles: DATA.vehicles,
  structures: STRUCTS,
  templates: DATA.templates,
  engineEnvelopes: DATA.engineEnvelopes,
};

function makeStore() {
  return createFleetStore({ baseData, sites: SITES });
}

function makeEngine() {
  return createRenderEngine({
    THREE,
    canvas: {},
    quality: 'low',
    ephemeris: null,
    sites: null,
  });
}

// ---------------------------------------------------------------------------------------------------
// Minimal headless DOM stub for mountFleetPage regression (G22 guard).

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
    click() {
      for (const h of this.handlers.click ?? []) h({ target: this });
    }
    setAttribute(name, value) { this[name] = value; }
    getBoundingClientRect() { return { width: 800, height: 600, left: 0, top: 0 }; }
    getContext() {
      return {
        clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fillText() {},
        fillStyle: '', strokeStyle: '', lineWidth: 1, font: '',
      };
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
  doc.defaultView = { devicePixelRatio: 1, Blob: globalThis.Blob, URL: globalThis.URL, prompt: () => null };
  return doc;
}

// ---------------------------------------------------------------------------------------------------
// 1. Schema-Driven Parts Editor

test('S20 buildSchemaFields generates typed descriptors for every param', () => {
  const interstage = STRUCTS.find((s) => s.id === 'f9b5-interstage');
  const fields = buildSchemaFields(interstage.params);
  assert.ok(fields.length >= 5, `expected >= 5 fields, got ${fields.length}`);
  const byKey = new Map(fields.map((f) => [f.key, f]));
  assert.ok(byKey.has('material'), 'material field present');
  assert.ok(byKey.has('radius'), 'radius field present');
  assert.ok(byKey.has('length'), 'length field present');
  const mat = byKey.get('material');
  assert.equal(mat.type, 'ref');
  assert.equal(mat.catalog, 'material');
  assert.ok(Array.isArray(mat.options) && mat.options.length > 0, 'material dropdown options from listMaterials()');
  const radius = byKey.get('radius');
  assert.equal(radius.type, 'number');
  assert.equal(radius.unit, 'm');
  assert.ok(Number.isFinite(radius.min) && Number.isFinite(radius.max));
  const len = byKey.get('length');
  assert.ok(Number.isFinite(len.min) && Number.isFinite(len.max));
});

test('S20 validatePartParams accepts valid values, rejects out-of-range', () => {
  const interstage = STRUCTS.find((s) => s.id === 'f9b5-interstage');

  // Valid defaults
  const ok = validatePartParams(interstage, {});
  assert.ok(ok.ok, 'default values should validate');
  assert.ok(Number.isFinite(ok.values.radius));

  // Valid custom SI values
  const ok2 = validatePartParams(interstage, { radius: 3, length: 10 });
  assert.ok(ok2.ok);
  assert.equal(ok2.values.radius, 3);
  assert.equal(ok2.values.length, 10);

  // Out of range
  const bad = validatePartParams(interstage, { radius: 999 });
  assert.ok(!bad.ok);
  assert.ok(bad.errors.some((e) => e.path.includes('radius')));

  // Non-numeric string
  const bad2 = validatePartParams(interstage, { radius: 'not-a-number' });
  assert.ok(!bad2.ok);

  // Unknown param
  const bad3 = validatePartParams(interstage, { bogus: 1 });
  assert.ok(!bad3.ok);
  assert.ok(bad3.errors.some((e) => e.code === 'unknown_param'));
});

test('S20 previewPartMass recomputes mass when dimensions change, zero hardcoded part IDs', () => {
  const interstage = STRUCTS.find((s) => s.id === 'f9b5-interstage');
  const small = previewPartMass(interstage, { length: 5, radius: 2 });
  assert.ok(small.ok);
  const large = previewPartMass(interstage, { length: 15, radius: 4 });
  assert.ok(large.ok);
  assert.ok(large.massKg > small.massKg, `larger dimensions should increase mass: ${small.massKg} vs ${large.massKg}`);
  assert.ok(Number.isFinite(small.centerOfMass[2]));
  assert.ok(Number.isFinite(pvLength(small)));
  // Invalid input should not throw
  const bad = previewPartMass(interstage, { radius: -1 });
  assert.ok(!bad.ok || bad.massKg >= 0);
});

function pvLength(p) {
  return p.dimensions.lengthM ?? 0;
}

// ---------------------------------------------------------------------------------------------------
// 2. Custom Stack Builder & Live Report

test('S20 listStackTree lists main stack + nested radial attachments', () => {
  const store = makeStore();
  const f9b5 = DATA.vehicles.find((v) => v.id === 'f9b5');
  store.saveVehicle(f9b5);
  const tree = listStackTree(store.getVehicle('f9b5'), DATA.templates);
  assert.ok(tree.length > 0);
  const ids = tree.map((n) => n.id);
  assert.ok(ids.includes('skirt'), 'skirt in tree');
  assert.ok(ids.includes('rp1'), 'rp1 tank in tree');
  assert.ok(ids.includes('adapter'), 'adapter in tree');
  // Nested radial attachments
  const adapter = tree.find((n) => n.id === 'adapter');
  assert.ok(adapter, 'adapter node present');
  const attachmentIds = adapter.attachments.map((a) => a.id);
  assert.ok(attachmentIds.includes('fairing-a'), 'fairing-a attachment present');
  assert.ok(attachmentIds.includes('fairing-b'), 'fairing-b attachment present');
  // Legs on rp1
  const rp1 = tree.find((n) => n.id === 'rp1');
  assert.ok(rp1.attachments.some((a) => a.id === 'legs'), 'legs attachment on rp1');
  // Grid fins on interstage
  const interstage = tree.find((n) => n.id === 'interstage');
  assert.ok(interstage.attachments.some((a) => a.id.startsWith('gridfin')), 'grid fin attachments present');
});

test('S20 FH radial side boosters appear in tree', () => {
  const store = makeStore();
  const fh = DATA.vehicles.find((v) => v.id === 'fh');
  store.saveVehicle(fh);
  const tree = listStackTree(store.getVehicle('fh'), DATA.templates);
  const core = tree.find((n) => n.id === 'core-skirt' || n.id.startsWith('core'));
  assert.ok(core, 'core booster present');
  const attachmentIds = core.attachments.map((a) => a.id);
  assert.ok(attachmentIds.some((id) => id.startsWith('sl-') || id.startsWith('sr-')), 'side booster attachments on FH core');
});

test('S20 injectPayloadIntoVehicle + evaluateVehicleStack reflects payload delta', () => {
  const store = makeStore();
  const f9b5 = DATA.vehicles.find((v) => v.id === 'f9b5');
  store.saveVehicle(f9b5);

  const baseDataForEval = {
    vehicles: { vehicles: [f9b5], templates: DATA.templates, engineEnvelopes: DATA.engineEnvelopes },
    structureDefinitions: STRUCTS,
    structures: STRUCTS,
  };
  const baseEval = evaluateVehicleStack(baseDataForEval, 'f9b5');
  assert.ok(baseEval.ok, 'base vehicle evaluates');
  const baseMass = baseEval.summary.massKg;

  const withPayload = injectPayloadIntoVehicle(f9b5, {
    massKg: 20000, radiusM: 2, lengthM: 5, name: 'Test Payload',
  });
  const payloadItem = withPayload.stack.find((i) => i.id && i.id.endsWith('payload'));
  assert.ok(payloadItem, 'payload item injected');
  assert.ok(payloadItem.part.body.massKg === 20000);

  const withEval = evaluateVehicleStack(
    { vehicles: { vehicles: [withPayload], templates: DATA.templates, engineEnvelopes: DATA.engineEnvelopes }, structureDefinitions: STRUCTS, structures: STRUCTS },
    'f9b5'
  );
  assert.ok(withEval.ok, 'vehicle with payload evaluates');
  assert.ok(withEval.summary.massKg > baseMass, `mass increased: ${baseMass} -> ${withEval.summary.massKg}`);
  assert.ok(Math.abs(withEval.summary.massKg - (baseMass + 20000)) < 1, 'mass delta equals payload mass');
  assert.ok(Number.isFinite(withEval.summary.totalDvVacMps));
  assert.ok(Number.isFinite(withEval.summary.twrSl) || withEval.summary.twrSl === null);

  // Add + reorder + remove a custom body item
  const withBody = mutateStack(withPayload, {
    type: 'add-item',
    item: { id: 'custom-body', name: 'Custom Body', part: { body: { kind: 'payload', shape: 'cylinder', massKg: 1000, radiusM: 1, lengthM: 2 } }, stage: 's2' },
    index: 0,
  });
  assert.ok(withBody.stack.some((i) => i.id === 'custom-body'), 'custom body added');

  const reordered = mutateStack(withBody, { type: 'move-item', itemId: 'custom-body', direction: 'down' });
  assert.ok(reordered.stack[0].id !== 'custom-body' || reordered.stack[1].id === 'custom-body', 'item reordered');

  const removed = mutateStack(reordered, { type: 'remove-item', itemId: 'custom-body' });
  assert.ok(!removed.stack.some((i) => i.id === 'custom-body'), 'item removed');

  const finalEval = evaluateVehicleStack(
    { vehicles: { vehicles: [removed], templates: DATA.templates, engineEnvelopes: DATA.engineEnvelopes }, structureDefinitions: STRUCTS, structures: STRUCTS },
    'f9b5'
  );
  assert.ok(finalEval.ok, 'final stack still evaluates');
});

// ---------------------------------------------------------------------------------------------------
// 3. Fleet Store CRUD & JSON Export/Import

test('S20 fleet store CRUD + export/import round-trip preserves all collections', () => {
  const store = makeStore();

  // Custom part
  const interstage = STRUCTS.find((s) => s.id === 'f9b5-interstage');
  const customPart = { ...interstage, id: 'custom-interstage', name: 'Custom Interstage' };
  store.savePart(customPart);
  assert.ok(store.listParts().has('custom-interstage'));
  assert.equal(store.getPart('custom-interstage').name, 'Custom Interstage');

  // Custom vehicle
  const f9b5 = DATA.vehicles.find((v) => v.id === 'f9b5');
  const customVehicle = { ...f9b5, id: 'f9-custom', name: 'Custom F9' };
  store.saveVehicle(customVehicle);
  assert.ok(store.listVehicles().has('f9-custom'));

  // Custom payload
  store.savePayload({ id: 'custom-payload', name: 'Custom Payload', massKg: 12345, radiusM: 2, lengthM: 4, description: 'Test' });
  assert.ok(store.listPayloads().has('custom-payload'));

  // Custom mission
  store.saveMission({
    id: 'custom-mission',
    name: 'Custom Mission',
    vehicleId: 'f9-custom',
    payloadId: 'custom-payload',
    siteId: 'launch-f9-fl',
    recoverySiteId: 'droneship-atlantic',
    scenarioId: 'pad-ready',
    targetOrbit: { altitudeKm: 300, inclinationDeg: 28.5, eccentricity: 0 },
  });
  assert.ok(store.listMissions().has('custom-mission'));

  // Export + import into fresh store
  const json = store.exportFleetJson();
  const parsed = JSON.parse(json);
  assert.equal(parsed.version, FLEET_VERSION);
  assert.ok(Array.isArray(parsed.customParts));
  assert.ok(Array.isArray(parsed.customVehicles));
  assert.ok(Array.isArray(parsed.payloads));
  assert.ok(Array.isArray(parsed.missions));

  const store2 = createFleetStore({ baseData: { structures: [], vehicles: [] }, sites: SITES });
  store2.importFleetJson(json);
  assert.equal(store2.listParts().size, 1);
  assert.equal(store2.listVehicles().size, 1);
  assert.equal(store2.listPayloads().size, 4); // 3 default + 1 custom
  assert.equal(store2.listMissions().size, 4); // 3 default + 1 custom
  assert.equal(store2.getPart('custom-interstage').name, 'Custom Interstage');
  assert.equal(store2.getMission('custom-mission').name, 'Custom Mission');

  // Invalid version
  assert.throws(
    () => store2.importFleetJson(JSON.stringify({ version: 999, customParts: [], customVehicles: [], payloads: [], missions: [] })),
    (e) => e instanceof FleetError && e.code === 'bad_version'
  );

  // Invalid JSON
  assert.throws(() => store2.importFleetJson('{not json'), (e) => e instanceof FleetError && e.code === 'bad_json');

  // Delete
  store.deleteVehicle('f9-custom');
  assert.ok(!store.listVehicles().has('f9-custom'));
});

// ---------------------------------------------------------------------------------------------------
// 4. End-to-End "Fly This" Launch Handoff

test('S20 saveLaunchHandoff -> loadLaunchHandoff -> createControllerFromHandoff -> stepOnce', async () => {
  const storage = { _data: {}, getItem(k) { return this._data[k] ?? null; }, setItem(k, v) { this._data[k] = v; } };
  const store = makeStore();
  // Ensure storage is wired into the store for saveLaunchHandoff
  // (createFleetStore accepts storage; we recreate with it)
  const storeWithStorage = createFleetStore({ baseData, sites: SITES, storage });

  const f9b5 = DATA.vehicles.find((v) => v.id === 'f9b5');
  storeWithStorage.saveVehicle({ ...f9b5, id: 'f9-custom', name: 'Custom F9' });

  // Custom part: thicker interstage
  const interstage = STRUCTS.find((s) => s.id === 'f9b5-interstage');
  storeWithStorage.savePart({ ...interstage, id: 'custom-interstage', name: 'Thick Interstage' });

  // Custom payload: 12,345 kg
  storeWithStorage.savePayload({ id: 'custom-payload', name: 'Heavy Payload', massKg: 12345, radiusM: 2, lengthM: 4, description: 'Heavy' });

  // Custom mission
  storeWithStorage.saveMission({
    id: 'custom-mission',
    name: 'Custom Mission',
    vehicleId: 'f9-custom',
    payloadId: 'custom-payload',
    siteId: 'launch-f9-fl',
    recoverySiteId: 'droneship-atlantic',
    scenarioId: 'pad-ready',
    targetOrbit: { altitudeKm: 250, inclinationDeg: 28.5, eccentricity: 0 },
  });

  // saveLaunchHandoff into in-memory storage
  const result = storeWithStorage.saveLaunchHandoff('custom-mission');
  assert.equal(result.key, LAUNCH_HANDOFF_KEY);
  assert.equal(result.url, 'simulation.html?launch=1');
  assert.ok(result.handoff);
  assert.equal(result.handoff.version, FLEET_VERSION);
  assert.equal(result.handoff.missionId, 'custom-mission');
  assert.equal(result.handoff.vehicleId, 'f9-custom');
  assert.equal(result.handoff.siteId, 'launch-f9-fl');
  assert.ok(result.handoff.data);

  // loadLaunchHandoff
  const loaded = loadLaunchHandoff(storage);
  assert.equal(loaded.missionId, 'custom-mission');
  assert.equal(loaded.vehicleId, 'f9-custom');

  // createControllerFromHandoff
  const engine = makeEngine();
  const controller = createControllerFromHandoff(loaded, { sites: SITES, renderEngine: engine });
  assert.equal(controller.scenarioId, 'pad-ready');
  assert.equal(controller.vehicleId, 'f9-custom');

  // Step once and verify custom mass + no NaN
  controller.stepOnce();
  assert.equal(controller.sim.state.tick, 1);
  const ui = controller.getUiState();
  assert.ok(ui.totalMassKg > 0, 'total mass should reflect custom payload & part mass');
  assert.ok(Number.isFinite(ui.totalMassKg));
  let hasNaN = false;
  for (const v of Object.values(ui)) {
    if (typeof v === 'number' && !Number.isFinite(v)) hasNaN = true;
  }
  assert.ok(!hasNaN, 'no NaN in UI state');
});

// ---------------------------------------------------------------------------------------------------
// 5. Headless DOM-stub mount test (G22 guard)

test('S20 mountFleetPage attaches all 4 slides, nav buttons, and Fly This handler', () => {
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  doc.body.append(root);

  const store = makeStore();
  let launched = null;
  const shell = mountFleetPage({ root, store, sites: SITES, onLaunch: (result) => { launched = result; } });

  // Top nav attached with 4 slide tabs + Export/Import buttons
  const nav = root.querySelectorAll('nav')[0];
  assert.ok(nav, 'fleet nav attached');
  const allButtons = nav.querySelectorAll('button');
  assert.ok(allButtons.length >= 4, `expected >= 4 nav buttons, got ${allButtons.length}`);
  const actionTexts = [...allButtons].map((b) => b.textContent);
  assert.ok(actionTexts.includes('Export JSON'), 'Export JSON button present');
  assert.ok(actionTexts.includes('Import JSON'), 'Import JSON button present');

  // Every slide renders its own panel
  const slidePanels = {
    parts: '.fleet-parts',
    stack: '.fleet-stack',
    payloads: '.fleet-payloads',
    missions: '.fleet-missions',
  };
  for (const [slide, selector] of Object.entries(slidePanels)) {
    shell.setSlide(slide);
    const panel = root.querySelectorAll(selector)[0];
    assert.ok(panel, `slide ${slide} renders ${selector}`);
    assert.ok(panel.querySelectorAll('.fleet-panel-body').length >= 1, `slide ${slide} renders a panel body`);
  }

  // Parts slide: schema-generated form fields + live mass preview
  shell.setSlide('parts');
  const interstage = STRUCTS.find((s) => s.id === 'f9b5-interstage');
  store.savePart({ ...interstage, id: 'test-part', name: 'Test Part' });
  shell.setSlide('parts'); // re-render to show the new part
  const partRows = root.querySelectorAll('.fleet-part-row');
  assert.ok(partRows.length >= 1, 'custom part listed');
  partRows[0].click();
  const formInputs = root.querySelectorAll('.fleet-col-part-form input, .fleet-col-part-form select');
  assert.ok(formInputs.length >= 5, `expected >= 5 schema-driven inputs, got ${formInputs.length}`);
  assert.ok(root.querySelectorAll('.fleet-preview').length >= 1, 'mass preview present');

  // Stack slide: stack tree items + live mass/TWR/dv summary
  shell.setSlide('stack');
  const stackNodes = root.querySelectorAll('.fleet-stack-node');
  assert.ok(stackNodes.length >= 1, `expected stack tree nodes, got ${stackNodes.length}`);
  const summaryText = root.querySelectorAll('.fleet-summary')[0].textContent;
  assert.ok(summaryText.includes('mass:'), `summary shows mass: ${summaryText}`);
  assert.ok(summaryText.includes('TWR (SL):'), `summary shows TWR: ${summaryText}`);
  assert.ok(summaryText.includes('Δv (vac):'), `summary shows delta-v: ${summaryText}`);

  // Payloads slide: payload cards
  shell.setSlide('payloads');
  const payloadCards = root.querySelectorAll('.fleet-payload-row');
  assert.ok(payloadCards.length >= 3, `expected >= 3 payload cards, got ${payloadCards.length}`);

  // Missions slide: mission cards + clickable Fly This button
  shell.setSlide('missions');
  const missionCards = root.querySelectorAll('.fleet-mission-row');
  assert.ok(missionCards.length >= 3, `expected >= 3 mission cards, got ${missionCards.length}`);

  // Select the first mission, then launch it from the mission form
  missionCards[0].click();
  const flyThisBtn = root.querySelectorAll('.fleet-col-mission-form button')
    .find((b) => b.textContent.includes('Fly This'));
  assert.ok(flyThisBtn, 'Fly This button present in mission form');
  flyThisBtn.click();
  assert.ok(launched, 'onLaunch was called');
  assert.equal(launched.key, LAUNCH_HANDOFF_KEY);
  assert.equal(launched.url, 'simulation.html?launch=1');
  assert.ok(launched.handoff, 'handoff returned');

  // Vehicles slide: default families tree + base/member cards
  shell.setSlide('families');
  assert.ok(root.querySelectorAll('.fleet-families')[0], 'families slide renders its panel');
  assert.ok(root.querySelectorAll('.fleet-family-row').length >= 2, 'default Falcon 9 / Falcon Heavy families listed');
  assert.ok(root.querySelectorAll('.fleet-member-card').length >= 1, 'base + member cards render');

  shell.destroy();
  assert.equal(root.children.length, 0, 'destroy clears the mounted page');
});

test('components library registry exposes 8 read-only Technology Bay categories with fixed catalogs and parameterized schemas', async () => {
  const { COMPONENT_CATEGORIES, getComponentsByCategory } = await import('../../src/ui/components/registry.js');

  assert.deepEqual(
    COMPONENT_CATEGORIES.map((category) => category.id),
    ['engineLayout', 'recoveryMechanism', 'aeroSurface', 'rcsArrangement', 'thruster', 'fuel', 'metal', 'payloadSpace'],
    'eight Technology Bay categories in reference order',
  );
  assert.equal(COMPONENT_CATEGORIES[0].label, 'Engine Layouts', 'engine layouts are the default first tab');

  // Parameterized hardware is read-only: no `editable` flag and no fixed `.value` on schema rows.
  for (const categoryId of ['engineLayout', 'recoveryMechanism', 'aeroSurface', 'rcsArrangement', 'payloadSpace']) {
    const types = getComponentsByCategory(categoryId);
    assert.ok(types.length >= 1, `${categoryId} should expose at least one type`);
    for (const type of types) {
      assert.equal(type.category, categoryId, `${type.id} stays in ${categoryId}`);
      assert.ok(!Object.hasOwn(type, 'editable'), `${type.id} is read-only in Technology Bay`);
      for (const param of type.parameterSchema) {
        assert.ok(!Object.hasOwn(param, 'value'), `${type.id}.${param.key} declares no fixed value`);
      }
    }
  }

  // Fixed physical catalogs carry a 4th Value column and computed derived performance.
  for (const categoryId of ['thruster', 'fuel', 'metal']) {
    const types = getComponentsByCategory(categoryId);
    assert.ok(types.length >= 1, `${categoryId} should expose at least one type`);
    for (const type of types) {
      assert.ok(
        type.parameterSchema.some((param) => param.value !== undefined),
        `${type.id} carries fixed catalog values`,
      );
    }
  }

  const layouts = getComponentsByCategory('engineLayout');
  assert.ok(layouts.some((t) => t.id === 'octaweb-8-plus-1'), 'Octaweb 8+1 layout present');
  assert.ok(layouts.some((t) => t.id === 'single-vacuum-center'), 'Single Vacuum Center layout present');
  assert.ok(layouts.some((t) => t.id === 'tri-core-heavy'), 'Tri-Core Heavy layout present');

  const payloads = getComponentsByCategory('payloadSpace');
  assert.ok(payloads.some((t) => t.id === 'clamshell-fairing-5m2'), 'Clamshell payload fairing present');
  assert.ok(payloads.some((t) => t.id === 'composite-interstage-sleeve'), 'Composite interstage sleeve present');
  assert.ok(getComponentsByCategory('rcsArrangement').some((t) => t.id === 'cold-gas-n2-interstage'), 'Cold-gas RCS pods present');
  assert.ok(getComponentsByCategory('recoveryMechanism').some((t) => t.id === 'swing-out-legs-b5'), 'Block 5 landing legs present');
  assert.ok(getComponentsByCategory('aeroSurface').some((t) => t.id === 'grid-fin-titanium-b5'), 'Block 5 grid fins present');

  const thrusters = getComponentsByCategory('thruster');
  const merlin = thrusters.find((t) => t.id === 'merlin-1d');
  assert.ok(merlin, 'Merlin 1D engine is in the thruster catalog');
  assert.ok(thrusters.some((t) => t.id.startsWith('raptor-3')), 'Raptor 3 engines are in the thruster catalog');
  const thrustRow = merlin.derived.find((row) => row.label === 'Thrust (vacuum)');
  const ispRow = merlin.derived.find((row) => row.label === 'Isp (vacuum)');
  assert.ok(thrustRow && parseFloat(thrustRow.value) > 0, `Merlin vacuum thrust computed: ${thrustRow?.value}`);
  assert.ok(ispRow && parseInt(ispRow.value, 10) > 250, `Merlin vacuum Isp computed: ${ispRow?.value}`);
  assert.equal(merlin.capabilities.gimbal, true, 'Merlin gimbal capability resolved from the catalog');
  assert.equal(merlin.capabilities.throttleable, true, 'Merlin throttle capability resolved from the catalog');

  assert.ok(getComponentsByCategory('metal').some((t) => t.id === 'al-li-2195'), 'Al-Li 2195 material present');
  assert.ok(getComponentsByCategory('fuel').some((t) => t.id === 'rp1-lox'), 'RP-1/LOX propellant present');
});

test('fleet hardware groups update live hardware-specs, persist to storage, and reset cleanly', async () => {
  const hw = await import('../../src/config/hardware-specs.js');
  const { getFleetHardwareGroups, commitComponentFieldUpdates } = await import('../../src/ui/components/registry.js');

  const backing = new Map();
  const storage = {
    getItem(key) { return backing.has(key) ? backing.get(key) : null; },
    setItem(key, value) { backing.set(key, String(value)); },
  };

  const groups = getFleetHardwareGroups();
  assert.deepEqual(groups.map((group) => group.id), ['gridFins', 'landingLegs', 'interstageFairing'], 'three live Fleet hardware groups');
  for (const group of groups) {
    assert.ok(group.displayName, `${group.id} has a display name`);
    assert.ok(group.fields.length >= 3, `${group.id} exposes editable fields`);
    for (const field of group.fields) {
      assert.ok(field.group && field.key, `${group.id}.${field.key} is addressable`);
      assert.ok(Number.isFinite(field.value), `${group.id}.${field.key} reads a live value`);
      assert.ok(Number.isFinite(field.min) && Number.isFinite(field.max), `${group.id}.${field.key} has a range`);
    }
  }

  const defaultSpan = hw.HARDWARE_DEFAULTS.GRID_FIN_SPEC.spanM;
  assert.equal(hw.GRID_FIN_SPEC.spanM, defaultSpan, 'starts at the canonical grid-fin span');

  commitComponentFieldUpdates([
    { group: 'GRID_FIN_SPEC', key: 'spanM', value: 2.25 },
    { group: 'ACTUATOR_SPECS', subKey: 'legDeploy', key: 'maxRate', value: 0.5 },
  ], storage);

  assert.equal(hw.GRID_FIN_SPEC.spanM, 2.25, 'live SSOT object updated in place');
  assert.equal(hw.getHardwareSnapshot().ACTUATOR_SPECS.legDeploy.maxRate, 0.5, 'nested actuator override resolved into the live snapshot');
  assert.equal(hw.ACTUATOR_SPECS.legDeploy.maxRate, hw.HARDWARE_DEFAULTS.ACTUATOR_SPECS.legDeploy.maxRate, 'immutable ACTUATOR_SPECS stays canonical');
  const persisted = JSON.parse(storage.getItem(hw.HARDWARE_OVERRIDES_KEY));
  assert.equal(persisted.GRID_FIN_SPEC.spanM, 2.25, 'span persisted to storage');
  assert.equal(persisted.ACTUATOR_SPECS.legDeploy.maxRate, 0.5, 'actuator rate persisted to storage');

  const liveGroups = getFleetHardwareGroups();
  const liveSpan = liveGroups.find((group) => group.id === 'gridFins').fields.find((field) => field.key === 'spanM');
  const liveLegRate = liveGroups.find((group) => group.id === 'landingLegs').fields.find((field) => field.key === 'maxRate');
  assert.equal(liveSpan.value, 2.25, 'Fleet hardware fields read the updated live value');
  assert.equal(liveLegRate.value, 0.5, 'Fleet hardware fields read the updated nested actuator value');

  hw.resetHardwareOverrides();
  assert.equal(hw.GRID_FIN_SPEC.spanM, defaultSpan, 'reset without storage restores canonical span');

  storage.setItem(hw.HARDWARE_OVERRIDES_KEY, JSON.stringify({ GRID_FIN_SPEC: { spanM: 2.5 } }));
  hw.loadHardwareOverrides(storage);
  assert.equal(hw.GRID_FIN_SPEC.spanM, 2.5, 'boot-time load applies persisted overrides');

  hw.resetHardwareOverrides(storage);
  assert.equal(hw.GRID_FIN_SPEC.spanM, defaultSpan, 'reset with storage restores canonical span');
  assert.equal(storage.getItem(hw.HARDWARE_OVERRIDES_KEY), '{}', 'reset clears the persisted payload');
});

test('createFamilyStore seeds locked Falcon 9 / Falcon Heavy families and persists custom members cleanly', async () => {
  const {
    createFamilyStore,
    FLEET_FAMILIES_KEY,
    MEMBER_ROLES,
    ROLE_LABELS,
  } = await import('../../src/ui/fleet/families.js');
  const hw = await import('../../src/config/hardware-specs.js');

  const backing = new Map();
  const storage = {
    getItem(key) { return backing.has(key) ? backing.get(key) : null; },
    setItem(key, value) { backing.set(key, String(value)); },
    removeItem(key) { backing.delete(key); },
  };

  assert.equal(FLEET_FAMILIES_KEY, 'f9soa.fleetFamilies.v1');
  assert.deepEqual([...MEMBER_ROLES], ['booster', 'interstage', 'stage', 'payloadSpace']);
  assert.equal(ROLE_LABELS.payloadSpace, 'Payload Space');

  const familyStore = createFamilyStore({ storage });

  const seeded = familyStore.listFamilies();
  assert.deepEqual(seeded.map((family) => family.id), ['falcon-9-b5', 'falcon-heavy'], 'two default families');
  const f9 = familyStore.getFamily('falcon-9-b5');
  assert.equal(f9.name, 'Falcon 9 Block 5');
  assert.equal(f9.locked, true, 'default family is locked');
  assert.equal(f9.baseId, 'f9b5-booster', 'base member is the booster');
  assert.deepEqual(f9.memberIds, ['f9b5-booster', 'f9b5-interstage', 'f9b5-stage2', 'f9b5-fairing']);
  const fh = familyStore.getFamily('falcon-heavy');
  assert.equal(fh.memberIds.length, 5, 'Falcon Heavy carries core + side booster + interstage + stage + fairing');
  assert.equal(familyStore.listMembers('falcon-9-b5').length, 4);
  assert.equal(familyStore.listAllMembers().length, 9, 'nine seeded members across both families');

  const f9Booster = familyStore.getMember('f9b5-booster');
  assert.equal(f9Booster.role, 'booster');
  assert.equal(f9Booster.locked, true, 'default member is locked');
  assert.equal(f9Booster.specs.gridFin.spanM, hw.GRID_FIN_SPEC.spanM, 'grid-fin span seeded from live SSOT');
  assert.equal(f9Booster.specs.landingLeg.maxRate, hw.ACTUATOR_SPECS.legDeploy.maxRate, 'leg rate seeded from live SSOT');
  assert.equal(familyStore.getMember('f9b5-interstage').specs.interstage.visualMinLengthM, hw.INTERSTAGE_SPEC.visualMinLengthM);
  assert.equal(familyStore.getMember('f9b5-fairing').specs.fairing.visualOverlapDropM, hw.FAIRING_SPEC.visualOverlapDropM);

  // User extension: custom family + typed member; first booster becomes base.
  const custom = familyStore.createFamily({ name: 'Test Lifter' });
  assert.equal(custom.locked, false);
  const customStage = familyStore.createMember({ familyId: custom.id, role: 'stage', name: 'Test Stage' });
  assert.equal(customStage.role, 'stage');
  assert.equal(customStage.locked, false);
  assert.equal(familyStore.getFamily(custom.id).baseId, null, 'no base until a booster joins');
  const customBooster = familyStore.createMember({ familyId: custom.id, role: 'booster', name: 'Test Booster' });
  assert.equal(familyStore.getFamily(custom.id).baseId, customBooster.id, 'first booster becomes the base');

  // Duplicating a locked default member always yields an unlocked custom copy.
  const fork = familyStore.duplicateMember('f9b5-booster', { name: 'Forked Booster' });
  assert.equal(fork.locked, false, 'duplicate is unlocked');
  assert.equal(fork.familyId, 'falcon-9-b5');
  assert.notEqual(fork.id, 'f9b5-booster');
  assert.equal(familyStore.getFamily('falcon-9-b5').memberIds.length, 5);

  // Updating persists the member record, including nested SSOT snapshots.
  familyStore.updateMember(fork.id, { heightM: 44.2, specs: { gridFin: { spanM: 2.05 } } });
  const updated = familyStore.getMember(fork.id);
  assert.equal(updated.heightM, 44.2);
  assert.equal(updated.specs.gridFin.spanM, 2.05, 'nested spec patch merges');
  const persisted = JSON.parse(storage.getItem(FLEET_FAMILIES_KEY));
  assert.ok(persisted.families.some((family) => family.id === custom.id), 'custom family persisted');
  assert.ok(persisted.members.some((member) => member.id === fork.id && member.heightM === 44.2), 'updated member persisted');

  // Reload reads the persisted custom family/member back.
  const reloaded = createFamilyStore({ storage });
  assert.equal(reloaded.getFamily(custom.id).name, 'Test Lifter');
  assert.equal(reloaded.getMember(fork.id).heightM, 44.2);
  assert.equal(reloaded.getFamily('falcon-9-b5').locked, true, 'default family remains locked after reload');

  // Locked members/families refuse deletion; reset restores the two defaults.
  assert.throws(() => familyStore.deleteMember('f9b5-booster'), /locked/);
  assert.throws(() => familyStore.deleteFamily('falcon-9-b5'), /locked/);

  familyStore.resetDefaults();
  assert.deepEqual(familyStore.listFamilies().map((family) => family.id), ['falcon-9-b5', 'falcon-heavy']);
  assert.equal(familyStore.listAllMembers().length, 9, 'reset restores the seeded members');
  assert.equal(familyStore.getFamily(custom.id), null, 'reset removes user-created families');
  assert.equal(familyStore.getMember(fork.id), null, 'reset removes duplicated members');
  const afterReset = JSON.parse(storage.getItem(FLEET_FAMILIES_KEY));
  assert.deepEqual(afterReset.families.map((family) => family.id), ['falcon-9-b5', 'falcon-heavy'], 'persisted state returns to the defaults');
});
