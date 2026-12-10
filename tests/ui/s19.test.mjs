// S19 Frontier: telemetry channel registry, graph math, multi-body cards/watcher, timeline/export
// and glossary. The S19 core is zero-DOM, so all five groups run headless in Node.
import { test, assert } from '../harness.mjs';
import { DT, EARTH, TICKS } from '../../src/config/constants.js';
import { createRecorder } from '../../src/sim/recorder.js';
import { createScenario } from '../../src/sim/scenarios.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';
import { loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { createEphemeris } from '../../src/world/ephemeris.js';
import { createRenderEngine } from '../../src/render/scene.js';
import { createPanelRegistry } from '../../src/ui/panel-registry.js';
import { createLayoutManager } from '../../src/ui/layouts.js';
import { registerDefaultPanels } from '../../src/ui/panels/index.js';
import { createMissionController } from '../../src/ui/controller.js';
import { mountControlRoom } from '../../src/ui/dom-shell.js';
import {
  STANDARD_TELEMETRY_IDS,
  createBodyWatcher,
  ensureTelemetryChannels,
  filterTimelineEvents,
  formatMetric,
} from '../../src/ui/telemetry-store.js';
import { computeSeriesBounds, extractSeries, mapPointsToViewport } from '../../src/ui/graph-math.js';
import { GLOSSARY_ENTRIES, searchGlossary } from '../../src/ui/glossary-data.js';
import { THREE } from '../render/three-stub.mjs';

const DATA = loadVehicleData();
const SITES = loadSitesFile();

const scenario = (id, extra = {}) => createScenario(id, { data: DATA, sites: SITES, ...extra });
const makeController = (id = 'pad-ready') => createMissionController({ scenario: scenario(id) });
const makeRegistry = () => registerDefaultPanels(createPanelRegistry());
const makeEngine = () => createRenderEngine({
  THREE,
  canvas: {},
  quality: 'low',
  ephemeris: createEphemeris(),
  sites: SITES,
});

// Minimal headless DOM used only by the mountControlRoom regression. It implements the subset of
// Element/Document that dom-shell and the panels touch, so a real-browser append bug is visible in
// Node without adding any DOM dependency to the project.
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
      this.width = 300;
      this.height = 150;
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
    addEventListener(type, handler) {
      (this.handlers[type] ??= []).push(handler);
    }
    click() {
      for (const handler of this.handlers.click ?? []) handler({ target: this });
    }
    setAttribute(name, value) {
      if (name === 'style') {
        for (const part of String(value).split(';')) {
          const at = part.indexOf(':');
          if (at > 0) this.style[part.slice(0, at).trim()] = part.slice(at + 1).trim();
        }
        return;
      }
      this[name] = value;
    }
    getBoundingClientRect() { return { width: 800, height: 200, left: 0, top: 0 }; }
    getContext() {
      return {
        clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fillText() {},
        fillStyle: '', strokeStyle: '', lineWidth: 1, font: '',
      };
    }
    querySelectorAll(selector) {
      const found = [];
      const walk = (node) => {
        for (const child of node.children) {
          found.push(child);
          walk(child);
        }
      };
      walk(this);
      if (selector.startsWith('.')) return found.filter((node) => node.classList.contains(selector.slice(1)));
      return found.filter((node) => node.tagName === selector.toUpperCase());
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  }

  const doc = { body: null, defaultView: null };
  doc.createElement = (tagName) => new FakeElement(doc, tagName);
  doc.createTextNode = (text) => {
    const node = new FakeElement(doc, '#text');
    node._text = String(text);
    return node;
  };
  doc.body = doc.createElement('body');
  doc.defaultView = { devicePixelRatio: 1, Blob: globalThis.Blob, URL: globalThis.URL, prompt: () => null };
  return doc;
}

const channelIds = (controller) => controller.getTelemetryChannels().map((channel) => channel.id);
const stepToSample = (controller) => {
  for (let index = 0; index < TICKS(0.1); index += 1) controller.stepOnce();
};

function assertFiniteRow(controller, row) {
  assert.ok(row, 'a telemetry row must exist');
  for (const id of STANDARD_TELEMETRY_IDS) {
    assert.ok(Number.isFinite(row[id]), `${id} must be finite, got ${String(row[id])}`);
  }
}

