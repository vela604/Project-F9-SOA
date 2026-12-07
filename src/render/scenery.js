// Base scenery (S21, Plan §8, §9.3): launch pads, towers, landing-zone discs, droneship decks and a
// base block, plus optional "showoff" vehicles standing on pads.
//
// Scenery is drawn from the sites registry: a site type selects its asset set, and each asset is a
// simple procedural shape in the site's local ENU frame. Positions are converted to ECI and then to
// the floating-origin render frame every sync, so the same scenery works from the pad to orbit.
//
// The spec builder is pure (no THREE) for headless tests; `createSceneryView` is the THREE half.
// These are visual assets, not physical parts yet: a future ground-asset part can replace a shape
// without changing the registry or the site data.

import * as THREE from 'three';
import { SCENERY } from '../config/constants.js';
import { siteToEci, siteToEciVector } from '../frames/frames.js';
import { buildVehicleMesh, disposeVehicleMesh } from './vehicle-view.js';
import { resolveQuality } from './quality.js';

export const SCENERY_KINDS = Object.freeze([
  'ground', 'apron', 'pad', 'mount', 'trench', 'towerPost', 'towerRing', 'towerRingY', 'towerArm', 'mast',
  'landingZone', 'droneship', 'base',
]);

const box = (sx, sy, sz) => Object.freeze({ type: 'box', size: Object.freeze([sx, sy, sz]) });

/** Asset dimensions and colours (visual choices; no physical meaning). */
const ASSET_LOOK = Object.freeze({
  ground: Object.freeze({ shape: Object.freeze({ type: 'cylinder', radius: SCENERY.groundRadiusM, height: SCENERY.groundThicknessM }), color: 0x2d3328 }),
  apron: Object.freeze({ shape: box(...SCENERY.apronSizeM), color: 0x3f444a }),
  pad: Object.freeze({ shape: box(...SCENERY.padSizeM), color: 0x2a333d }),
  mount: Object.freeze({ shape: box(...SCENERY.mountSizeM), color: 0x2f363e }),
  trench: Object.freeze({ shape: box(...SCENERY.trenchSizeM), color: 0x141a20 }),
  towerPost: Object.freeze({ shape: box(...SCENERY.towerPostSizeM), color: 0x4b5560 }),
  towerRing: Object.freeze({ shape: box(...SCENERY.towerRingSizeM), color: 0x3c454e }),
  towerRingY: Object.freeze({ shape: box(SCENERY.towerRingSizeM[1], SCENERY.towerRingSizeM[0], SCENERY.towerRingSizeM[2]), color: 0x3c454e }),
  towerArm: Object.freeze({ shape: box(...SCENERY.towerArmSizeM), color: 0x47525d }),
  mast: Object.freeze({ shape: box(...SCENERY.mastSizeM), color: 0x4b545e }),
  landingZone: Object.freeze({ shape: Object.freeze({ type: 'cylinder', radius: SCENERY.landingZoneRadiusM, height: 0.8 }), color: 0x26343d }),
  droneship: Object.freeze({ shape: box(91, 52, 6), color: 0x2d3742 }),
  base: Object.freeze({ shape: box(120, 84, 12), color: 0x303943 }),
});

/**
 * site.type -> ground-complex assets in draw order, each with its ENU placement (metres). The
 * launch pad is a real little complex (ground disc, concrete apron, pad plate, launch mount, flame
 * trench, tower with two arms and three lightning masts) instead of a single floating slab.
 */
