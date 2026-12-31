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
import { buildVehicleMesh } from '../../src/render/models/vehicle-mesh.js';
import { createPlumeManager } from '../../src/render/plume/plume.js';
import { createSceneryManager } from '../../src/render/scenery.js';
import { createShowcaseStage } from '../../src/render/stages/showcase-stage.js';
import { createComponentStage } from '../../src/render/stages/component-stage.js';
import { createHangarStage } from '../../src/render/stages/hangar-stage.js';
import { createPadStage } from '../../src/render/stages/pad-stage.js';
import { mountBasesPage } from '../../src/ui/bases/bases-shell.js';
import { resolveQuality } from '../../src/render/quality.js';
import { createHullTextures, createEarthTextures, createCloudTexture } from '../../src/render/textures.js';
import { createFleetStore, loadLaunchHandoff, createControllerFromHandoff } from '../../src/ui/fleet/mission-store.js';
import { createMissionController } from '../../src/ui/controller.js';
import { mountMinimalShell } from '../../src/ui/minimal-shell.js';
import { mountControlRoom } from '../../src/ui/dom-shell.js';
import { createPanelRegistry } from '../../src/ui/panel-registry.js';
import { createLayoutManager } from '../../src/ui/layouts.js';
import { registerDefaultPanels } from '../../src/ui/panels/index.js';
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
// 4b. Shared ground-asset SSOT: scenery + pad-stage both consume ground-assets builders.