// ---------------------------------------------------------------------------------------------------
// 1. Channel registry is the single source of truth; CSV/JSON and the latest row agree.

test('S19 telemetry channels are idempotent, finite on pad/orbit/hyperbolic and export identically', () => {
  const controller = makeController('pad-ready');
  const recorder = controller.session.recorder;
  const before = channelIds(controller);
  for (const id of STANDARD_TELEMETRY_IDS) assert.ok(before.includes(id), `missing standard channel ${id}`);
  ensureTelemetryChannels(controller.session, controller.feed);
  assert.deepEqual(channelIds(controller), before, 'repeated ensure must not change the registry');

  stepToSample(controller);
  const latest = controller.getTelemetryLatest();
  assertFiniteRow(controller, latest);
  assert.equal(latest.tick, controller.sim.state.tick);

  const csv = controller.exportRecorderCSV({ includeUnits: true });
  const lines = csv.trimEnd().split('\n');
  assert.deepEqual(lines[0].split(','), ['tick', 'timeS', ...before]);
  assert.ok(!csv.includes('\r'), 'CSV must use LF endings');
  const last = lines[lines.length - 1].split(',');
  before.forEach((id, index) => {
    assert.equal(last[2 + index], String(latest[id]), `CSV cell ${id} must equal the latest row`);
  });

  const json = JSON.parse(controller.exportRecorderJSON());
  assert.deepEqual(json.channels.map((channel) => channel.id), before);
  assert.deepEqual(json.rows[json.rows.length - 1], latest);

  // Hyperbolic guard: a synthetic escape trajectory must never emit NaN/Infinity to the recorder.
  const body = {
    id: 'hyperbolic',
    r: Float64Array.of(EARTH.a + 300000, 0, 0),
    v: Float64Array.of(0, 12000, 0),
    mass: 1000,
    assembly: null,
    constraint: null,
  };
  const fakeRecorder = createRecorder();
  const fakeSim = {
    state: { tick: 0, theta0: 0, bodies: new Map([['hyperbolic', body]]) },
    config: { deltaT: 0 },
    engineDelivery: new Map(),
  };
  const fakeSession = {
    sim: fakeSim,
    activeBody: body,
    recorder: fakeRecorder,
    engineState: () => null,
    ambientPressureFor: () => 0,
    contactStatus: () => null,
  };
  ensureTelemetryChannels(fakeSession, null);
  const hyperRow = fakeRecorder.sample(fakeSim);
  assert.ok(hyperRow, 'hyperbolic sample must be recorded');
  for (const id of STANDARD_TELEMETRY_IDS) assert.ok(Number.isFinite(hyperRow[id]), `${id} must survive escape`);

  controller.loadScenario('orbit');
  for (const id of STANDARD_TELEMETRY_IDS) assert.ok(channelIds(controller).includes(id), `orbit missing ${id}`);
  stepToSample(controller);
  assertFiniteRow(controller, controller.getTelemetryLatest());
});

// ---------------------------------------------------------------------------------------------------
// 2. Graph extraction, windowing, deterministic downsampling, flat-line bounds and viewport mapping.

