// S22 Frontier: 1:1 photorealistic Falcon 9 fidelity tiers, Mach-diamond/vacuum plumes, high-fidelity
// Earth + clouds + terminator atmosphere, the S21 UX polish, and the Milestone M1 end-to-end smoke test.
//
// Everything runs headless on the shared zero-dependency Three.js stub. Procedural canvas textures
// fall back to `null` without a DOM, so the geometry/anatomy assertions are deterministic.
import { test, assert } from '../harness.mjs';
import { readFileSync } from 'node:fs';
import { AIR, TICKS } from '../../src/config/constants.js';
import { hashState } from '../../src/sim/state.js';
import { createScenario } from '../../src/sim/scenarios.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';
import { buildOne, loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { createEphemeris } from '../../src/world/ephemeris.js';
import { createSitesRegistry } from '../../src/world/sites.js';
import { loadSitesData, createGroundStore, SITES_STORAGE_KEY } from '../../src/world/sites-store.js';
import { createRenderEngine } from '../../src/render/scene.js';
import { buildVehicleMesh } from '../../src/render/vehicle-mesh.js';
import { createPlumeManager } from '../../src/render/plume.js';
import { createSceneryManager } from '../../src/render/scenery.js';
import { createShowcaseStage } from '../../src/render/showcase-stage.js';
import { createComponentStage } from '../../src/render/component-stage.js';
import { createHangarStage } from '../../src/render/hangar-stage.js';
import { createPadStage } from '../../src/render/pad-stage.js';
import { mountBasesPage } from '../../src/ui/bases/bases-shell.js';
import { resolveQuality } from '../../src/render/quality.js';
import { createHullTextures, createEarthTextures, createCloudTexture } from '../../src/render/textures.js';
import { createFleetStore, loadLaunchHandoff, createControllerFromHandoff } from '../../src/ui/fleet/mission-store.js';
import { createMissionController } from '../../src/ui/controller.js';
import { mountMinimalShell } from '../../src/ui/minimal-shell.js';
import { THREE, Scene } from './three-stub.mjs';

const DATA = loadVehicleData();
const SITES = loadSitesFile();

const scenario = (id, extra = {}) => createScenario(id, { data: DATA, sites: SITES, ...extra });
const controllerFor = (id = 'pad-ready') => {
  const sc = scenario(id);
  return createMissionController({ scenario: sc, data: DATA, sites: SITES });
};

const makeEngine = (extra = {}) => createRenderEngine({
  THREE,
  canvas: {},
  quality: 'low',
  ephemeris: createEphemeris(),
  sites: SITES,
  ...extra,
});

/** Count every mesh named `name` in a rig tree. */
function countNamed(node, name) {
  let count = 0;
  const walk = (current) => {
    if (!current) return;
    if (current.isMesh && current.name === name) count += 1;
    for (const child of current.children ?? []) walk(child);
  };
  walk(node);
  return count;
}

/** Collect every node named `name` in a rig tree (groups count: leg fairings are Groups). */
function collectNamed(node, name) {
  const found = [];
  const walk = (current) => {
    if (!current) return;
    if (current.name === name) found.push(current);
    for (const child of current.children ?? []) walk(child);
  };
  walk(node);
  return found;
}

// ---------------------------------------------------------------------------------------------------
// Minimal fake DOM for the mount regression.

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

// ---------------------------------------------------------------------------------------------------
// 1. 1:1 Falcon 9 anatomy across Low and High tiers (no vehicle-id branching).

test('S22 1:1 anatomy: low keeps the exact silhouette, high adds lattice/serration detail, MVac is data-driven', () => {
  const f9 = buildOne(DATA, 'f9b5');
  const lowRig = buildVehicleMesh(f9.assembly, { THREE, segments: 10, detailLevel: 'low' });
  const highRig = buildVehicleMesh(f9.assembly, { THREE, segments: 10, detailLevel: 'high' });
  try {
    for (const rig of [lowRig, highRig]) {
      assert.equal(rig.engines.size, 10, 'nine sea-level engines + one MVac');
      assert.equal(rig.legs.length, 4, 'four landing legs');
      assert.equal(rig.gridFins.size, 4, 'four grid fins');
      assert.ok(countNamed(rig.group, 'raceway') >= 2, 'twin hull raceways on every tier');
      assert.ok(countNamed(rig.group, 'octaweb-bulkhead') >= 1, 'Octaweb heatshield bulkhead on every tier');
      assert.equal(countNamed(rig.group, 'leg-piston'), 4, 'telescoping leg pistons');
      assert.equal(countNamed(rig.group, 'leg-footpad'), 4, 'articulated footpads');
      assert.ok(countNamed(rig.group, 'engine-bell') === 10, 'one Rao bell per engine');
      assert.ok(countNamed(rig.group, 'engine-turbopump-duct') === 10, 'turbopump gas-generator ducts');
      assert.ok(countNamed(rig.group, 'fairing-seam') >= 2, 'fairing separation seam flanges');
      assert.ok(countNamed(rig.group, 'grid-fin-rib') >= 8, 'perforated waffle cells');
      const latheBells = [...rig.engines.values()].filter((engine) => Array.isArray(engine.mesh.geometry?.points));
      assert.equal(latheBells.length, 10, 'every bell is a parabolic LatheGeometry');
    }

    assert.equal(countNamed(lowRig.group, 'leg-strut'), 4, 'one telescoping outer strut per leg');
    assert.equal(countNamed(highRig.group, 'leg-strut'), 4, 'one telescoping outer strut per leg');
    assert.equal(countNamed(lowRig.group, 'grid-fin-tooth'), 0);
    assert.equal(countNamed(highRig.group, 'grid-fin-tooth'), 56, 'fourteen side-rail scalloped teeth on each of four fins');
    assert.equal(countNamed(lowRig.group, 'grid-fin-rib'), 64, 'low: 9 sampled intercepts per direction, 8 survive clipping (16 ribs per fin)');
    assert.equal(countNamed(highRig.group, 'grid-fin-rib'), 112, 'high: 15 sampled intercepts per direction, 14 survive clipping (28 ribs per fin)');
    assert.ok(highRig.meshCount > lowRig.meshCount, `high detail must be richer (${highRig.meshCount} vs ${lowRig.meshCount})`);

    // MVac is detected from the physical exit radius, never from a vehicle id.
    const vacuumEngines = [...highRig.engines.values()].filter((engine) => engine.isVacuum);
    assert.equal(vacuumEngines.length, 1, 'exactly one MVac-class bell');
    const seaEngine = [...highRig.engines.values()].find((engine) => !engine.isVacuum);
    assert.ok(vacuumEngines[0].exitRadius > seaEngine.exitRadius);
    assert.notEqual(vacuumEngines[0].mesh.material, seaEngine.mesh.material, 'MVac uses the niobium material');
    assert.equal(countNamed(highRig.group, 'mvac-rib'), 5, 'niobium stiffening ribs');

    // [G23]/[M1-FIX-1] orientation: wide exit at z = -length (profile y = 0), narrow throat at
    // z = 0 (profile y = length). The profile must ASCEND in y so Three.js builds outward normals.
    for (const rig of [lowRig, highRig]) {
      for (const [engineId, engine] of rig.engines) {
        const points = engine.mesh.geometry?.points;
        assert.ok(Array.isArray(points) && points.length >= 2, `${engineId}: lathe profile present`);
        assert.ok(points[0].x > points[points.length - 1].x, `${engineId}: wide exit starts the profile`);
        assert.ok(points[0].y < points[points.length - 1].y, `${engineId}: profile ascends to the narrow throat`);
        assert.equal(engine.mesh.material.side, THREE.DoubleSide, `${engineId}: bell is visible from inside too`);
      }
    }

    // [G23] landing legs: the fairing shell hangs from the pivot (z = 0), not floating at -legLength.
    for (const rig of [lowRig, highRig]) {
      const shells = collectNamed(rig.group, 'leg-fairing');
      assert.equal(shells.length, 4, 'four leg fairing shells');
      for (const shell of shells) assert.equal(shell.position.z, 0, 'leg fairing must start at the pivot hinge');
    }

    // [G23] grid-fin root hinge shaft: a +Z cylinder laid along +X via rotation.y = pi/2.
    for (const rig of [lowRig, highRig]) {
      const hinges = collectNamed(rig.group, 'grid-fin-hinge');
      assert.equal(hinges.length, 4, 'one root hinge shaft per fin');
      for (const hinge of hinges) {
        assert.ok(Math.abs(hinge.rotation.y - Math.PI / 2) < 1e-9, `hinge axis rotation ${hinge.rotation.y}`);
        assert.equal(hinge.position.x, 0);
      }
    }

    // Quality presets expose the S22 tiers.
    assert.equal(resolveQuality('low').detailLevel, 'low');
    assert.equal(resolveQuality('low').machDiamonds, false);
    assert.equal(resolveQuality('high').detailLevel, 'high');
    assert.ok(resolveQuality('high').earthTexWidth >= 2048);
    assert.equal(resolveQuality('ultra').textureSize, 1024);
  } finally {
    lowRig.dispose();
    highRig.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------
// 2. Mach diamonds at sea level, translucent vacuum plume.

test('S22 plumes: Mach diamonds glow at sea level, fade in vacuum and the plume widens', () => {
  const f9 = buildOne(DATA, 'f9b5');
  const rig = buildVehicleMesh(f9.assembly, { THREE, segments: 8, detailLevel: 'medium' });
  const plumes = createPlumeManager({ THREE, segments: 8, machDiamonds: true });
  try {
    plumes.attachRig('b1', rig);
    const engineId = [...rig.engines.keys()][0];

    const sea = plumes.updateEngine('b1', engineId, { flow: 1, pressurePa: AIR.seaLevelPressure, tick: 12 });
    assert.equal(sea.group.visible, true);
    assert.equal(sea.diamonds.length, 4, 'four shock nodes');
    assert.equal(sea.diamonds[0].visible, true, 'diamonds visible at sea level');
    assert.ok(sea.diamonds[0].material.opacity > 0.3, `diamond brightness ${sea.diamonds[0].material.opacity}`);
    assert.equal(sea.glow.visible, true, 'nozzle glow visible while firing');

    const vacuum = plumes.updateEngine('b1', engineId, { flow: 1, pressurePa: 0, tick: 12 });
    assert.ok(vacuum.diamonds[0].material.opacity < 0.05, 'diamonds fade in vacuum');
    assert.ok(vacuum.outer.scale.x > 2.5, `vacuum plume widens (${vacuum.outer.scale.x}x)`);

    plumes.setQuality({ machDiamonds: false });
    const noDiamonds = plumes.updateEngine('b1', engineId, { flow: 1, pressurePa: AIR.seaLevelPressure, tick: 13 });
    assert.equal(noDiamonds.diamonds[0].visible, false, 'machDiamonds=false hides the nodes');

    plumes.setQuality({ machDiamonds: true, plumes: false });
    const hidden = plumes.updateEngine('b1', engineId, { flow: 1, pressurePa: AIR.seaLevelPressure, tick: 14 });
    assert.equal(hidden.group.visible, false, 'plumes=false hides the exhaust');
    assert.equal(hidden.diamonds[0].visible, false);
  } finally {
    plumes.dispose();
    rig.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------
// 3. High-fidelity Earth: cloud deck, quality toggles, terminator shader and headless texture fallback.

test('S22 Earth: cloud deck rotates/toggles and the atmosphere shader carries a sunset terminator', () => {
  const engine = makeEngine({ quality: 'high' });
  try {
    const sky = engine.earthSky;
    assert.ok(sky.clouds, 'cloud layer exists');
    assert.equal(sky.clouds.parent, sky.earthGroup, 'clouds live inside the Earth group');
    assert.equal(sky.clouds.visible, true, 'clouds visible by default');

    engine.setQuality({ preset: 'low', clouds: false });
    assert.equal(sky.clouds.visible, false, 'setQuality({clouds:false}) hides the cloud deck');
    engine.setQuality('high');
    assert.equal(sky.clouds.visible, true, 'quality presets restore the clouds');

    const fragment = sky.atmosphere.material.fragmentShader;
    assert.ok(fragment.includes('uSunDir'), 'atmosphere receives the sun direction');
    assert.match(fragment, /terminator|sunset/, 'atmosphere carries a sunset terminator band');
    assert.match(fragment, /viewDir|vWorldPosition/, 'atmosphere is view-dependent (Fresnel limb)');

    // Procedural textures degrade to null in headless Node with a callable dispose().
    const hull = createHullTextures(THREE, { size: 64 });
    assert.equal(hull.map, null);
    assert.equal(hull.roughnessMap, null);
    assert.equal(typeof hull.dispose, 'function');
    hull.dispose();
    const earthTex = createEarthTextures(THREE, { width: 64, height: 32 });
    assert.equal(earthTex.map, null);
    assert.equal(typeof earthTex.dispose, 'function');
    earthTex.dispose();
    const clouds = createCloudTexture(THREE, { width: 64, height: 32 });
    assert.equal(clouds.map, null);
    clouds.dispose();

    // The scene engine still tracks the Earth rotation and orbits exactly (S16 contract).
    const sc = scenario('pad-ready');
    engine.setFocusBody(sc.body.id);
    engine.sync(sc.sim, sc.session);
    assert.ok(Math.hypot(engine.earthSky.earthGroup.position.x, engine.earthSky.earthGroup.position.y, engine.earthSky.earthGroup.position.z) > 6.3e6);
  } finally {
    engine.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------
// 4. S21 polish: flush launch mount + clamp arms, and the one-click Launch from paused pad-ready.

test('S22 S21 polish: flush pedestal + 4 clamp arms; minimal Launch unpauses and routes manual commands', () => {
  const manager = createSceneryManager({ THREE, scene: new Scene(), sites: SITES });
  try {
    const pad = manager.getSiteGroup('launch-f9-fl');
    const pedestal = pad.userData.parts.pedestal;
    const topY = pedestal.position.y + pedestal.geometry.parameters.height / 2;
    assert.ok(topY <= 0.01, `pedestal top must be flush with y = 0, got ${topY}`);
    assert.equal(pad.userData.parts.clamps.length, 4, 'four hold-down clamp arms');
    for (const clamp of pad.userData.parts.clamps) {
      assert.equal(clamp.name, 'hold-down-clamp');
      assert.ok(Math.abs(Math.hypot(clamp.position.x, clamp.position.z) - 2.1) < 1e-9, 'clamp arms sit at r = 2.1 m');
    }
  } finally {
    manager.dispose();
  }

  const doc = createFakeDocument();
  const root = doc.createElement('div');
  doc.body.append(root);
  const controller = controllerFor('pad-ready');
  assert.equal(controller.getUiState().paused, true, 'pad-ready starts paused');

  const shell = mountMinimalShell({ root, controller });
  const launch = root.querySelectorAll('.minimal-controls button').find((button) => button.textContent.includes('Launch'));
  assert.ok(launch, 'Launch button attached');
  launch.click();
  assert.equal(controller.getUiState().paused, false, 'Launch unpauses the controller');
  const pending = controller.session.bus.pending;
  assert.ok(pending.some((command) => command.type === 'engine.ignite' && command.source === 'manual'));
  assert.ok(pending.some((command) => command.type === 'clamp.release' && command.source === 'manual'));

  // A 'stage-separate' event lights the STAGE SEP milestone pill.
  controller.session.events.log.record('stage-separate', { tick: controller.sim.state.tick, message: 'stage separation' });
  shell.refresh();
  const pill = root.querySelectorAll('.minimal-milestone').find((node) => node.dataset.milestone === 'stage-sep');
  assert.ok(pill && pill.classList.contains('lit'), 'STAGE SEP lights on stage-separate');
  shell.destroy();
});

// ---------------------------------------------------------------------------------------------------
// 5. Milestone M1 end-to-end: fleet handoff -> controller -> ignite -> quicksave -> quickload -> render.

test('S22 M1 end-to-end: fleet handoff launches, quicksave/quickload is bit-identical and the engine renders NaN-free', () => {
  const storage = { _data: {}, getItem(key) { return this._data[key] ?? null; }, setItem(key, value) { this._data[key] = value; } };
  const store = createFleetStore({
    baseData: {
      vehicles: DATA.vehicles.vehicles,
      structures: DATA.structures,
      templates: DATA.vehicles.templates,
      engineEnvelopes: DATA.vehicles.engineEnvelopes,
    },
    sites: SITES,
    storage,
  });

  const result = store.saveLaunchHandoff('f9-leo-starlink');
  assert.equal(result.key, 'f9soa.launch.v1');
  assert.equal(result.url, 'sim-full.html?launch=1');
  const handoff = loadLaunchHandoff(storage);
  assert.equal(handoff.missionId, 'f9-leo-starlink');

  const engine = makeEngine({ quality: 'medium' });
  try {
    const controller = createControllerFromHandoff(handoff, { sites: SITES, renderEngine: engine });

    controller.ignite({ throttle: 1 });
    controller.releaseClamps();
    for (let i = 0; i < TICKS(5); i += 1) controller.stepOnce();
    assert.ok(controller.sim.state.tick >= TICKS(5));

    const snapshot = controller.quicksave();
    const saved = JSON.parse(snapshot);
    assert.match(saved.hash, /^[0-9a-f]{16}$/, 'quicksave stamps a 16-hex state hash');
    const savedTick = saved.sim.tick;

    for (let i = 0; i < TICKS(3); i += 1) controller.stepOnce();
    assert.ok(controller.sim.state.tick > savedTick, 'time advances between save and load');

    const loaded = controller.quickload(snapshot);
    assert.equal(loaded.hash, saved.hash, 'quickload restores the exact hash');
    assert.equal(hashState(controller.sim.state), saved.hash);

    const csv = controller.exportRecorderCSV();
    assert.ok(csv.split('\n').length > 1, 'recorder CSV is non-empty');
    assert.ok(csv.split('\n')[0].includes('speedMps'), 'CSV has the telemetry header');

    const stats = engine.sync(controller.sim, controller.session);
    assert.ok(Number.isFinite(stats.originAltitudeM), 'engine sync returns a finite origin altitude');
    assert.ok(stats.bodiesRendered >= 1);
    assert.ok(stats.scenerySites >= 5, 'base scenery is present in the M1 scene');

    for (const [key, value] of Object.entries(controller.getUiState())) {
      if (typeof value === 'number') assert.ok(Number.isFinite(value), `UI state ${key} must be finite`);
    }

    const rig = engine.vehicles.getRig(controller.session.activeBodyId);
    assert.ok(rig, 'the active body has a rendered rig');
    const p = rig.group.position;
    assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z), 'rig position is NaN-free');
    const q = rig.group.quaternion;
    assert.ok(Number.isFinite(q.x) && Number.isFinite(q.y) && Number.isFinite(q.z) && Number.isFinite(q.w), 'rig quaternion is NaN-free');

    // The generated fleet page still hands off to the same launch key.
    assert.equal(controller.scenarioId, 'pad-ready');
  } finally {
    engine.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------
// 6. ZADS hub showcase: one scene builds all 3 launch bases, switches cleanly and disposes.

test('S22 ZADS showcase: builds LC-39A, Pad 39A-H and Starbase Pad A in one scene, switches and disposes', () => {
  const stage = createShowcaseStage({
    THREE,
    canvas: null,
    data: DATA,
    structures: DATA.structures,
    activeBase: 'lc-39a',
    autoStart: false,
    reducedMotion: true,
  });

  try {
    const bases = stage.listBases();
    assert.deepEqual(bases.map((base) => base.id), ['lc-39a', 'pad-39a-h', 'starbase-a']);
    assert.ok(bases[0].hasVehicleRig, 'LC-39A uses the live f9b5 mesh rig');
    assert.ok(bases[1].hasVehicleRig, 'Pad 39A-H uses the live fh mesh rig');
    assert.equal(bases[2].hasVehicleRig, false, 'Starbase Pad A is a procedural Starship/Super Heavy');

    const names = (id) => {
      const found = [];
      stage.getBaseGroup(id).traverse((node) => { if (node.name) found.push(node.name); });
      return found;
    };
    const lcNames = names('lc-39a');
    assert.ok(lcNames.includes('lightning-mast'), 'LC-39A has lightning masts');
    assert.ok(lcNames.includes('transporter-erector'), 'LC-39A has a strongback');
    const sbNames = names('starbase-a');
    for (const name of ['orbital-launch-mount', 'super-heavy-booster', 'starship-upper-stage', 'mechazilla-tower', 'starship-aft-flap']) {
      assert.ok(sbNames.includes(name), `Starbase Pad A has ${name}`);
    }

    for (const id of ['pad-39a-h', 'starbase-a', 'lc-39a']) {
      assert.equal(stage.setActiveBase(id), true, `switch to ${id}`);
      assert.equal(stage.getActiveBase(), id);
      for (const other of ['lc-39a', 'pad-39a-h', 'starbase-a']) {
        assert.equal(stage.getBaseGroup(other).visible, other === id, `${other} visibility with ${id} active`);
      }
      stage.update(0.016);
      assert.equal(stage.getState().activeBase, id);
    }

    stage.setLightMode('bright');
    assert.equal(stage.getLightMode(), 'bright');
    assert.equal(stage.getState().lightMode, 'bright');
    assert.equal(stage.getState().activePadLights, 0, 'bright mode keeps active pad floodlights off');
    stage.setLightMode('night');
    assert.equal(stage.getLightMode(), 'night');
    assert.equal(stage.getState().lightMode, 'night');
    assert.ok(stage.getState().activePadLights > 0, 'night mode activates the active base floodlights');
    stage.setLightMode('studio');
    assert.equal(stage.getState().lightMode, 'studio');

    stage.orbitBy(30, -10);
    stage.update(0.016);
    assert.ok(Number.isFinite(stage.getState().orbit.theta), 'orbit theta stays finite');
    assert.equal(stage.render(), true, 'the single renderer renders the shared scene');
    assert.equal(stage.setActiveBase('does-not-exist'), false, 'unknown base ids are rejected');
  } finally {
    stage.dispose();
  }

  assert.equal(stage.getState().disposed, true, 'stage marks itself disposed');
  assert.doesNotThrow(() => stage.dispose(), 'dispose is idempotent');
  assert.equal(stage.setActiveBase('lc-39a'), false, 'disposed stage refuses switches');
});

// ---------------------------------------------------------------------------------------------------
// 7. ZADS Technology Bay: interactive 3D component inspection stage (all 8 categories + disposal).

test('S22 ZADS components library: component stage builds all 8 categories, animates deploy demo and disposes idempotently', async () => {
  const { COMPONENT_CATEGORIES, getComponentsByCategory } = await import('../../src/ui/components/registry.js');
  const stage = createComponentStage({ THREE, canvas: null, autoStart: false });

  try {
    assert.deepEqual(
      COMPONENT_CATEGORIES.map((category) => category.id),
      ['engineLayout', 'recoveryMechanism', 'aeroSurface', 'rcsArrangement', 'thruster', 'fuel', 'metal', 'payloadSpace'],
      'all eight Technology Bay categories are present',
    );

    for (const category of COMPONENT_CATEGORIES) {
      const records = getComponentsByCategory(category.id);
      assert.ok(records.length > 0, `${category.id} exposes at least one component type`);
      for (const record of records) {
        assert.equal(stage.setComponent(record), true, `setComponent accepts ${record.id}`);
        const state = stage.getState();
        assert.equal(state.category, category.id, `${record.id} reports its category`);
        assert.equal(state.componentId, record.id, `${record.id} reports its id`);
        assert.equal(state.hasModel, true, `${record.id} builds a procedural model`);
        assert.ok(state.meshCount > 0, `${record.id} builds at least one mesh`);
      }
    }

    assert.equal(stage.setWireframe(true), true, 'wireframe toggles on');
    assert.equal(stage.getState().wireframe, true, 'state reflects wireframe');
    assert.equal(stage.setWireframe(false), false, 'wireframe toggles off');

    assert.equal(stage.setShowGrid(false), false, 'grid hides');
    assert.equal(stage.getState().showGrid, false, 'state reflects hidden grid');
    assert.equal(stage.setShowGrid(true), true, 'grid shows again');

    const deployable = getComponentsByCategory('aeroSurface').find((record) => record.capabilities?.stowable);
    assert.ok(deployable, 'a stowable aero surface exists for the deploy demo');
    assert.equal(stage.setComponent(deployable), true);
    assert.equal(stage.getState().deployEnabled, true, 'deployable record enables the deploy demo');
    assert.equal(stage.setDeployDemo(true), true, 'deploy demo starts');
    assert.equal(stage.update(0.25), true, 'update advances the animation');
    assert.equal(stage.render(), true, 'the stage renders on the single renderer');
    assert.ok(stage.getState().deployProgress > 0, 'deploy demo progresses');
    assert.equal(stage.setDeployDemo(false), false, 'deploy demo stops');

    const resized = stage.resize(900, 540);
    assert.equal(resized, true, 'resize accepts positive dimensions');
    assert.equal(stage.resize(0, 0), false, 'resize rejects non-positive dimensions');
    assert.equal(stage.resetView(), true, 'resetView restores the home view');
    assert.equal(stage.setComponent(null), false, 'null clears safely');
  } finally {
    stage.dispose();
  }

  assert.equal(stage.getState().disposed, true, 'stage marks itself disposed');
  assert.doesNotThrow(() => stage.dispose(), 'dispose is idempotent');
  assert.equal(stage.setComponent({ id: 'after-dispose', category: 'metal' }), false, 'disposed stage refuses new components');
});

// ---------------------------------------------------------------------------------------------------
// 8. ZADS Vehicle Control: 3D Engineering Hangar stage (real f9b5 + fh assemblies, live toggles, dispose).

test('S22 ZADS hangar: real f9b5 + fh mount, articulate, split fairing, explode, wireframe, switch and dispose', async () => {
  const combined = {
    ...DATA,
    structures: [...DATA.structures, ...(DATA.vehicles.structureDefinitions ?? [])],
  };
  const f9 = buildOne(combined, 'f9b5');
  const fh = buildOne(combined, 'fh');
  const stage = createHangarStage({ THREE, canvas: null, autoStart: false });

  let firstDispose = null;
  try {
    const f9State = stage.setVehicle({
      assembly: f9.assembly,
      summary: {
        id: 'f9b5',
        name: f9.info.name,
        heightM: f9.info.heightM,
        centerOfMass: [0, 0, 31.9],
      },
      centerOfMassZ: 31.9,
    });
    assert.equal(f9State.vehicleId, 'f9b5', 'hangar tracks the mounted vehicle id');
    assert.equal(f9State.error, null, 'real f9b5 builds with zero mesh errors');
    assert.ok(f9State.meshCount > 0, 'f9b5 mount creates real vehicle meshes');
    assert.ok(f9State.nodeCount > 0, 'f9b5 mount collects part nodes for articulation');
    assert.ok(Math.abs(f9State.heightM - f9.info.heightM) < 1e-6, 'height framing uses the built vehicle height');
    assert.equal(f9State.centerOfMassZ, 31.9, 'CoM marker follows centerOfMassZ');
    assert.ok(f9State.hasRenderer, 'stub WebGLRenderer is retained as the single context');

    const fairingA = collectNamed(stage.scene, 'fairing-a')[0];
    const fairingB = collectNamed(stage.scene, 'fairing-b')[0];
    assert.ok(fairingA && fairingB, 'f9b5 exposes both clamshell fairing halves');

    stage.setLegsDeployed(true);
    stage.setFinsDeployed(true);
    stage.setFairingSplit(true);
    stage.setExploded(true);
    stage.setWireframe(true);
    stage.setShowCom(true);
    assert.equal(stage.getState().wireframe, true, 'wireframe toggles on');
    assert.equal(stage.getState().showCom, true, 'CoM marker toggles on');

    for (let i = 0; i < 30; i += 1) stage.update(0.25);
    const posed = stage.getState();
    assert.equal(posed.legsDeployed, true, 'legs toggle state is on');
    assert.equal(posed.finsDeployed, true, 'fins toggle state is on');
    assert.equal(posed.fairingSplit, true, 'fairing split state is on');
    assert.equal(posed.exploded, true, 'exploded state is on');
    assert.ok(posed.deploy.legsFraction > 0.99, 'legs animate to deployed at live SSOT rate');
    assert.ok(posed.deploy.finsFraction > 0.99, 'grid fins animate to deployed at live SSOT rate');
    assert.ok(posed.deploy.fairingFraction > 0.99, 'fairing halves split smoothly');
    assert.ok(posed.deploy.explodeFraction > 0.99, 'stage tiers separate by +6 m smoothly');
    assert.ok(posed.turntable.spin > 0, 'auto-spin turns the turntable');
    assert.ok(posed.frameCount >= 30, 'update(dt) advances the hangar simulation');
    assert.equal(stage.render(), true, 'the hangar renders on its single renderer');

    // Symmetric 2-half clamshell split: the halves move to opposite X sides (never together).
    assert.ok(
      fairingA.position.x * fairingB.position.x < 0,
      `fairing halves must split to opposite X sides, got ${fairingA.position.x} / ${fairingB.position.x}`,
    );
    assert.ok(Math.abs(fairingA.position.x) > 2.5 && Math.abs(fairingB.position.x) > 2.5, 'fairing halves separate by the clamshell gap');

    stage.setWireframe(false);
    stage.setShowCom(false);
    assert.equal(stage.getState().wireframe, false, 'wireframe toggles off');
    assert.equal(stage.getState().showCom, false, 'CoM marker toggles off');

    const fhState = stage.setVehicle({
      assembly: fh.assembly,
      summary: {
        id: 'fh',
        name: fh.info.name,
        heightM: fh.info.heightM,
        centerOfMass: [0, 0, 27.34],
      },
      centerOfMassZ: 27.34,
    });
    assert.equal(fhState.vehicleId, 'fh', 'hangar switches to the Falcon Heavy assembly');
    assert.equal(fhState.error, null, 'real fh builds with zero mesh errors');
    assert.ok(fhState.meshCount > f9State.meshCount, 'Falcon Heavy side boosters add real meshes');
    assert.ok(fhState.nodeCount > f9State.nodeCount, 'Falcon Heavy exposes more part nodes');
    assert.ok(Math.abs(fhState.heightM - fh.info.heightM) < 1e-6, 'resetCamera auto-frames FH via heightM');
    assert.equal(fhState.centerOfMassZ, 27.34, 'FH CoM marker updates to its own centerOfMassZ');

    // Sideways radial explode for FH side boosters (sl-skirt / sr-skirt move ±5.8 m along X).
    const sideLeft = collectNamed(stage.scene, 'sl-skirt')[0];
    const sideRight = collectNamed(stage.scene, 'sr-skirt')[0];
    assert.ok(sideLeft && sideRight, 'fh exposes both side booster groups');
    stage.setExploded(false);
    for (let i = 0; i < 20; i += 1) stage.update(0.25);
    const leftBaseX = sideLeft.position.x;
    const rightBaseX = sideRight.position.x;
    stage.setExploded(true);
    stage.update(2);
    for (let i = 0; i < 20; i += 1) stage.update(0.25);
    assert.ok(
      Math.abs(sideLeft.position.x) > Math.abs(leftBaseX) + 4,
      `sl side booster must explode sideways: base ${leftBaseX} -> ${sideLeft.position.x}`,
    );
    assert.ok(
      Math.abs(sideRight.position.x) > Math.abs(rightBaseX) + 4,
      `sr side booster must explode sideways: base ${rightBaseX} -> ${sideRight.position.x}`,
    );
    assert.ok(sideLeft.position.x > leftBaseX && sideRight.position.x < rightBaseX, 'side boosters explode radially outward on opposite sides');

    // Focus zones, vertical pan and lighting modes update state cleanly.
    assert.equal(stage.getState().lightMode, 'studio', 'hangar boots in Studio lighting by default');
    assert.equal(stage.setLightMode('bright').lightMode, 'bright', 'bright lighting preset applies');
    assert.equal(stage.setLightMode('dim').lightMode, 'dim', 'dim lighting preset applies');
    assert.equal(stage.setLightMode('studio').lightMode, 'studio', 'studio lighting preset restores');
    assert.equal(stage.setLightMode('not-a-mode').lightMode, 'studio', 'unknown lighting modes are ignored');

    for (const zone of ['engines', 'interstage', 'payload']) {
      const focused = stage.focusZone(zone);
      assert.equal(focused.focusZone, zone, `focusZone('${zone}') updates state`);
      for (let i = 0; i < 14; i += 1) stage.update(0.25);
      const orbitState = stage.getState().orbit;
      assert.ok(Number.isFinite(orbitState.radius) && orbitState.radius > 0, `${zone} focus keeps a finite zoom radius`);
      assert.ok(Number.isFinite(orbitState.targetY), `${zone} focus keeps a finite vertical target`);
    }
    assert.equal(stage.focusZone('full').focusZone, 'full', 'full focus zone restores the overview');
    for (let i = 0; i < 10; i += 1) stage.update(0.25);
    const panBefore = stage.getState().orbit.targetY;
    stage.panVertical(4);
    for (let i = 0; i < 10; i += 1) stage.update(0.25);
    assert.ok(stage.getState().orbit.targetY > panBefore + 1, 'panVertical(4) raises the camera target vertically');
  } finally {
    firstDispose = stage.dispose();
  }

  assert.equal(firstDispose, true, 'first dispose reports true');
  assert.equal(stage.getState().disposed, true, 'stage marks itself disposed');
  assert.doesNotThrow(() => stage.dispose(), 'dispose is idempotent');
  assert.equal(stage.setVehicle({ assembly: f9.assembly }).disposed, true, 'disposed stage refuses remounts');
});

// ---------------------------------------------------------------------------------------------------
// 9. ZADS Ground Control store: presets, dynamic ASDS snapping, persistence, guards and JSON round-trip.

test('S22 ZADS Ground Control store: presets, dynamic ASDS placement, persistence, guards and JSON round-trip', () => {
  const baseData = JSON.parse(readFileSync(new URL('../../data/sites.json', import.meta.url), 'utf8'));
  const backing = new Map();
  const storage = {
    getItem(key) { return backing.has(key) ? backing.get(key) : null; },
    setItem(key, value) { backing.set(key, String(value)); },
    removeItem(key) { backing.delete(key); },
  };
  const events = [];
  const store = createGroundStore({ baseData, storage });
  const unsubscribe = store.subscribe((event) => events.push(event.type));
  try {
    assert.equal(store.storageKey, SITES_STORAGE_KEY);
    const baseCount = store.listSites().length;
    const strong = store.createSiteFromPreset('strongbackPad');
    const mech = store.createSiteFromPreset('mechazillaPad');
    const lz = store.createSiteFromPreset('landingZone');
    const ship = store.createSiteFromPreset('droneship');

    assert.ok(strong.id.startsWith('pad-'), `strongback id ${strong.id}`);
    assert.equal(strong.type, 'launchPad');
    assert.equal(strong.padStyle, 'strongback');
    assert.equal(strong.custom, true);
    assert.ok(mech.id.startsWith('mechazilla-'), `mechazilla id ${mech.id}`);
    assert.equal(mech.padStyle, 'mechazilla');
    assert.ok(mech.parts.includes('catchTower') && mech.parts.includes('catchArms'));
    assert.ok(lz.id.startsWith('lz-'), `LZ id ${lz.id}`);
    assert.equal(lz.type, 'landingZone');
    assert.ok(ship.id.startsWith('asds-'), `ASDS id ${ship.id}`);
    assert.equal(ship.type, 'droneship');
    assert.equal(ship.positionMode, 'dynamic');
    assert.equal(ship.oceanAreaId, baseData.oceanAreas[0].id);
    assert.ok(Math.abs(ship.lat - baseData.oceanAreas[0].lat) < 1e-9, 'dynamic ship spawns at zone center lat');
    assert.ok(Math.abs(ship.lon - baseData.oceanAreas[0].lon) < 1e-9, 'dynamic ship spawns at zone center lon');
    assert.equal(store.listSites('launchPad').length, 5, '3 shipped pads + strongback + mechazilla');
    assert.equal(store.listSites('droneship').length, 2, 'shipped ship + new ASDS');

    // Dynamic smart placement: coords outside every ocean area snap to the selected zone center.
    const area = baseData.oceanAreas[0];
    const snapped = store.saveSite({
      ...ship,
      id: 'asds-snapped',
      lat: 10,
      lon: 10,
      positionMode: 'dynamic',
      oceanAreaId: area.id,
    });
    assert.equal(snapped.positionMode, 'dynamic');
    assert.ok(Math.abs(snapped.lat - area.lat) < 1e-9, `snapped lat ${snapped.lat}`);
    assert.ok(Math.abs(snapped.lon - area.lon) < 1e-9, `snapped lon ${snapped.lon}`);

    // Persisted storage reloads through loadSitesData and passes createSitesRegistry.
    assert.equal(backing.has(SITES_STORAGE_KEY), true);
    const loaded = loadSitesData(baseData, storage);
    assert.equal(loaded.sites.length, baseCount + 5);
    const reg = createSitesRegistry(loaded);
    assert.equal(reg.get(mech.id).padStyle, 'mechazilla');
    assert.equal(reg.get(strong.id).padStyle, 'strongback');
    assert.equal(reg.get(lz.id).type, 'landingZone');
    assert.equal(reg.get(ship.id).positionMode, 'dynamic');
    assert.equal(reg.get(snapped.id).oceanAreaId, area.id);
    assert.equal(reg.get(snapped.id).positionMode, 'dynamic');
    assert.ok(events.length >= 5, 'store notifies subscribers on mutations');

    // Corrupt or invalid override storage falls back safely to the shipped defaults.
    backing.set(SITES_STORAGE_KEY, '{not valid json');
    assert.equal(loadSitesData(baseData, storage).sites.length, baseData.sites.length);
    backing.set(SITES_STORAGE_KEY, JSON.stringify({ schema: 1, sites: [{ id: 'bad' }] }));
    assert.equal(loadSitesData(baseData, storage).sites.length, baseData.sites.length);

    // Ocean zone CRUD + orphan droneship deletion guard.
    const addedZone = store.saveOceanArea({
      id: 'ocean-pacific', name: 'Pacific Test', lat: 20, lon: -150, radius: 400000,
    });
    assert.equal(store.listOceanAreas().length, 2);
    assert.equal(store.listOceanAreas()[1].name, addedZone.name);
    assert.equal(store.listOceanAreas()[1].radius, 400000);
    assert.throws(() => store.deleteOceanArea(area.id), /orphan|outside/, 'deleting a zone containing droneships is blocked');
    assert.equal(store.deleteOceanArea('ocean-pacific').id, 'ocean-pacific');

    // Last launch pad deletion is protected.
    store.deleteSite(strong.id);
    store.deleteSite('launch-fh-fl');
    store.deleteSite('launch-starship-tx');
    store.deleteSite(mech.id);
    assert.throws(() => store.deleteSite('launch-f9-fl'), /last launch pad/);
    assert.equal(store.listSites('launchPad').length, 1);

    // JSON export/import round-trips and rejects invalid payloads.
    const exported = store.exportJson();
    const otherBacking = new Map();
    const otherStorage = {
      getItem(key) { return otherBacking.get(key) ?? null; },
      setItem(key, value) { otherBacking.set(key, String(value)); },
      removeItem(key) { otherBacking.delete(key); },
    };
    const other = createGroundStore({ baseData, storage: otherStorage });
    const imported = other.importJson(exported);
    assert.equal(imported.sites.length, store.listSites().length);
    assert.equal(other.listSites().length, store.listSites().length);
    assert.throws(() => other.importJson('{"schema": 1, "sites": [{}]}'), /sites\[0\]/);
    assert.throws(() => other.importJson('not-json'), /invalid JSON/);

    // Reset restores shipped defaults and clears persisted state.
    const reset = store.resetDefaults();
    assert.equal(reset.sites.length, baseData.sites.length);
    assert.equal(backing.has(SITES_STORAGE_KEY), false);
    assert.equal(store.listSites().length, baseData.sites.length);
  } finally {
    unsubscribe();
  }
});

// ---------------------------------------------------------------------------------------------------
// 10. ZADS Ground Control 3D stage: all four ground asset types, live controls and idempotent dispose.

test('S22 ZADS Ground Control 3D stage: strongback, Mechazilla, LZ and dynamic ASDS render, control and dispose', () => {
  const stage = createPadStage({ THREE, canvas: null, autoStart: false, reducedMotion: true });
  const samples = [
    {
      entry: {
        id: 'pad-strong', name: 'Strongback Pad', type: 'launchPad', padStyle: 'strongback',
        lat: 28.562, lon: -80.577, alt: 5, heading: 90,
        parts: ['tower', 'strongback', 'clamps', 'flameTrench'], compatibleVehicles: ['f9b5'],
      },
      assetType: 'strongback', padStyle: 'strongback', positionMode: 'fixed', dynamic: false,
    },
    {
      entry: {
        id: 'pad-mech', name: 'Mechazilla Pad', type: 'launchPad', padStyle: 'mechazilla',
        lat: 25.997, lon: -97.157, alt: 3, heading: 95,
        parts: ['launchMount', 'catchTower', 'catchArms'], compatibleVehicles: ['starship'],
      },
      assetType: 'mechazilla', padStyle: 'mechazilla', positionMode: 'fixed', dynamic: false,
    },
    {
      entry: {
        id: 'lz-test', name: 'Test LZ', type: 'landingZone',
        lat: 28.486, lon: -80.544, alt: 3, heading: 0,
        parts: ['landingPad'], compatibleVehicles: ['f9b5', 'fh'],
      },
      assetType: 'landingZone', padStyle: null, positionMode: 'fixed', dynamic: false,
    },
    {
      entry: {
        id: 'asds-dyn', name: 'Dynamic ASDS', type: 'droneship', positionMode: 'dynamic',
        oceanAreaId: 'ocean-atlantic-west', lat: 31, lon: -75, alt: 0, heading: 90,
        parts: ['deck', 'thrusters', 'octagrabber'], compatibleVehicles: ['f9b5'],
      },
      assetType: 'droneship', padStyle: null, positionMode: 'dynamic', dynamic: true,
    },
    {
      entry: {
        id: 'asds-fix', name: 'Fixed ASDS', type: 'droneship', positionMode: 'fixed',
        oceanAreaId: 'ocean-atlantic-west', lat: 31.2, lon: -75.2, alt: 0, heading: 45,
        parts: ['deck', 'thrusters', 'octagrabber'], compatibleVehicles: ['f9b5'],
      },
      assetType: 'droneship', padStyle: null, positionMode: 'fixed', dynamic: false,
    },
  ];

  let firstDispose = null;
  try {
    for (const sample of samples) {
      const state = stage.setSite(sample.entry);
      assert.equal(state.assetType, sample.assetType, `${sample.entry.id} asset type`);
      assert.equal(state.padStyle, sample.padStyle, `${sample.entry.id} pad style`);
      assert.equal(state.positionMode, sample.positionMode, `${sample.entry.id} position mode`);
      assert.equal(state.dynamicStationing, sample.dynamic, `${sample.entry.id} dynamic stationing flag`);
      assert.equal(state.hasRadarRing, sample.dynamic, `${sample.entry.id} radar ring visibility`);
      assert.equal(state.hasRenderer, true, 'single stub WebGLRenderer is created');
      assert.ok(state.meshCount > 0, `${sample.entry.id} builds ground geometry`);
      assert.equal(state.compass.ticks, 36, `${sample.entry.id} heading compass has 36 ticks`);
      assert.ok(
        Math.abs(state.headingRad - (sample.entry.heading * Math.PI) / 180) < 1e-9,
        `${sample.entry.id} heading converts from degrees`,
      );
      assert.equal(state.wireframe, false);
      assert.equal(state.autoSpin, false);
    }

    // Controls update state cleanly and invalid modes are ignored.
    assert.equal(stage.setLightMode('bright').lightMode, 'bright');
    assert.equal(stage.setLightMode('dim').lightMode, 'dim');
    assert.equal(stage.setLightMode('studio').lightMode, 'studio');
    assert.equal(stage.setLightMode('neon').lightMode, 'studio');
    assert.equal(stage.setWireframe(true).wireframe, true);
    assert.equal(stage.setWireframe(false).wireframe, false);
    assert.equal(stage.setAutoSpin(true).autoSpin, true);

    stage.orbitBy(24, -12);
    stage.zoomBy(-0.25);
    for (let i = 0; i < 8; i += 1) stage.update(0.016);
    const moved = stage.getState();
    assert.ok(moved.frameCount >= 8, 'update(dt) advances the stage simulation');
    assert.ok(Number.isFinite(moved.orbit.theta) && Number.isFinite(moved.orbit.radius), 'orbit stays finite');
    const beforeReset = moved.orbit.radius;
    const reset = stage.resetCamera();
    assert.ok(Number.isFinite(reset.orbit.radius) && reset.orbit.radius > 0, 'resetCamera restores a home view');
    assert.notEqual(reset.orbit.radius, beforeReset, 'resetCamera returns toward the preset radius');

    assert.equal(stage.render(), true, 'the stage renders on its single renderer');
    assert.ok(stage.renderer.renderCount >= 1, 'WebGLRenderer.render() is invoked');
    assert.deepEqual(stage.resize(1024, 640), { width: 1024, height: 640 });
    assert.equal(stage.getState().assetType, 'droneship');
  } finally {
    firstDispose = stage.dispose();
  }

  assert.equal(firstDispose, true, 'first dispose reports true');
  assert.equal(stage.getState().disposed, true, 'stage marks itself disposed');
  assert.doesNotThrow(() => stage.dispose(), 'dispose is idempotent');
  assert.equal(stage.dispose(), false, 'repeat dispose returns false');
  assert.equal(stage.render(), false, 'disposed stage refuses rendering');
  assert.equal(stage.setSite(samples[0].entry).disposed, true, 'disposed stage refuses remounts');
});

// ---------------------------------------------------------------------------------------------------
// 11. ZADS Ground Control UI shell: 4 tabs, preset CRUD, dynamic ASDS info, stage wiring and destroy.

test('S22 ZADS Ground Control UI shell: mounts 4 tabs, creates presets, persists and destroys', () => {
  const baseData = JSON.parse(readFileSync(new URL('../../data/sites.json', import.meta.url), 'utf8'));
  const backing = new Map();
  const storage = {
    getItem(key) { return backing.has(key) ? backing.get(key) : null; },
    setItem(key, value) { backing.set(key, String(value)); },
    removeItem(key) { backing.delete(key); },
  };
  const store = createGroundStore({ baseData, storage });
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  doc.body.append(root);
  const shell = mountBasesPage({ root, store, THREE });
  const buttonByText = (label) => {
    const found = root.querySelectorAll('button').find((button) => button.textContent.trim() === label);
    assert.ok(found, `button "${label}" exists`);
    return found;
  };
  try {
    const tabs = root.querySelectorAll('.bases-tab');
    assert.equal(tabs.length, 4, 'four Ground Control category tabs');
    assert.deepEqual(
      tabs.map((tab) => tab.textContent),
      ['Launch Pads', 'Landing Zones', 'ASDS Droneships', 'Ocean Zones'],
    );
    const links = root.querySelectorAll('a');
    assert.ok(links.some((link) => link.href === 'bases.html' && link.classList.contains('active')));
    assert.ok(links.some((link) => link.href === 'index.html'), 'brand links home');
    assert.ok(links.some((link) => link.href === 'fleet.html'), 'Vehicle Control link');
    assert.equal(shell.getState().hasStage, true, 'live 3D pad stage mounted');
    assert.equal(shell.getState().activeTab, 'launchPads');
    const basePads = store.listSites('launchPad').length;
    const baseLzs = store.listSites('landingZone').length;
    const baseShips = store.listSites('droneship').length;
    const baseZones = store.listOceanAreas().length;

    // Strongback + Mechazilla quick-create presets.
    buttonByText('+ Falcon Strongback Pad').click();
    assert.equal(store.listSites('launchPad').length, basePads + 1, 'strongback pad created');
    const strong = store.listSites('launchPad').at(-1);
    assert.equal(strong.padStyle, 'strongback');
    assert.equal(strong.custom, true);
    buttonByText('+ Mechazilla Catch Tower').click();
    assert.equal(store.listSites('launchPad').length, basePads + 2, 'mechazilla tower created');
    const mech = store.listSites('launchPad').at(-1);
    assert.equal(mech.padStyle, 'mechazilla');
    assert.ok(mech.parts.includes('catchArms'));
    assert.equal(shell.getState().selection.launchPads, mech.id, 'new preset becomes selected');
    assert.equal(root.querySelectorAll('.bases-item').length, basePads + 2, 'all pads listed');
    assert.equal(shell.padStage.getState().assetType, 'mechazilla', '3D stage follows selected pad');
    assert.ok(root.querySelectorAll('.bases-field-caption').some((node) => node.textContent.includes('contact plane')), 'contact height helper caption rendered');
    assert.ok(root.textContent.includes('Contact / Catch Height'), 'contact height input rendered');
    assert.ok(root.textContent.includes('+82.0 m AGL (85.0 m MSL)'), 'contact/catch KPI shows Mechazilla catch height');

    // Switch to Landing Zones and add one.
    tabs.find((tab) => tab.textContent === 'Landing Zones').click();
    assert.equal(shell.getState().activeTab, 'landingZones');
    buttonByText('+ New Landing Zone').click();
    assert.equal(store.listSites('landingZone').length, baseLzs + 1, 'landing zone created');
    assert.equal(shell.padStage.getState().assetType, 'landingZone', '3D stage follows selected LZ');

    // ASDS droneship: dynamic ocean mode info badge and stage radar ring.
    tabs.find((tab) => tab.textContent === 'ASDS Droneships').click();
    assert.equal(shell.getState().activeTab, 'droneships');
    buttonByText('+ New ASDS Droneship').click();
    assert.equal(store.listSites('droneship').length, baseShips + 1, 'ASDS droneship created');
    const ship = store.listSites('droneship').at(-1);
    assert.equal(ship.positionMode, 'dynamic');
    assert.ok(ship.oceanAreaId, 'dynamic ASDS attached to an ocean recovery zone');
    assert.equal(ship.custom, true);
    const info = root.querySelectorAll('div').find((node) => node.dataset?.role === 'dynamic-info');
    assert.ok(info, 'dynamic ocean mission guidance info badge is rendered');
    assert.notEqual(info.style.display, 'none');
    assert.equal(shell.padStage.getState().assetType, 'droneship');
    assert.equal(shell.padStage.getState().dynamicStationing, true);
    assert.equal(shell.padStage.getState().hasRadarRing, true, 'dynamic ASDS shows radar ring');

    // Ocean zone add via programmatic tab switch: auto-switches to Earth View.
    assert.equal(shell.setTab('oceanZones'), true);
    assert.equal(shell.setTab('not-a-tab'), false);
    assert.equal(shell.getState().viewMode, 'earth', 'Ocean Zones tab auto-switches to Earth View');
    assert.equal(shell.padStage.getState().viewMode, 'earth', 'pad stage enters earth view mode');
    assert.ok(shell.padStage.getState().globeMarkers >= store.listSites().length + store.listOceanAreas().length, 'globe renders pins + ocean caps');
    assert.ok(buttonByText('🏗 Asset 3D'), 'Asset 3D view toggle exists');
    assert.ok(buttonByText('🌍 Earth View'), 'Earth View toggle exists');
    assert.ok(root.textContent.includes('Ocean Surface (0 m)'), 'ocean zone KPI shows Ocean Surface');
    buttonByText('+ New Ocean Zone').click();
    assert.equal(store.listOceanAreas().length, baseZones + 1, 'ocean recovery zone created');

    // Stage controls toggle through the UI buttons.
    buttonByText('Wire').click();
    assert.equal(shell.getState().wireframe, true);
    buttonByText('🌙 Night').click();
    assert.equal(shell.getState().lightMode, 'night');
    assert.equal(shell.padStage.getState().lightMode, 'night');
    assert.equal(shell.getState().hasStage, true);
    assert.ok(buttonByText('☀ Studio'), 'Studio light button exists');
    assert.ok(buttonByText('☀ Bright'), 'Bright light button exists');
    assert.ok(!root.querySelectorAll('button').some((button) => button.textContent.trim() === '☾ Dim'), 'Dim button is hidden from UI');

    // Persisted overrides are visible to loadSitesData (SSOT shared with fleet/sim pages).
    const loaded = createSitesRegistry(loadSitesData(baseData, storage));
    assert.equal(loaded.get(mech.id).padStyle, 'mechazilla');
    assert.equal(loaded.get(ship.id).positionMode, 'dynamic');
    assert.equal(loaded.get(ship.id).oceanAreaId, ship.oceanAreaId);
  } finally {
    shell.destroy();
  }
  assert.equal(root.children.length, 0, 'destroy clears the mounted shell');
  assert.equal(root.classList.contains('bases-root'), false, 'destroy removes root class');
});


// ---------------------------------------------------------------------------------------------------
// 12. [ZADS-3B-UPGRADE] contactAltM / contactElevationM SSOT: defaults, elevation, round-trip & guards.

test('S22 ZADS contactAltM SSOT: defaults, contactElevationM, round-trip persistence and negative rejection', () => {
  const baseData = JSON.parse(readFileSync(new URL('../../data/sites.json', import.meta.url), 'utf8'));
  const baseReg = createSitesRegistry(baseData);
  assert.equal(baseReg.get('launch-f9-fl').contactAltM, 4.5, 'strongback default contactAltM 4.5 m');
  assert.equal(baseReg.get('launch-fh-fl').contactAltM, 4.5, 'strongback FH default contactAltM 4.5 m');
  assert.equal(baseReg.get('launch-starship-tx').contactAltM, 82.0, 'mechazilla default contactAltM 82.0 m');
  assert.equal(baseReg.get('lz-fl-1').contactAltM, 0.5, 'landing zone default contactAltM 0.5 m');
  assert.equal(baseReg.get('droneship-atlantic').contactAltM, 6.0, 'droneship default contactAltM 6.0 m');
  for (const id of ['launch-f9-fl', 'launch-starship-tx', 'lz-fl-1', 'droneship-atlantic']) {
    const site = baseReg.get(id);
    assert.ok(
      Math.abs(site.contactElevationM - (site.frame.alt + site.contactAltM)) < 1e-9,
      `${id} contactElevationM = frame.alt + contactAltM`,
    );
  }

  const backing = new Map();
  const storage = {
    getItem(key) { return backing.has(key) ? backing.get(key) : null; },
    setItem(key, value) { backing.set(key, String(value)); },
    removeItem(key) { backing.delete(key); },
  };
  const store = createGroundStore({ baseData, storage });
  const strong = store.createSiteFromPreset('strongbackPad');
  const mech = store.createSiteFromPreset('mechazillaPad');
  const lz = store.createSiteFromPreset('landingZone');
  const ship = store.createSiteFromPreset('droneship');
  assert.equal(strong.contactAltM, 4.5);
  assert.equal(mech.contactAltM, 82.0);
  assert.equal(lz.contactAltM, 0.5);
  assert.equal(ship.contactAltM, 6.0);

  // Custom contact height persists through storage and registry reload.
  const custom = store.saveSite({ ...strong, id: 'pad-custom-contact', contactAltM: 12.5 });
  assert.equal(custom.contactAltM, 12.5);
  const reloaded = createSitesRegistry(loadSitesData(baseData, storage));
  const savedSite = reloaded.get('pad-custom-contact');
  assert.equal(savedSite.contactAltM, 12.5, 'custom contactAltM round-trips through storage');
  assert.ok(
    Math.abs(savedSite.contactElevationM - (savedSite.frame.alt + 12.5)) < 1e-9,
    'reloaded contactElevationM tracks custom contactAltM',
  );

  // Zero is valid (surface-level landing pad).
  const zero = store.saveSite({ ...lz, id: 'lz-zero-contact', contactAltM: 0 });
  assert.equal(zero.contactAltM, 0);

  // Negative contact heights are rejected by both the registry and the store.
  assert.throws(
    () => createSitesRegistry({
      ...baseData,
      sites: [{ ...baseData.sites[0], id: 'bad-negative', contactAltM: -1 }],
    }),
    /contactAltM/,
    'registry rejects negative contactAltM',
  );
  assert.throws(
    () => store.saveSite({ ...strong, id: 'pad-bad-negative', contactAltM: -0.1 }),
    /contactAltM/,
    'store rejects negative contactAltM',
  );
  assert.equal(store.getSite('pad-bad-negative'), null, 'rejected negative save is not committed');
});

// ---------------------------------------------------------------------------------------------------
// 13. [ZADS-3B-UPGRADE] Earth globe mode, night floodlights, shadows and contact plane in pad-stage.

test('S22 ZADS Ground Control 3D stage upgrade: Earth globs pins/caps, night lights & shadows, contact plane & Mechazilla carriage', () => {
  const stage = createPadStage({ THREE, canvas: null, autoStart: false, reducedMotion: true });
  try {
    // Defaults and custom contact heights drive the contact-plane ring + Mechazilla carriage.
    let state = stage.setSite({
      id: 'pad-strong', name: 'Strongback Pad', type: 'launchPad', padStyle: 'strongback',
      lat: 28.562, lon: -80.577, alt: 5, heading: 90, parts: ['tower', 'strongback', 'clamps', 'flameTrench'],
    });
    assert.equal(state.contactAltM, 4.5);
    assert.equal(state.contactPlaneY, 4.5, 'strongback default contact plane at 4.5 m');

    state = stage.setSite({
      id: 'pad-mech', name: 'Mechazilla Pad', type: 'launchPad', padStyle: 'mechazilla',
      lat: 25.997, lon: -97.157, alt: 3, heading: 95, parts: ['launchMount', 'catchTower', 'catchArms'],
    });
    assert.equal(state.contactAltM, 82.0);
    assert.equal(state.contactPlaneY, 82.0);
    assert.equal(state.carriageY, 82.0, 'Mechazilla carriage aligns to default catch height');

    state = stage.setSite({
      id: 'pad-mech-custom', name: 'Mechazilla Custom', type: 'launchPad', padStyle: 'mechazilla',
      lat: 25.997, lon: -97.157, alt: 3, heading: 95, contactAltM: 65, parts: ['launchMount', 'catchTower', 'catchArms'],
    });
    assert.equal(state.contactAltM, 65);
    assert.equal(state.contactPlaneY, 65, 'contact plane follows custom contactAltM');
    assert.equal(state.carriageY, 65, 'Mechazilla carriage follows custom catch height');

    state = stage.setSite({
      id: 'pad-mech-clamp', name: 'Mechazilla High', type: 'launchPad', padStyle: 'mechazilla',
      lat: 25.997, lon: -97.157, alt: 3, heading: 95, contactAltM: 150, parts: ['launchMount', 'catchTower', 'catchArms'],
    });
    assert.equal(state.contactPlaneY, 150, 'contact plane keeps exact contactAltM');
    assert.equal(state.carriageY, 100, 'Mechazilla carriage is clamped to the 20..100 m catch band');

    state = stage.setSite({
      id: 'lz-default', name: 'LZ Default', type: 'landingZone',
      lat: 28.486, lon: -80.544, alt: 3, heading: 0, parts: ['landingPad'],
    });
    assert.equal(state.contactAltM, 0.5);
    assert.equal(state.contactPlaneY, 0.5);

    state = stage.setSite({
      id: 'asds-night', name: 'ASDS Night', type: 'droneship', positionMode: 'dynamic',
      lat: 31, lon: -75, alt: 0, heading: 90, contactAltM: 9.25, parts: ['deck', 'thrusters', 'octagrabber'],
    });
    assert.equal(state.contactAltM, 9.25);
    assert.equal(state.contactPlaneY, 9.25, 'ASDS deck contact plane follows custom contactAltM');
    assert.ok(state.siteLights >= 4, `ASDS mounts real floodlight fixtures (${state.siteLights})`);

    // Night lighting mode powers bulbs & floodlights far above bright/daytime levels.
    const bright = stage.setLightMode('bright');
    const night = stage.setLightMode('night');
    assert.equal(night.lightMode, 'night');
    assert.equal(night.padLightScale, 1.0);
    assert.equal(night.bulbEmissive, 3.2);
    assert.ok(night.maxBulbEmissive > bright.maxBulbEmissive, 'night bulb emissive exceeds bright mode');
    assert.ok(night.maxBulbEmissive > 3, `night bulbs glow strongly (${night.maxBulbEmissive})`);
    assert.equal(stage.renderer.shadowMap.enabled, true, 'real shadow maps enabled');
    assert.equal(stage.renderer.shadowMap.type, THREE.PCFSoftShadowMap, 'PCFSoftShadowMap selected');
    assert.ok(stage.scene.children.some((node) => node && node.castShadow === true), 'shadow-casting key light mounted');
    assert.equal(stage.setLightMode('dim').lightMode, 'dim', 'dim remains accepted as alias preset');
    assert.equal(stage.setLightMode('night').lightMode, 'night');

    // Earth View: globe + every site pin + curved ocean spherical caps + focusLatLon slew.
    const earth = stage.setViewMode('earth');
    assert.equal(earth.viewMode, 'earth');
    stage.update(0.016);
    const earthState = stage.getState();
    assert.equal(earthState.viewMode, 'earth');
    assert.equal(stage.scene.fog, null, 'linear fog disabled in Earth View');
    assert.ok(Math.abs(earthState.orbit.radius - 255) < 1e-6, `Earth View radius 255 (got ${earthState.orbit.radius})`);
    const globeRoot = stage.scene.children.find((child) => child.name === 'earth-globe-root');
    const assetRoot = stage.scene.children.find((child) => child.name === 'ground-asset-root');
    assert.ok(globeRoot && globeRoot.visible, 'globe root visible in Earth View');
    assert.ok(assetRoot && assetRoot.visible === false, 'asset root hidden in Earth View');

    const globe = stage.setGlobeData({
      sites: SITES.sites,
      oceanAreas: SITES.oceanAreas,
      selectedId: 'droneship-atlantic',
      selectedKind: 'site',
    });
    assert.equal(globe.globePins, SITES.sites.length, 'every launch pad / LZ / ASDS has a globe pin');
    assert.equal(globe.globeOceanCaps, SITES.oceanAreas.length, 'every ocean recovery zone has a curved spherical cap');
    assert.equal(globe.globeMarkers, SITES.sites.length + SITES.oceanAreas.length);
    assert.ok(globe.globeMarkers > 0);

    const focused = stage.focusLatLon(31, -75);
    assert.ok(Number.isFinite(focused.orbit.theta) && Number.isFinite(focused.orbit.phi));
    const lat = (31 * Math.PI) / 180;
    const lon = (-75 * Math.PI) / 180;
    const nx = Math.cos(lat) * Math.cos(lon);
    const ny = Math.sin(lat);
    const nz = -Math.cos(lat) * Math.sin(lon);
    for (let i = 0; i < 6; i += 1) stage.update(0.016);
    const focusedState = stage.getState();
    assert.ok(Math.abs(focusedState.orbit.theta - Math.atan2(nx, nz)) < 1e-6, 'focusLatLon theta matches lat/lon normal');
    assert.ok(Math.abs(focusedState.orbit.phi - Math.acos(ny)) < 1e-6, 'focusLatLon phi matches lat/lon normal');

    // Earth View zoom clamps to 128..460 m radius.
    stage.zoomBy(50);
    for (let i = 0; i < 4; i += 1) stage.update(0.016);
    assert.equal(stage.getState().orbit.radius, 460, 'Earth View zoom max clamp 460');
    stage.zoomBy(-50);
    for (let i = 0; i < 4; i += 1) stage.update(0.016);
    assert.equal(stage.getState().orbit.radius, 128, 'Earth View zoom min clamp 128');

    // Back to Asset 3D restores asset visibility and home camera.
    const asset = stage.setViewMode('asset');
    stage.update(0.016);
    assert.equal(asset.viewMode, 'asset');
    assert.equal(stage.getState().viewMode, 'asset');
    assert.equal(stage.setViewMode('not-a-mode').viewMode, 'asset');
    assert.ok(assetRoot.visible, 'asset root visible again in Asset 3D');
    assert.ok(!globeRoot.visible, 'globe hidden in Asset 3D');
    assert.ok(stage.getState().orbit.radius > 0 && Number.isFinite(stage.getState().orbit.radius));
  } finally {
    stage.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------
// 14. [ZADS-3B-UPGRADE] Simulator scenery auto night-time floodlights driven by earthSky dayFactor.

test('S22 ZADS scenery auto night-time floodlights: nightFactor & activeLights follow dayFactor', () => {
  const sc = scenario('pad-ready');
  const body = sc.body;
  const origin = {
    eciToRenderPos(out) { out[0] = 0; out[1] = 0; out[2] = 0; },
    eciDirToRenderDir(out, dir) { out[0] = dir[0]; out[1] = dir[1]; out[2] = dir[2]; },
  };
  const manager = createSceneryManager({ THREE, scene: new Scene(), sites: SITES });
  try {
    const day = manager.update(sc.sim, body, origin, { dayFactor: 1.0 });
    assert.ok(day.visible, 'scenery visible on the pad');
    assert.equal(day.nightFactor, 0, 'full daylight -> nightFactor 0');
    assert.equal(day.activeLights, 0, 'no floodlights active in daylight');

    const twilight = manager.update(sc.sim, body, origin, { dayFactor: 0.45 });
    assert.equal(twilight.nightFactor, 0, 'dusk threshold dayFactor 0.45 keeps lights off');
    assert.equal(twilight.activeLights, 0);

    const dusk = manager.update(sc.sim, body, origin, { dayFactor: 0.3 });
    assert.ok(dusk.nightFactor > 0 && dusk.nightFactor < 1, 'twilight ramps nightFactor smoothly');
    assert.ok(dusk.activeLights > 0, 'floodlights switch on below the 0.45 dusk threshold');

    const night = manager.update(sc.sim, body, origin, { dayFactor: 0.0 });
    assert.ok(night.nightFactor > 0.9, `nightFactor at full night (${night.nightFactor})`);
    assert.ok(night.activeLights >= dusk.activeLights, 'full night keeps all nearby site floodlights ON');
    assert.ok(night.activeLights >= 14, `multiple floodlights active across sites (${night.activeLights})`);

    let maxBulbEmissive = 0;
    manager.getSiteGroup('launch-f9-fl').traverse?.((node) => {
      if (node.material && typeof node.material.emissiveIntensity === 'number') {
        maxBulbEmissive = Math.max(maxBulbEmissive, node.material.emissiveIntensity);
      }
    });
    assert.ok(maxBulbEmissive > 3, `night floodlight bulbs glow emissively (${maxBulbEmissive})`);

    const daylightFallback = manager.update(sc.sim, body, origin);
    assert.equal(daylightFallback.nightFactor, 0, 'missing dayFactor defaults to daylight');
    assert.equal(daylightFallback.activeLights, 0);
  } finally {
    manager.dispose();
  }
});