const SITE_ASSET_PLANS = Object.freeze({
  launchPad: Object.freeze([
    Object.freeze({ kind: 'ground', enu: Object.freeze([0, 0, -SCENERY.groundThicknessM / 2]) }),
    Object.freeze({ kind: 'apron', enu: Object.freeze([0, 0, SCENERY.apronSizeM[2] / 2]) }),
    Object.freeze({ kind: 'pad', enu: Object.freeze([0, 0, SCENERY.apronSizeM[2] + SCENERY.padSizeM[2] / 2]) }),
    Object.freeze({ kind: 'mount', enu: Object.freeze([0, 0, SCENERY.apronSizeM[2] + SCENERY.padSizeM[2] + SCENERY.mountSizeM[2] / 2]) }),
    Object.freeze({ kind: 'trench', enu: Object.freeze([0, -34, SCENERY.apronSizeM[2] + SCENERY.trenchSizeM[2] / 2]) }),
    // Lattice service tower: four corner posts and six ring levels, so it reads as a tower rather
    // than a solid black slab next to the rocket.
    Object.freeze({ kind: 'towerPost', enu: Object.freeze([-50.2, -3.2, SCENERY.towerPostSizeM[2] / 2]) }),
    Object.freeze({ kind: 'towerPost', enu: Object.freeze([-50.2, 3.2, SCENERY.towerPostSizeM[2] / 2]) }),
    Object.freeze({ kind: 'towerPost', enu: Object.freeze([-43.8, -3.2, SCENERY.towerPostSizeM[2] / 2]) }),
    Object.freeze({ kind: 'towerPost', enu: Object.freeze([-43.8, 3.2, SCENERY.towerPostSizeM[2] / 2]) }),
    ...[8, 20, 32, 44, 56, 68].flatMap((height) => [
      Object.freeze({ kind: 'towerRing', enu: Object.freeze([-47, -3.2, height]) }),
      Object.freeze({ kind: 'towerRing', enu: Object.freeze([-47, 3.2, height]) }),
      Object.freeze({ kind: 'towerRingY', enu: Object.freeze([-50.2, 0, height]) }),
      Object.freeze({ kind: 'towerRingY', enu: Object.freeze([-43.8, 0, height]) }),
    ]),
    Object.freeze({ kind: 'towerArm', enu: Object.freeze([-34, 0, 56]) }),
    Object.freeze({ kind: 'towerArm', enu: Object.freeze([-34, 0, 44]) }),
    Object.freeze({ kind: 'mast', enu: Object.freeze([-60, -42, SCENERY.mastSizeM[2] / 2]) }),
    Object.freeze({ kind: 'mast', enu: Object.freeze([60, -42, SCENERY.mastSizeM[2] / 2]) }),
    Object.freeze({ kind: 'mast', enu: Object.freeze([0, 68, SCENERY.mastSizeM[2] / 2]) }),
  ]),
  landingZone: Object.freeze([
    Object.freeze({ kind: 'ground', enu: Object.freeze([0, 0, -SCENERY.groundThicknessM / 2]) }),
    Object.freeze({ kind: 'apron', enu: Object.freeze([0, 0, SCENERY.apronSizeM[2] / 2]) }),
    Object.freeze({ kind: 'landingZone', enu: Object.freeze([0, 0, 0.4]) }),
  ]),
  droneship: Object.freeze([
    Object.freeze({ kind: 'droneship', enu: Object.freeze([0, 0, 3]) }),
  ]),
  base: Object.freeze([
    Object.freeze({ kind: 'base', enu: Object.freeze([0, 0, 6]) }),
  ]),
  tower: Object.freeze([]),
});

/** Height of the deck a vehicle stands on at a site (launch mount, droneship or ground) [m]. */
export function sceneryDeckHeightM(sites, siteId) {
  const site = typeof sites?.has === 'function' && sites.has(siteId) ? sites.get(siteId) : null;
  if (!site) return 0;
  const plan = SITE_ASSET_PLANS[site.type] ?? [];
  const deck = plan.find((asset) => asset.kind === 'mount' || asset.kind === 'droneship');
  if (!deck) return 0;
  const shape = ASSET_LOOK[deck.kind].shape;
  return deck.enu[2] + shape.size[2] / 2;
}

function siteList(sites) {
  if (Array.isArray(sites)) return sites;
  if (sites && Array.isArray(sites.sites)) return sites.sites;
  throw new TypeError('scenery: sites must be a sites registry or an array of sites');
}

