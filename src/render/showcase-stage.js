/**
 * ZADS Aerospace Command Hub — Shared 3D Launch Base Showcase Builder.
 *
 * Dependency-injected `THREE` (zero top-level `'three'` import — the render layer stays headless
 * and boundary-clean). Builds all three ZADS launch complexes inside ONE shared Three.js scene and
 * ONE WebGLRenderer (mobile-GPU safe):
 *
 *   1. `lc-39a`     — LC-39A · Kennedy Space Center: REAL `buildVehicleMesh(f9b5, detailLevel: 'medium')`
 *                     on a procedural launch pedestal, open steel lattice Transporter-Erector
 *                     strongback, flame trench, lightning masts, tank farm and pad lighting.
 *   2. `pad-39a-h`  — Pad 39A-H · Cape Canaveral: REAL `buildVehicleMesh(fh, detailLevel: 'low')`
 *                     (27 Merlin engines, tri-core) on a wide heavy pedestal + heavy strongback.
 *   3. `starbase-a` — Starbase Pad A · Boca Chica: procedural 121 m stainless-steel 304L Starship +
 *                     Super Heavy (belly tiles, 4 aero flaps, forward grid fins), Orbital Launch
 *                     Mount (OLM) and Mechazilla catch tower with chopstick arms (M3 preview).
 *
 * Camera: smooth orbital control with touch/mouse drag-to-orbit, gentle idle turntable drift,
 * smoothed lerp transitions when switching bases, automatic resize and full disposal.
 */

import { buildVehicle } from '../vehicle/stack-builder.js';
import { buildVehicleMesh } from './vehicle-mesh.js';

export const SHOWCASE_BASE_IDS = Object.freeze(['lc-39a', 'pad-39a-h', 'starbase-a']);

export const SHOWCASE_BASE_CATALOG = Object.freeze({
  'lc-39a': Object.freeze({
    id: 'lc-39a',
    name: 'LC-39A',
    site: 'Kennedy Space Center',
    padLabel: 'LC-39A · Falcon 9 B5',
    vehicleId: 'f9b5',
    vehicleName: 'Falcon 9 Block 5',
    status: 'ACTIVE',
    statusKind: 'active',
    camera: Object.freeze({ radius: 128, theta: 0.62, phi: 1.58, targetY: 38, targetX: 0, targetZ: 0 }),
    drift: 0.042,
  }),
  'pad-39a-h': Object.freeze({
    id: 'pad-39a-h',
    name: 'Pad 39A-H',
    site: 'Cape Canaveral',
    padLabel: 'Pad 39A-H · Falcon Heavy',
    vehicleId: 'fh',
    vehicleName: 'Falcon Heavy',
    status: 'ACTIVE TRI-CORE',
    statusKind: 'active',
    camera: Object.freeze({ radius: 146, theta: 0.74, phi: 1.56, targetY: 40, targetX: 0, targetZ: 0 }),
    drift: 0.038,
  }),
  'starbase-a': Object.freeze({
    id: 'starbase-a',
    name: 'Starbase Pad A',
    site: 'Boca Chica',
    padLabel: 'Starbase Pad A · Starship M3',
    vehicleId: 'starship',
    vehicleName: 'Starship / Super Heavy',
    status: 'M3 DEVELOPMENT',
    statusKind: 'dev',
    camera: Object.freeze({ radius: 212, theta: 0.82, phi: 1.55, targetY: 74, targetX: -8, targetZ: 0 }),
    drift: 0.034,
  }),
});

const ORBIT_SENSITIVITY_X = 0.0055;
const ORBIT_SENSITIVITY_Y = 0.0036;
const PHI_MIN = 0.62;
const PHI_MAX = 1.74;
const DRIFT_PAUSE_S = 4;
const CAMERA_SMOOTHING = 5.5;
const MAX_FRAME_DT = 0.05;

const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);

function clamp(value, lo, hi) {
  return value < lo ? lo : value > hi ? hi : value;
}

/** Normalise the many shapes callers pass for parsed vehicle data into buildVehicle() input. */
function normalizeVehicleData(data, structures) {
  if (!data) return null;
  const file = data.file ?? data;
  const rawVehicles = data.vehicles ?? file.vehicles;
  const vehicleList = Array.isArray(rawVehicles)
    ? rawVehicles
    : (rawVehicles && Array.isArray(rawVehicles.vehicles) ? rawVehicles.vehicles : null);
  if (!vehicleList) return null;
  const sourceFile = rawVehicles && Array.isArray(rawVehicles.vehicles) ? rawVehicles : file;
  const fileDefinitions = Array.isArray(sourceFile.structureDefinitions) ? sourceFile.structureDefinitions : [];
  const extraDefinitions = structures ?? data.structures ?? [];
  const seen = new Set();
  const definitions = [];
  for (const definition of [...fileDefinitions, ...(Array.isArray(extraDefinitions) ? extraDefinitions : [])]) {
    if (!definition || seen.has(definition.id)) continue;
    seen.add(definition.id);
    definitions.push(definition);
  }
  return {
    vehicles: vehicleList,
    structureDefinitions: definitions,
    templates: data.templates ?? sourceFile.templates ?? {},
    engineEnvelopes: data.engineEnvelopes ?? sourceFile.engineEnvelopes ?? {},
  };
}

/**
 * Create the single-WebGL-context 3D launch-base showcase.
 *
 * @param {object} options
 * @param {object} options.THREE                 injected Three.js namespace (required)
 * @param {HTMLCanvasElement|object|null} [options.canvas]  target canvas (one renderer)
 * @param {object} [options.data]                parsed f9-vehicles.json or `{ vehicles, structures }`
 * @param {Array} [options.structures]           f9b5-structures.json `.parts` (optional override)
 * @param {string} [options.activeBase='lc-39a'] one of SHOWCASE_BASE_IDS
 * @param {Element|null} [options.orbitElement]  element that receives drag-to-orbit pointers (default canvas)
 * @param {boolean} [options.autoStart=true]     start the requestAnimationFrame loop when available
 * @param {boolean} [options.reducedMotion=false] disable idle turntable drift
 */
