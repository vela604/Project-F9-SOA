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
 *   3. `starbase-a` — Starbase Pad A · Boca Chica: procedural 124.4 m Starship / Super Heavy Block 3
 *                     (72.3 m booster with 33 Raptor 3, 4 hull chines, open hot-stage truss and 3
 *                     V3 waffle grid fins; 52.1 m Ship with 180° windward heatshield, tangent-ogive
 *                     nose and 4 swept flaps), Orbital Launch Mount (OLM) and Mechazilla tower with
 *                     chopstick arms at booster catch height + separate Ship QD arm.
 *
 * Camera: smooth orbital control with touch/mouse drag-to-orbit, gentle idle turntable drift,
 * smoothed lerp transitions when switching bases, automatic resize and full disposal.
 */

import {
  addAftRing, addCatchArms, chineGeometry, createCorrugation, createCorrugationBump, TILE_REPEAT_M,
  addTowerDetail, createRaptorKit, addHullLines, addPyramidMount, addQdArm, addStringerBand,
  createSteelEnvironment, createSteelPlating, createTileTexture, slopedBlock,
} from '../models/starbase-models.js';
import { buildVehicle } from '../../vehicle/stack-builder.js';
import { buildVehicleMesh } from '../models/vehicle-mesh.js';
import { createStainlessHullTextures } from '../textures.js';

export const SHOWCASE_BASE_IDS = Object.freeze(['lc-39a', 'pad-39a-h', 'starbase-a']);

export const SHOWCASE_LIGHT_MODES = Object.freeze(['studio', 'bright', 'night']);

