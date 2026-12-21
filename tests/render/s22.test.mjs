// S22 Frontier: 1:1 photorealistic Falcon 9 fidelity tiers, Mach-diamond/vacuum plumes, high-fidelity
// Earth + clouds + terminator atmosphere, the S21 UX polish, and the Milestone M1 end-to-end smoke test.
//
// Everything runs headless on the shared zero-dependency Three.js stub. Procedural canvas textures
// fall back to `null` without a DOM, so the geometry/anatomy assertions are deterministic.
import { test, assert } from '../harness.mjs';
import { AIR, TICKS } from '../../src/config/constants.js';
import { hashState } from '../../src/sim/state.js';
import { createScenario } from '../../src/sim/scenarios.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';
import { buildOne, loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { createEphemeris } from '../../src/world/ephemeris.js';
import { createRenderEngine } from '../../src/render/scene.js';
import { buildVehicleMesh } from '../../src/render/vehicle-mesh.js';
import { createPlumeManager } from '../../src/render/plume.js';
import { createSceneryManager } from '../../src/render/scenery.js';
import { createShowcaseStage } from '../../src/render/showcase-stage.js';
import { createComponentStage } from '../../src/render/component-stage.js';
import { createHangarStage } from '../../src/render/hangar-stage.js';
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