test('S22 shared ground-assets SSOT: scenery builds berm, shelter, blast buttress and FSS; Mechazilla has zero F9 clutter', () => {
  const scenerySrc = readFileSync(new URL('../../src/render/scenery.js', import.meta.url), 'utf8');
  const padSrc = readFileSync(new URL('../../src/render/stages/pad-stage.js', import.meta.url), 'utf8');
  const assetsSrc = readFileSync(new URL('../../src/render/models/ground-assets.js', import.meta.url), 'utf8');
  for (const [name, src] of [['scenery.js', scenerySrc], ['pad-stage.js', padSrc]]) {
    assert.match(src, /from\s+['"](?:\.|\.\.)\/models\/ground-assets\.js['"]/, `${name} imports the shared ground-assets module`);
    assert.match(src, /GROUND_ASSET_BUILDERS/, `${name} delegates to GROUND_ASSET_BUILDERS`);
  }
  assert.ok(!/from\s+['"]three['"]/.test(assetsSrc), 'ground-assets.js has no top-level three import');

  const manager = createSceneryManager({ THREE, scene: new Scene(), sites: SITES });
  try {
    const namesOf = (group) => {
      const found = [];
      group.traverse?.((node) => { if (node?.name) found.push(node.name); });
      return found;
    };

    const lz = manager.getSiteGroup('lz-fl-1');
    const lzNames = namesOf(lz);
    assert.equal(lzNames.filter((name) => name === 'lz-blast-berm').length, 7, 'LZ concrete blast berm has 7 arc segments');
    assert.ok(lzNames.includes('lz-telemetry-shelter'), 'LZ has a telemetry shelter');
    assert.equal(lzNames.filter((name) => name === 'lz-hazard-ring-segment').length, 24, 'LZ has 24 alternating hazard segments');
    assert.ok(lzNames.includes('lz-bullseye-ring'), 'LZ has painted inner bullseye ring');

    const mech = manager.getSiteGroup('launch-starship-tx');
    const mechNames = namesOf(mech);
    assert.ok(mechNames.includes('olm-blast-buttress'), 'Mechazilla OLM has the sloped concrete blast buttress');
    assert.ok(mechNames.includes('olm-table-ring'), 'Mechazilla OLM has a hollow circular launch table ring');
    assert.equal(mechNames.filter((name) => name === 'hold-down-clamp').length, 0, 'Mechazilla has zero Falcon clamps');
    assert.equal(mechNames.filter((name) => name === 'hortonsphere').length, 0, 'Mechazilla has zero tank farm spheres');
    assert.equal(mechNames.filter((name) => name === 'lightning-mast').length, 0, 'Mechazilla has zero lightning masts');
    assert.equal(mechNames.filter((name) => name === 'tank-plinth').length, 0, 'Mechazilla has no tank farm plinths');
    assert.equal(mech.userData.parts.clamps.length, 0, 'Mechazilla parts.clamps stay empty');
    assert.equal(mech.userData.parts.tankFarm.children.length, 0, 'Mechazilla tank farm has no geometry');

    const heavy = manager.getSiteGroup('launch-fh-fl');
    const heavyNames = namesOf(heavy);
    assert.ok(heavyNames.includes('fss-tower'), 'LC-39A heavy pad includes the FSS tower');
    assert.ok(heavyNames.includes('crew-access-arm'), 'FSS includes the parked Crew Access Arm');
    assert.ok(heavyNames.includes('white-room-bridge'), 'Crew Access Arm includes the white-room bridge');
    const heavyParts = heavy.userData.parts;
    assert.equal(heavyParts.fssTower.position.x, 19.5);
    assert.equal(heavyParts.fssTower.position.z, -10.5);
    assert.equal(heavyParts.clamps.length, 12, 'LC-39A heavy pad has 12 hold-down clamps');
    assert.equal(heavyParts.mountRings.length, 3, 'LC-39A heavy pad has 3 booster mount rings');
    assert.equal(heavyParts.strongback.position.x, 0, 'heavy strongback sits parallel behind all 3 cores');
    assert.equal(heavyParts.strongback.position.z, -7.6);
    const alignment = heavy.children.find((child) => child.name === 'heavy-pad-alignment');
    assert.ok(alignment, 'heavy pad has an inner alignment group');
    assert.ok(Math.abs(alignment.rotation.y + Math.PI / 2) < 1e-9, 'heavy pad inner frame rotates -90 deg');
    assert.ok(heavyNames.includes('umbilical-cradle-arm'));
    // Droneship retains full deck kit without studio-only ocean/radar ring in scenery.
    const ship = manager.getSiteGroup('droneship-atlantic');
    const shipNames = namesOf(ship);
    assert.ok(!shipNames.includes('atlantic-ocean'), 'scenery droneship has no studio ocean disc');
    assert.ok(!shipNames.includes('dynamic-stationing-radar'), 'scenery droneship has no Ground Control radar ring');
    assert.equal(ship.userData.parts.blastWalls.length, 2, 'droneship has bow and stern blast walls');
    assert.equal(ship.userData.parts.thrusters.length, 4, 'droneship has 4 azimuth thruster pods');
    assert.equal(ship.userData.parts.wingRibs.length, 24, 'droneship has 12 wing-wall ribs per side');
  } finally {
    manager.dispose();
  }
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
  assert.equal(result.url, 'simulation.html?launch=1');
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
    const baseNodes = (id) => {
      const found = [];
      stage.getBaseGroup(id).traverse((node) => { found.push(node); });
      return found;
    };
    const lcNodes = baseNodes('lc-39a');
    const lcNames = lcNodes.map((node) => node.name).filter(Boolean);
    assert.ok(lcNames.includes('lightning-mast'), 'LC-39A has lightning masts');
    assert.ok(lcNames.includes('transporter-erector'), 'LC-39A has a strongback');
    const lcStrongback = lcNodes.find((node) => node.name === 'transporter-erector');
    assert.ok(Math.abs(lcStrongback.position.x + 6.1) < 1e-9, 'LC-39A normal strongback stays at x = -6.1');

    const padNodes = baseNodes('pad-39a-h');
    const padNames = padNodes.map((node) => node.name).filter(Boolean);
    assert.ok(padNames.includes('fss-tower'), 'Pad 39A-H includes the LC-39A Fixed Service Structure');
    const heavyStrongback = padNodes.find((node) => node.name === 'transporter-erector');
    assert.ok(heavyStrongback, 'Pad 39A-H has a transporter-erector strongback');
    assert.ok(Math.abs(heavyStrongback.position.x) < 1, `heavy strongback is parallel to the core line (x=${heavyStrongback.position.x})`);
    assert.ok(heavyStrongback.position.z < -5, `heavy strongback sits behind all 3 cores (z=${heavyStrongback.position.z})`);
    assert.ok(
      padNodes.filter((node) => node.name === 'umbilical-cradle-arm').some((node) => node.position.z > 0),
      'heavy strongback umbilical arms reach +Z toward the centre core',
    );
    assert.equal(padNames.filter((name) => name === 'hold-down-clamp').length, 12, 'Pad 39A-H has 12 heavy clamps (4 per core)');
    assert.equal(padNames.filter((name) => name === 'heavy-mount-ring').length, 3, 'Pad 39A-H has 3 booster mount rings');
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
    const heavy = store.createSiteFromPreset('heavyStrongbackPad');
    const mech = store.createSiteFromPreset('mechazillaPad');
    const lz = store.createSiteFromPreset('landingZone');
    const ship = store.createSiteFromPreset('droneship');

    assert.ok(strong.id.startsWith('pad-'), `strongback id ${strong.id}`);
    assert.equal(strong.type, 'launchPad');
    assert.equal(strong.padStyle, 'strongback');
    assert.equal(strong.custom, true);
    assert.ok(heavy.id.startsWith('heavy-pad-'), `heavy id ${heavy.id}`);
    assert.equal(heavy.padStyle, 'heavy-strongback');
    assert.deepEqual([...heavy.parts], ['tower', 'fssTower', 'strongback', 'clamps', 'flameTrench']);
    assert.deepEqual([...heavy.compatibleVehicles], ['fh', 'f9b5']);
    assert.equal(heavy.alt, 5);
    assert.equal(heavy.heading, 90);
    assert.equal(heavy.contactAltM, 4.5);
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
    assert.equal(store.listSites('launchPad').length, 7, '4 shipped pads + strongback + heavy + mechazilla');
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
    assert.equal(loaded.sites.length, baseCount + 6);
    const reg = createSitesRegistry(loaded);
    assert.equal(reg.get(mech.id).padStyle, 'mechazilla');
    assert.equal(reg.get(strong.id).padStyle, 'strongback');
    assert.equal(reg.get(heavy.id).padStyle, 'heavy-strongback');
    assert.equal(reg.get(lz.id).type, 'landingZone');
    assert.equal(reg.get(ship.id).positionMode, 'dynamic');
    assert.equal(reg.get(snapped.id).oceanAreaId, area.id);
    assert.equal(reg.get(snapped.id).positionMode, 'dynamic');
    assert.ok(events.length >= 6, 'store notifies subscribers on mutations');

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
    store.deleteSite(heavy.id);
    store.deleteSite('launch-fh-fl');
    store.deleteSite('launch-f9-fl');
    store.deleteSite('launch-starship-tx');
    store.deleteSite(mech.id);
    assert.throws(() => store.deleteSite('launch-f9-ca'), /last launch pad/);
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
        id: 'pad-heavy', name: 'LC-39A Heavy', type: 'launchPad', padStyle: 'heavy-strongback',
        lat: 28.608, lon: -80.604, alt: 5, heading: 90,
        parts: ['tower', 'fssTower', 'strongback', 'clamps', 'flameTrench'], compatibleVehicles: ['fh', 'f9b5'],
      },
      assetType: 'heavy-strongback', padStyle: 'heavy-strongback', positionMode: 'fixed', dynamic: false,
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

      const sceneNames = [];
      stage.scene.traverse?.((node) => { if (node?.name) sceneNames.push(node.name); });
      if (sample.entry.id === 'pad-mech') {
        assert.ok(sceneNames.includes('olm-blast-buttress'), 'Mechazilla OLM has the concrete blast buttress');
        assert.equal(sceneNames.filter((name) => name === 'hold-down-clamp').length, 0, 'Mechazilla has zero Falcon clamps');
        assert.equal(sceneNames.filter((name) => name === 'hortonsphere').length, 0, 'Mechazilla has zero tank farm spheres');
        assert.equal(sceneNames.filter((name) => name === 'lightning-mast').length, 0, 'Mechazilla has zero lightning masts');
      } else if (sample.entry.id === 'pad-heavy') {
        assert.ok(sceneNames.includes('fss-tower'), 'LC-39A heavy pad includes the FSS tower');
        assert.equal(sceneNames.filter((name) => name === 'hold-down-clamp').length, 12, 'heavy pad has 12 clamps');
      } else if (sample.entry.id === 'lz-test') {
        assert.ok(sceneNames.includes('lz-blast-berm'), 'LZ has the 7-segment concrete blast berm');
        assert.ok(sceneNames.includes('lz-telemetry-shelter'), 'LZ has the telemetry shelter');
        assert.ok(sceneNames.includes('lz-target-ring'), 'LZ has the painted target ring');
      } else if (sample.entry.id === 'pad-strong') {
        assert.ok(sceneNames.includes('hortonsphere'), 'strongback pad includes the Hortonsphere tank farm');
      }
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

    // Strongback + LC-39A heavy + Mechazilla quick-create presets.
    buttonByText('+ Falcon Strongback Pad').click();
    assert.equal(store.listSites('launchPad').length, basePads + 1, 'strongback pad created');
    const strong = store.listSites('launchPad').at(-1);
    assert.equal(strong.padStyle, 'strongback');
    assert.equal(strong.custom, true);
    buttonByText('+ LC-39A Heavy Pad').click();
    assert.equal(store.listSites('launchPad').length, basePads + 2, 'LC-39A heavy pad created');
    const heavy = store.listSites('launchPad').at(-1);
    assert.equal(heavy.padStyle, 'heavy-strongback');
    assert.ok(heavy.parts.includes('fssTower'));
    assert.equal(shell.getState().selection.launchPads, heavy.id, 'new heavy preset becomes selected');
    assert.equal(shell.padStage.getState().assetType, 'heavy-strongback', '3D stage builds the LC-39A heavy pad');
    assert.ok(root.textContent.includes('LC-39A Heavy Pad'), 'heavy pad label rendered');
    assert.ok(root.textContent.includes('LC-39A Heavy Strongback'), 'padStyle option rendered');
    buttonByText('+ Mechazilla Catch Tower').click();
    assert.equal(store.listSites('launchPad').length, basePads + 3, 'mechazilla tower created');
    const mech = store.listSites('launchPad').at(-1);
    assert.equal(mech.padStyle, 'mechazilla');
    assert.ok(mech.parts.includes('catchArms'));
    assert.equal(shell.getState().selection.launchPads, mech.id, 'new preset becomes selected');
    assert.equal(root.querySelectorAll('.bases-item').length, basePads + 3, 'all pads listed');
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
  assert.equal(baseReg.get('launch-f9-ca').contactAltM, 4.5, 'SLC-4E strongback default contactAltM 4.5 m');
  assert.equal(baseReg.get('launch-fh-fl').contactAltM, 4.5, 'heavy-strongback FH default contactAltM 4.5 m');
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
  const heavy = store.createSiteFromPreset('heavyStrongbackPad');
  const mech = store.createSiteFromPreset('mechazillaPad');
  const lz = store.createSiteFromPreset('landingZone');
  const ship = store.createSiteFromPreset('droneship');
  assert.equal(strong.contactAltM, 4.5);
  assert.equal(heavy.contactAltM, 4.5);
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

// ---------------------------------------------------------------------------------------------------
// 15. [ZADS-4] True lightweight Planet View: local layers hidden, globe blips shown, restored on local.

test('S22 ZADS lightweight Planet View: culls local layers, shows orbit/markers/body blips and restores local', () => {
  const sc = scenario('pad-ready');
  const engine = makeEngine({ quality: 'high' });
  try {
    engine.setFocusBody(sc.body.id);
    engine.setViewMode('local');
    engine.sync(sc.sim, sc.session);
    assert.equal(engine.getStats().viewMode, 'local');
    assert.equal(engine.getStats().lightweightPlanetActive, false, 'local view is not lightweight planet mode');
    assert.equal(engine.vehicles.group.visible, true, 'vehicle layer visible in local view');
    assert.equal(engine.plumes.group.visible, true, 'plume layer visible in local view');
    assert.equal(engine.scenery.group.visible, true, 'scenery layer visible in local view');
    assert.equal(engine.overlays.group.visible, true, 'overlay layer visible in local view');
    assert.equal(engine.renderer.shadowMap.enabled, true, 'shadows follow quality in local view');
    assert.equal(engine.planetView.bodyMarkerGroup.visible, false, 'body blips hidden in local view');

    engine.setViewMode('planet');
    const stats = engine.sync(sc.sim, sc.session);
    assert.equal(stats.viewMode, 'planet');
    assert.equal(stats.lightweightPlanetActive, true, 'lightweight planet fast-path active');
    assert.equal(stats.bodiesRendered, sc.sim.state.bodies.size, 'planet frame reports live body count');
    assert.equal(engine.vehicles.group.visible, false, 'vehicle layer hidden in planet view');
    assert.equal(engine.plumes.group.visible, false, 'plume layer hidden in planet view');
    assert.equal(engine.scenery.group.visible, false, 'scenery layer hidden in planet view');
    assert.equal(engine.overlays.group.visible, false, 'overlay layer hidden in planet view');
    assert.equal(engine.renderer.shadowMap.enabled, false, 'shadow maps disabled in planet view');
    assert.equal(engine.planetView.orbitGroup.visible, true, 'planet orbit lines visible');
    assert.equal(engine.planetView.markerGroup.visible, true, 'planet markers visible');
    assert.equal(engine.planetView.trailGroup.visible, true, 'planet trails visible');
    assert.equal(engine.planetView.bodyMarkerGroup.visible, true, 'body blip group visible');
    assert.equal(engine.planetView.bodyMarkerGroup.name, 'planet-body-markers');

    const dots = engine.planetView.bodyMarkerGroup.children.filter((node) => node.name === 'planet-body-dot');
    assert.equal(dots.length, sc.sim.state.bodies.size, 'one body blip per live body');
    assert.ok(dots.every((dot) => dot.visible === true), 'all body blips visible in planet view');
    const focusDot = dots.find((dot) => dot.userData?.bodyId === sc.body.id);
    assert.ok(focusDot, 'focus body has a blip');
    assert.equal(focusDot.material.color, 0x35d6ff, 'focus body blip is cyan');
    assert.ok(focusDot.scale.x >= 12000, `blip scale floor ${focusDot.scale.x}`);
    assert.equal(engine.planetView.getStats().bodyDotsVisible, true);
    assert.ok(engine.planetView.getStats().bodyMarkers >= 1);

    // Back to local: all heavy layers, shadows and blip group state restore immediately.
    engine.setViewMode('local');
    const restored = engine.sync(sc.sim, sc.session);
    assert.equal(restored.lightweightPlanetActive, false);
    assert.equal(engine.vehicles.group.visible, true, 'vehicle layer restored');
    assert.equal(engine.plumes.group.visible, true, 'plume layer restored');
    assert.equal(engine.scenery.group.visible, true, 'scenery layer restored');
    assert.equal(engine.overlays.group.visible, true, 'overlay layer restored');
    assert.equal(engine.renderer.shadowMap.enabled, Boolean(engine.quality.shadows), 'shadows restored to quality state');
    assert.equal(engine.planetView.bodyMarkerGroup.visible, false, 'body blips hidden again');
  } finally {
    engine.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------
// 16. [ZADS-4] Auto-Planet-View numeric fast forward: planet switch, trail samples, completion/restore.

test('S22 ZADS fast-forward: auto Planet View switches, records trail samples, completes and restores local', async () => {
  const sc = scenario('pad-ready');
  const engine = makeEngine({ quality: 'medium' });
  try {
    const controller = createMissionController({ scenario: sc, renderEngine: engine });
    engine.setFocusBody(sc.body.id);
    engine.setViewMode('local');
    engine.sync(sc.sim, sc.session);
    assert.equal(controller.getUiState().viewMode, 'local');
    assert.equal(controller.getUiState().fastForwarding, false);

    const progressEvents = [];
    let planetDuringRun = false;
    let forwardingDuringRun = false;
    const result = await controller.runFastForward({
      seconds: 15,
      autoPlanetView: true,
      onProgress: (info) => {
        progressEvents.push({ ...info });
        if (engine.getViewMode() === 'planet') planetDuringRun = true;
        if (controller.getUiState().fastForwarding) forwardingDuringRun = true;
        assert.equal(controller.getUiState().viewMode, 'planet', 'auto Planet View is active mid-warp');
      },
    });

    assert.equal(result.stoppedBy, 'ticks', 'fast-forward completes on its tick budget');
    assert.equal(result.ticksRun, TICKS(15), 'all requested ticks ran');
    assert.equal(planetDuringRun, true, 'auto Planet View switched to planet during fast-forward');
    assert.equal(forwardingDuringRun, true, 'fastForwarding flag exposed during progress');
    assert.ok(progressEvents.length >= 1, 'progress callbacks fired');
    assert.ok(progressEvents[progressEvents.length - 1].fraction >= 0.999, 'final progress reaches 100%');
    assert.ok(progressEvents.some((info) => info.targetS === 15 && info.elapsedS > 0), 'progress reports elapsed vs target seconds');
    assert.ok(engine.planetView.getTrailSamples(sc.body.id).length >= 1, 'planet trail samples recorded during warp');

    assert.equal(engine.getViewMode(), 'local', 'local view restored after fast-forward');
    assert.equal(controller.getUiState().viewMode, 'local');
    assert.equal(controller.getUiState().fastForwarding, false, 'fastForwarding clears in finally');
    assert.equal(controller.getUiState().fastForwardProgress.fraction, 1, 'final progress exposed in UI state');
    assert.equal(engine.vehicles.group.visible, true, 'local layers restored after warp');
  } finally {
    engine.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------
// 17. [ZADS-4B] Showcase night-mode floodlight hoods never self-shadow; searchlights exist.

test('S22 ZADS-4B showcase night lighting: hoods/bulbs never cast shadows, upward searchlights present', () => {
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
    stage.setLightMode('night');
    assert.equal(stage.getState().lightMode, 'night');
    for (const base of stage.listBases()) {
      const group = stage.getBaseGroup(base.id);
      const nodes = [];
      group.traverse((node) => { nodes.push(node); });
      const hoods = nodes.filter((node) => node.name === 'showcase-floodlight-hood');
      const bulbs = nodes.filter((node) => node.name === 'showcase-floodlight-bulb');
      const searchlights = nodes.filter((node) => node.userData?.role === 'searchlight');
      assert.ok(hoods.length > 0, `${base.id}: floodlight hoods exist`);
      assert.ok(bulbs.length > 0, `${base.id}: floodlight bulbs exist`);
      assert.ok(hoods.every((hood) => hood.castShadow === false), `${base.id}: hoods never cast shadows`);
      assert.ok(hoods.every((hood) => hood.receiveShadow === false), `${base.id}: hoods never receive shadows`);
      assert.ok(bulbs.every((bulb) => bulb.castShadow === false), `${base.id}: bulbs never cast shadows`);
      assert.ok(searchlights.length >= 2, `${base.id}: upward pad searchlights exist (${searchlights.length})`);
      assert.ok(searchlights.every((light) => light.userData?.aimY > 40), `${base.id}: searchlights aim upward`);
    }
  } finally {
    stage.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------
// 18. [ZADS-4B] Control room shell mounts HUD, side rails, pilot cluster and FF modal.

test('S22 ZADS-4B control room: telemetry HUD, edge rails, pilot cluster, FF modal keep 11 panels and topbar', () => {
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  doc.body.append(root);

  const controller = controllerFor('pad-ready');
  const registry = registerDefaultPanels(createPanelRegistry());
  const layout = createLayoutManager(registry);
  layout.applyPreset('debug');
  const shell = mountControlRoom({ root, controller, registry, layoutManager: layout });

  assert.ok(root.querySelectorAll('.cr-tele-hud')[0], 'collapsible telemetry HUD attached');
  assert.ok(root.querySelectorAll('.cr-tele-handle')[0], 'telemetry HUD edge handle attached');
  assert.equal(root.querySelectorAll('.cr-tele-row').length, 39, 'HUD has 10 compact + 29 extended telemetry rows');
  assert.ok(root.querySelectorAll('.cr-left-rail')[0], 'left edge rail attached');
  assert.ok(root.querySelectorAll('.cr-right-rail')[0], 'right edge rail attached');
  assert.ok(root.querySelectorAll('.cr-rail-handle')[0], 'edge rail handle attached');
  assert.ok(root.querySelectorAll('.cr-pilot-cluster')[0], 'compact pilot cluster attached');
  const ffModal = root.querySelectorAll('.cr-ff-modal')[0];
  assert.ok(ffModal, 'centered fast-forward modal attached');
  assert.ok(ffModal.classList.contains('hidden'), 'FF modal starts hidden');
  const ffOpen = root.querySelectorAll('.cr-ff-open')[0];
  assert.ok(ffOpen, 'fast-forward trigger attached');
  ffOpen.click();
  assert.ok(!ffModal.classList.contains('hidden'), 'fast-forward trigger opens the modal');
  const cancel = root.querySelectorAll('.cr-ff-actions button').find((node) => node.textContent === 'Cancel');
  assert.ok(cancel, 'FF modal has Cancel');
  cancel.click();
  assert.ok(ffModal.classList.contains('hidden'), 'Cancel closes the FF modal');

  const topbar = root.querySelectorAll('.cr-topbar')[0];
  assert.ok(topbar && topbar.children.length >= 8, 'two-row topbar keeps >= 8 direct children');
  const row2 = topbar.querySelectorAll('.cr-topbar-row2')[0];
  assert.ok(row2, 'row 2 wrapper is present');
  assert.ok(row2.querySelectorAll('.cr-transport')[0], 'transport lives inside row 2');
  assert.ok(row2.querySelectorAll('.cr-panel-toggles')[0], 'panel toggles live inside row 2');
  assert.equal(root.querySelectorAll('.cr-panel').length, 11, 'all 11 panels still attach in debug preset');
  const hud = root.querySelectorAll('.cr-tele-hud')[0];
  const more = root.querySelectorAll('.cr-tele-more')[0];
  more.click();
  assert.ok(!hud.classList.contains('compact'), 'More expands extended telemetry rows');
  const ffAuto = root.querySelectorAll('.cr-ff-auto input')[0];
  assert.equal(ffAuto.checked, true, 'Auto Planet View defaults on');
  shell.destroy();
});

// ---------------------------------------------------------------------------------------------------
// 19. [ZADS-4B] Minimal broadcast shell speed-unit toggle and View popover.

test('S22 ZADS-4B minimal shell: speed unit toggles km/h <-> m/s and View popover opens/closes', () => {
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  doc.body.append(root);
  const controller = controllerFor('pad-ready');
  const shell = mountMinimalShell({ root, controller });

  assert.equal(root.querySelectorAll('.minimal-controls select').length, 2, 'camera and quality selects stay exactly 2');
  const speedUnit = root.querySelectorAll('.minimal-speed .minimal-unit')[0];
  assert.ok(speedUnit, 'main speed readout has a unit');
  assert.equal(speedUnit.textContent, 'km/h', 'speed defaults to km/h');
  const unitBtn = root.querySelectorAll('.minimal-controls button').find((btn) => btn.textContent.startsWith('Unit'));
  unitBtn.click();
  assert.equal(speedUnit.textContent, 'm/s', 'Unit pill switches to m/s');
  assert.ok(unitBtn.textContent.includes('m/s'));
  unitBtn.click();
  assert.equal(speedUnit.textContent, 'km/h', 'Unit pill switches back to km/h');

  const viewPop = root.querySelectorAll('.minimal-view-pop')[0];
  assert.ok(viewPop && viewPop.classList.contains('hidden'), 'View popover starts hidden');
  assert.ok(viewPop.querySelectorAll('select').length === 1, 'quality select nested inside View popover');
  assert.ok(!viewPop.querySelectorAll('button').some((btn) => btn.textContent === 'Scenery'), 'Scenery toggle removed from popover (always on)');
  assert.ok(viewPop.querySelectorAll('button').some((btn) => btn.textContent === 'Showoff'), 'Showoff toggle inside popover');
  assert.equal(viewPop.querySelectorAll('.minimal-time-btn').length, 4, 'four Pad Local Time pills stay in the popover');
  const viewBtn = root.querySelectorAll('.minimal-controls button').find((btn) => btn.textContent.startsWith('View'));
  viewBtn.click();
  assert.ok(!viewPop.classList.contains('hidden'), 'View pill opens popover');
  viewBtn.click();
  assert.ok(viewPop.classList.contains('hidden'), 'View pill closes popover');

  const milestones = root.querySelectorAll('.minimal-milestone');
  assert.equal(milestones.length, 6, 'six milestone pills preserved');
  shell.destroy();
});


// ---------------------------------------------------------------------------------------------------
// 20. [ZADS-4C] Solar override crash fix + takeControl/follow separation, extended telemetry,
//     exact engine basal snapshot math, phone sheet fill, hidden cheat trigger and flight deck.

test('S22 ZADS-4C earth-sky solar override survives a string global origin and reaches night', () => {
  const engine = makeEngine({ quality: 'low' });
  const sc = scenario('pad-ready');
  const hadOrigin = Object.prototype.hasOwnProperty.call(globalThis, 'origin');
  const previousOrigin = globalThis.origin;
  try {
    globalThis.origin = 'https://zads.invalid/origin';
    const sky = engine.earthSky;
    sky.setLocalSolarHour(12);
    const noon = sky.update(sc.sim, sc.body, engine.origin);
    sky.setLocalSolarHour(21);
    const night = sky.update(sc.sim, sc.body, engine.origin);
    assert.ok(noon.dayFactor > 0.2, `noon must be daylight (dayFactor=${noon.dayFactor})`);
    assert.ok(night.dayFactor < 0.05, `21:00 local time must be night (dayFactor=${night.dayFactor})`);
    assert.ok(night.dayFactor < noon.dayFactor, 'night dayFactor must be lower than noon');
  } finally {
    if (hadOrigin) globalThis.origin = previousOrigin;
    else delete globalThis.origin;
    engine.dispose();
  }
});

test('S22 ZADS-4C takeControl vs followBody, extended telemetry fields and engine basal snapshot math', () => {
  const staged = scenario('staging-gate');
  const controller = createMissionController({ scenario: staged, data: DATA, sites: SITES });
  controller.separateStage('s1');
  controller.stepOnce();
  const cards = controller.getBodiesSummary();
  assert.equal(cards.length, 2, 'stage separation creates two live bodies');
  const initial = controller.getUiState();
  const otherId = cards.map((card) => card.id).find((id) => id !== initial.controlledBodyId);
  assert.ok(otherId, 'a second body exists to control/follow');

  const taken = controller.takeControl(otherId);
  assert.equal(taken.controlledBodyId, otherId, 'takeControl returns the new controlled body');
  assert.equal(taken.focusBodyId, otherId, 'takeControl moves camera focus by default');
  let ui = controller.getUiState();
  assert.equal(ui.controlledBodyId, otherId, 'takeControl switches the telemetry/flight-deck body');
  assert.equal(ui.focusBodyId, otherId, 'takeControl switches control and camera focus together');

  controller.followBody(otherId);
  ui = controller.getUiState();
  assert.equal(ui.focusBodyId, otherId, 'followBody moves camera focus');
  assert.equal(ui.controlledBodyId, otherId, 'followBody leaves controlledBodyId unchanged');

  const peek = controller.takeControl(initial.controlledBodyId, { moveCamera: false });
  assert.equal(peek.controlledBodyId, initial.controlledBodyId, 'moveCamera:false switches controlled body');
  assert.equal(peek.focusBodyId, otherId, 'moveCamera:false leaves camera focus untouched');

  const pad = controllerFor('pad-ready');
  const ext = pad.getExtendedTelemetry();
  for (const key of [
    'downrangeM', 'speedRelativeMps', 'speedInertialMps', 'pitchDeg', 'tiltFromVerticalDeg',
    'headingDeg', 'rollDeg', 'aoaDeg', 'densityKgM3', 'gravityMps2', 'specificEnergyJkg',
    'deltaVRemainingMps',
  ]) {
    assert.ok(Number.isFinite(ext[key]), `extended telemetry ${key} must be finite, got ${ext[key]}`);
  }
  assert.equal(typeof ext.clampsEngaged, 'boolean', 'clampsEngaged is exposed as a boolean');

  const basalSc = scenario('pad-ready');
  const basalCtrl = createMissionController({ scenario: basalSc, data: DATA, sites: SITES });
  const body = basalCtrl.sim.state.bodies.get('f9b5');
  const s1Engines = [...body.assembly.nodes.values()]
    .filter((part) => part.capabilities?.resolvedEngine && part.capabilities?.stage === 's1')
    .map((part) => part.id)
    .sort();
  assert.equal(s1Engines.length, 9, 'Falcon 9 S1 carries nine sea-level engines');
  for (const id of s1Engines.slice(0, 3)) basalCtrl.ignite({ engineId: id, throttle: 0.5 });
  for (let i = 0; i < TICKS(1.5); i += 1) basalCtrl.stepOnce();
  const basal = basalCtrl.getEngineBasalSnapshot();
  assert.equal(basal.totalCount, 9, 'basal view shows all nine S1 engines');
  assert.equal(basal.ignitedCount, 3, 'exactly three engines ignited');
  const lit = basal.engines.filter((engine) => engine.ignited);
  const dark = basal.engines.filter((engine) => !engine.ignited);
  assert.equal(lit.length, 3);
  assert.equal(dark.length, 6);
  for (const engine of lit) {
    assert.ok(Math.abs(engine.brightness - 0.5) < 0.02, `ignited engine brightness ~0.5, got ${engine.brightness}`);
  }
  for (const engine of dark) {
    assert.equal(engine.brightness, 0, 'unignited engines have zero brightness');
  }
  assert.ok(Math.abs(basal.outerArcRatio - 0.5) < 0.02, `outerArcRatio ~0.5, got ${basal.outerArcRatio}`);
});

test('S22 ZADS-4C cockpit: phone sheet fill, Env/Time toggles, hidden double-click cheat and flight deck', () => {
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  doc.body.append(root);
  const controller = controllerFor('pad-ready');
  const registry = registerDefaultPanels(createPanelRegistry());
  const layout = createLayoutManager(registry);
  layout.applyPreset('debug');
  const shell = mountControlRoom({ root, controller, registry, layoutManager: layout });

  const toggles = root.querySelectorAll('.cr-ptoggle');
  const panelIds = toggles.map((node) => node.dataset.panel);
  assert.ok(panelIds.includes('environment'), 'Row 2 includes the environment (Env) toggle');
  assert.ok(panelIds.includes('time'), 'Row 2 includes the time (Time) toggle id');
  assert.ok(!panelIds.includes('time-controls'), 'stale time-controls id is gone');
  assert.ok(!panelIds.includes('cheat'), 'no visible cheat toggle in the topbar');
  assert.ok(
    !root.querySelectorAll('.cr-topbar button').some((btn) => btn.textContent.includes('Scenery')),
    'no Scenery toggle in the topbar',
  );

  assert.ok(root.querySelectorAll('.cr-att-canvas')[0], 'mini attitude sphere canvas attached');
  assert.ok(root.querySelectorAll('.cr-basal-canvas')[0], 'engine basal view canvas attached');

  layout.setVisible('cheat', false);
  const attWrap = root.querySelectorAll('.cr-att-wrap')[0];
  assert.ok(attWrap, 'mini attitude sphere wrapper attached');
  attWrap.dispatch('dblclick');
  assert.equal(layout.get('cheat').visible, true, 'double-click opens the hidden cheat panel');
  assert.ok(
    root.querySelectorAll('.cr-panel').some((panel) => panel.dataset.panel === 'cheat'),
    'cheat panel is rendered after the hidden double-click trigger',
  );

  assert.equal(root.querySelectorAll('.cr-deck-station').length, 4, 'heavy flight deck has four stations');
  assert.ok(root.querySelectorAll('.cr-joy-pad')[0], 'TVC joystick pad attached');
  assert.ok(root.querySelectorAll('.cr-vthr-track')[0], 'vertical throttle lever attached');
  assert.ok(root.querySelectorAll('.cr-clamp-btn')[0], 'launch clamps switch attached');
  assert.equal(root.querySelectorAll('.cr-fin-slider').length, 2, 'two grid-fin pair sliders attached');
  assert.ok(root.querySelectorAll('.cr-fins-mode')[0].textContent.includes('AUTO-STABLE'), 'grid-fin auto-stable toggle attached');
  assert.ok(root.querySelectorAll('.cr-rcs-pad')[0], 'hold-to-fire RCS pad attached');
  assert.equal(root.querySelectorAll('.cr-rcs-cell').length, 9, 'RCS pad is a 3x3 cell grid');

  layout.setVisible('command-deck', false);
  layout.setViewportWidth(412);
  layout.setActiveSheet('command-deck');
  const sheet = root.querySelectorAll('.cr-sheet')[0];
  assert.ok(sheet && !sheet.classList.contains('hidden'), 'phone sheet is visible');
  const sheetBody = sheet.querySelectorAll('.cr-panel-body')[0];
  assert.ok(sheetBody && sheetBody.children.length > 0, 'phone sheet renders non-empty active panel even when row.visible is false');
  shell.destroy();
});

test('S22 ZADS-4C-HOTFIX: FH 27-engine basal view, 39-row telemetry, tap dedupe and × instrument toggle', () => {
  const fhSc = scenario('pad-ready', { vehicleId: 'fh' });
  const fhCtrl = createMissionController({ scenario: fhSc, data: DATA, sites: SITES });
  const fhBasal = fhCtrl.getEngineBasalSnapshot();
  assert.equal(fhBasal.totalCount, 27, 'stacked Falcon Heavy basal view shows all 27 booster/core engines');
  assert.deepEqual([...new Set(fhBasal.engines.map((engine) => engine.stage))].sort(), ['core', 'sl-b', 'sr-b'], 'all three FH cores contribute engines');

  const doc = createFakeDocument();
  const root = doc.createElement('div');
  doc.body.append(root);
  const controller = controllerFor('pad-ready');
  const registry = registerDefaultPanels(createPanelRegistry());
  const layout = createLayoutManager(registry);
  layout.applyPreset('debug');
  const shell = mountControlRoom({ root, controller, registry, layoutManager: layout });

  assert.equal(root.querySelectorAll('.cr-tele-row').length, 39, 'HUD exposes all 39 compact + extended rows');
  const rowLabels = root.querySelectorAll('.cr-tele-k').map((node) => node.textContent);
  for (const label of ['Dynamic Q', 'Mass (dry)', 'CoM hc', 'Inertia I', 'Est. Δv', 'Gimbal γ', 'Clamps']) {
    assert.ok(rowLabels.includes(label), `HUD More mode includes ${label}`);
  }

  const instToggle = root.querySelectorAll('.cr-inst-toggle')[0];
  assert.equal(instToggle.textContent, '×', 'expanded instrument pod toggle starts as ×');
  const attWrap = root.querySelectorAll('.cr-att-wrap')[0];
  assert.equal((attWrap.handlers.touchend ?? []).length, 0, 'no duplicate touchend listener on attitude sphere');
  const pointerUp = (attWrap.handlers.pointerup ?? []);
  assert.equal(pointerUp.length, 1, 'single debounced pointerup touch listener');
  const realNow = Date.now;
  let t = 10000;
  Date.now = () => t;
  try {
    layout.setVisible('cheat', false);
    pointerUp[0]({ pointerType: 'touch', preventDefault() {} });
    t += 8;
    pointerUp[0]({ pointerType: 'touch', preventDefault() {} });
    assert.equal(layout.get('cheat').visible, false, 'near-simultaneous duplicate touch events never trigger hidden cheats');
    t += 60;
    pointerUp[0]({ pointerType: 'touch', preventDefault() {} });
    assert.equal(layout.get('cheat').visible, true, 'a deliberate second touch tap >45ms later opens hidden cheats');
  } finally {
    Date.now = realNow;
    shell.destroy();
  }
});

// ---------------------------------------------------------------------------------------------------
// 21. [ZADS-4D] Primary-stage-only ignition, independent per-body throttle, unified takeControl,
//     auto-sequenced Split Fairing, 2-row topbar / Flight Deck and Guided Mission Pro broadcast.

test('S22 ZADS-4D primary-stage-only ignition never lights the stacked S2 MVac', () => {
  const sc = scenario('pad-ready');
  const controller = createMissionController({ scenario: sc, data: DATA, sites: SITES });
  const body = sc.sim.state.bodies.get('f9b5');
  const s2Ids = new Set([...body.assembly.nodes.values()]
    .filter((part) => part.capabilities?.resolvedEngine && String(part.capabilities?.stage ?? '').startsWith('s2'))
    .map((part) => part.id));
  assert.ok(s2Ids.size >= 1, 'stacked F9 carries the S2 MVac engine');

  const pending = controller.ignite({ throttle: 1 });
  assert.equal(pending.length, 9, 'stacked F9 default ignite queues only the 9 S1 Merlins');
  assert.ok(pending.every((cmd) => cmd.type === 'engine.ignite'), 'all commands are engine.ignite');
  assert.ok(pending.every((cmd) => !s2Ids.has(cmd.engineId)), 'no S2 engine id is ever ignited by default');

  const fhSc = scenario('pad-ready', { vehicleId: 'fh' });
  const fhCtrl = createMissionController({ scenario: fhSc, data: DATA, sites: SITES });
  const fhPending = fhCtrl.ignite({ throttle: 1 });
  assert.equal(fhPending.length, 27, 'stacked Falcon Heavy default ignite queues all 27 core + booster engines');
});

test('S22 ZADS-4D independent per-body throttle and unified takeControl', () => {
  const sc = scenario('staging-gate');
  const controller = createMissionController({ scenario: sc, data: DATA, sites: SITES });
  controller.separateStage('s1');
  controller.stepOnce();
  const bodies = [...controller.sim.state.bodies.values()];
  const booster = bodies.find((body) => [...body.assembly.nodes.values()]
    .some((part) => part.capabilities?.resolvedEngine && part.capabilities?.stage === 's1'));
  const upper = bodies.find((body) => [...body.assembly.nodes.values()]
    .some((part) => part.capabilities?.resolvedEngine && part.capabilities?.stage === 's2'));
  assert.ok(booster && upper, 'separation yields a booster body and an upper-stage body');

  controller.takeControl(booster.id);
  controller.ignite({ throttle: 1 });
  for (let i = 0; i < TICKS(1.5); i += 1) controller.stepOnce();
  const boosterUi = controller.getUiState();
  assert.ok(boosterUi.enginesRunning > 0, 'booster engines are burning');
  assert.ok(Math.abs(boosterUi.commandedThrottleAvg - 1) < 0.01, 'booster is commanded at 100%');

  const taken = controller.takeControl(upper.id);
  assert.equal(taken.controlledBodyId, upper.id, 'takeControl switches the controlled body');
  assert.equal(taken.focusBodyId, upper.id, 'takeControl moves camera focus by default');
  const upperUi = controller.getUiState();
  assert.equal(upperUi.controlledBodyId, upper.id, 'controlledBodyId follows the upper stage');
  assert.equal(upperUi.focusBodyId, upper.id, 'camera focus follows the upper stage');
  assert.equal(upperUi.enginesRunning, 0, 'upper stage reports zero running engines');
  assert.equal(upperUi.commandedThrottleAvg, 0, 'upper stage reports zero commanded throttle');
  assert.equal(upperUi.controlledEngineCount, 1, 'upper stage reports exactly one MVac');
  assert.equal(upperUi.controlledPrimaryStage, 's2', 'upper stage primary stage is s2');

  const boosterEngines = [...booster.assembly.nodes.values()]
    .filter((part) => part.capabilities?.resolvedEngine)
    .map((part) => part.id);
  for (const id of boosterEngines) {
    const c = controller.session.controls.get(id);
    assert.equal(c?.command?.run, true, `booster engine ${id} stays commanded on`);
    assert.equal(c?.command?.throttle, 1, `booster engine ${id} stays commanded at 100%`);
  }
});

test('S22 ZADS-4D Split Fairing auto-unlocks clamps and steps a paused pad rocket', () => {
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  doc.body.append(root);
  const sc = scenario('pad-ready');
  const controller = createMissionController({ scenario: sc, data: DATA, sites: SITES });
  const registry = registerDefaultPanels(createPanelRegistry());
  const layout = createLayoutManager(registry);
  layout.applyPreset('debug');
  const shell = mountControlRoom({ root, controller, registry, layoutManager: layout });

  const before = controller.getUiState();
  assert.equal(before.clampsEngaged, true, 'pad rocket starts clamped');
  assert.equal(before.paused, true, 'pad rocket starts paused');

  const splitBtn = root.querySelectorAll('.cr-left-rail button').find((btn) => btn.textContent === 'Split Fairing');
  assert.ok(splitBtn, 'Split Fairing button present in the left rail');
  splitBtn.click();

  const after = controller.getUiState();
  assert.equal(after.clampsEngaged, false, 'clamps were released automatically');
  assert.equal(sc.sim.state.bodies.size, 3, 'both fairing halves detached immediately (core + 2 halves)');
  shell.destroy();
});

test('S22 ZADS-4D Flight Deck has no stage select, shows a read-only badge and a 2-row topbar', () => {
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  doc.body.append(root);
  const controller = controllerFor('pad-ready');
  const registry = registerDefaultPanels(createPanelRegistry());
  const layout = createLayoutManager(registry);
  layout.applyPreset('debug');
  const shell = mountControlRoom({ root, controller, registry, layoutManager: layout });

  const topbar = root.querySelectorAll('.cr-topbar')[0];
  assert.ok(topbar && topbar.children.length >= 8, 'topbar keeps >= 8 direct children');
  const row2 = topbar.querySelectorAll('.cr-topbar-row2')[0];
  assert.ok(row2, 'strict row 2 wrapper attached');
  assert.ok(row2.querySelectorAll('.cr-transport')[0], 'transport is inside row 2');
  assert.ok(row2.querySelectorAll('.cr-panel-toggles')[0], 'panel toggles are inside row 2');
  assert.equal(root.querySelectorAll('.cr-tb-break')[0].parentNode, topbar, 'row break stays a direct topbar child');

  assert.equal(root.querySelectorAll('.cr-deck-select').length, 0, 'Propulsion station has no S1/S2/ALL stage select');
  const badge = root.querySelectorAll('.cr-prop-stage')[0];
  assert.ok(badge, 'read-only stage badge attached');
  assert.ok(badge.textContent.includes('S1') && badge.textContent.includes('9 ENG'), `badge shows S1 · 9 ENG, got ${badge.textContent}`);
  shell.destroy();
});

test('S22 ZADS-4D Guided Mission Pro minimal broadcast: basal canvas, SVG arc, FUEL and 9-engine Launch', () => {
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  doc.body.append(root);
  const sc = scenario('pad-ready');
  const controller = createMissionController({ scenario: sc, data: DATA, sites: SITES });
  const shell = mountMinimalShell({ root, controller });

  assert.ok(root.querySelectorAll('.minimal-basal-canvas')[0], 'bottom-right engine basal canvas attached');
  assert.ok(root.querySelectorAll('.minimal-arc')[0], 'curved mission trajectory SVG arc attached');
  const bottom = root.querySelectorAll('.minimal-bottom')[0];
  assert.ok(bottom.textContent.includes('FUEL'), 'bottom overlay shows FUEL');
  assert.ok(root.querySelectorAll('.minimal-fuel-bar')[0], 'crisp fuel progress bar attached');

  const viewPop = root.querySelectorAll('.minimal-view-pop')[0];
  const links = viewPop.querySelectorAll('a');
  assert.equal(links.length, 3, 'Control Room / Vehicle Control / Ground links tucked in View popover');
  assert.ok(links.some((a) => a.textContent === 'Control Room'), 'Control Room link present');
  assert.ok(links.some((a) => a.textContent === 'Vehicle Control'), 'Vehicle Control link present');
  assert.ok(links.some((a) => a.textContent === 'Ground'), 'Ground link present');

  const body = sc.sim.state.bodies.get('f9b5');
  const s2Ids = new Set([...body.assembly.nodes.values()]
    .filter((part) => part.capabilities?.resolvedEngine && String(part.capabilities?.stage ?? '').startsWith('s2'))
    .map((part) => part.id));
  const launch = root.querySelectorAll('.minimal-controls button').find((btn) => btn.textContent.includes('Launch'));
  launch.click();
  const pending = controller.session.bus.pending;
  const ignites = pending.filter((cmd) => cmd.type === 'engine.ignite');
  assert.equal(ignites.length, 9, 'minimal Launch ignites only the 9 S1 engines');
  assert.ok(ignites.every((cmd) => !s2Ids.has(cmd.engineId)), 'minimal Launch never lights S2 MVac');
  shell.destroy();
});

// ---------------------------------------------------------------------------------------------------
// 6. ZADS-5I heavy strongback umbilical clearance, control-room HUD overlays and focus switching.

test('S22 ZADS-5I heavy strongback umbilicals stay outside the center core in both builders', () => {
  const umbilicalNames = ['umbilical-cradle-head', 'umbilical-plate', 'umbilical-swing-arm'];
  const checkBuilder = (root, label) => {
    const found = new Map();
    const walk = (node, inheritedZ) => {
      const z = inheritedZ + (node.position?.z ?? 0);
      if (umbilicalNames.includes(node.name)) {
        const depth = node.geometry?.parameters?.depth;
        assert.ok(Number.isFinite(depth), `${label} ${node.name} has a box depth`);
        found.set(node.name, [...(found.get(node.name) ?? []), z + depth / 2]);
      }
      for (const child of node.children ?? []) walk(child, z);
    };
    walk(root, 0);
    for (const name of umbilicalNames) {
      const frontEdges = found.get(name);
      assert.ok(frontEdges && frontEdges.length > 0, `${label} contains ${name}`);
      for (const front of frontEdges) {
        assert.ok(
          front <= -1.85 + 1e-9,
          `${label} ${name} world z + depth/2 = ${front.toFixed(3)} must stay <= -1.85`,
        );
      }
    }
  };

  const manager = createSceneryManager({ THREE, scene: new Scene(), sites: SITES });
  try {
    const heavy = manager.getSiteGroup('launch-fh-fl');
    const alignment = heavy.children.find((child) => child.name === 'heavy-pad-alignment');
    assert.ok(alignment, 'scenery heavy pad keeps its alignment wrapper');
    const built = alignment.children[0];
    assert.ok(built, 'scenery heavy pad has its built ground asset');
    checkBuilder(built, 'ground-assets');
  } finally {
    manager.dispose();
  }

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
    checkBuilder(stage.getBaseGroup('pad-39a-h'), 'showcase-stage');
  } finally {
    stage.dispose();
  }
});

test('S22 ZADS-5I control room mounts compass tape and controlled-body target HUD with focus switching', () => {
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  doc.body.append(root);
  const sc = scenario('pad-ready');
  const controller = createMissionController({ scenario: sc, data: DATA, sites: SITES });
  const engine = makeEngine();
  controller.attachRenderEngine(engine);
  const registry = registerDefaultPanels(createPanelRegistry());
  const layout = createLayoutManager(registry);
  layout.applyPreset('debug');
  const shell = mountControlRoom({ root, controller, registry, layoutManager: layout });
  try {
    const compass = root.querySelectorAll('.zads-compass-tape')[0];
    const target = root.querySelectorAll('.zads-target-indicator')[0];
    assert.ok(compass, 'control room mounts the sliding compass tape');
    assert.ok(target, 'control room mounts the controlled-body target indicator');
    assert.ok(!compass.classList.contains('hidden'), 'compass tape visible in local view');
    assert.ok(Number.isFinite(Number(compass.dataset.heading)), 'compass heading is finite');
    assert.ok(target.classList.contains('hidden'), 'target HUD hidden while focused on the controlled rocket');
    assert.equal(target.dataset.mode, 'hidden');

    engine.setFocusSite('lz-fl-1');
    engine.sync(sc.sim, sc.session);
    controller.setFocusSite('lz-fl-1');
    assert.ok(!target.classList.contains('hidden'), 'target HUD shows when focused on lz-fl-1');
    assert.ok(
      target.dataset.mode === 'onscreen' || target.dataset.mode === 'offscreen',
      `target HUD enters a visible mode (${target.dataset.mode})`,
    );

    const controlledId = controller.getUiState().controlledBodyId;
    engine.setFocusBody(controlledId);
    engine.sync(sc.sim, sc.session);
    controller.setFocusBody(controlledId);
    assert.ok(target.classList.contains('hidden'), 'target HUD hides when focused back on the controlled rocket');
    assert.equal(target.dataset.mode, 'hidden');
    assert.ok(!compass.classList.contains('hidden'), 'compass tape stays visible after returning focus');
  } finally {
    shell.destroy();
    controller.dispose();
    engine.dispose();
  }
  assert.equal(root.children.length, 0, 'control room destroy clears the page');
});