export function createShowcaseStage({
  THREE,
  canvas = null,
  data = null,
  structures = null,
  activeBase = 'lc-39a',
  orbitElement = null,
  autoStart = true,
  reducedMotion = false,
} = {}) {
  if (!THREE) throw new TypeError('createShowcaseStage: THREE must be injected');
  if (!THREE.Group || !THREE.Mesh || !THREE.Scene) {
    throw new TypeError('createShowcaseStage: the injected THREE is missing Group/Mesh/Scene');
  }
  if (!SHOWCASE_BASE_IDS.includes(activeBase)) {
    throw new RangeError(`createShowcaseStage: unknown base "${activeBase}"`);
  }

  const vehicleData = normalizeVehicleData(data, structures);
  const doubleSide = THREE.DoubleSide !== undefined ? { side: THREE.DoubleSide } : {};

  /* ── shared GPU resources ─────────────────────────────────────────────── */

  const geometries = [];
  const geometryCache = new Map();
  const materials = [];
  const vehicleRigs = [];

  const cachedGeometry = (key, factory) => {
    if (geometryCache.has(key)) return geometryCache.get(key);
    const geometry = factory();
    geometryCache.set(key, geometry);
    geometries.push(geometry);
    return geometry;
  };
  const boxGeometry = (w, h, d) => cachedGeometry(`box:${w}:${h}:${d}`, () => new THREE.BoxGeometry(w, h, d));
  const cylinderGeometry = (rt, rb, h, seg, openEnded, thetaStart, thetaLength) => {
    const key = `cyl:${rt}:${rb}:${h}:${seg}:${openEnded ? 1 : 0}:${thetaStart}:${thetaLength}`;
    return cachedGeometry(key, () => {
      if (thetaStart === undefined) {
        return new THREE.CylinderGeometry(rt, rb, h, seg, 1, Boolean(openEnded));
      }
      return new THREE.CylinderGeometry(rt, rb, h, seg, 1, Boolean(openEnded), thetaStart, thetaLength);
    });
  };
  const sphereGeometry = (r, ws, hs) => cachedGeometry(`sph:${r}:${ws}:${hs}`, () => new THREE.SphereGeometry(r, ws, hs));

  const standard = (color, roughness, metalness, extra = {}) => {
    const material = new THREE.MeshStandardMaterial({ color, roughness, metalness, ...extra });
    materials.push(material);
    return material;
  };
  const basic = (color, extra = {}) => {
    const material = new THREE.MeshBasicMaterial({ color, ...extra });
    materials.push(material);
    return material;
  };

  const mats = {
    ground: standard(0x0b0f16, 0.96, 0.02),
    sand: standard(0x2a231c, 0.97, 0.02),
    apron: standard(0x3f4651, 0.9, 0.06),
    apronRim: standard(0x252b34, 0.88, 0.08),
    concrete: standard(0x646b76, 0.86, 0.06),
    concreteDark: standard(0x343a43, 0.9, 0.05),
    trench: standard(0x07090d, 0.96, 0.02),
    steel: standard(0xc4ccd7, 0.4, 0.72),
    steelDark: standard(0x48525f, 0.46, 0.7),
    steelWarm: standard(0x8993a0, 0.44, 0.68),
    white: standard(0xeef3f8, 0.45, 0.1),
    black: standard(0x0c0f14, 0.68, 0.18, doubleSide),
    stainless: standard(0xc6ced7, 0.26, 0.88),
    stainlessDark: standard(0x7b8592, 0.34, 0.82),
    tileBlack: standard(0x0a0b0e, 0.88, 0.06, doubleSide),
    flap: standard(0x252a31, 0.52, 0.55, doubleSide),
    orange: standard(0xff7a2f, 0.55, 0.25, { emissive: 0x3d1500, emissiveIntensity: 0.5 }),
    beaconRed: basic(0xff3b30),
    beaconCyan: basic(0x9fe8ff),
    coolLight: basic(0xb8ecff),
    warmLight: basic(0xffe7c2),
  };

  /* ── scene, renderer, camera, lights ──────────────────────────────────── */

  const scene = new THREE.Scene();
  const background = new THREE.Color(0x04060b);
  scene.background = background;
  if (THREE.Fog) scene.fog = new THREE.Fog(0x04060b, 260, 1050);

  let width = isFiniteNumber(canvas?.clientWidth) && canvas.clientWidth > 0
    ? canvas.clientWidth
    : (isFiniteNumber(globalThis.innerWidth) ? globalThis.innerWidth : 1280);
  let height = isFiniteNumber(canvas?.clientHeight) && canvas.clientHeight > 0
    ? canvas.clientHeight
    : (isFiniteNumber(globalThis.innerHeight) ? globalThis.innerHeight : 720);

  let renderer = null;
  if (typeof THREE.WebGLRenderer === 'function') {
    renderer = new THREE.WebGLRenderer({
      canvas: canvas ?? undefined,
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance',
    });
    const dpr = isFiniteNumber(globalThis.devicePixelRatio) ? globalThis.devicePixelRatio : 1;
    renderer.setPixelRatio(Math.min(Math.max(dpr, 1), 2));
    renderer.setSize(width, height, false);
    if (renderer.shadowMap) renderer.shadowMap.enabled = false;
    if (THREE.ACESFilmicToneMapping !== undefined) renderer.toneMapping = THREE.ACESFilmicToneMapping;
    if ('toneMappingExposure' in renderer) renderer.toneMappingExposure = 1.18;
    if (THREE.SRGBColorSpace !== undefined && 'outputColorSpace' in renderer) renderer.outputColorSpace = THREE.SRGBColorSpace;
    if (THREE.PCFSoftShadowMap !== undefined && renderer.shadowMap) renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  }

  const camera = new THREE.PerspectiveCamera(40, width / Math.max(1, height), 0.5, 1600);

  const hemi = new THREE.HemisphereLight(0x7fa2d8, 0x0a0d14, 0.85);
  scene.add(hemi);
  const keyLight = new THREE.DirectionalLight(0xffd8b0, 2.6);
  keyLight.position.set(-70, 95, 85);
  scene.add(keyLight);
  const rimLight = new THREE.DirectionalLight(0x55c7ff, 2.1);
  rimLight.position.set(78, 58, -95);
  scene.add(rimLight);
  const fillLight = new THREE.DirectionalLight(0x8fa6ff, 0.75);
  fillLight.position.set(28, 34, 115);
  scene.add(fillLight);

  /* ── primitive builders (stub-compatible: boxes, cylinders, spheres, lathe) */

  const addMesh = (parent, geometry, material, x = 0, y = 0, z = 0, name = '') => {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(x, y, z);
    if (name) mesh.name = name;
    parent.add(mesh);
    return mesh;
  };
  const box = (parent, w, h, d, material, x = 0, y = 0, z = 0, name = '') => (
    addMesh(parent, boxGeometry(w, h, d), material, x, y, z, name)
  );
  const cyl = (parent, rt, rb, h, seg, material, x = 0, y = 0, z = 0, name = '', opts = {}) => (
    addMesh(
      parent,
      cylinderGeometry(rt, rb, h, seg, opts.openEnded, opts.thetaStart, opts.thetaLength),
      material, x, y, z, name,
    )
  );
  const sphere = (parent, r, material, x = 0, y = 0, z = 0, name = '') => (
    addMesh(parent, sphereGeometry(r, 18, 12), material, x, y, z, name)
  );
  const lathe = (parent, points, seg, material, x = 0, y = 0, z = 0, name = '', phiStart = 0, phiLength = Math.PI * 2) => {
    const geometry = new THREE.LatheGeometry(points, seg, phiStart, phiLength);
    geometries.push(geometry);
    return addMesh(parent, geometry, material, x, y, z, name);
  };
  const strut = (parent, x1, y1, z1, x2, y2, z2, thickness, material, name = '') => {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const dz = z2 - z1;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-4) return null;
    const node = box(parent, thickness, len, thickness, material, (x1 + x2) / 2, (y1 + y2) / 2, (z1 + z2) / 2, name);
    if (node.quaternion?.setFromUnitVectors && THREE.Vector3) {
      node.quaternion.setFromUnitVectors(
        new THREE.Vector3(0, 1, 0),
        new THREE.Vector3(dx / len, dy / len, dz / len),
      );
    } else if (node.rotation) {
      node.rotation.z = -Math.atan2(dx, dy);
      node.rotation.x = Math.atan2(dz, Math.hypot(dx, dy));
    }
    return node;
  };

  /* ── launch-base builders ─────────────────────────────────────────────── */

  function addFlameTrench(group, padWidth, length, zStart) {
    box(group, padWidth, 0.12, length, mats.trench, 0, 0.07, zStart + length / 2, 'flame-trench');
    box(group, 1.2, 1.5, length, mats.concreteDark, -padWidth / 2 - 0.4, 0.75, zStart + length / 2, 'flame-trench-wall');
    box(group, 1.2, 1.5, length, mats.concreteDark, padWidth / 2 + 0.4, 0.75, zStart + length / 2, 'flame-trench-wall');
  }

  function addClamps(group, radius, y, count) {
    const clamps = [];
    for (let k = 0; k < count; k += 1) {
      const angle = Math.PI / count + (Math.PI * 2 * k) / count;
      const x = Math.cos(angle) * radius;
      const z = Math.sin(angle) * radius;
      const clamp = box(group, 1.1, 1.15, 1.5, mats.steelDark, x, y + 0.55, z, 'hold-down-clamp');
      clamp.rotation.y = -angle;
      clamps.push(clamp);
    }
    return clamps;
  }

  function addLightningMasts(group, radius, mastHeight) {
    const masts = [];
    for (let k = 0; k < 4; k += 1) {
      const angle = Math.PI / 4 + (Math.PI * 2 * k) / 4;
      const x = Math.cos(angle) * radius;
      const z = Math.sin(angle) * radius;
      const mast = cyl(group, 0.3, 0.55, mastHeight, 8, mats.steelWarm, x, mastHeight / 2, z, 'lightning-mast');
      const crossarm = box(group, 2.6, 0.22, 0.22, mats.steelWarm, x, mastHeight * 0.86, z, 'mast-crossarm');
      const beacon = sphere(group, 0.55, mats.beaconRed, x, mastHeight + 0.35, z, 'mast-beacon');
      const light = box(group, 1.1, 0.42, 0.62, mats.warmLight, x * 0.94, mastHeight * 0.62, z * 0.94, 'pad-light');
      light.rotation.y = -angle;
      masts.push({ x, z, mast, crossarm, beacon, light });
    }
    return masts;
  }

  function addTankFarm(group, z, count, material = mats.white) {
    const farm = new THREE.Group();
    farm.name = 'tank-farm';
    for (let i = 0; i < count; i += 1) {
      const x = (i - (count - 1) / 2) * 9.5;
      sphere(farm, 3.1, material, x, 6.2, z, 'cryo-tank');
      cyl(farm, 0.28, 0.34, 3.6, 6, mats.steelDark, x - 1.8, 1.8, z);
      cyl(farm, 0.28, 0.34, 3.6, 6, mats.steelDark, x + 1.8, 1.8, z);
      cyl(farm, 0.28, 0.34, 3.6, 6, mats.steelDark, x, 1.8, z + 1.8);
      cyl(farm, 0.28, 0.34, 3.6, 6, mats.steelDark, x, 1.8, z - 1.8);
      box(farm, 6.4, 0.35, 6.4, mats.concreteDark, x, 0.18, z);
    }
    group.add(farm);
    return farm;
  }

  /** Open steel lattice Transporter-Erector strongback. */
  function addStrongback(group, xCenter, height, width, depth, levels) {
    const tower = new THREE.Group();
    tower.name = 'transporter-erector';
    const hx = width / 2;
    const hz = depth / 2;
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        box(tower, 0.34, height, 0.34, mats.steel, xCenter + sx * hx, height / 2, sz * hz, 'strongback-rail');
      }
    }
    const bay = height / levels;
    for (let level = 0; level <= levels; level += 1) {
      const y = Math.min(height, level * bay);
      for (const sz of [-1, 1]) {
        box(tower, width, 0.2, 0.2, mats.steelWarm, xCenter, y, sz * hz, 'strongback-rung');
      }
      for (const sx of [-1, 1]) {
        box(tower, 0.2, 0.2, depth, mats.steelWarm, xCenter + sx * hx, y, 0, 'strongback-rung');
      }
    }
    for (let bayIndex = 0; bayIndex < levels; bayIndex += 1) {
      const y0 = bayIndex * bay;
      const y1 = (bayIndex + 1) * bay;
      const flip = bayIndex % 2 === 0 ? 1 : -1;
      for (const sz of [-1, 1]) {
        strut(tower, xCenter - flip * hx, y0, sz * hz, xCenter + flip * hx, y1, sz * hz, 0.17, mats.steelWarm, 'strongback-brace');
      }
      const side = bayIndex % 2 === 0 ? 1 : -1;
      strut(tower, xCenter + side * hx, y0, -hz, xCenter + side * hx, y1, hz, 0.17, mats.steelWarm, 'strongback-brace');
    }
    // Umbilical cradle / crew-access arm near the top, reaching toward the vehicle.
    box(tower, 3.6, 0.5, 0.6, mats.steel, xCenter + hx + 1.4, height * 0.86, 0, 'umbilical-arm');
    box(tower, 2.2, 0.5, 0.6, mats.steelDark, xCenter + hx + 1.2, height * 0.7, 0, 'umbilical-arm');
    box(tower, width + 1.4, 1.2, depth + 1.4, mats.steelDark, xCenter, 0.6, 0, 'strongback-base');
    group.add(tower);
    return tower;
  }

  function buildFalconPadGroup(baseId, heavy) {
    const group = new THREE.Group();
    group.name = `base:${baseId}`;
    const deckTop = heavy ? 4.8 : 4.2;
    const apronRadius = heavy ? 44 : 38;

    cyl(group, heavy ? 520 : 440, heavy ? 520 : 440, 0.2, 48, mats.ground, 0, -0.62, 0, 'ground-plane');
    cyl(group, apronRadius + 0.4, apronRadius + 0.4, 0.34, 48, mats.apronRim, 0, -0.26, 0, 'apron-rim');
    cyl(group, apronRadius, apronRadius, 0.5, 48, mats.apron, 0, -0.25, 0, 'launch-apron');

    const padSize = heavy ? 17 : 13;
    box(group, padSize, deckTop, padSize, mats.concrete, 0, deckTop / 2, 0, 'launch-pedestal');
    box(group, padSize + 3.4, 0.5, padSize + 3.4, mats.concreteDark, 0, 0.25, 0, 'pedestal-plinth');
    box(group, padSize * 0.62, 0.5, padSize * 0.62, mats.steelDark, 0, deckTop + 0.1, 0, 'mount-ring');
    addFlameTrench(group, heavy ? 9.5 : 7.5, heavy ? 34 : 30, padSize / 2 + 1);
    addClamps(group, heavy ? 4.4 : 3.35, deckTop + 0.35, heavy ? 6 : 4);
    addLightningMasts(group, heavy ? 30 : 25, heavy ? 78 : 70);
    addStrongback(group, heavy ? -8.3 : -6.1, heavy ? 68 : 62, 2.3, 2.3, heavy ? 11 : 10);
    addTankFarm(group, heavy ? -30 : -25, heavy ? 3 : 2, mats.white);

    // Pad floodlight bars along the apron edge.
    for (const sx of [-1, 1]) {
      box(group, 0.35, 4.6, 0.35, mats.steelDark, sx * (apronRadius - 7), 2.3, 18, 'pad-light-pole');
      box(group, 1.5, 0.4, 0.75, mats.coolLight, sx * (apronRadius - 7), 4.7, 17.7, 'pad-light');
    }

    group.userData = { baseId, kind: 'zads-launch-base', deckTop, heavy };
    return { group, deckTop };
  }

  function buildStarshipGroup() {
    const group = new THREE.Group();
    group.name = 'base:starbase-a';

    const olmTop = 20;
    const boosterRadius = 4.5;
    const boosterHeight = 71;
    const shipHeight = 50;

    cyl(group, 520, 520, 0.2, 48, mats.sand, 0, -0.46, 0, 'ground-plane');
    cyl(group, 42, 42, 0.55, 48, mats.apronRim, 0, -0.1, 0, 'apron-rim');
    cyl(group, 40, 40, 0.55, 48, mats.apron, 0, -0.02, 0, 'launch-apron');

    /* Orbital Launch Mount (OLM): 6 legs + ring table. */
    const olm = new THREE.Group();
    olm.name = 'orbital-launch-mount';
    for (let k = 0; k < 6; k += 1) {
      const angle = (Math.PI * 2 * k) / 6;
      const lx = Math.cos(angle) * 7.6;
      const lz = Math.sin(angle) * 7.6;
      box(olm, 2.4, olmTop - 2.2, 2.4, mats.concreteDark, lx, (olmTop - 2.2) / 2, lz, 'olm-leg');
    }
    for (let k = 0; k < 6; k += 1) {
      const a0 = (Math.PI * 2 * k) / 6;
      const a1 = (Math.PI * 2 * (k + 1)) / 6;
      strut(
        olm,
        Math.cos(a0) * 7.6, 2, Math.sin(a0) * 7.6,
        Math.cos(a1) * 7.6, olmTop - 3.5, Math.sin(a1) * 7.6,
        0.34, mats.steelDark, 'olm-brace',
      );
    }
    cyl(olm, 9.8, 9.8, 2.8, 32, mats.steelDark, 0, olmTop - 1.4, 0, 'olm-table', { openEnded: true });
    cyl(olm, 9.4, 9.4, 1.3, 32, mats.steelWarm, 0, olmTop - 2.75, 0, 'olm-deck');
    for (let k = 0; k < 6; k += 1) {
      const angle = (Math.PI * 2 * k) / 6;
      const rx = Math.cos(angle) * 7.2;
      const rz = Math.sin(angle) * 7.2;
      const support = box(olm, 3.2, 0.6, 2.2, mats.steel, rx, olmTop - 0.85, rz, 'olm-support');
      support.rotation.y = -angle;
    }
    // Emissive deck lighting around the OLM ring.
    for (let k = 0; k < 8; k += 1) {
      const angle = (Math.PI * 2 * k) / 8;
      box(olm, 0.9, 0.22, 0.4, mats.coolLight, Math.cos(angle) * 10.4, olmTop + 0.35, Math.sin(angle) * 10.4, 'olm-light');
    }
    group.add(olm);

    /* Super Heavy booster (71 m) + hot-stage ring. */
    const booster = new THREE.Group();
    booster.name = 'super-heavy-booster';
    const boosterBottom = olmTop;
    const barrelHeight = boosterHeight - 4;
    const barrelCenter = boosterBottom + barrelHeight / 2;
    cyl(booster, 4.35, 4.35, 2.4, 28, mats.steelDark, 0, boosterBottom + 1.1, 0, 'superheavy-engine-skirt');
    for (let k = 0; k < 13; k += 1) {
      const angle = (Math.PI * 2 * k) / 13;
      cyl(booster, 0.36, 0.52, 1.15, 8, mats.steelDark, Math.cos(angle) * 3.2, boosterBottom + 0.2, Math.sin(angle) * 3.2, 'raptor-bell');
    }
    cyl(booster, boosterRadius, boosterRadius, barrelHeight, 36, mats.stainless, 0, barrelCenter, 0, 'superheavy-barrel');
    const ringLevels = 8;
    for (let i = 1; i < ringLevels; i += 1) {
      const y = boosterBottom + 2.5 + ((barrelHeight - 4) * i) / ringLevels;
      cyl(booster, 4.54, 4.54, 0.12, 36, mats.stainlessDark, 0, y, 0, 'weld-ring');
    }
    cyl(booster, 4.56, 4.56, 4, 36, mats.stainlessDark, 0, boosterBottom + boosterHeight - 2, 0, 'hot-stage-ring');
    // Forward grid fins (4) around the top of the booster.
    for (let k = 0; k < 4; k += 1) {
      const angle = (Math.PI * 2 * k) / 4 + Math.PI / 4;
      const fin = new THREE.Group();
      fin.name = 'superheavy-grid-fin';
      const radial = box(fin, 3.2, 3.4, 0.42, mats.steelDark, 6.15, 0, 0, 'grid-fin-body');
      box(fin, 3.2, 0.18, 0.55, mats.steelWarm, 6.15, 1.45, 0, 'grid-fin-rib');
      box(fin, 3.2, 0.18, 0.55, mats.steelWarm, 6.15, -1.45, 0, 'grid-fin-rib');
      box(fin, 0.16, 3.4, 0.55, mats.steelWarm, 5.0, 0, 0, 'grid-fin-rib');
      box(fin, 0.16, 3.4, 0.55, mats.steelWarm, 7.25, 0, 0, 'grid-fin-rib');
      fin.position.set(0, boosterBottom + boosterHeight - 8.2, 0);
      fin.rotation.y = -angle;
      booster.add(fin);
      radial.name = 'grid-fin-body';
    }
    booster.position.set(0, 0, 0);
    group.add(booster);

    /* Starship upper stage (50 m): 33 m barrel + 17 m ogive nose, belly tiles + 4 flaps. */
    const ship = new THREE.Group();
    ship.name = 'starship-upper-stage';
    const shipBottom = boosterBottom + boosterHeight;
    const shipBarrelHeight = 33;
    const noseHeight = shipHeight - shipBarrelHeight;
    const shipBarrelCenter = shipBottom + shipBarrelHeight / 2;
    cyl(ship, boosterRadius, boosterRadius, shipBarrelHeight, 36, mats.stainless, 0, shipBarrelCenter, 0, 'starship-barrel');
    for (let i = 1; i < 5; i += 1) {
      const y = shipBottom + (shipBarrelHeight * i) / 5;
      cyl(ship, 4.54, 4.54, 0.12, 36, mats.stainlessDark, 0, y, 0, 'weld-ring');
    }
    // Black heatshield belly tiles (half shell facing windward side, barrel + nose).
    cyl(
      ship, 4.58, 4.58, shipBarrelHeight, 28, mats.tileBlack, 0, shipBarrelCenter, 0,
      'heatshield-belly', { openEnded: true, thetaStart: 0, thetaLength: Math.PI },
    );
    const nosePoints = [];
    const noseSteps = 16;
    for (let i = 0; i <= noseSteps; i += 1) {
      const t = i / noseSteps;
      const radius = boosterRadius * Math.pow(Math.max(0, 1 - t), 0.62);
      nosePoints.push(new THREE.Vector2(Math.max(0.02, radius), t * noseHeight));
    }
    lathe(ship, nosePoints, 36, mats.stainless, 0, shipBottom + shipBarrelHeight, 0, 'starship-nosecone');
    const noseTilePoints = nosePoints.map((point) => new THREE.Vector2(point.x * 1.012 + 0.01, point.y));
    lathe(ship, noseTilePoints, 20, mats.tileBlack, 0, shipBottom + shipBarrelHeight, 0, 'heatshield-nose', 0, Math.PI);

    // 4 aero body flaps: two aft + two forward, opposite windward/leeward sides.
    const flaps = [];
    const addFlap = (y, height, span, width, azimuth, name) => {
      const holder = new THREE.Group();
      holder.name = name;
      box(holder, span, height, width, mats.flap, boosterRadius + span / 2 - 0.25, 0, 0, 'flap-surface');
      box(holder, 0.5, height + 0.6, width + 0.35, mats.steelDark, boosterRadius + 0.15, 0, 0, 'flap-hinge');
      holder.position.set(0, y, 0);
      holder.rotation.y = -azimuth;
      ship.add(holder);
      flaps.push(holder);
    };
    addFlap(shipBottom + 6.5, 7.5, 4.6, 3.8, 0, 'starship-aft-flap');
    addFlap(shipBottom + 6.5, 7.5, 4.6, 3.8, Math.PI, 'starship-aft-flap');
    addFlap(shipBottom + shipBarrelHeight - 5.5, 4.4, 3.6, 2.7, 0, 'starship-forward-flap');
    addFlap(shipBottom + shipBarrelHeight - 5.5, 4.4, 3.6, 2.7, Math.PI, 'starship-forward-flap');
    ship.position.set(0, 0, 0);
    group.add(ship);

    /* Mechazilla catch tower + carriage + chopstick arms. */
    const towerX = -31;
    const towerZ = -4;
    const towerHalf = 4;
    const towerHeight = 145;
    const tower = new THREE.Group();
    tower.name = 'mechazilla-tower';
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        box(tower, 1.0, towerHeight, 1.0, mats.steel, towerX + sx * towerHalf, towerHeight / 2, towerZ + sz * towerHalf, 'tower-column');
      }
    }
    const towerLevels = 12;
    const levelHeight = towerHeight / towerLevels;
    for (let level = 0; level <= towerLevels; level += 1) {
      const y = Math.min(towerHeight, level * levelHeight);
      for (const sz of [-1, 1]) {
        box(tower, towerHalf * 2, 0.42, 0.42, mats.steelWarm, towerX, y, towerZ + sz * towerHalf, 'tower-frame');
      }
      for (const sx of [-1, 1]) {
        box(tower, 0.42, 0.42, towerHalf * 2, mats.steelWarm, towerX + sx * towerHalf, y, towerZ, 'tower-frame');
      }
    }
    for (let bayIndex = 0; bayIndex < towerLevels; bayIndex += 1) {
      const y0 = bayIndex * levelHeight;
      const y1 = (bayIndex + 1) * levelHeight;
      const flip = bayIndex % 2 === 0 ? 1 : -1;
      for (const sz of [-1, 1]) {
        strut(
          tower,
          towerX - flip * towerHalf, y0, towerZ + sz * towerHalf,
          towerX + flip * towerHalf, y1, towerZ + sz * towerHalf,
          0.32, mats.steelWarm, 'tower-brace',
        );
      }
      const side = bayIndex % 2 === 0 ? 1 : -1;
      strut(
        tower,
        towerX + side * towerHalf, y0, towerZ - towerHalf,
        towerX + side * towerHalf, y1, towerZ + towerHalf,
        0.32, mats.steelWarm, 'tower-brace',
      );
    }
    box(tower, towerHalf * 2 + 1.2, 1.4, towerHalf * 2 + 1.2, mats.concreteDark, towerX, 0.7, towerZ, 'tower-plinth');
    cyl(tower, 0.22, 0.32, 22, 8, mats.steelWarm, towerX, towerHeight + 11, towerZ, 'tower-lightning-rod');
    sphere(tower, 0.55, mats.beaconRed, towerX, towerHeight + 22.3, towerZ, 'tower-beacon');
    // Emissive aviation markers along the tower.
    for (const y of [36, 72, 108, 140]) {
      box(tower, 0.8, 0.35, 0.5, mats.coolLight, towerX + towerHalf + 0.5, y, towerZ, 'tower-light');
    }
    group.add(tower);

    const carriageY = 108;
    const carriage = new THREE.Group();
    carriage.name = 'mechazilla-carriage';
    box(carriage, towerHalf * 2 + 2.4, 10, towerHalf * 2 + 2.4, mats.steelDark, towerX, carriageY, towerZ, 'carriage-block');
    for (const sz of [-1, 1]) {
      box(carriage, 1.2, 1.6, 1.2, mats.orange, towerX + towerHalf + 1.2, carriageY + 3.5, towerZ + sz * 5.5, 'chopstick-hinge');
      const arm = box(carriage, 38, 1.45, 1.25, mats.steel, towerX + towerHalf + 2.4 + 19, carriageY, towerZ + sz * 5.5, 'chopstick-arm');
      box(carriage, 2.6, 0.55, 2.1, mats.orange, towerX + towerHalf + 2.4 + 38, carriageY - 0.6, towerZ + sz * 5.5, 'chopstick-pad');
      strut(
        carriage,
        towerX + towerHalf + 2.4, carriageY + 4.2, towerZ + sz * 5.5,
        towerX + towerHalf + 16, carriageY + 0.8, towerZ + sz * 5.5,
        0.55, mats.steelWarm, 'chopstick-cable',
      );
      arm.name = 'chopstick-arm';
    }
    box(carriage, 3.2, 1.8, 13.4, mats.steelDark, towerX + towerHalf + 4.4, carriageY + 1.2, towerZ, 'carriage-crossbeam');
    group.add(carriage);

    // Tank farm + QD sheds on the opposite side of the pad.
    addTankFarm(group, -32, 3, mats.stainless);

    group.userData = {
      baseId: 'starbase-a',
      kind: 'zads-launch-base',
      deckTop: olmTop,
      totalHeightM: boosterHeight + shipHeight,
      towerHeightM: towerHeight + 22,
      parts: { olm, booster, ship, tower, carriage, flaps },
    };
    return { group, deckTop: olmTop };
  }

  /** Lightweight fallback silhouette used only when no vehicle data was supplied. */
  function buildPlaceholderRocket() {
    const group = new THREE.Group();
    group.name = 'placeholder-vehicle';
    cyl(group, 1.83, 1.83, 48, 16, mats.white, 0, 26, 0, 'placeholder-body');
    cyl(group, 0.25, 1.83, 12, 16, mats.white, 0, 56, 0, 'placeholder-nose');
    return { group, rig: null };
  }

  function attachVehicle(baseGroup, vehicleId, detailLevel, deckTop) {
    if (!vehicleData) {
      const fallback = buildPlaceholderRocket();
      fallback.group.position.set(0, deckTop, 0);
      baseGroup.add(fallback.group);
      return null;
    }
    const built = buildVehicle(vehicleData, vehicleId, {
      structureDefinitions: vehicleData.structureDefinitions,
    });
    const rig = buildVehicleMesh(built.assembly, {
      THREE,
      detailLevel,
      segments: detailLevel === 'low' ? 14 : 20,
      textureSize: 256,
    });
    rig.group.name = vehicleId;
    rig.group.rotation.x = -Math.PI / 2;
    rig.group.position.set(0, deckTop, 0);
    baseGroup.add(rig.group);
    vehicleRigs.push(rig);
    return rig;
  }

  /* ── assemble the 3 bases inside ONE scene ────────────────────────────── */

  const bases = new Map();

  const lc39a = buildFalconPadGroup('lc-39a', false);
  attachVehicle(lc39a.group, 'f9b5', 'medium', lc39a.deckTop);
  bases.set('lc-39a', { ...lc39a, rig: vehicleRigs[vehicleRigs.length - 1] ?? null });
  scene.add(lc39a.group);

  const pad39ah = buildFalconPadGroup('pad-39a-h', true);
  attachVehicle(pad39ah.group, 'fh', 'low', pad39ah.deckTop);
  bases.set('pad-39a-h', { ...pad39ah, rig: vehicleRigs[vehicleRigs.length - 1] ?? null });
  scene.add(pad39ah.group);

  const starbase = buildStarshipGroup();
  bases.set('starbase-a', { ...starbase, rig: null });
  scene.add(starbase.group);

  /* ── twilight starfield ───────────────────────────────────────────────── */

  if (THREE.BufferGeometry && THREE.Float32BufferAttribute && THREE.Points && THREE.PointsMaterial) {
    const starCount = 260;
    const positions = new Float32Array(starCount * 3);
    let seed = 977;
    const next = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    for (let i = 0; i < starCount; i += 1) {
      const theta = next() * Math.PI * 2;
      const y = next() * 0.92 - 0.08;
      const r = Math.sqrt(Math.max(0, 1 - y * y));
      const radius = 700 + next() * 120;
      positions[i * 3] = Math.cos(theta) * r * radius;
      positions[i * 3 + 1] = y * radius;
      positions[i * 3 + 2] = Math.sin(theta) * r * radius;
    }
    const starGeometry = new THREE.BufferGeometry();
    starGeometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    const starMaterial = new THREE.PointsMaterial({ color: 0xbfd8ff, size: 1.7, sizeAttenuation: true, fog: false });
    materials.push(starMaterial);
    geometries.push(starGeometry);
    const stars = new THREE.Points(starGeometry, starMaterial);
    stars.name = 'twilight-stars';
    scene.add(stars);
  }

  /* ── orbital camera state ─────────────────────────────────────────────── */

  let activeId = activeBase;
  const initialPreset = SHOWCASE_BASE_CATALOG[activeId].camera;
  const current = {
    theta: initialPreset.theta,
    phi: initialPreset.phi,
    radius: initialPreset.radius,
    targetX: initialPreset.targetX,
    targetY: initialPreset.targetY,
    targetZ: initialPreset.targetZ,
  };
  const target = { ...current };
  let driftHold = 0;
  let disposed = false;
  let frameCount = 0;
  let running = false;
  let rafId = null;

  for (const [id, entry] of bases) entry.group.visible = id === activeId;

  function applyCamera() {
    const aspect = width / Math.max(1, height);
    camera.aspect = aspect;
    camera.updateProjectionMatrix?.();
    const portraitZoom = aspect < 1 ? 1 + (1 - aspect) * 0.42 : 1;
    const radius = current.radius * portraitZoom;
    const sinPhi = Math.sin(current.phi);
    const cosPhi = Math.cos(current.phi);
    camera.position.set(
      current.targetX + radius * sinPhi * Math.sin(current.theta),
      current.targetY + radius * cosPhi,
      current.targetZ + radius * sinPhi * Math.cos(current.theta),
    );
    camera.lookAt(current.targetX, current.targetY, current.targetZ);
  }

  function setActiveBase(id, { immediate = false } = {}) {
    if (disposed) return false;
    const entry = bases.get(id);
    if (!entry) return false;
    for (const [key, item] of bases) item.group.visible = key === id;
    activeId = id;
    driftHold = 0;
    const preset = SHOWCASE_BASE_CATALOG[id].camera;
    target.theta = preset.theta;
    target.phi = preset.phi;
    target.radius = preset.radius;
    target.targetX = preset.targetX;
    target.targetY = preset.targetY;
    target.targetZ = preset.targetZ;
    if (immediate) {
      Object.assign(current, target);
      applyCamera();
    }
    return true;
  }

  function orbitBy(dx = 0, dy = 0) {
    if (disposed) return;
    const moveX = isFiniteNumber(dx) ? dx : 0;
    const moveY = isFiniteNumber(dy) ? dy : 0;
    target.theta -= moveX * ORBIT_SENSITIVITY_X;
    target.phi = clamp(target.phi - moveY * ORBIT_SENSITIVITY_Y, PHI_MIN, PHI_MAX);
    driftHold = DRIFT_PAUSE_S;
    if (reducedMotion) {
      current.theta = target.theta;
      current.phi = target.phi;
      applyCamera();
    }
  }

  function setOrbit({ theta, phi, radius } = {}) {
    if (disposed) return;
    if (isFiniteNumber(theta)) target.theta = theta;
    if (isFiniteNumber(phi)) target.phi = clamp(phi, PHI_MIN, PHI_MAX);
    if (isFiniteNumber(radius)) {
      const baseRadius = SHOWCASE_BASE_CATALOG[activeId].camera.radius;
      target.radius = clamp(radius, baseRadius * 0.55, baseRadius * 1.65);
    }
  }

  function update(dt = 1 / 60) {
    if (disposed) return getState();
    const step = clamp(isFiniteNumber(dt) ? dt : 0, 0, MAX_FRAME_DT);
    if (driftHold > 0) driftHold = Math.max(0, driftHold - step);
    if (!reducedMotion && driftHold <= 0 && !dragging) {
      target.theta += (SHOWCASE_BASE_CATALOG[activeId].drift ?? 0.04) * step;
    }
    const blend = reducedMotion ? 1 : 1 - Math.exp(-CAMERA_SMOOTHING * step);
    current.theta += (target.theta - current.theta) * blend;
    current.phi += (target.phi - current.phi) * blend;
    current.radius += (target.radius - current.radius) * blend;
    current.targetX += (target.targetX - current.targetX) * blend;
    current.targetY += (target.targetY - current.targetY) * blend;
    current.targetZ += (target.targetZ - current.targetZ) * blend;
    applyCamera();
    frameCount += 1;
    return getState();
  }

  function render() {
    if (disposed || !renderer) return false;
    renderer.render(scene, camera);
    return true;
  }

  function resize(newWidth, newHeight) {
    if (disposed) return { width, height };
    if (isFiniteNumber(newWidth) && newWidth > 0) width = Math.floor(newWidth);
    if (isFiniteNumber(newHeight) && newHeight > 0) height = Math.floor(newHeight);
    if (renderer) {
      const dpr = isFiniteNumber(globalThis.devicePixelRatio) ? globalThis.devicePixelRatio : 1;
      renderer.setPixelRatio(Math.min(Math.max(dpr, 1), 2));
      renderer.setSize(width, height, false);
    }
    applyCamera();
    return { width, height };
  }

  /* ── touch / mouse orbit on the configured element ────────────────────── */

  let dragging = false;
  let dragPointerId = null;
  let lastPointerX = 0;
  let lastPointerY = 0;
  const pointerTarget = orbitElement ?? canvas;
  const hasPointerEvents = pointerTarget && typeof pointerTarget.addEventListener === 'function';

  const onPointerDown = (event) => {
    if (disposed) return;
    dragging = true;
    dragPointerId = event.pointerId ?? null;
    lastPointerX = event.clientX ?? 0;
    lastPointerY = event.clientY ?? 0;
    try { pointerTarget.setPointerCapture?.(dragPointerId); } catch { /* synthetic events */ }
  };
  const onPointerMove = (event) => {
    if (disposed || !dragging) return;
    const x = event.clientX ?? 0;
    const y = event.clientY ?? 0;
    orbitBy(x - lastPointerX, y - lastPointerY);
    lastPointerX = x;
    lastPointerY = y;
  };
  const onPointerUp = () => {
    dragging = false;
    try { pointerTarget.releasePointerCapture?.(dragPointerId); } catch { /* synthetic events */ }
    dragPointerId = null;
  };

  if (hasPointerEvents) {
    pointerTarget.addEventListener('pointerdown', onPointerDown);
    pointerTarget.addEventListener('pointermove', onPointerMove);
    pointerTarget.addEventListener('pointerup', onPointerUp);
    pointerTarget.addEventListener('pointercancel', onPointerUp);
    pointerTarget.addEventListener('pointerleave', onPointerUp);
  }

  const onResize = () => {
    const w = isFiniteNumber(canvas?.clientWidth) && canvas.clientWidth > 0 ? canvas.clientWidth : globalThis.innerWidth;
    const h = isFiniteNumber(canvas?.clientHeight) && canvas.clientHeight > 0 ? canvas.clientHeight : globalThis.innerHeight;
    resize(w, h);
  };
  const resizeTarget = typeof globalThis.addEventListener === 'function' ? globalThis : null;
  if (resizeTarget) resizeTarget.addEventListener('resize', onResize);

  /* ── animation loop ───────────────────────────────────────────────────── */

  const nowMs = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());

  function start() {
    if (disposed || running || typeof globalThis.requestAnimationFrame !== 'function') return;
    running = true;
    let last = nowMs();
    const loop = (time) => {
      if (!running || disposed) return;
      const now = typeof time === 'number' ? time : nowMs();
      const dt = Math.min(MAX_FRAME_DT, Math.max(0, (now - last) / 1000));
      last = now;
      update(dt);
      render();
      rafId = globalThis.requestAnimationFrame(loop);
    };
    rafId = globalThis.requestAnimationFrame(loop);
  }

  function stop() {
    running = false;
    if (rafId !== null && typeof globalThis.cancelAnimationFrame === 'function') {
      globalThis.cancelAnimationFrame(rafId);
    }
    rafId = null;
  }

  /* ── introspection & disposal ─────────────────────────────────────────── */

  function listBases() {
    return SHOWCASE_BASE_IDS.map((id) => {
      const meta = SHOWCASE_BASE_CATALOG[id];
      return {
        id: meta.id,
        name: meta.name,
        site: meta.site,
        padLabel: meta.padLabel,
        vehicleId: meta.vehicleId,
        vehicleName: meta.vehicleName,
        status: meta.status,
        statusKind: meta.statusKind,
        hasVehicleRig: Boolean(bases.get(id)?.rig),
      };
    });
  }

  function getBaseGroup(id) {
    return bases.get(id)?.group ?? null;
  }

  function getState() {
    return {
      activeBase: activeId,
      baseIds: [...bases.keys()],
      disposed,
      frameCount,
      orbit: {
        theta: current.theta,
        phi: current.phi,
        radius: current.radius,
        targetY: current.targetY,
      },
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    stop();
    if (hasPointerEvents) {
      pointerTarget.removeEventListener?.('pointerdown', onPointerDown);
      pointerTarget.removeEventListener?.('pointermove', onPointerMove);
      pointerTarget.removeEventListener?.('pointerup', onPointerUp);
      pointerTarget.removeEventListener?.('pointercancel', onPointerUp);
      pointerTarget.removeEventListener?.('pointerleave', onPointerUp);
    }
    if (resizeTarget) resizeTarget.removeEventListener?.('resize', onResize);
    for (const rig of vehicleRigs) rig?.dispose?.();
    for (const [, entry] of bases) scene.remove?.(entry.group);
    for (const geometry of geometries) geometry?.dispose?.();
    for (const material of materials) material?.dispose?.();
    geometries.length = 0;
    materials.length = 0;
    geometryCache.clear();
    renderer?.dispose?.();
  }

  setActiveBase(activeBase, { immediate: true });
  applyCamera();
  if (autoStart) start();

  return {
    scene,
    camera,
    renderer,
    listBases,
    getActiveBase: () => activeId,
    setActiveBase,
    orbitBy,
    setOrbit,
    update,
    render,
    start,
    stop,
    resize,
    getBaseGroup,
    getState,
    dispose,
  };
}
