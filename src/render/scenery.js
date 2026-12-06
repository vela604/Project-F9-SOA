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
import { siteToEci, siteToEciVector } from '../frames/frames.js';
import { buildVehicleMesh, disposeVehicleMesh } from './vehicle-view.js';
import { resolveQuality } from './quality.js';

export const SCENERY_KINDS = Object.freeze(['pad', 'tower', 'landingZone', 'droneship', 'base']);

/** site.type -> asset kinds, in draw order. */
const ASSETS_BY_SITE_TYPE = Object.freeze({
  launchPad: Object.freeze(['pad', 'tower']),
  landingZone: Object.freeze(['landingZone']),
  droneship: Object.freeze(['droneship']),
  base: Object.freeze(['base']),
  tower: Object.freeze([]),
});

/** Asset dimensions and colours (visual choices; no physical meaning). */
const ASSET_LOOK = Object.freeze({
  pad: Object.freeze({ shape: Object.freeze({ type: 'box', size: Object.freeze([90, 90, 1.2]) }), enu: Object.freeze([0, 0, 0.6]), color: 0x2a333d }),
  tower: Object.freeze({ shape: Object.freeze({ type: 'box', size: Object.freeze([8, 8, 72]) }), enu: Object.freeze([-47, 0, 36]), color: 0x3a444f }),
  landingZone: Object.freeze({ shape: Object.freeze({ type: 'cylinder', radius: 60, height: 0.8 }), enu: Object.freeze([0, 0, 0.4]), color: 0x26343d }),
  droneship: Object.freeze({ shape: Object.freeze({ type: 'box', size: Object.freeze([91, 52, 6]) }), enu: Object.freeze([0, 0, 3]), color: 0x2d3742 }),
  base: Object.freeze({ shape: Object.freeze({ type: 'box', size: Object.freeze([120, 84, 12]) }), enu: Object.freeze([0, 0, 6]), color: 0x303943 }),
});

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
  for (const site of siteList(sites)) {
    const assets = ASSETS_BY_SITE_TYPE[site.type] ?? [];
    for (const kind of assets) {
      if (kinds !== null && !kinds.includes(kind)) continue;
      const look = ASSET_LOOK[kind];
      specs.push(Object.freeze({
        id: `${site.id}-${kind}`,
        siteId: site.id,
        siteType: site.type,
        kind,
        shape: look.shape,
        enu: look.enu,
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
      geometry = new THREE.CylinderGeometry(spec.shape.radius, spec.shape.radius, spec.shape.height, Math.max(12, preset.earthSegments));
      geometry.rotateX(Math.PI / 2);
    }
    const mesh = new THREE.Mesh(geometry, materialFor(spec.kind, spec.color));
    mesh.name = `scenery:${spec.id}`;
    mesh.receiveShadow = preset.shadows;
    mesh.castShadow = preset.shadows;
    group.add(mesh);
    entries.push({ spec, mesh, frame: frameOf(site) });
  }

  const showVehicles = new Map();
  let vehiclesVisible = true;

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

    /** Re-place every asset relative to the current floating origin and Earth rotation. */
    sync({ origin, theta = 0 } = {}) {
      if (!origin || typeof origin.toRender !== 'function') throw new TypeError('scenery.sync: needs a floating origin');
      for (const entry of entries) place(entry.mesh, entry.frame, entry.spec.enu, origin, theta);
      for (const entry of showVehicles.values()) {
        place(entry.mesh, entry.frame, entry.enu, origin, theta);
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