test('S19 graph math windows, downsamples, guards flat bounds and maps inside the plot area', () => {
  const rows = Array.from({ length: 300 }, (_, index) => Object.freeze({
    tick: index,
    timeS: index * DT,
    altitudeM: 1000 + index,
    speedMps: 100 + index * 2,
  }));
  const recorder = {
    rows: Object.freeze(rows),
    rateHz: 10,
    channels: Object.freeze([
      Object.freeze({ id: 'altitudeM', unit: 'm', label: 'Altitude', rateHz: 10 }),
      Object.freeze({ id: 'speedMps', unit: 'm/s', label: 'Speed', rateHz: 10 }),
    ]),
  };

  const data = extractSeries(recorder, ['altitudeM', 'speedMps'], { windowSeconds: 10, maxPoints: 50 });
  assert.equal(data.series.length, 2);
  assert.ok(data.sampleCount <= 50, `downsampling produced ${data.sampleCount} points`);
  assert.deepEqual(data.series[0].points[0], { t: 0, v: 1000 });
  assert.equal(data.series[0].points[data.series[0].points.length - 1].t, rows[rows.length - 1].timeS);

  const windowed = extractSeries(recorder, ['speedMps'], { windowSeconds: 1, maxPoints: 240 });
  assert.ok(windowed.tMin >= rows[rows.length - 1].timeS - 1 - 1e-9);
  assert.ok(windowed.sampleCount < 300, 'window must drop old rows');

  const flat = computeSeriesBounds([{ t: 0, v: 5 }, { t: 1, v: 5 }]);
  assert.ok(Number.isFinite(flat.min) && Number.isFinite(flat.max));
  assert.ok(flat.max > flat.min, 'flat series must expand its bounds');
  assert.deepEqual(computeSeriesBounds([]), { min: -1, max: 1 });

  const points = data.series[0].points;
  const bounds = computeSeriesBounds(points);
  const mapped = mapPointsToViewport(points, {
    tMin: data.tMin,
    tMax: data.tMax,
    yMin: bounds.min,
    yMax: bounds.max,
    width: 640,
    height: 240,
  });
  for (const point of mapped) {
    assert.ok(point.x >= 48 - 1e-9 && point.x <= 640 - 12 + 1e-9, `x ${point.x} outside plot`);
    assert.ok(point.y >= 10 - 1e-9 && point.y <= 240 - 22 + 1e-9, `y ${point.y} outside plot`);
  }
  assert.equal(mapped[0].x, 48);
  assert.equal(mapped[mapped.length - 1].x, 640 - 12);
});

// ---------------------------------------------------------------------------------------------------
// 3. Per-body cards and the watcher auto-opening the bodies panel on separation.

test('S19 body watcher auto-opens bodies on separation and cards/followBody track live bodies', () => {
  const controller = makeController('staging-gate');
  const layout = createLayoutManager(makeRegistry());
  layout.setVisible('bodies', false);
  const watcher = createBodyWatcher(layout);

  assert.equal(watcher.sync(controller.sim).spawned.length, 0, 'initial seeding must not auto-open');
  controller.separateStage('s1');
  controller.stepOnce();
  assert.equal(controller.sim.state.bodies.size, 2);

  const result = watcher.sync(controller.sim);
  assert.equal(result.spawned.length, 1);
  assert.equal(layout.get('bodies').visible, true);
  assert.equal(layout.get('bodies').collapsed, false);

  const cards = controller.getBodiesSummary();
  assert.equal(cards.length, 2);
  assert.equal(new Set(cards.map((card) => card.id)).size, 2);
  const stage1 = cards.find((card) => card.role === 'STAGE 1');
  assert.ok(stage1, `expected a STAGE 1 card, got ${cards.map((card) => card.role).join(', ')}`);
  for (const card of cards) {
    assert.ok(Number.isFinite(card.altitudeM));
    assert.ok(card.propellantFraction >= 0 && card.propellantFraction <= 1);
    assert.ok(typeof card.contactState === 'string' && card.contactState.length > 0);
  }

  const engine = makeEngine();
  controller.attachRenderEngine(engine);
  controller.followBody(stage1.id, 'booster-follow');
  assert.equal(controller.getUiState().focusBodyId, stage1.id);
  assert.equal(engine.getCameraMode(), 'booster-follow');
});

// ---------------------------------------------------------------------------------------------------
// 4. Timeline filtering and recorder CSV/JSON export.

test('S19 timeline filters categories/search and exports LF CSV with recorder headers', () => {
  const controller = makeController();
  stepToSample(controller);
  controller.cheatOrbit({ altitudeM: 250000, eccentricity: 0 });

  const cheat = controller.getEvents({ category: 'cheat' });
  assert.ok(cheat.some((event) => event.type === 'cheat'));
  assert.ok(cheat.every((event) => event.type === 'cheat' || event.type === 'anomaly'));
  const flight = controller.getEvents({ category: 'flight' });
  assert.ok(flight.every((event) => filterTimelineEvents([event], { category: 'flight' }).length === 1));
  assert.ok(controller.getEvents({ category: 'all', search: 'cheat' }).length > 0);
  assert.throws(() => filterTimelineEvents([], { category: 'nope' }), /category must be one of/);

  const ids = channelIds(controller);
  const csv = controller.exportRecorderCSV();
  assert.deepEqual(csv.split('\n')[0].split(','), ['tick', 'timeS', ...ids]);
  assert.ok(csv.endsWith('\n'));
  assert.ok(!csv.includes('\r'));

  const json = JSON.parse(controller.exportRecorderJSON());
  assert.deepEqual(json.channels.map((channel) => channel.id), ids);
  assert.ok(json.rows.length > 0);

  controller.clearRecorder();
  assert.equal(controller.session.recorder.rows.length, 0);
});