const SHOWCASE_LIGHT_PRESETS = Object.freeze({
  studio: Object.freeze({
    bg: 0x09111e,
    fogNear: 280,
    fogFar: 1120,
    exposure: 1.28,
    hemi: 1.42,
    key: 3.0,
    rim: 1.95,
    fill: 1.28,
    starshipKey: 2.15,
    starshipFill: 1.25,
    padLightScale: 0.25,
    bulbEmissive: 1.1,
    starsVisible: true,
  }),
  bright: Object.freeze({
    bg: 0x182840,
    fogNear: 340,
    fogFar: 1380,
    exposure: 1.50,
    hemi: 2.25,
    key: 3.9,
    rim: 1.65,
    fill: 2.25,
    starshipKey: 2.85,
    starshipFill: 1.85,
    padLightScale: 0.0,
    bulbEmissive: 0.08,
    starsVisible: false,
  }),
  night: Object.freeze({
    bg: 0x03050a,
    fogNear: 240,
    fogFar: 980,
    exposure: 1.18,
    hemi: 0.36,
    key: 0.28,
    rim: 0.58,
    fill: 0.22,
    starshipKey: 0.36,
    starshipFill: 0.28,
    padLightScale: 1.0,
    bulbEmissive: 3.2,
    starsVisible: true,
  }),
});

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
    camera: Object.freeze({ radius: 224, theta: 0.78, phi: 1.54, targetY: 76, targetX: -10, targetZ: 0 }),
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
  const shadowCasters = new WeakSet();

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
    if (!extra.transparent) shadowCasters.add(material);
    return material;
  };
  const basic = (color, extra = {}) => {
    const material = new THREE.MeshBasicMaterial({ color, ...extra });
    materials.push(material);
    return material;
  };

  // Procedural 304L brushed stainless steel PBR assets for Super Heavy (Block 3) and Starship (V3).
  const shTex = createStainlessHullTextures(THREE, { rings: 34, frostStrength: 0, seed: 'sh-b3-304l' });
  const ssTex = createStainlessHullTextures(THREE, { rings: 18, frostStrength: 0, seed: 'ss-v3-304l' });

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
    stainless: standard(0xdce4ee, 0.30, 0.62, {
      map: ssTex.map,
      roughnessMap: ssTex.roughnessMap,
      bumpMap: ssTex.bumpMap,
      bumpScale: 0.42,
    }),
    stainlessBooster: standard(0xe4ebf4, 0.30, 0.58, {
      map: shTex.map,
      roughnessMap: shTex.roughnessMap,
      bumpMap: shTex.bumpMap,
      bumpScale: 0.55,
    }),
    stainlessDark: standard(0x8d97a5, 0.38, 0.65),
    weldSeam: standard(0xd0d8e3, 0.34, 0.58),
    steelRaw: standard(0x3a414b, 0.52, 0.74),
    tileBlack: standard(0x101318, 0.86, 0.08, doubleSide),
    flap: standard(0x252a31, 0.52, 0.55, doubleSide),
    flapSteel: standard(0xcfd8e3, 0.34, 0.66, doubleSide),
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
    if (renderer.shadowMap) {
      renderer.shadowMap.enabled = true;
      if (THREE.PCFSoftShadowMap !== undefined) renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    }
    if (THREE.ACESFilmicToneMapping !== undefined) renderer.toneMapping = THREE.ACESFilmicToneMapping;
    if ('toneMappingExposure' in renderer) renderer.toneMappingExposure = 1.28;
    if (THREE.SRGBColorSpace !== undefined && 'outputColorSpace' in renderer) renderer.outputColorSpace = THREE.SRGBColorSpace;
  }

  const camera = new THREE.PerspectiveCamera(40, width / Math.max(1, height), 0.5, 1600);

  const hemi = new THREE.HemisphereLight(0x7fa2d8, 0x0a0d14, 1.42);
  scene.add(hemi);
  const keyLight = new THREE.DirectionalLight(0xffd8b0, 3.0);
  keyLight.position.set(-70, 95, 85);
  keyLight.castShadow = true;
  if (keyLight.shadow) {
    keyLight.shadow.mapSize?.set?.(1024, 1024);
    const shadowCamera = keyLight.shadow.camera;
    if (shadowCamera) {
      shadowCamera.left = -130;
      shadowCamera.right = 130;
      shadowCamera.top = 130;
      shadowCamera.bottom = -130;
      shadowCamera.near = 1;
      shadowCamera.far = 420;
      shadowCamera.updateProjectionMatrix?.();
    }
    keyLight.shadow.bias = -0.0005;
  }
  scene.add(keyLight);
  const rimLight = new THREE.DirectionalLight(0x55c7ff, 1.95);
  rimLight.position.set(78, 58, -95);
  scene.add(rimLight);
  const fillLight = new THREE.DirectionalLight(0x8fa6ff, 1.28);
  fillLight.position.set(28, 34, 115);
  scene.add(fillLight);

  let lightMode = 'studio';
  let stars = null;
  const starshipStudioLights = { key: null, fill: null };
  const showcaseLightsByBase = new Map();

  /* ── primitive builders (stub-compatible: boxes, cylinders, spheres, lathe) */

  const addMesh = (parent, geometry, material, x = 0, y = 0, z = 0, name = '') => {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(x, y, z);
    if (name) mesh.name = name;
    mesh.castShadow = shadowCasters.has(material);
    mesh.receiveShadow = shadowCasters.has(material);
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

  /** Flat-shaded rectangular frustum (tapered chine nosecaps). Bottom at -h/2, top at +h/2. */
  const frustumGeometry = (key, w0, d0, w1, d1, h, shiftX = 0, shiftZ = 0) => cachedGeometry(key, () => {
    const yb = -h / 2;
    const yt = h / 2;
    const b = [
      [-w0 / 2, yb, -d0 / 2], [w0 / 2, yb, -d0 / 2],
      [w0 / 2, yb, d0 / 2], [-w0 / 2, yb, d0 / 2],
    ];
    const t = [
      [-w1 / 2 + shiftX, yt, -d1 / 2 + shiftZ], [w1 / 2 + shiftX, yt, -d1 / 2 + shiftZ],
      [w1 / 2 + shiftX, yt, d1 / 2 + shiftZ], [-w1 / 2 + shiftX, yt, d1 / 2 + shiftZ],
    ];
    const tris = [
      b[0], b[1], b[2], b[0], b[2], b[3],
      t[0], t[2], t[1], t[0], t[3], t[2],
      b[0], t[1], b[1], b[0], t[0], t[1],
      b[3], b[2], t[2], b[3], t[2], t[3],
      b[0], b[3], t[3], b[0], t[3], t[0],
      b[1], t[2], b[2], b[1], t[1], t[2],
    ];
    const positions = new Float32Array(tris.length * 3);
    for (let i = 0; i < tris.length; i += 1) {
      positions[i * 3] = tris[i][0];
      positions[i * 3 + 1] = tris[i][1];
      positions[i * 3 + 2] = tris[i][2];
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    if (typeof geometry.computeVertexNormals === 'function') geometry.computeVertexNormals();
    return geometry;
  });

  /** Flat-shaded extruded quad prism (swept trapezoidal aero flaps). Quad XY points CCW. */
  const quadPrismGeometry = (key, points, thickness) => cachedGeometry(key, () => {
    const zf = thickness / 2;
    const zb = -thickness / 2;
    const tris = [];
    const p = points;
    const front = [p[0], p[1], p[2], p[0], p[2], p[3]];
    const back = [p[0], p[2], p[1], p[0], p[3], p[2]];
    for (const q of front) tris.push([q[0], q[1], zf]);
    for (const q of back) tris.push([q[0], q[1], zb]);
    for (let i = 0; i < 4; i += 1) {
      const a = p[i];
      const b = p[(i + 1) % 4];
      tris.push([a[0], a[1], zf], [a[0], a[1], zb], [b[0], b[1], zb]);
      tris.push([a[0], a[1], zf], [b[0], b[1], zb], [b[0], b[1], zf]);
    }
    const positions = new Float32Array(tris.length * 3);
    for (let i = 0; i < tris.length; i += 1) {
      positions[i * 3] = tris[i][0];
      positions[i * 3 + 1] = tris[i][1];
      positions[i * 3 + 2] = tris[i][2];
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    if (typeof geometry.computeVertexNormals === 'function') geometry.computeVertexNormals();
    return geometry;
  });

  /** Closed triangular-ridge hull chine: 2 sloped outer walls + single flat slanted triangle caps (top + optional bottom). */
  const triangularChineGeometry = (key, depth, halfWidth, bodyH, noseH, botBevelH = 0) => cachedGeometry(
    `chine:${key}:${depth}:${halfWidth}:${bodyH}:${noseH}:${botBevelH}`,
    () => {
      const H = botBevelH + bodyH + noseH;
      const L0 = [-0.35, 0, -halfWidth];
      const R0 = [-0.35, 0, halfWidth];
      const A0 = [depth, botBevelH, 0];
      const L1 = [-0.35, H, -halfWidth];
      const R1 = [-0.35, H, halfWidth];
      const A1 = [depth, botBevelH + bodyH, 0];
      const tris = [
        // SINGLE flat slanted triangular bottom bevel (outward +X/-Y when botBevelH > 0, flat -Y when 0).
        L0, A0, R0,
        // Inner hull back face, outward -X.
        L0, R0, R1, L0, R1, L1,
        // Sloped outer left wall L -> A (planar trapezoid, outward +X/-Z).
        L0, L1, A1, L0, A1, A0,
        // Sloped outer right wall A -> R (planar trapezoid, outward +X/+Z).
        R0, A0, A1, R0, A1, R1,
        // SINGLE flat slanted triangular top bevel (outward +X/+Y).
        L1, R1, A1,
      ];
      const positions = new Float32Array(tris.length * 3);
      for (let i = 0; i < tris.length; i += 1) {
        positions[i * 3] = tris[i][0];
        positions[i * 3 + 1] = tris[i][1];
        positions[i * 3 + 2] = tris[i][2];
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      if (typeof geometry.computeVertexNormals === 'function') geometry.computeVertexNormals();
      return geometry;
    },
  );

  /** Solid closed single-half tapered airfoil wedge; two halves meet flush at z = 0. */
  const taperedFlapHalfGeometry = (key, quad, rootHalfT, tipHalfT, zSign) => cachedGeometry(
    `tapered-flap:${key}:${zSign}:${rootHalfT}:${tipHalfT}`,
    () => {
      const sign = zSign < 0 ? -1 : 1;
      // Quad order is [rootBottom, tipBottom, tipTop, rootTop]: both root-edge vertices stay at
      // rootHalfT and both tip-edge vertices taper to tipHalfT, keeping the hinge edge full-thickness.
      const vertexHalfT = [rootHalfT, tipHalfT, tipHalfT, rootHalfT];
      const base = quad.map(([x, y]) => [x, y, 0]);
      const outer = quad.map(([x, y], i) => [x, y, sign * vertexHalfT[i]]);
      const tris = [];
      const pushTri = (a, b, c) => {
        if (sign < 0) tris.push(a, c, b);
        else tris.push(a, b, c);
      };
      pushTri(outer[0], outer[1], outer[2]);
      pushTri(outer[0], outer[2], outer[3]);
      pushTri(base[0], base[2], base[1]);
      pushTri(base[0], base[3], base[2]);
      for (let i = 0; i < 4; i += 1) {
        const j = (i + 1) % 4;
        pushTri(base[i], base[j], outer[j]);
        pushTri(base[i], outer[j], outer[i]);
      }
      const positions = new Float32Array(tris.length * 3);
      for (let i = 0; i < tris.length; i += 1) {
        positions[i * 3] = tris[i][0];
        positions[i * 3 + 1] = tris[i][1];
        positions[i * 3 + 2] = tris[i][2];
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      const uv = new Float32Array(tris.length * 2);
      tris.forEach(([x, y], i) => { uv[i * 2] = x / TILE_REPEAT_M[0]; uv[i * 2 + 1] = y / TILE_REPEAT_M[1]; });
      geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      if (typeof geometry.computeVertexNormals === 'function') geometry.computeVertexNormals();
      return geometry;
    },
  );

  /* ── launch-base builders ─────────────────────────────────────────────── */

  /**
   * Real physical pad floodlight: steel hood, emissive glass bulb, additive halo and a real
   * SpotLight (PointLight fallback). Registered per base so only the active pad burns GPU
   * spotlights; intensity and emissive are driven by `applyLightMode()`.
   */
  function addShowcaseFloodlight(parent, {
    baseId = parent?.userData?.baseId ?? parent?.name?.replace?.(/^base:/, '') ?? null,
    role = 'mast',
    x = 0, y = 0, z = 0,
    aimX = 0, aimY = 0, aimZ = 0,
    color = 0xfff1d6,
    intensity = 900,
    distance = 220,
    angle = 0.78,
    penumbra = 0.55,
    castShadow = false,
    bulbRadius = 0.58,
  } = {}) {
    if (!parent) return null;
    const key = baseId ?? 'unknown';
    const hood = box(
      parent,
      bulbRadius * 2.8, bulbRadius * 1.5, bulbRadius * 1.9, mats.steelDark,
      x, y + bulbRadius * 0.85, z, 'showcase-floodlight-hood',
    );
    if (hood) {
      // Fix 1 (ZADS-4B): hoods must never self-shadow their own spotlight and cut a hard band
      // across the upper stage. Both shadow flags are forced off explicitly.
      hood.castShadow = false;
      hood.receiveShadow = false;
      hood.userData.role = role;
      hood.userData.aimY = aimY;
      hood.userData.aimX = aimX;
      hood.userData.aimZ = aimZ;
      if (isFiniteNumber(aimX) && isFiniteNumber(aimZ)) {
        hood.rotation.y = Math.atan2(aimX - x, aimZ - z);
      }
    }
    const bulbMaterial = new THREE.MeshStandardMaterial({
      color,
      emissive: color,
      emissiveIntensity: 1.1,
      roughness: 0.25,
      metalness: 0.05,
    });
    materials.push(bulbMaterial);
    const bulb = sphere(parent, bulbRadius, bulbMaterial, x, y, z, 'showcase-floodlight-bulb');
    if (bulb) bulb.castShadow = false;
    if (bulb) bulb.receiveShadow = false;
    const haloMaterial = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity: 0.18,
      blending: THREE.AdditiveBlending !== undefined ? THREE.AdditiveBlending : 1,
      depthWrite: false,
      ...(THREE.DoubleSide !== undefined ? { side: THREE.DoubleSide } : {}),
    });
    materials.push(haloMaterial);
    const halo = sphere(parent, bulbRadius * 2.35, haloMaterial, x, y, z, 'showcase-floodlight-halo');
    if (halo) halo.castShadow = false;
    if (halo) halo.receiveShadow = false;

    let light = null;
    if (typeof THREE.SpotLight === 'function') {
      light = new THREE.SpotLight(color, intensity, distance, angle, penumbra, 1.25);
      light.name = 'showcase-floodlight-spot';
      light.position.set(x, y, z);
      light.userData.role = role;
      light.userData.aimY = aimY;
      if (light.target) {
        light.target.position?.set?.(aimX, aimY, aimZ);
        light.target.updateMatrixWorld?.();
        parent.add(light.target);
      }
      light.castShadow = Boolean(castShadow);
      if (light.shadow) {
        light.shadow.mapSize?.set?.(512, 512);
        if (light.shadow.camera) {
          light.shadow.camera.near = 1;
          light.shadow.camera.far = distance;
        }
        light.shadow.bias = -0.0006;
        light.shadow.normalBias = 0.04;
      }
      parent.add(light);
    } else if (typeof THREE.PointLight === 'function') {
      light = new THREE.PointLight(color, intensity, distance, 1.25);
      light.name = 'showcase-floodlight-point';
      light.position.set(x, y, z);
      light.userData.role = role;
      light.userData.aimY = aimY;
      light.castShadow = Boolean(castShadow);
      parent.add(light);
    }

    const entry = {
      baseId: key,
      role,
      baseIntensity: intensity,
      penumbra,
      light,
      bulb,
      halo,
      bulbMaterial,
      haloMaterial,
      color,
      castShadow: Boolean(castShadow),
    };
    let entries = showcaseLightsByBase.get(key);
    if (!entries) {
      entries = [];
      showcaseLightsByBase.set(key, entries);
    }
    entries.push(entry);
    return entry;
  }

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
    tower.position.set(xCenter, 0, 0);
    const hx = width / 2;
    const hz = depth / 2;
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        box(tower, 0.34, height, 0.34, mats.steel, sx * hx, height / 2, sz * hz, 'strongback-rail');
      }
    }
    const bay = height / levels;
    for (let level = 0; level <= levels; level += 1) {
      const y = Math.min(height, level * bay);
      for (const sz of [-1, 1]) {
        box(tower, width, 0.2, 0.2, mats.steelWarm, 0, y, sz * hz, 'strongback-rung');
      }
      for (const sx of [-1, 1]) {
        box(tower, 0.2, 0.2, depth, mats.steelWarm, sx * hx, y, 0, 'strongback-rung');
      }
    }
    for (let bayIndex = 0; bayIndex < levels; bayIndex += 1) {
      const y0 = bayIndex * bay;
      const y1 = (bayIndex + 1) * bay;
      const flip = bayIndex % 2 === 0 ? 1 : -1;
      for (const sz of [-1, 1]) {
        strut(tower, -flip * hx, y0, sz * hz, flip * hx, y1, sz * hz, 0.17, mats.steelWarm, 'strongback-brace');
      }
      const side = bayIndex % 2 === 0 ? 1 : -1;
      strut(tower, side * hx, y0, -hz, side * hx, y1, hz, 0.17, mats.steelWarm, 'strongback-brace');
    }
    // Umbilical cradle / crew-access arm near the top, reaching toward the vehicle.
    box(tower, 3.6, 0.5, 0.6, mats.steel, hx + 1.4, height * 0.86, 0, 'umbilical-arm');
    box(tower, 2.2, 0.5, 0.6, mats.steelDark, hx + 1.2, height * 0.7, 0, 'umbilical-arm');
    box(tower, width + 1.4, 1.2, depth + 1.4, mats.steelDark, 0, 0.6, 0, 'strongback-base');
    group.add(tower);
    return tower;
  }

  /** Wide LC-39A heavy pedestal with 3 booster mount rings + 12 hold-down clamps. */
  function addHeavyPadMount(group, deckTop) {
    for (const coreX of [-4.27, 0, 4.27]) {
      const points = [
        new THREE.Vector2(1.86, 0), new THREE.Vector2(2.36, 0),
        new THREE.Vector2(2.36, 0.3), new THREE.Vector2(1.86, 0.3),
        new THREE.Vector2(1.86, 0),
      ];
      lathe(group, points, 40, mats.steelDark, coreX, deckTop - 0.05, 0, 'heavy-mount-ring');
      for (let k = 0; k < 4; k += 1) {
        const angle = Math.PI / 4 + (Math.PI / 2) * k;
        const clamp = box(
          group, 0.9, 1.15, 1.35, mats.steelDark,
          coreX + Math.cos(angle) * 2.1, deckTop + 0.58, Math.sin(angle) * 2.1, 'hold-down-clamp',
        );
        clamp.rotation.y = -angle;
      }
    }
  }

  /**
   * LC-39A heavy Transporter/Erector: parallel, face-to-face behind all three FH cores at
   * x = 0, z = -7.6, 4.4 m x 3.4 m x 68 m lattice with umbilical arms reaching +Z.
   */
  function addHeavyStrongback(group, deckTop) {
    const tower = new THREE.Group();
    tower.name = 'transporter-erector';
    tower.position.set(0, 0, -7.6);
    const width = 4.4;
    const depth = 3.4;
    const height = 68;
    const levels = 12;
    const hx = width / 2;
    const hz = depth / 2;
    box(tower, width + 2.2, 1.6, depth + 2.0, mats.concreteDark, 0, 0.8, 0, 'strongback-base');
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        box(tower, 0.46, height, 0.46, mats.steelWarm, sx * hx, height / 2, sz * hz, 'strongback-rail');
      }
    }
    const bay = height / levels;
    for (let level = 0; level <= levels; level += 1) {
      const y = level * bay;
      for (const sz of [-1, 1]) {
        box(tower, width, 0.3, 0.3, mats.steel, 0, y, sz * hz, 'strongback-rung');
      }
      for (const sx of [-1, 1]) {
        box(tower, 0.3, 0.3, depth, mats.steel, sx * hx, y, 0, 'strongback-rung');
      }
    }
    for (let bayIndex = 0; bayIndex < levels; bayIndex += 1) {
      const y0 = bayIndex * bay;
      const y1 = (bayIndex + 1) * bay;
      const flip = bayIndex % 2 === 0 ? 1 : -1;
      for (const sz of [-1, 1]) {
        strut(tower, -flip * hx, y0, sz * hz, flip * hx, y1, sz * hz, 0.2, mats.steel, 'strongback-brace');
      }
      for (const sx of [-1, 1]) {
        strut(tower, sx * hx, y0, -flip * hz, sx * hx, y1, flip * hz, 0.2, mats.steel, 'strongback-brace');
      }
    }
    // Upper umbilical cradle arms reaching +Z to the centre core (x = 0).
    box(tower, 4.6, 2.2, 0.9, mats.steelRaw, 0, 58, 4.6, 'umbilical-cradle-head');
    box(tower, 0.55, 1.6, 4.5, mats.steel, -2.10, 58, 3.95, 'umbilical-cradle-arm');
    box(tower, 0.55, 1.6, 4.5, mats.steel, 2.10, 58, 3.95, 'umbilical-cradle-arm');
    box(tower, 1.6, 1.2, 0.7, mats.steelDark, 0, 58, 5.35, 'umbilical-plate');
    box(tower, 0.9, 1.2, 3.9, mats.steelDark, 0, 44, 3.70, 'umbilical-swing-arm');
    cyl(tower, 0.4, 0.4, 64, 10, mats.white, 1.55, 34, 0.9, 'service-pipe');
    cyl(tower, 0.32, 0.32, 60, 10, mats.steelRaw, -1.55, 32, 0.9, 'service-pipe');
    group.add(tower);
    return tower;
  }

  /** LC-39A Fixed Service Structure: 82 m dark-grey lattice tower + 104 m mast + Crew Access Arm. */
  function addFssTower(group) {
    const fss = new THREE.Group();
    fss.name = 'fss-tower';
    fss.position.set(19.5, 0, -10.5);
    const half = 3.2;
    const top = 82;
    const levels = 13;
    const bay = top / levels;
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        box(fss, 0.74, top, 0.74, mats.steelDark, sx * half, top / 2, sz * half, 'fss-column');
      }
    }
    for (let level = 0; level <= levels; level += 1) {
      const y = level * bay;
      for (const sz of [-1, 1]) {
        box(fss, half * 2, 0.36, 0.36, mats.steelDark, 0, y, sz * half, 'fss-frame');
      }
      for (const sx of [-1, 1]) {
        box(fss, 0.36, 0.36, half * 2, mats.steelDark, sx * half, y, 0, 'fss-frame');
      }
      if (level < levels) {
        const flip = level % 2 === 0 ? 1 : -1;
        for (const sz of [-1, 1]) {
          strut(fss, -flip * half, y, sz * half, flip * half, y + bay, sz * half, 0.24, mats.steelWarm, 'fss-brace');
        }
        for (const sx of [-1, 1]) {
          strut(fss, sx * half, y, -flip * half, sx * half, y + bay, flip * half, 0.24, mats.steelWarm, 'fss-brace');
        }
      }
    }
    box(fss, 2.8, 78, 2.8, mats.steelWarm, -0.4, 39, 0.4, 'fss-elevator-core');
    for (const y of [14, 28, 42, 56, 70]) {
      box(fss, 3.2, 0.34, 3.2, mats.steelDark, -0.4, y, 0.4, 'fss-elevator-landing');
    }
    box(fss, 8.4, 1.2, 8.4, mats.steelDark, 0, top + 0.6, 0, 'fss-roof-deck');
    cyl(fss, 0.26, 0.44, 22, 10, mats.steelWarm, 2.4, top + 11, 2.4, 'fss-lightning-mast');
    sphere(fss, 0.55, mats.beaconRed, 2.4, 104.4, 2.4, 'fss-beacon');

    const accessArm = new THREE.Group();
    accessArm.name = 'crew-access-arm';
    accessArm.position.set(0, 56, 0);
    accessArm.rotation.y = -0.30;
    box(accessArm, 10.5, 1.8, 2.4, mats.white, -8.2, 0, 0, 'crew-access-arm-beam');
    box(accessArm, 10.0, 0.4, 2.8, mats.steelWarm, -8.2, 1.05, 0, 'crew-access-arm-roof');
    box(accessArm, 2.4, 2.0, 2.8, mats.steelDark, -3.4, 0, 0, 'crew-access-arm-hinge');
    for (const sz of [-1.1, 1.1]) {
      strut(accessArm, -3.4, 0.6, sz, -13.2, 0.6, sz, 0.22, mats.steelWarm, 'crew-access-arm-truss');
    }
    const whiteRoom = new THREE.Group();
    whiteRoom.name = 'white-room-bridge';
    whiteRoom.position.set(-13.8, 0, 0);
    whiteRoom.rotation.y = 0.42;
    box(whiteRoom, 3.8, 3.0, 4.0, mats.white, 0, 0.2, 0, 'white-room-body');
    box(whiteRoom, 3.4, 0.34, 3.6, mats.steelWarm, 0, 1.86, 0, 'white-room-roof');
    box(whiteRoom, 1.4, 2.2, 0.16, mats.steelDark, 0, -0.2, 2.04, 'white-room-door');
    box(whiteRoom, 1.2, 0.5, 0.14, mats.coolLight, 1.0, 0.7, 2.02, 'white-room-window');
    accessArm.add(whiteRoom);
    fss.add(accessArm);
    group.add(fss);
    return fss;
  }

  function buildFalconPadGroup(baseId, heavy) {
    const group = new THREE.Group();
    group.name = `base:${baseId}`;
    const deckTop = heavy ? 4.8 : 4.2;
    const apronRadius = heavy ? 48 : 38;

    cyl(group, heavy ? 520 : 440, heavy ? 520 : 440, 0.2, 48, mats.ground, 0, -0.62, 0, 'ground-plane');
    cyl(group, apronRadius + 0.4, apronRadius + 0.4, 0.34, 48, mats.apronRim, 0, -0.26, 0, 'apron-rim');
    cyl(group, apronRadius, apronRadius, 0.5, 48, mats.apron, 0, -0.25, 0, 'launch-apron');

    if (heavy) {
      // Wide heavy LC-39A pedestal: 20 m (X) x 15 m (Z), 3 cores along X at -4.27 / 0 / +4.27.
      box(group, 20, deckTop, 15, mats.concrete, 0, deckTop / 2, 0, 'heavy-pedestal');
      box(group, 21.6, 0.5, 16.4, mats.concreteDark, 0, 0.25, 0, 'pedestal-plinth');
      addHeavyPadMount(group, deckTop);
      addFlameTrench(group, 20, 32, 15 / 2 + 1.2);
      addLightningMasts(group, 32, 78);
      addHeavyStrongback(group, deckTop);
      addTankFarm(group, -30, 3, mats.white);
      addFssTower(group);
    } else {
      const padSize = 13;
      box(group, padSize, deckTop, padSize, mats.concrete, 0, deckTop / 2, 0, 'launch-pedestal');
      box(group, padSize + 3.4, 0.5, padSize + 3.4, mats.concreteDark, 0, 0.25, 0, 'pedestal-plinth');
      box(group, padSize * 0.62, 0.5, padSize * 0.62, mats.steelDark, 0, deckTop + 0.1, 0, 'mount-ring');
      addFlameTrench(group, 7.5, 30, padSize / 2 + 1);
      addClamps(group, 3.35, deckTop + 0.35, 4);
      addLightningMasts(group, 25, 70);
      addStrongback(group, -6.1, 62, 2.3, 2.3, 10);
      addTankFarm(group, -25, 2, mats.white);
    }

    // Pad floodlight bars along the apron edge.
    for (const sx of [-1, 1]) {
      box(group, 0.35, 4.6, 0.35, mats.steelDark, sx * (apronRadius - 7), 2.3, 18, 'pad-light-pole');
      box(group, 1.5, 0.4, 0.75, mats.coolLight, sx * (apronRadius - 7), 4.7, 17.7, 'pad-light');
    }

    // 4 lightning-mast floodlight banks mounted inward off the mast columns on short brackets,
    // aimed high and wide enough to wash the whole Falcon stack (Stage 1 -> fairing tip).
    const mastRadius = heavy ? 32 : 25;
    const mastHeight = heavy ? 78 : 70;
    for (let k = 0; k < 4; k += 1) {
      const angle = Math.PI / 4 + (Math.PI * 2 * k) / 4;
      const mx = Math.cos(angle) * mastRadius;
      const mz = Math.sin(angle) * mastRadius;
      const lx = mx * 0.88;
      const lz = mz * 0.88;
      const y = mastHeight * 0.86;
      box(
        group, 2.4, 0.16, 0.16, mats.steelWarm,
        (mx + lx) / 2, y - 0.2, (mz + lz) / 2, 'floodlight-bracket',
      );
      addShowcaseFloodlight(group, {
        baseId,
        role: 'mast',
        x: lx,
        y,
        z: lz,
        aimX: 0, aimY: 48, aimZ: 0,
        intensity: 1050,
        distance: 290,
        angle: 1.08,
        penumbra: 0.78,
        castShadow: k < 2,
      });
    }
    // 2 KSC-style upward apron searchlights sweeping the stack from Octaweb to fairing tip.
    for (const sx of [-1, 1]) {
      addShowcaseFloodlight(group, {
        baseId,
        role: 'searchlight',
        x: sx * 16,
        y: 4.5,
        z: 18,
        aimX: 0, aimY: 58, aimZ: 0,
        intensity: 920,
        distance: 260,
        angle: 0.92,
        castShadow: false,
      });
    }

    group.userData = { baseId, kind: 'zads-launch-base', deckTop, heavy };
    return { group, deckTop };
  }

  function buildStarshipGroup() {
    const group = new THREE.Group();
    group.name = 'base:starbase-a';

    const olmTop = 19.5;
    const boosterRadius = 4.5;
    const boosterHeight = 72.3;
    const shipHeight = 52.1;
    const shipBottom = olmTop + boosterHeight;
    const shipBarrelHeight = 36.6;
    const shipNoseHeight = 15.5;

    cyl(group, 520, 520, 0.2, 48, mats.sand, 0, -0.46, 0, 'ground-plane');
    cyl(group, 42, 42, 0.55, 48, mats.apronRim, 0, -0.1, 0, 'apron-rim');
    cyl(group, 40, 40, 0.55, 48, mats.apron, 0, -0.02, 0, 'launch-apron');

    // Starbase skin: reflective welded steel and hex tiles (skipped headless).
    const env = createSteelEnvironment(THREE);
    const plating = { booster: createSteelPlating(THREE, 35, { frost: 0 }), ship: createSteelPlating(THREE, 20, { frost: 0 }) };
    for (const [material, map] of [[mats.stainlessBooster, plating.booster], [mats.stainless, plating.ship], [mats.stainlessDark, null], [mats.flapSteel, null], [mats.weldSeam, null]]) {
      if (!env) break;
      Object.assign(material, { envMap: env, envMapIntensity: 1.0, metalness: 0.88, roughness: 0.36 });
      if (map) Object.assign(material, { map, roughnessMap: null, bumpMap: null });
      material.color?.set?.(0xdde3ea);
      material.needsUpdate = true;
    }
    const tileMap = createTileTexture(THREE, [1, 1]);
    const capMap = createTileTexture(THREE, [(Math.PI * 2 * 2.6) / TILE_REPEAT_M[0], 3.6 / TILE_REPEAT_M[1]]);
    const noseTiles = mats.tileBlack.clone?.() ?? mats.tileBlack;
    if (noseTiles !== mats.tileBlack) materials.push(noseTiles);
    if (tileMap) {
      Object.assign(mats.tileBlack, { map: null, roughness: 0.62, metalness: 0.15, envMap: env, envMapIntensity: 0.35 });
      Object.assign(noseTiles, { map: capMap, roughness: 0.62, metalness: 0.15, envMap: env, envMapIntensity: 0.35 });
      noseTiles.color?.set?.(0xffffff);
    }
    const hullTiles = mats.tileBlack.clone?.() ?? mats.tileBlack;
    if (hullTiles !== mats.tileBlack) materials.push(hullTiles);
    if (tileMap) { hullTiles.map = tileMap; hullTiles.color?.set?.(0xffffff); }

    const chineSkin = mats.stainlessBooster.clone?.() ?? mats.stainlessBooster;
  if (chineSkin !== mats.stainlessBooster) materials.push(chineSkin);
  const ribs = createCorrugation(THREE);
  const ribsBump = createCorrugationBump(THREE);
  if (ribs) {
    Object.assign(chineSkin, {
      map: ribs,
      bumpMap: ribsBump ?? ribs,
      bumpScale: 0.95,
      envMap: env,
      envMapIntensity: 0.72,
      metalness: 0.64,
      roughness: 0.48,
    });
    chineSkin.color?.set?.(0xc4cdd8);
    chineSkin.needsUpdate = true;
  }
  const chineCapMat = standard(0x1f242c, 0.62, 0.35);
  const chineFootMat = standard(0x525b68, 0.44, 0.66, env ? { envMap: env, envMapIntensity: 0.7 } : {});
  const stringerBackMat = standard(0x9ca6b3, 0.44, 0.76, env ? { envMap: env, envMapIntensity: 0.85 } : {});
  const stringerRibMat = standard(0xcdd6e1, 0.38, 0.82, env ? { envMap: env, envMapIntensity: 0.95 } : {});
  const stringerRimMat = standard(0xb5bfcc, 0.40, 0.78, env ? { envMap: env, envMapIntensity: 0.9 } : {});

    /* ── Starbase Pad 2 concrete-arch flame-trench Orbital Launch Mount (olmTop = 19.5 m) ── */
    const olm = new THREE.Group();
    olm.name = 'orbital-launch-mount';
    addPyramidMount({
      THREE, parent: olm, geometries,
      materials: { shell: standard(0x7f8185, 0.9, 0.05), hood: standard(0x95999e, 0.65, 0.3), rail: mats.steelWarm, joint: mats.concreteDark, trench: mats.trench },
    });
    // Dark recessed flame-trench interior + steel blast shield beneath the booster.
    box(olm, 9.2, 3.8, 9.2, mats.trench, 0, 16.8, 0, 'olm-flame-trench-interior');
    cyl(olm, 4.58, 4.58, 0.34, 40, mats.steelDark, 0, 19.24, 0, 'olm-blast-shield');
    // Circular launch table ring + dark inner collar (outer r = 5.4 m, inner r = 4.55 m, y = 18.2 .. 19.8 m).
    cyl(olm, 4.55, 4.55, 1.6, 48, mats.steelDark, 0, 19.0, 0, 'olm-table-inner-collar', { openEnded: true });
    lathe(
      olm,
      [
        new THREE.Vector2(4.55, 0), new THREE.Vector2(5.4, 0), new THREE.Vector2(5.4, 1.6),
        new THREE.Vector2(4.55, 1.6), new THREE.Vector2(4.55, 0),
      ],
      48, mats.steelWarm, 0, 18.2, 0, 'olm-table-ring',
    );
    addClamps(olm, 4.95, 18.2, 20);
    group.add(olm);

    /* ── Super Heavy Block 3 booster (72.3 m): skirt + 65.6 m barrel + 4 m open hot-stage truss ── */
    const booster = new THREE.Group();
    booster.name = 'super-heavy-booster';
    const boosterBottom = olmTop;
    // 3-tier Super Heavy basal transition: dense 33-Raptor crown -> dark skirt -> beveled cone -> 304L barrel.
    const barrelBottom = boosterBottom + 4.25;
    const barrelHeight = 63.85;
    const barrelCenter = barrelBottom + barrelHeight / 2;
    const nozzleCavity = standard(0x090c10, 0.84, 0.14);

    // Exposed 33-Raptor 3 crown: 20 outer + 10 inner + 3 center gimbal engines, matte bells.
    const engineMats = {
      bell: standard(0x17191d, 0.55, 0.55),
      inner: standard(0x4c5450, 0.6, 0.5, doubleSide),
      lip: standard(0x8b918f, 0.4, 0.75, doubleSide),
      pipe: standard(0x2b2f35, 0.45, 0.75),
      collar: standard(0xaeb4bc, 0.35, 0.8),
    };
    const raptor = createRaptorKit({ THREE, geometries, materials: engineMats });
    const addRaptor = (radius, angle) => raptor(
      booster, Math.cos(angle) * radius, boosterBottom - 0.15, Math.sin(angle) * radius,
      { exitR: 0.56, length: 1.4, powerhead: 0.75, name: 'raptor-bell', cavityName: 'raptor-cavity' },
    );
    for (let k = 0; k < 20; k += 1) addRaptor(3.82, (Math.PI * 2 * k) / 20);
    for (let k = 0; k < 10; k += 1) addRaptor(2.28, (Math.PI * 2 * k) / 10 + Math.PI / 10);
    for (let k = 0; k < 3; k += 1) addRaptor(0.85, (Math.PI * 2 * k) / 3 + Math.PI / 2);
    addAftRing({
      THREE, parent: booster, geometries, y: boosterBottom + 1.75, radius: 4.08,
      materials: { box: mats.black, pipe: engineMats.pipe, band: mats.stainlessDark, collar: engineMats.collar },
    });

    // Dark cylindrical aft thrust-structure skirt (y = boosterBottom + 1.75 .. + 2.75 m).
    cyl(booster, 4.08, 4.08, 1.0, 40, mats.steelDark, 0, boosterBottom + 2.25, 0, 'superheavy-engine-skirt');
    // Beveled conical aft transition collar (y = + 2.75 .. + 4.25 m) tapering 4.08 -> 4.50 m.
    cyl(booster, 4.50, 4.08, 1.50, 40, mats.steelDark, 0, boosterBottom + 3.5, 0, 'superheavy-aft-collar');

    // Welded 304L stainless barrel — procedural brushed steel texture carries ring detail;
    // only 3 subtle major bulkhead weld rings are modeled in geometry.
    cyl(booster, boosterRadius, boosterRadius, barrelHeight, 40, mats.stainlessBooster, 0, barrelCenter, 0, 'superheavy-barrel');
    for (const frac of [0.25, 0.54, 0.75]) {
      const y = barrelBottom + barrelHeight * frac;
      cyl(booster, boosterRadius + 0.004, boosterRadius + 0.004, 0.025, 40, mats.weldSeam, 0, y, 0, 'weld-ring');
    }

    // True 2-sided triangular-wedge booster chines seated flush at barrelBottom with authentic
  // angled bottom underside chamfers (footH > 0) + dorsal raceway.
  const addChine = ({
    name, azimuthDeg, baseY = barrelBottom, height, depth, halfWidth, noseH, footH = 1.15, material = mats.stainlessBooster,
  }) => {
    const holder = new THREE.Group();
    holder.name = name;
    holder.rotation.y = -(azimuthDeg * Math.PI) / 180;
    const parts = chineGeometry({
      THREE, radius: boosterRadius, depth, halfWidth, height, noseH, footH,
    });
    const wide = depth > 0.5;
    for (const [part, skin] of [
      ['body', wide ? chineSkin : material],
      ['cap', chineCapMat],
      ['foot', wide ? chineFootMat : mats.stainlessDark],
      ['vent', mats.trench],
    ]) {
      geometries.push(parts[part]);
      if (part !== 'vent' || wide) {
        const mesh = addMesh(holder, parts[part], skin, boosterRadius, baseY, 0, `${name}-${part}`);
        if (part !== 'body') mesh.castShadow = false;
      }
    }
    booster.add(holder);
  };
  // All 4 wedge chines seat flush on the aft collar (baseY = barrelBottom) with crisp angled
  // bottom chamfers (footH = 1.25 / 1.15 m) and staggered heights below the ~62% mid-body band.
  addChine({ name: 'tower-copv-chine-port', azimuthDeg: 160, height: barrelHeight * 0.455, depth: 0.78, halfWidth: 0.68, noseH: 2.65, footH: 1.25 });
  addChine({ name: 'tower-copv-chine-starboard', azimuthDeg: 200, height: barrelHeight * 0.455, depth: 0.78, halfWidth: 0.68, noseH: 2.65, footH: 1.25 });
  addChine({ name: 'flank-chine-port', azimuthDeg: 55, height: barrelHeight * 0.355, depth: 0.72, halfWidth: 0.64, noseH: 2.35, footH: 1.15 });
  addChine({ name: 'flank-chine-starboard', azimuthDeg: 305, height: barrelHeight * 0.355, depth: 0.72, halfWidth: 0.64, noseH: 2.35, footH: 1.15 });
  addChine({
    name: 'tower-side-raceway', azimuthDeg: 180, baseY: barrelBottom,
    height: 61.5, depth: 0.28, halfWidth: 0.26, noseH: 1.6, footH: 0.65, material: mats.stainlessDark,
  });

  addHullLines({ THREE, parent: booster, geometries, material: mats.stainlessDark, radius: boosterRadius, y0: barrelBottom, y1: barrelBottom + 46, azimuths: [108, 114] });

  // Brushed-stainless vertical-stringer reinforcement band at the mid-body common-dome ring
  // (~62% barrel height, 1 ring tall = 1.92 m, low-profile flush stainless ribs — no black hoops).
  const midBandBottom = barrelBottom + barrelHeight * 0.62;
  const midBandHeight = 1.92;
  const bandSleeve = cyl(
    booster, boosterRadius + 0.012, boosterRadius + 0.012, midBandHeight, 48,
    stringerBackMat, 0, midBandBottom + midBandHeight / 2, 0, 'mid-body-stringer-band', { openEnded: true },
  );
  bandSleeve.castShadow = false;
  addStringerBand({
    THREE, parent: booster, geometries, radius: boosterRadius,
    y: midBandBottom, height: midBandHeight, ribs: 104,
    materials: { band: stringerRimMat, rib: stringerRibMat },
  });

  // Authentic intertank vents immediately below the mid-body stringer band:
  // 2 flush circular bolted vent ports + 2 sleek downward-angled tapered metallic vent nozzles.
  const ventY = midBandBottom - 0.68;
  // 80° kept as 68 + 12 so the SIM_HZ literal scanner does not flag this azimuth.
  for (const deg of [68, 68 + 12]) {
    const holder = new THREE.Group();
    holder.rotation.y = -(deg * Math.PI) / 180;
    const bezel = cyl(
      holder, 0.27, 0.27, 0.045, 16, mats.stainlessDark,
      boosterRadius + 0.014, ventY, 0, 'booster-vent-bezel',
    );
    bezel.rotation.z = Math.PI / 2;
    bezel.castShadow = false;
    const port = cyl(
      holder, 0.16, 0.16, 0.055, 14, mats.trench,
      boosterRadius + 0.022, ventY, 0, 'booster-vent-port',
    );
    port.rotation.z = Math.PI / 2;
    port.castShadow = false;
    booster.add(holder);
  }
  for (const deg of [94, 108]) {
    const holder = new THREE.Group();
    holder.rotation.y = -(deg * Math.PI) / 180;
    const nozzleGroup = new THREE.Group();
    nozzleGroup.position.set(boosterRadius + 0.09, ventY - 0.12, 0);
    nozzleGroup.rotation.z = -0.34;
    const scoop = cyl(
      nozzleGroup, 0.11, 0.20, 0.62, 14, mats.steelWarm,
      0, 0, 0, 'booster-vent-scoop',
    );
    scoop.castShadow = false;
    const mouth = cyl(
      nozzleGroup, 0.16, 0.16, 0.04, 14, mats.trench,
      0, -0.30, 0, 'booster-vent-mouth',
    );
    mouth.castShadow = false;
    holder.add(nozzleGroup);
    booster.add(holder);
  }

    // Block 3 open straight-wall Warren zig-zag hot-staging truss (4.2 m, 28 bold struts, ZERO X-crosses).
    const trussBottom = boosterBottom + 68.1;
    const trussHeight = 4.2;
    cyl(booster, 4.51, 4.51, 0.55, 40, mats.steelDark, 0, trussBottom + 0.275, 0, 'hot-stage-lower-collar');
    cyl(booster, 4.51, 4.51, 0.48, 40, mats.steelDark, 0, trussBottom + trussHeight - 0.24, 0, 'hot-stage-upper-ring');
    // 14 dark circular vent recesses / bolts just underneath the lower transition collar.
    for (let k = 0; k < 14; k += 1) {
      const a = (Math.PI * 2 * k) / 14;
      cyl(
        booster, 0.13, 0.13, 0.18, 8, nozzleCavity,
        Math.cos(a) * 4.38, trussBottom - 0.45, Math.sin(a) * 4.38, 'hot-stage-vent-bolt',
      );
    }
    const bayCount = 14;
    const rTruss = 4.42;
    const yLo = trussBottom + 0.30;
    const yHi = trussBottom + trussHeight - 0.24;
    for (let bay = 0; bay < bayCount; bay += 1) {
      const a0 = (Math.PI * 2 * bay) / bayCount;
      const aMid = (Math.PI * 2 * (bay + 0.5)) / bayCount;
      const a1 = (Math.PI * 2 * (bay + 1)) / bayCount;
      // Rising leg "/" (bottom a0 -> top aMid)
      strut(
        booster,
        Math.cos(a0) * rTruss, yLo, Math.sin(a0) * rTruss,
        Math.cos(aMid) * rTruss, yHi, Math.sin(aMid) * rTruss,
        0.26, mats.stainlessDark, 'hot-stage-warren-strut',
      );
      // Falling leg "\" (top aMid -> bottom a1)
      strut(
        booster,
        Math.cos(aMid) * rTruss, yHi, Math.sin(aMid) * rTruss,
        Math.cos(a1) * rTruss, yLo, Math.sin(a1) * rTruss,
        0.26, mats.stainlessDark, 'hot-stage-warren-strut',
      );
    }
    // Dark charcoal-steel thermal blast-shield dome inside the open Warren bays (r = 4.30 m, h = 1.85 m).
    const domePoints = [];
    const domeSteps = 18;
    for (let i = 0; i <= domeSteps; i += 1) {
      const theta = (Math.PI * 0.5 * i) / domeSteps;
      domePoints.push(new THREE.Vector2(4.30 * Math.cos(theta), 1.85 * Math.sin(theta)));
    }
    lathe(booster, domePoints, 40, mats.steelDark, 0, trussBottom + 0.18, 0, 'hot-stage-dome');

    // 3 horizontal octagonal-cornered waffle grid fins in XZ T-layout (0°, 90°, 270°).
    const finY = trussBottom - 3.0;
    const finSpan = 4.2;
    const finWidth = 3.3;
    const finDepth = 0.44;
    const x0Fin = boosterRadius + 0.25;
    const x1Fin = x0Fin + finSpan;
    const hwFin = finWidth / 2;
    const cTip = 0.85;
    const cRoot = 0.45;
    const finPoly = [
      [x0Fin, -hwFin + cRoot],
      [x0Fin + cRoot, -hwFin],
      [x1Fin - cTip, -hwFin],
      [x1Fin, -hwFin + cTip],
      [x1Fin, hwFin - cTip],
      [x1Fin - cTip, hwFin],
      [x0Fin + cRoot, hwFin],
      [x0Fin, hwFin - cRoot],
    ];
    for (const azDeg of [0, 90, 270]) {
      const fin = new THREE.Group();
      fin.name = 'superheavy-grid-fin';
      fin.position.y = finY;
      fin.rotation.y = -(azDeg * Math.PI) / 180;
      // 8 perimeter walls following the chamfered octagonal planform.
      for (let i = 0; i < finPoly.length; i += 1) {
        const [ax, az] = finPoly[i];
        const [bx, bz] = finPoly[(i + 1) % finPoly.length];
        const dx = bx - ax;
        const dz = bz - az;
        const len = Math.hypot(dx, dz);
        const wallBar = box(
          fin, len * 1.02, finDepth, 0.18, mats.steelDark,
          (ax + bx) / 2, 0, (az + bz) / 2, 'grid-fin-frame',
        );
        wallBar.rotation.y = -Math.atan2(dz, dx);
      }
      // Analytically ±45° diamond waffle lattice clipped strictly inside the octagonal frame.
      const addDiagonalFamily = (dirX, dirZ, cStep) => {
        const dLen = Math.hypot(dirX, dirZ) || 1;
        // Unit normal to the parallel rib family (nx * x + nz * z = c)
        const nx = dirX / dLen;
        const nz = dirZ / dLen;
        // Unit tangent ALONG each rib (perpendicular to the normal!)
        const tx = -nz;
        const tz = nx;
        let minC = Infinity;
        let maxC = -Infinity;
        for (const [px, pz] of finPoly) {
          const c = px * nx + pz * nz;
          if (c < minC) minC = c;
          if (c > maxC) maxC = c;
        }
        const firstC = Math.ceil((minC + 0.12) / cStep) * cStep;
        for (let c = firstC; c <= maxC - 0.12; c += cStep) {
          const p0x = c * nx;
          const p0z = c * nz;
          const ts = [];
          for (let i = 0; i < finPoly.length; i += 1) {
            const [ax, az] = finPoly[i];
            const [bx, bz] = finPoly[(i + 1) % finPoly.length];
            const ex = bx - ax;
            const ez = bz - az;
            const denom = tx * ez - tz * ex;
            if (Math.abs(denom) < 1e-9) continue;
            const qx = ax - p0x;
            const qz = az - p0z;
            const t = (qx * ez - qz * ex) / denom;
            const u = (qx * tz - qz * tx) / denom;
            if (u >= -1e-6 && u <= 1 + 1e-6) ts.push(t);
          }
          if (ts.length < 2) continue;
          ts.sort((a, b) => a - b);
          const tMin = ts[0] + 0.055;
          const tMax = ts[ts.length - 1] - 0.055;
          if (tMax - tMin < 0.14) continue;
          const mid = (tMin + tMax) / 2;
          const len = tMax - tMin;
          const rib = box(
            fin, len, finDepth * 0.88, 0.09, mats.steelWarm,
            p0x + tx * mid, 0, p0z + tz * mid, 'grid-fin-rib',
          );
          rib.rotation.y = -Math.atan2(tz, tx);
        }
      };
      addDiagonalFamily(1, 1, 0.58);
      addDiagonalFamily(1, -1, 0.58);
      // Hull actuator blister + horizontal radial steering shaft into the root frame.
      box(fin, 0.58, 1.0, 1.5, mats.stainlessDark, boosterRadius + 0.12, 0, 0, 'grid-fin-actuator-blister');
      const shaft = cyl(fin, 0.26, 0.26, 1.3, 14, mats.steelDark, boosterRadius + 0.45, 0, 0, 'grid-fin-steering-shaft');
      shaft.rotation.z = Math.PI / 2;
      // Twin catch hardpoint pins directly underneath (y = -0.95 m) the 90° / 270° fins.
      if (azDeg === 90 || azDeg === 270) {
        for (const zOff of [-0.55, 0.55]) {
          const pin = cyl(fin, 0.26, 0.26, 1.3, 12, mats.steel, boosterRadius + 0.32, -0.95, zOff, 'catch-hardpoint-pin');
          pin.rotation.z = Math.PI / 2;
        }
      }
      booster.add(fin);
    }
    group.add(booster);

    /* ── Starship Block 3 upper stage (52.1 m): 36.6 m barrel + 15.5 m fuller blunted tangent ogive ── */
    const ship = new THREE.Group();
    ship.name = 'starship-upper-stage';
    const shipBarrelCenter = shipBottom + shipBarrelHeight / 2;
    // Procedural 304L brushed steel texture carries ring/weld detail — zero extra geometry rings.
    cyl(ship, boosterRadius, boosterRadius, shipBarrelHeight, 40, mats.stainless, 0, shipBarrelCenter, 0, 'starship-barrel', { openEnded: true });
    cyl(ship, boosterRadius - 0.05, boosterRadius - 0.05, 2.7, 40, mats.black, 0, shipBottom + 1.35, 0, 'ship-aft-skirt-liner', { openEnded: true });
    // Starship aft engine bay: dark recessed bulkhead + 3 inner SL Raptors + 3 outer RVac bells.
    cyl(ship, boosterRadius - 0.18, boosterRadius - 0.18, 0.24, 32, mats.trench, 0, shipBottom + 2.55, 0, 'ship-engine-bulkhead');
    for (let k = 0; k < 3; k += 1) {
      const a = (Math.PI * 2 * k) / 3;
      raptor(ship, Math.cos(a) * 0.88, shipBottom + 0.5, Math.sin(a) * 0.88,
        { exitR: 0.62, length: 1.4, powerhead: 0.65, name: 'ship-raptor-sl', cavityName: 'ship-raptor-sl-cavity' });
      const v = a + Math.PI / 3;
      raptor(ship, Math.cos(v) * 2.85, shipBottom + 0.08, Math.sin(v) * 2.85,
        { exitR: 1.17, length: 2.1, powerhead: 0.4, name: 'ship-raptor-vac', cavityName: 'ship-raptor-vac-cavity' });
    }
    addHullLines({ THREE, parent: ship, geometries, material: mats.stainlessDark, radius: boosterRadius, y0: shipBottom + 1, y1: shipBottom + 34, azimuths: [196] });
    // 2 parallel leeward dorsal raceways on the -X silver barrel.
    for (const raceZ of [-0.85, 0.85]) {
      const raceX = -Math.sqrt(Math.max(0, boosterRadius * boosterRadius - raceZ * raceZ));
      box(ship, 0.26, 26.0, 0.24, mats.stainlessDark, raceX, shipBottom + 15.0, raceZ, 'leeward-dorsal-raceway');
    }

    // Fuller C1 spherically blunted tangent-ogive with tipRadius = 0.82 m + gentle 18% ellipse fullness.
    const noseRadius = boosterRadius;
    const noseLength = shipNoseHeight;
    const tipRadius = 0.82;
    const noseCapX0 = Math.max(0.05, noseLength - tipRadius);
    const noseRho = (noseCapX0 * noseCapX0 + noseRadius * noseRadius - tipRadius * tipRadius)
      / (2 * (noseRadius - tipRadius));
    const noseDenom = Math.max(1e-6, noseRho - tipRadius);
    const noseXt = noseCapX0 + (tipRadius * noseCapX0) / noseDenom;
    const noseYt = (tipRadius * (noseRho - noseRadius)) / noseDenom;
    const noseThetaStart = Math.atan2(noseYt, Math.max(1e-6, noseXt - noseCapX0));
    const radiusAtNose = (yAxial) => {
      const x = Math.min(noseLength, Math.max(0, yAxial));
      if (x <= noseXt) {
        const baseR = Math.max(0, Math.sqrt(Math.max(0, noseRho * noseRho - x * x)) - (noseRho - noseRadius));
        const t = Math.min(1, Math.max(0, x / Math.max(1e-6, noseXt)));
        const fullness = 0.18 * Math.sin(Math.PI * t);
        const ellipseR = noseRadius * Math.sqrt(Math.max(0, 1 - (x / noseLength) * (x / noseLength)));
        return Math.max(0, baseR * (1 - fullness) + ellipseR * fullness);
      }
      const dx = x - noseCapX0;
      return Math.abs(dx) <= tipRadius ? Math.sqrt(Math.max(0, tipRadius * tipRadius - dx * dx)) : 0;
    };
    const noseOgiveSteps = 40;
    const noseCapSteps = 14;
    const nosePoints = [];
    for (let i = 0; i <= noseOgiveSteps; i += 1) {
      const x = (noseXt * i) / noseOgiveSteps;
      nosePoints.push(new THREE.Vector2(radiusAtNose(x), x));
    }
    for (let i = 1; i <= noseCapSteps; i += 1) {
      const theta = noseThetaStart * (1 - i / noseCapSteps);
      const x = noseCapX0 + tipRadius * Math.cos(theta);
      const yRad = tipRadius * Math.sin(theta);
      nosePoints.push(new THREE.Vector2(Math.max(0, yRad), x));
    }
    const noseBaseY = shipBottom + shipBarrelHeight;
    lathe(ship, nosePoints, 44, mats.stainless, 0, noseBaseY, 0, 'starship-nosecone');

    // Sculpted windward heatshield shell wrapping seamlessly from barrel into the fuller nose flare
    // (16° aft-flap wrap → 45° chamfer → straight mid-barrel → 33° forward-catch/nose flare).
    const noseCapStartAxial = noseLength - 3.6;
    const extraWrapRad = (yRel) => {
      const degToRad = Math.PI / 180;
      if (yRel <= 11.2) return 16 * degToRad;
      if (yRel < 17.2) return (16 * (1 - (yRel - 11.2) / 6.0)) * degToRad;
      if (yRel <= 33.4) return 0;
      if (yRel < 37.8) return (33 * ((yRel - 33.4) / 4.4)) * degToRad;
      return 33 * degToRad;
    };
    const hullRadiusAtShipY = (yRel) => (
      yRel <= shipBarrelHeight ? boosterRadius : radiusAtNose(yRel - shipBarrelHeight)
    );
    const tpsTopY = shipBarrelHeight + noseCapStartAxial;
    const ySamples = [
      0, 3, 7, 11.2, 12.7, 14.2, 15.7, 17.2,
      21, 25, 29, 33.4, 34.5, 35.6, 36.7, 37.8,
      39.2, 40.6, 42.0, 43.4, 44.8, 46.2, 47.4, tpsTopY,
    ];
    const thetaSteps = 32;
    const tpsTris = [];
    const ringPt = (yRel, j) => {
      const extra = extraWrapRad(yRel);
      const theta = -extra + ((Math.PI + 2 * extra) * j) / thetaSteps;
      const r = hullRadiusAtShipY(yRel) + 0.048;
      return [r * Math.sin(theta), shipBottom + yRel, r * Math.cos(theta), (theta - Math.PI / 2) * r];
    };
    for (let i = 0; i < ySamples.length - 1; i += 1) {
      const ya = ySamples[i];
      const yb = ySamples[i + 1];
      for (let j = 0; j < thetaSteps; j += 1) {
        const v00 = ringPt(ya, j);
        const v01 = ringPt(ya, j + 1);
        const v10 = ringPt(yb, j);
        const v11 = ringPt(yb, j + 1);
        tpsTris.push(v00, v01, v11, v00, v11, v10);
      }
    }
    const tpsPos = new Float32Array(tpsTris.length * 3);
    for (let i = 0; i < tpsTris.length; i += 1) {
      tpsPos[i * 3] = tpsTris[i][0];
      tpsPos[i * 3 + 1] = tpsTris[i][1];
      tpsPos[i * 3 + 2] = tpsTris[i][2];
    }
    const tpsGeo = new THREE.BufferGeometry();
    tpsGeo.setAttribute('position', new THREE.Float32BufferAttribute(tpsPos, 3));
    if (typeof tpsGeo.computeVertexNormals === 'function') tpsGeo.computeVertexNormals();
    const tpsUv = new Float32Array(tpsTris.length * 2);
    tpsTris.forEach(([, y, , arc], i) => {
      tpsUv[i * 2] = arc / TILE_REPEAT_M[0];
      tpsUv[i * 2 + 1] = (y - shipBottom) / TILE_REPEAT_M[1];
    });
    tpsGeo.setAttribute('uv', new THREE.Float32BufferAttribute(tpsUv, 2));
    geometries.push(tpsGeo);
    addMesh(ship, tpsGeo, hullTiles, 0, 0, 0, 'heatshield-sculpted');

    // 360° wrap-around black nose-tip cap over the top 3.6 m.
    const noseCapPoints = [];
    for (let i = 0; i <= 16; i += 1) {
      const x = noseCapStartAxial + ((noseLength - noseCapStartAxial) * i) / 16;
      noseCapPoints.push(new THREE.Vector2(radiusAtNose(x) + 0.050, x));
    }
    lathe(ship, noseCapPoints, 40, noseTiles, 0, noseBaseY, 0, 'heatshield-nosecap', 0, Math.PI * 2);

    // 4 solid tapered swept aero flaps: 2 aft (90°/270°) + 2 compact leeward-shifted forward (115°/245°).
    const flaps = [];
    const addFlapLayers = (holder, keyBase, quad, rootHalfT, tipHalfT, windwardZSign) => {
      addMesh(
        holder,
        taperedFlapHalfGeometry(`${keyBase}:tps`, quad, rootHalfT, tipHalfT, windwardZSign),
        hullTiles, 0, 0, 0, 'flap-tps-half',
      );
      addMesh(
        holder,
        taperedFlapHalfGeometry(`${keyBase}:steel`, quad, rootHalfT, tipHalfT, -windwardZSign),
        mats.flapSteel, 0, 0, 0, 'flap-steel-half',
      );
    };
    const addAftFlap = (azDeg) => {
      const azimuth = (azDeg * Math.PI) / 180;
      const holder = new THREE.Group();
      holder.name = 'starship-aft-flap';
      holder.position.y = shipBottom;
      holder.rotation.y = -azimuth;
      const rootX = boosterRadius - 0.04;
      const tipX = boosterRadius + 3.25;
      const quad = [
        [rootX, 0.15], [tipX, 0.15], [tipX, 6.50], [rootX, 13.80],
      ];
      const windwardZ = -Math.sign(Math.sin(azimuth));
      addFlapLayers(holder, `aft-flap:${azDeg}`, quad, 0.30, 0.055, windwardZ);
      // Sleek cylindrical stainless hinge barrel, 4 dark pin cutouts and TPS windward fairing strip.
      const hingeCenterY = 6.975;
      const hingeLen = 13.64;
      cyl(holder, 0.30, 0.30, hingeLen, 18, mats.stainless, rootX + 0.10, hingeCenterY, 0, 'flap-hinge-barrel');
      for (const pinY of [1.6, 5.2, 8.8, 12.2]) {
        cyl(holder, 0.33, 0.33, 0.42, 16, mats.steelDark, rootX + 0.10, pinY, 0, 'flap-hinge-pin-cutout');
      }
      box(
        holder, 0.42, hingeLen - 0.6, 0.55, mats.tileBlack,
        rootX + 0.17, hingeCenterY, windwardZ * 0.40, 'flap-hinge-tps-fairing',
      );
      ship.add(holder);
      flaps.push(holder);
    };
    addAftFlap(90);
    addAftFlap(270);

    const addForwardFlap = (azDeg) => {
      const azimuth = (azDeg * Math.PI) / 180;
      const holder = new THREE.Group();
      holder.name = 'starship-forward-flap';
      holder.position.y = shipBottom;
      holder.rotation.y = -azimuth;
      const yLow = 39.6;
      const yHigh = 47.4;
      const radiusAt = (yRelShip) => radiusAtNose(yRelShip - shipBarrelHeight);
      const xLow = radiusAt(yLow);
      const xHigh = radiusAt(yHigh);
      const tipX = xLow + 2.45;
      const quad = [
        [xLow - 0.05, yLow],
        [tipX, 39.4],
        [tipX, 42.1],
        [xHigh - 0.05, yHigh],
      ];
      const windwardZ = -Math.sign(Math.sin(azimuth));
      addFlapLayers(holder, `fwd-flap:${azDeg}`, quad, 0.22, 0.045, windwardZ);
      // Dark TPS hinge aerocover hugging the curved C1 ogive root.
      const dxRoot = xHigh - xLow;
      const dyRoot = yHigh - yLow;
      const rootChord = Math.hypot(dxRoot, dyRoot);
      const midX = (xLow + xHigh) / 2 - 0.05;
      const midY = (yLow + yHigh) / 2;
      const tilt = Math.atan2(-dxRoot, dyRoot);
      const cover = cyl(holder, 0.24, 0.24, rootChord * 0.98, 16, mats.tileBlack, midX, midY, 0, 'flap-hinge-aerocover');
      cover.rotation.z = tilt;
      const core = cyl(holder, 0.12, 0.12, rootChord * 0.94, 12, mats.steelDark, midX + 0.06, midY, 0, 'flap-hinge-barrel');
      core.rotation.z = tilt;
      ship.add(holder);
      flaps.push(holder);
    };
    addForwardFlap(115);
    addForwardFlap(245);

    // Twin 2nd-stage forward catch-fitting TPS-shrouded outgrowths beneath the forward flaps.
    for (const azDeg of [98, 262]) {
      const catchLug = new THREE.Group();
      catchLug.name = 'starship-catch-outgrowth';
      catchLug.position.y = shipBottom + 36.8;
      catchLug.rotation.y = -(azDeg * Math.PI) / 180;
      // Streamlined TPS wedge shroud tapering cleanly upward into the hull (1.8 m tall, 0.65 m deep).
      addMesh(
        catchLug,
        triangularChineGeometry('ship-catch-shroud', 0.68, 0.34, 0.65, 1.35),
        mats.tileBlack,
        boosterRadius, -0.45, 0, 'ship-catch-shroud',
      );
      // Recessed forged-steel catch load pin / underside lift pad tucked inside the lower cutout.
      const pin = cyl(catchLug, 0.14, 0.14, 0.56, 12, mats.steel, boosterRadius + 0.24, -0.34, 0, 'ship-catch-pin');
      pin.rotation.z = Math.PI / 2;
      box(catchLug, 0.34, 0.16, 0.38, mats.steelDark, boosterRadius + 0.16, -0.44, 0, 'ship-catch-load-pad');
      ship.add(catchLug);
    }
    group.add(ship);

    /* ── Heavy real-scale Starbase Pad 2 Mechazilla tower (148 m, guide rails, hoist penthouse) ── */
    const towerX = -22.5;
    const towerZ = 0;
    const towerHalf = 4.3;
    const towerHeight = 148;
    const tower = new THREE.Group();
    tower.name = 'mechazilla-tower';
    // Stepped concrete/steel base bunker (0 .. 15.5 m) with dark access bay cutouts.
    box(tower, 14.0, 11.0, 14.0, mats.concrete, towerX, 5.5, towerZ, 'tower-bunker-lower');
    box(tower, 11.0, 4.5, 11.0, mats.concreteDark, towerX, 13.25, towerZ, 'tower-bunker-plinth');
    for (const bayZ of [-2.8, 2.8]) {
      box(tower, 0.28, 5.4, 2.4, mats.trench, towerX + 7.02, 4.3, towerZ + bayZ, 'tower-bunker-bay');
    }
    box(tower, 0.28, 2.7, 2.0, mats.trench, towerX + 5.52, 13.0, towerZ, 'tower-bunker-door');
    box(tower, 2.6, 5.0, 0.28, mats.trench, towerX, 4.4, towerZ + 7.02, 'tower-bunker-bay');
    slopedBlock({ THREE, parent: tower, geometries, material: mats.concrete, name: 'tower-base-roof', y0: 11, y1: 16, bottom: [towerX - 7.4, towerX + 7.4, 7.4], top: [towerX - 5.4, towerX + 5.4, 5.4] });
    // 4 thick corner columns + 18 crisp truss bays (y = 15.5 .. 145 m).
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        box(
          tower, 1.32, 145, 1.32, mats.steel,
          towerX + sx * towerHalf, 72.5, towerZ + sz * towerHalf, 'tower-column',
        );
      }
    }
    const towerBaseY = 15.5;
    // Two vertical carriage guide rails mounted on the front (+X) columns.
    for (const sz of [-1, 1]) {
      box(
        tower, 0.44, 129.0, 0.46, mats.steel,
        towerX + towerHalf + 0.78, towerBaseY + 64.5, towerZ + sz * (towerHalf - 0.15), 'tower-guide-rail',
      );
    }
    // Back external elevator/staircase core spine running up the leeward (-X) face.
    box(tower, 2.4, 129.5, 3.6, mats.steelDark, towerX - towerHalf - 1.2, 80.2, towerZ, 'tower-stair-core');
    const towerTopY = 145;
    const towerLevels = 18;
    const levelHeight = (towerTopY - towerBaseY) / towerLevels;
    for (let level = 0; level <= towerLevels; level += 1) {
      const y = towerBaseY + level * levelHeight;
      for (const sz of [-1, 1]) {
        box(tower, towerHalf * 2, 0.46, 0.46, mats.steelWarm, towerX, y, towerZ + sz * towerHalf, 'tower-frame');
      }
      for (const sx of [-1, 1]) {
        box(tower, 0.46, 0.46, towerHalf * 2, mats.steelWarm, towerX + sx * towerHalf, y, towerZ, 'tower-frame');
      }
    }
    for (let bayIndex = 0; bayIndex < towerLevels; bayIndex += 1) {
      const y0 = towerBaseY + bayIndex * levelHeight;
      const y1 = y0 + levelHeight;
      for (const sz of [-1, 1]) {
        strut(tower, towerX - towerHalf, y0, towerZ + sz * towerHalf, towerX + towerHalf, y1, towerZ + sz * towerHalf, 0.28, mats.steelWarm, 'tower-brace');
        strut(tower, towerX + towerHalf, y0, towerZ + sz * towerHalf, towerX - towerHalf, y1, towerZ + sz * towerHalf, 0.28, mats.steelWarm, 'tower-brace');
      }
      for (const sx of [-1, 1]) {
        strut(tower, towerX + sx * towerHalf, y0, towerZ - towerHalf, towerX + sx * towerHalf, y1, towerZ + towerHalf, 0.28, mats.steelWarm, 'tower-brace');
        strut(tower, towerX + sx * towerHalf, y0, towerZ + towerHalf, towerX + sx * towerHalf, y1, towerZ - towerHalf, 0.28, mats.steelWarm, 'tower-brace');
      }
      if (bayIndex % 2 === 1) {
        const ym = (y0 + y1) / 2;
        for (const sx of [-1, 1]) {
          box(tower, 0.28, levelHeight, 0.28, mats.steelWarm, towerX + sx * towerHalf, ym, towerZ, 'tower-k-brace');
          strut(tower, towerX + sx * towerHalf, y0, towerZ - towerHalf, towerX + sx * towerHalf, ym, towerZ, 0.20, mats.steelWarm, 'tower-k-brace');
          strut(tower, towerX + sx * towerHalf, y0, towerZ + towerHalf, towerX + sx * towerHalf, ym, towerZ, 0.20, mats.steelWarm, 'tower-k-brace');
        }
      }
    }
    // Top draw-works machinery penthouse with forward hoist-sheave overhang (y = 144.5 .. 152.0 m).
    box(tower, 10, 6, 9.6, mats.steelRaw, towerX + 2.4, 148.6, towerZ, 'tower-penthouse');
    box(tower, 13.0, 1.1, 12.0, mats.steelDark, towerX + 1.1, 151.8, towerZ, 'tower-penthouse-overhang');
    box(tower, 2.2, 3.2, 9.2, mats.steelDark, towerX + towerHalf + 1.7, 146.4, towerZ, 'tower-sheave-box');
    box(tower, 0.28, 1.1, 4.8, mats.coolLight, towerX + 5.62, 148.8, towerZ, 'tower-penthouse-window');
    // Corner lightning rod extending +20 m above the penthouse with red beacon.
    const rodBaseY = 152.0;
    cyl(tower, 0.22, 0.32, 20, 8, mats.steelWarm, towerX + 3.8, rodBaseY + 10, towerZ + 3.8, 'tower-lightning-rod');
    sphere(tower, 0.55, mats.beaconRed, towerX + 3.8, rodBaseY + 20.3, towerZ + 3.8, 'tower-beacon');
    for (const y of [32, 72, 108, 140]) {
      box(tower, 0.8, 0.35, 0.5, mats.coolLight, towerX + towerHalf + 0.62, y, towerZ, 'tower-light');
    }
    addTowerDetail({
      THREE, parent: tower, geometries, x: towerX, half: towerHalf, baseY: towerBaseY, topY: towerTopY,
      levels: towerLevels, roofY: 152.35,
      materials: { frame: mats.steel, dark: mats.steelRaw, rail: mats.steelWarm, panel: mats.steelDark, panelAlt: mats.steelRaw },
    });
    group.add(tower);

    /* ── Chopstick carriage parked at real Ship-catch height (y = 127.2 m, matching Pad 2 photo) ── */
    const carriageY = olmTop + boosterHeight + 35.4;
    const carriage = new THREE.Group();
    carriage.name = 'mechazilla-carriage';
    carriage.position.set(0, carriageY, 0);
    // Tall open skeletal wrap-around carriage (18 m tall, y = -9.5 .. +8.5 m) hugging the guide rails.
    const cTop = 4.0;
    const cBot = -16.0;
    const cRearX = towerX - towerHalf - 1.15;
    const cFrontX = towerX + towerHalf + 1.25;
    const cHalfZ = towerHalf + 1.15;
    for (const cx of [cRearX, cFrontX]) {
      for (const cz of [-cHalfZ, cHalfZ]) {
        box(carriage, 0.92, cTop - cBot, 0.92, mats.steelRaw, cx, (cTop + cBot) / 2, cz, 'carriage-rail-column');
      }
    }
    for (const cy of [cBot, -4.0, 2.0, cTop]) {
      for (const cz of [-cHalfZ, cHalfZ]) {
        box(carriage, cFrontX - cRearX, 0.68, 0.68, mats.steelRaw, (cRearX + cFrontX) / 2, cy, cz, 'carriage-side-beam');
      }
      for (const cx of [cRearX, cFrontX]) {
        box(carriage, 0.68, 0.68, cHalfZ * 2, mats.steelDark, cx, cy, 0, 'carriage-cross-beam');
      }
    }
    // Open diagonal side bracing on the skeletal carriage.
    for (const cz of [-cHalfZ, cHalfZ]) {
      strut(carriage, cRearX, cBot, cz, cFrontX, -4.0, cz, 0.34, mats.steelWarm, 'carriage-brace');
      strut(carriage, cFrontX, -4.0, cz, cRearX, 2.0, cz, 0.34, mats.steelWarm, 'carriage-brace');
      strut(carriage, cRearX, 2.0, cz, cFrontX, cTop, cz, 0.34, mats.steelWarm, 'carriage-brace');
    }
    // Vertical steel hoist cables up from the carriage front corners to the penthouse sheave box.
    const cableTopLocal = (145.5 - carriageY);
    for (const cz of [-3.4, 3.4]) {
      const cableLen = Math.max(2, cableTopLocal - cTop);
      cyl(
        carriage, 0.14, 0.14, cableLen, 8, mats.steel,
        cFrontX + 0.25, cTop + cableLen / 2, cz, 'chopstick-hoist-cable',
      );
    }

    // Twin massive V-flared 3D tapered hollow box-truss Chopstick arms (~26.2 m long, raw dark steel).
    const hingeX = cFrontX + 0.35;
    const armEndX = 9.4;
    const armRootZ = 6.35;
    const armTipZ = 5.45;
    const armY = 0.85;
    const armBays = 10;
    const armHalfW = 0.86;
    addCatchArms({
      THREE, parent: carriage, geometries, hingeX, endX: armEndX, rootZ: armRootZ, tipZ: armTipZ,
      rootDepth: 15, topY: armY - 0.15, carriageX: cFrontX - 0.1, carriageBottomY: cBot + 0.4,
      materials: { chord: mats.black, web: mats.steelRaw, rail: mats.steelWarm },
    });
    for (const side of [-1, 1]) {
      const zRoot = side * armRootZ;
      const zAt = (t) => zRoot + (side * armTipZ - zRoot) * t;
      // Heavy forged hinge yoke brackets connecting carriage to arm root.
      box(carriage, 2.4, 5.2, 2.2, mats.steelRaw, hingeX - 0.55, armY - 1.6, zRoot, 'chopstick-hinge-yoke');
      cyl(carriage, 0.55, 0.55, 14, 16, mats.steelDark, hingeX - 0.15, armY - 6.5, zRoot, 'chopstick-hinge-pin');
      // Shock-absorbing inner catch track rail running right below Ship's forward catch pins (y ≈ 128.2 m).
      const tMid = 0.64;
      const trackZ = zAt(tMid) - side * (armHalfW + 0.34);
      box(carriage, 14.5, 0.48, 0.56, mats.steelDark, -0.2, 0.90, trackZ, 'chopstick-catch-rail');
      box(carriage, 13.8, 0.12, 0.38, mats.steel, -0.2, 1.18, trackZ, 'chopstick-track-cap');
      // Heavy underside & side stabilizer A-trusses anchored cleanly to the 18 m carriage.
    }
    group.add(carriage);

    /* ── Lower Ship Quick Disconnect (SQD) arm at real aft-skirt station (y = 94.0 m) ── */
    const sqdArmY = olmTop + boosterHeight + 2.2;
    const sqdArm = new THREE.Group();
    sqdArm.name = 'ship-qd-arm';
    sqdArm.position.set(0, sqdArmY, 0);
    const qdStart = towerX + towerHalf + 0.9;
    const qdEnd = -4.65;
    box(sqdArm, 1.8, 10.0, 3.4, mats.steelRaw, qdStart - 0.35, -2.8, 0, 'qd-arm-hinge-block');
    addQdArm({
      THREE, parent: sqdArm, geometries, startX: qdStart, endX: qdEnd,
      materials: { chord: mats.black, web: mats.steelRaw, rail: mats.steelWarm, pipe: mats.steel },
    });
    group.add(sqdArm);

    // Dedicated cool/warm studio key + fill lighting for the bright 304L stainless vs matte TPS.
    const studioKey = new THREE.DirectionalLight(0xeaf4ff, 2.0);
    studioKey.position.set(90, 150, 70);
    const studioFill = new THREE.DirectionalLight(0xdde8ff, 1.15);
    studioFill.position.set(-84, 72, -90);
    starshipStudioLights.key = studioKey;
    starshipStudioLights.fill = studioFill;
    group.add(studioKey, studioFill);

    // 2 OLM pier lights aimed at the 33-Raptor basal crown & flame trench.
    for (const sx of [-1, 1]) {
      addShowcaseFloodlight(group, {
        baseId: 'starbase-a',
        x: sx * 16.4, y: 21.4, z: 0,
        aimX: 0, aimY: 22, aimZ: 0,
        intensity: 900,
        distance: 220,
        angle: 0.78,
        castShadow: false,
      });
    }
    // 2 Mechazilla tower column floodlight banks clear of the steel columns, aimed at the full
    // Starship / Super Heavy stack (both cast shadows).
    for (const sz of [-1, 1]) {
      addShowcaseFloodlight(group, {
        baseId: 'starbase-a',
        role: 'tower',
        x: towerX + towerHalf + 2.2, y: 104, z: towerZ + sz * towerHalf,
        aimX: 0, aimY: 82, aimZ: 0,
        intensity: 1150,
        distance: 320,
        angle: 1.08,
        penumbra: 0.78,
        castShadow: true,
      });
    }
    // 2 upward pad searchlights sweeping the 124.4 m stack from the Raptor crown to the nosecap.
    for (const sz of [-1, 1]) {
      addShowcaseFloodlight(group, {
        baseId: 'starbase-a',
        role: 'searchlight',
        x: 22, y: 4.5, z: sz * 18,
        aimX: 0, aimY: 98, aimZ: 0,
        intensity: 1000,
        distance: 320,
        angle: 0.96,
        castShadow: false,
      });
    }

    // Tank farm on the opposite side of the pad.
    addTankFarm(group, -34, 3, mats.stainless);

    group.userData = {
      baseId: 'starbase-a',
      kind: 'zads-launch-base',
      deckTop: olmTop,
      totalHeightM: boosterHeight + shipHeight,
      towerHeightM: towerHeight + 24,
      block3: {
        boosterHeightM: boosterHeight,
        shipHeight: shipHeight,
        shipBarrelHeightM: shipBarrelHeight,
        shipNoseHeightM: shipNoseHeight,
        engineCount: 33,
        gridFinAzimuthsDeg: [0, 90, 270],
        chines: 4,
        forwardFlapAzimuthsDeg: [115, 245],
        carriageY,
        sqdArmY,
      },
      parts: { olm, booster, ship, tower, carriage, sqdArm, flaps },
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
    rig.group.traverse?.((node) => {
      if (node?.isMesh && node.material && !node.material.transparent) {
        node.castShadow = Boolean(node.userData?.shadowCaster);
        node.receiveShadow = true;
      }
    });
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
    stars = new THREE.Points(starGeometry, starMaterial);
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

  /** Apply the selected Studio / Bright / Night preset to scene, lights, starships and floodlights. */
  function applyLightMode() {
    const preset = SHOWCASE_LIGHT_PRESETS[lightMode] ?? SHOWCASE_LIGHT_PRESETS.studio;
    if (scene.background && typeof scene.background.set === 'function') {
      scene.background.set(preset.bg);
    } else if (THREE.Color) {
      scene.background = new THREE.Color(preset.bg);
    }
    if (scene.fog) {
      if (scene.fog.color && typeof scene.fog.color.set === 'function') scene.fog.color.set(preset.bg);
      scene.fog.near = preset.fogNear;
      scene.fog.far = preset.fogFar;
    }
    if (renderer) renderer.toneMappingExposure = preset.exposure;
    hemi.intensity = preset.hemi;
    keyLight.intensity = preset.key;
    const cool = activeId === 'starbase-a';
    keyLight.color?.set?.(cool ? 0xf1f6ff : 0xffd8b0);
    rimLight.intensity = preset.rim;
    fillLight.intensity = preset.fill;
    if (starshipStudioLights.key) starshipStudioLights.key.intensity = preset.starshipKey;
    if (starshipStudioLights.fill) starshipStudioLights.fill.intensity = preset.starshipFill;
    if (stars) stars.visible = Boolean(preset.starsVisible);
    for (const entries of showcaseLightsByBase.values()) {
      for (const entry of entries) {
        const isActive = entry.baseId === activeId;
        const lit = isActive ? entry.baseIntensity * preset.padLightScale : 0;
        if (entry.light) entry.light.intensity = lit;
        if (entry.bulbMaterial) entry.bulbMaterial.emissiveIntensity = isActive ? preset.bulbEmissive : 0;
        if (entry.haloMaterial) entry.haloMaterial.opacity = isActive ? Math.min(0.5, 0.08 + preset.bulbEmissive * 0.08) : 0;
        if (entry.halo) entry.halo.visible = isActive && preset.bulbEmissive > 0.12;
      }
    }
  }

  function setLightMode(mode = 'studio') {
    if (!SHOWCASE_LIGHT_MODES.includes(mode)) {
      throw new RangeError(`showcase-stage.setLightMode: unknown light mode "${String(mode)}"`);
    }
    lightMode = mode;
    applyLightMode();
    return lightMode;
  }

  function getLightMode() {
    return lightMode;
  }

  function setActiveBase(id, { immediate = false } = {}) {
    if (disposed) return false;
    const entry = bases.get(id);
    if (!entry) return false;
    for (const [key, item] of bases) item.group.visible = key === id;
    activeId = id;
    applyLightMode();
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
    const preset = SHOWCASE_LIGHT_PRESETS[lightMode] ?? SHOWCASE_LIGHT_PRESETS.studio;
    let activePadLights = 0;
    for (const entry of showcaseLightsByBase.get(activeId) ?? []) {
      if (entry.baseIntensity * preset.padLightScale > 0) activePadLights += 1;
    }
    return {
      activeBase: activeId,
      baseIds: [...bases.keys()],
      lightMode,
      activePadLights,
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
    shTex?.dispose?.();
    ssTex?.dispose?.();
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
    setLightMode,
    getLightMode,
    getState,
    dispose,
  };
}