/**
 * Pure description of every scenery asset.
 * @param {{sites: object, kinds?: string[]|null}} options
 */
export function buildScenerySpecs({ sites, kinds = null } = {}) {
  if (kinds !== null && (!Array.isArray(kinds) || kinds.some((kind) => !SCENERY_KINDS.includes(kind)))) {
    throw new RangeError(`scenery: kinds must be a subset of ${SCENERY_KINDS.join(', ')}`);
  }
  const specs = [];
  const seen = new Map();
  for (const site of siteList(sites)) {
    for (const asset of SITE_ASSET_PLANS[site.type] ?? []) {
      if (kinds !== null && !kinds.includes(asset.kind)) continue;
      const look = ASSET_LOOK[asset.kind];
      const count = (seen.get(`${site.id}-${asset.kind}`) ?? 0) + 1;
      seen.set(`${site.id}-${asset.kind}`, count);
      specs.push(Object.freeze({
        id: `${site.id}-${asset.kind}${count > 1 ? `-${count}` : ''}`,
        siteId: site.id,
        siteType: site.type,
        kind: asset.kind,
        shape: look.shape,
        enu: asset.enu,
        color: look.color,
      }));
    }
  }
  return Object.freeze(specs);
}

const tmpEci = new Float64Array(3);
const tmpRender = new Float64Array(3);

function frameOf(site) {
  return site.frame ?? site;
}

/**
 * @param {object} options
 * @param {object} options.scene      THREE scene (or any object with add/remove)
 * @param {object} options.sites      sites registry
 * @param {string|object} [options.quality]
 * @param {string[]|null} [options.kinds]
 */