// ---------------------------------------------------------------------------------------------------
// 5. Glossary search and formatting/governance guards.

test('S19 glossary has 16+ searchable terms and metric formatting degrades safely', () => {
  assert.ok(GLOSSARY_ENTRIES.length >= 16);
  assert.ok(Object.isFrozen(GLOSSARY_ENTRIES));
  assert.equal(searchGlossary('').length, GLOSSARY_ENTRIES.length);
  assert.equal(searchGlossary('   ').length, GLOSSARY_ENTRIES.length);
  assert.ok(searchGlossary('Max-Q').some((entry) => entry.term === 'Max-Q'));
  assert.ok(searchGlossary('hoverslam').some((entry) => entry.term.startsWith('Hoverslam')));
  assert.ok(searchGlossary('PROPULSION').length >= 4);
  assert.equal(searchGlossary('no-such-term-xyz').length, 0);

  assert.equal(formatMetric(Number.NaN, 'm'), '—');
  assert.equal(formatMetric(Number.POSITIVE_INFINITY, 'kg'), '—');
  assert.equal(formatMetric(12345, 'm'), '12.35 km');
  assert.equal(formatMetric(1500, 'Pa'), '1.50 kPa');
  assert.equal(formatMetric(2500, 'N'), '2.5 kN');
  assert.equal(formatMetric(12.345, 'g'), '12.35 g');
  assert.equal(formatMetric(0.5, '-'), '0.50');
});

// ---------------------------------------------------------------------------------------------------
// 6. Real-DOM regression: mountControlRoom must attach every shell/panel node (G22).

test('S19 mountControlRoom attaches topbar, all 11 panels, telemetry rows, body metrics, graph pills and phone sheet', () => {
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  doc.body.append(root);

  const controller = makeController('pad-ready');
  const registry = makeRegistry();
  const layout = createLayoutManager(registry);
  layout.applyPreset('debug');

  const shell = mountControlRoom({ root, controller, registry, layoutManager: layout });

  const topbar = root.querySelectorAll('.cr-topbar')[0];
  assert.ok(topbar, 'topbar must be attached');
  assert.ok(topbar.children.length >= 8, `topbar has ${topbar.children.length} children`);

  const panels = root.querySelectorAll('.cr-panel');
  assert.equal(panels.length, 11, 'all 11 panels must be in the DOM');
  for (const panel of panels) {
    const head = panel.querySelectorAll('.cr-panel-head')[0];
    const body = panel.querySelectorAll('.cr-panel-body')[0];
    assert.ok(head, `panel ${panel.dataset.panel} has no head`);
    assert.ok(head.querySelectorAll('.cr-panel-tools')[0], `panel ${panel.dataset.panel} has no tools`);
    assert.ok(body, `panel ${panel.dataset.panel} has no body`);
    assert.ok(body.children.length > 0, `panel ${panel.dataset.panel} body is empty`);
  }

  const telemetry = panels.find((panel) => panel.dataset.panel === 'telemetry');
  assert.ok(telemetry.querySelectorAll('.ui-telemetry-row').length >= 12, 'telemetry rows must be attached');

  const bodies = panels.find((panel) => panel.dataset.panel === 'bodies');
  const card = bodies.querySelectorAll('.ui-body-card')[0];
  assert.ok(card, 'body card must be attached');
  assert.ok(card.querySelectorAll('.ui-body-grid')[0].children.length >= 6, 'body card metrics must be attached');

  const graphs = panels.find((panel) => panel.dataset.panel === 'graphs');
  assert.ok(graphs.querySelectorAll('.ui-pill').length >= 12, 'graph channel pills must be attached');

  layout.setViewportWidth(412);
  layout.setActiveSheet('telemetry');
  const sheet = root.querySelectorAll('.cr-sheet')[0];
  const sheetHead = sheet.querySelectorAll('.cr-sheet-head')[0];
  const title = sheetHead.children.find((node) => node.tagName === 'SPAN' && node.textContent === 'Telemetry');
  assert.ok(title, 'phone sheet title must stay attached with the active panel name');

  shell.destroy();
});