export function createSceneryView({ scene, sites, quality = 'low', kinds = null } = {}) {
  if (!scene || typeof scene.add !== 'function') throw new TypeError('createSceneryView: needs a THREE scene');
  if (!sites || typeof sites.get !== 'function') throw new TypeError('createSceneryView: needs a sites registry');
  const preset = typeof quality === 'string' ? resolveQuality(quality) : quality;
  const group = new THREE.Group();
  group.name = 'scenery';
  scene.add(group);

  const entries = [];
  const materials = new Map();
  const materialFor = (kind, color) => {
    if (!materials.has(kind)) {
      materials.set(kind, new THREE.MeshStandardMaterial({ color, roughness: 0.85, metalness: 0.1 }));
    }
    return materials.get(kind);
  };

  for (const spec of buildScenerySpecs({ sites, kinds })) {
    const site = sites.get(spec.siteId);
    let geometry;
    if (spec.shape.type === 'box') {
      const [x, y, z] = spec.shape.size;
      geometry = new THREE.BoxGeometry(x, y, z);
    } else {
      const radial = spec.kind === 'ground' ? Math.max(96, preset.earthSegments) : Math.max(12, preset.earthSegments);
      geometry = new THREE.CylinderGeometry(spec.shape.radius, spec.shape.radius, spec.shape.height, radial);
      geometry.rotateX(Math.PI / 2);
    }
    const mesh = new THREE.Mesh(geometry, materialFor(spec.kind, spec.color));
    mesh.name = `scenery:${spec.id}`;
    mesh.receiveShadow = preset.shadows;
    // A 2.5 km ground disc has no business in the sun's shadow pass.
    mesh.castShadow = preset.shadows && spec.kind !== 'ground';
    group.add(mesh);
    entries.push({ spec, mesh, frame: frameOf(site) });
  }

  const showVehicles = new Map();
  let vehiclesVisible = true;
  // The page may sync the ground before the vehicle so both use the same floating origin and Earth
  // rotation in one frame; `origin`/`theta` are remembered when omitted.
  let activeOrigin = null;
  let activeTheta = 0;

  function place(mesh, frame, enu, origin, theta) {
    siteToEci(tmpEci, frame, enu, theta);
    origin.toRender(tmpRender, tmpEci);
    mesh.position.set(tmpRender[0], tmpRender[1], tmpRender[2]);
    const east = siteToEciVector(new Float64Array(3), frame, Float64Array.of(1, 0, 0), theta);
    const north = siteToEciVector(new Float64Array(3), frame, Float64Array.of(0, 1, 0), theta);
    const up = siteToEciVector(new Float64Array(3), frame, Float64Array.of(0, 0, 1), theta);
    const basis = new THREE.Matrix4().makeBasis(
      new THREE.Vector3(east[0], east[1], east[2]),
      new THREE.Vector3(north[0], north[1], north[2]),
      new THREE.Vector3(up[0], up[1], up[2]),
    );
    mesh.quaternion.setFromRotationMatrix(basis);
  }

  const view = {
    group,
    get visible() { return group.visible; },
    get vehiclesVisible() { return vehiclesVisible; },
    specs: () => Object.freeze(entries.map((entry) => entry.spec)),

    /**
     * Re-place every asset relative to a floating origin and Earth rotation. Omitted values reuse
     * the last ones, so a caller can sync the ground first and the vehicles second in one frame.
     */
    sync({ origin = null, theta = null } = {}) {
      if (origin !== null) {
        if (typeof origin.toRender !== 'function') throw new TypeError('scenery.sync: needs a floating origin');
        activeOrigin = origin;
      }
      if (theta !== null) {
        if (typeof theta !== 'number' || !Number.isFinite(theta)) throw new TypeError('scenery.sync: theta must be a finite angle');
        activeTheta = theta;
      }
      if (activeOrigin === null) throw new TypeError('scenery.sync: the first sync needs a floating origin');
      for (const entry of entries) place(entry.mesh, entry.frame, entry.spec.enu, activeOrigin, activeTheta);
      for (const entry of showVehicles.values()) {
        place(entry.mesh, entry.frame, entry.enu, activeOrigin, activeTheta);
      }
      return view;
    },

    setVisible(value) {
      group.visible = value === true;
      return group.visible;
    },

    /** A static vehicle standing on a pad; it is scenery, not a simulation body. */
    addShowVehicle({ id, assembly, siteId, enu = [0, 0, 0] } = {}) {
      if (typeof id !== 'string' || id.length === 0) throw new TypeError('scenery.addShowVehicle: id must be a non-empty string');
      if (!assembly) throw new TypeError('scenery.addShowVehicle: needs an assembly');
      const site = sites.get(siteId);
      const mesh = buildVehicleMesh(assembly, { quality: preset });
      mesh.name = `showoff:${id}`;
      group.add(mesh);
      showVehicles.set(id, { mesh, frame: frameOf(site), enu: Float64Array.from(enu) });
      mesh.visible = vehiclesVisible;
      return mesh;
    },

    removeShowVehicle(id) {
      const entry = showVehicles.get(id);
      if (!entry) return false;
      group.remove(entry.mesh);
      disposeVehicleMesh(entry.mesh);
      showVehicles.delete(id);
      return true;
    },

    setShowVehicles(value) {
      vehiclesVisible = value === true;
      for (const entry of showVehicles.values()) entry.mesh.visible = vehiclesVisible;
      return vehiclesVisible;
    },

    describe() {
      return Object.freeze({
        assets: entries.length,
        showVehicles: showVehicles.size,
        visible: group.visible,
        kinds: Object.freeze(entries.reduce((counts, entry) => {
          counts[entry.spec.kind] = (counts[entry.spec.kind] ?? 0) + 1;
          return counts;
        }, {})),
      });
    },

    dispose() {
      for (const id of [...showVehicles.keys()]) view.removeShowVehicle(id);
      for (const entry of entries) entry.mesh.geometry.dispose();
      for (const material of materials.values()) material.dispose();
      scene.remove(group);
    },
  };
  return Object.freeze(view);
}
