/**
 * ZADS Phase 3 — 3D Engineering Hangar Stage (Vehicle Control).
 *
 * Dependency-injected `THREE` (zero top-level `'three'` import — the render layer stays headless
 * and boundary-clean). One WebGLRenderer (DPR capped at 2) renders a mobile-GPU-safe engineering
 * hangar: dark architectural backdrop, cyan metrology turntable disc (`r = 14 m`, concentric
 * rings + degree ticks), radial floor grid, vertical height ruler tower (`0 .. 80 m`, 10 m tick
 * bars + glowing scale markers at `x = -12 m`) and 3-point engineering lighting.
 *
 * `setVehicle({ assembly, summary, centerOfMassZ, payloadSpec })` builds the REAL vehicle mesh
 * (`buildVehicleMesh(assembly, { THREE, detailLevel: 'medium' })`), stands it vertically
 * (`rotation.x = -Math.PI / 2`) grounded flush on the turntable (`zMin -> y = 0`), and exposes
 * live inspection toggles animated at the live SSOT actuator rates:
 *
 *   setLegsDeployed / setFinsDeployed — ACTUATOR_SPECS.legDeploy / gridFinDeploy.maxRate
 *   setFairingSplit — symmetric 5.2 m clamshell split exposing the payload
 *   setExploded — +6 m per stage tier (s1 / interstage / s2 / fairing / payload)
 *   setWireframe · setShowCom · setAutoSpin · resetCamera (auto-frames by summary.heightM)
 *
 * Drag-to-orbit (touch-action: pan-y), wheel zoom, ResizeObserver and idempotent dispose().
 */

import { getHardwareSnapshot } from '../../config/hardware-specs.js';
import { buildVehicleMesh, updateArticulation } from '../models/vehicle-mesh.js';

const TWO_PI = Math.PI * 2;
const CYAN = 0x35d6ff;
const AMBER = 0xffc857;
const COOL_WHITE = 0xdff2ff;
const WARM_BOUNCE = 0xffb37a;

export const HANGAR_TURNTABLE_RADIUS_M = 14;
export const HANGAR_RULER_TICK_M = 10;
export const HANGAR_RULER_TICKS = 8;
export const HANGAR_RULER_MAX_M = HANGAR_RULER_TICK_M * HANGAR_RULER_TICKS;
export const HANGAR_EXPLODE_TIER_GAP_M = 6;
export const HANGAR_FAIRING_SPLIT_GAP_M = 3.2;
export const HANGAR_SIDE_EXPLODE_GAP_M = 5.8;
export const HANGAR_LIGHT_MODES = Object.freeze(['dim', 'studio', 'bright']);
export const HANGAR_FOCUS_ZONES = Object.freeze(['full', 'engines', 'interstage', 'payload']);

const FAIRING_SPLIT_RATE_PER_S = 0.85;
const EXPLODE_RATE_PER_S = 1.1;
const FAIRING_SPLIT_TILT_RAD = 0.14;
const SPIN_RATE_RAD_S = 0.22;
const MAX_FRAME_DT = 0.05;
const CAMERA_SMOOTHING = 6;
const ORBIT_SENSITIVITY_X = 0.0055;
const ORBIT_SENSITIVITY_Y = 0.0036;
const PHI_MIN = 0.3;
const PHI_MAX = 1.52;
const ZOOM_FACTOR = 0.86;
const ORBIT_MIN_RADIUS = 4.5;
const ORBIT_MAX_RADIUS = 460;

const LIGHT_PRESETS = Object.freeze({
  dim: Object.freeze({
    bg: 0x04070e, fogNear: 44, fogFar: 240, exposure: 1.0,
    hemi: 0.72, key: 1.95, rim: 1.9, fill: 0.35, bounce: 0.75,
    floor: 0x060a12, deck: 0x091320,
  }),
  studio: Object.freeze({
    bg: 0x080f1c, fogNear: 56, fogFar: 290, exposure: 1.28,
    hemi: 1.38, key: 2.9, rim: 1.85, fill: 1.15, bounce: 1.25,
    floor: 0x0b1322, deck: 0x112036,
  }),
  bright: Object.freeze({
    bg: 0x152236, fogNear: 78, fogFar: 380, exposure: 1.56,
    hemi: 2.18, key: 3.85, rim: 1.65, fill: 2.25, bounce: 1.75,
    floor: 0x17263b, deck: 0x203552,
  }),
});

const isNum = (value) => typeof value === 'number' && Number.isFinite(value);
const clamp = (value, lo, hi) => (value < lo ? lo : value > hi ? hi : value);
const clamp01 = (value) => clamp(value, 0, 1);

function moveToward(current, target, maxDelta) {
  if (current < target) return Math.min(target, current + maxDelta);
  if (current > target) return Math.max(target, current - maxDelta);
  return target;
}

/** Live SSOT actuator rates (1/s) with safe fallbacks if specs are unavailable. */
function legDeployRate() {
  const rate = getHardwareSnapshot().ACTUATOR_SPECS?.legDeploy?.maxRate;
  return isNum(rate) && rate > 0 ? rate : 0.25;
}

function gridFinDeployRate() {
  const rate = getHardwareSnapshot().ACTUATOR_SPECS?.gridFinDeploy?.maxRate;
  return isNum(rate) && rate > 0 ? rate : 0.22;
}

/**
 * Create the single-WebGL-context 3D engineering hangar stage.
 *
 * @param {object} options
 * @param {object} options.THREE                    injected Three.js namespace (required)
 * @param {HTMLCanvasElement|object|null} [options.canvas]
 * @param {Element|null} [options.orbitElement]     pointer target for drag-to-orbit (default canvas)
 * @param {boolean} [options.autoStart=true]        start the requestAnimationFrame loop when available
 * @param {boolean} [options.reducedMotion=false]   disable idle turn drift by default
 */
export function createHangarStage({
  THREE,
  canvas = null,
  orbitElement = null,
  autoStart = true,
  reducedMotion = false,
} = {}) {
  if (!THREE) throw new TypeError('createHangarStage: THREE must be injected');
  if (!THREE.Group || !THREE.Mesh || !THREE.Scene) {
    throw new TypeError('createHangarStage: the injected THREE is missing Group/Mesh/Scene');
  }

  let disposed = false;
  let frameCount = 0;
  let dragging = false;
  let dragPointerId = null;
  let lastPointerX = 0;
  let lastPointerY = 0;
  let rafId = null;
  let running = false;
  let lightMode = 'studio';

  /* ── viewport size + renderer ─────────────────────────────────────────── */

  let width = isNum(canvas?.clientWidth) && canvas.clientWidth > 0
    ? canvas.clientWidth
    : (isNum(globalThis.innerWidth) ? Math.min(globalThis.innerWidth, 960) : 900);
  let height = isNum(canvas?.clientHeight) && canvas.clientHeight > 0
    ? canvas.clientHeight
    : (isNum(globalThis.innerHeight) ? Math.max(340, Math.min(globalThis.innerHeight * 0.6, 640)) : 560);

  let renderer = null;
  if (typeof THREE.WebGLRenderer === 'function') {
    try {
      renderer = new THREE.WebGLRenderer({
        canvas: canvas ?? undefined,
        antialias: true,
        alpha: false,
        powerPreference: 'high-performance',
      });
      const dpr = isNum(globalThis.devicePixelRatio) ? globalThis.devicePixelRatio : 1;
      renderer.setPixelRatio(Math.min(Math.max(dpr, 1), 2));
      renderer.setSize(width, height, false);
      if (renderer.shadowMap) renderer.shadowMap.enabled = false;
      if (THREE.ACESFilmicToneMapping !== undefined) renderer.toneMapping = THREE.ACESFilmicToneMapping;
      if ('toneMappingExposure' in renderer) renderer.toneMappingExposure = 1.12;
      if (THREE.SRGBColorSpace !== undefined && 'outputColorSpace' in renderer) {
        renderer.outputColorSpace = THREE.SRGBColorSpace;
      }
    } catch {
      renderer = null;
    }
  }

  /* ── scene, camera, lights ────────────────────────────────────────────── */

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(LIGHT_PRESETS.studio.bg);
  if (typeof THREE.Fog === 'function') {
    try { scene.fog = new THREE.Fog(LIGHT_PRESETS.studio.bg, LIGHT_PRESETS.studio.fogNear, LIGHT_PRESETS.studio.fogFar); } catch { /* optional */ }
  }
  const camera = new THREE.PerspectiveCamera(38, width / Math.max(1, height), 0.1, 1400);

  const hemiLight = new THREE.HemisphereLight(0x9ed8ff, 0x070b12, LIGHT_PRESETS.studio.hemi);
  scene.add(hemiLight);
  const keyLight = new THREE.DirectionalLight(COOL_WHITE, LIGHT_PRESETS.studio.key);
  keyLight.position.set(24, 48, 20);
  scene.add(keyLight);
  const rimLight = new THREE.DirectionalLight(CYAN, LIGHT_PRESETS.studio.rim);
  rimLight.position.set(-28, 26, -32);
  scene.add(rimLight);
  const bounceLight = new THREE.DirectionalLight(WARM_BOUNCE, LIGHT_PRESETS.studio.bounce);
  bounceLight.position.set(10, -14, 28);
  scene.add(bounceLight);
  const fillLight = new THREE.DirectionalLight(0xcfe8ff, LIGHT_PRESETS.studio.fill);
  fillLight.position.set(-20, 18, 26);
  scene.add(fillLight);

  /* ── tracking + primitive helpers ─────────────────────────────────────── */

  const ownedGeometries = new Set();
  const ownedMaterials = new Set();
  const trackGeo = (geometry) => { if (geometry) ownedGeometries.add(geometry); return geometry; };
  const trackMat = (material) => { if (material) ownedMaterials.add(material); return material; };
  const stdMat = (options) => trackMat(new THREE.MeshStandardMaterial(options));
  const basicMat = (options) => trackMat(new THREE.MeshBasicMaterial(options));

  const addMesh = (parent, geometry, material, x = 0, y = 0, z = 0, name = '', rot = null) => {
    const mesh = new THREE.Mesh(trackGeo(geometry), material);
    mesh.position.set(x, y, z);
    if (rot) {
      if (rot.x) mesh.rotation.x = rot.x;
      if (rot.y) mesh.rotation.y = rot.y;
      if (rot.z) mesh.rotation.z = rot.z;
    }
    if (name) mesh.name = name;
    parent.add(mesh);
    return mesh;
  };

  const LineSegmentsCtor = typeof THREE.LineSegments === 'function' ? THREE.LineSegments : THREE.Line;
  const buildLineGeometry = (positions) => {
    const geometry = trackGeo(new THREE.BufferGeometry());
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    return geometry;
  };

  const addLineSegments = (parent, positions, color, opacity, name) => {
    if (typeof THREE.LineBasicMaterial !== 'function' || typeof THREE.BufferGeometry !== 'function') return null;
    try {
      const geometry = buildLineGeometry(positions);
      const material = trackMat(new THREE.LineBasicMaterial({ color, transparent: opacity < 1, opacity }));
      const line = new LineSegmentsCtor(geometry, material);
      if (name) line.name = name;
      parent.add(line);
      return line;
    } catch {
      return null;
    }
  };

  const addCircleLine = (parent, radius, y, color, opacity, name, segments = 64) => {
    if (typeof THREE.Line !== 'function' || typeof THREE.LineBasicMaterial !== 'function' || typeof THREE.BufferGeometry !== 'function') return null;
    const positions = [];
    for (let i = 0; i <= segments; i += 1) {
      const a = (TWO_PI * i) / segments;
      positions.push(Math.cos(a) * radius, y, Math.sin(a) * radius);
    }
    try {
      const geometry = buildLineGeometry(positions);
      const material = trackMat(new THREE.LineBasicMaterial({ color, transparent: opacity < 1, opacity }));
      const line = new THREE.Line(geometry, material);
      if (name) line.name = name;
      parent.add(line);
      return line;
    } catch {
      return null;
    }
  };

  /* ── hangar environment: turntable, calibration grid, height ruler ────── */

  const hangarRoot = new THREE.Group();
  hangarRoot.name = 'zads-engineering-hangar';
  scene.add(hangarRoot);

  const darkFloorMat = stdMat({ color: LIGHT_PRESETS.studio.floor, roughness: 0.86, metalness: 0.28 });
  const deckMat = stdMat({ color: LIGHT_PRESETS.studio.deck, roughness: 0.62, metalness: 0.55 });
  const steelMat = stdMat({ color: 0x16263a, roughness: 0.46, metalness: 0.72 });

  function paintTargetColor(target, hex) {
    if (!target) return;
    if (typeof target.setHex === 'function') { target.setHex(hex); return; }
    if (typeof target.copy === 'function' && typeof THREE.Color === 'function') {
      target.copy(new THREE.Color(hex));
      return;
    }
    if (typeof target === 'object' && typeof THREE.Color === 'function') {
      target.value = hex;
      return;
    }
    return hex;
  }

  function setMaterialColor(material, hex) {
    if (!material) return;
    const color = material.color;
    if (color && typeof color.setHex === 'function') color.setHex(hex);
    else if (color && typeof color.copy === 'function' && typeof THREE.Color === 'function') color.copy(new THREE.Color(hex));
    else material.color = hex;
  }

  function setLightMode(mode) {
    if (disposed) return getState();
    const next = typeof mode === 'string' ? mode.toLowerCase() : '';
    if (!HANGAR_LIGHT_MODES.includes(next)) return getState();
    lightMode = next;
    const p = LIGHT_PRESETS[next];
    if (scene.background) paintTargetColor(scene.background, p.bg);
    else scene.background = typeof THREE.Color === 'function' ? new THREE.Color(p.bg) : p.bg;
    if (scene.fog) {
      paintTargetColor(scene.fog.color, p.bg);
      scene.fog.near = p.fogNear;
      scene.fog.far = p.fogFar;
    }
    if (renderer) renderer.toneMappingExposure = p.exposure;
    hemiLight.intensity = p.hemi;
    keyLight.intensity = p.key;
    rimLight.intensity = p.rim;
    fillLight.intensity = p.fill;
    bounceLight.intensity = p.bounce;
    setMaterialColor(darkFloorMat, p.floor);
    setMaterialColor(deckMat, p.deck);
    return getState();
  }

  // Hangar opens in crisp, readable Studio lighting (applied after all state is initialized).

  // Wide dark architectural hangar floor beneath the turntable apron.
  const apron = addMesh(
    hangarRoot,
    new THREE.CylinderGeometry(120, 120, 0.08, 56),
    darkFloorMat,
    0, -0.38, 0, 'hangar-apron-floor',
  );
  apron.renderOrder = 0;

  // Cyan-lit metrology turntable disc (r = 14 m) with outer rim.
  addMesh(
    hangarRoot,
    new THREE.CylinderGeometry(HANGAR_TURNTABLE_RADIUS_M, HANGAR_TURNTABLE_RADIUS_M + 0.35, 0.24, 64),
    deckMat,
    0, -0.12, 0, 'hangar-turntable-disc',
  );
  addMesh(
    hangarRoot,
    new THREE.CylinderGeometry(HANGAR_TURNTABLE_RADIUS_M + 0.05, HANGAR_TURNTABLE_RADIUS_M + 0.05, 0.12, 64, 1, true),
    basicMat({ color: CYAN, transparent: true, opacity: 0.42, side: THREE.DoubleSide }),
    0, 0.04, 0, 'hangar-turntable-rim',
  );

  // Concentric radial metrology rings on the disc + outer calibration floor rings.
  const innerRingRadii = [3.6, 7.2, 10.6, HANGAR_TURNTABLE_RADIUS_M - 0.18];
  innerRingRadii.forEach((radius, index) => {
    addCircleLine(
      hangarRoot, radius, 0.015,
      index === innerRingRadii.length - 1 ? CYAN : 0x5bc8ff,
      index === innerRingRadii.length - 1 ? 0.72 : 0.38,
      `turntable-ring-${index}`,
    );
  });

  // 36 degree ticks around the rim (major every 30°).
  const majorTickGeo = new THREE.BoxGeometry(1.15, 0.04, 0.14);
  const minorTickGeo = new THREE.BoxGeometry(0.58, 0.04, 0.14);
  const majorTickMat = basicMat({ color: CYAN, transparent: true, opacity: 0.82 });
  const minorTickMat = basicMat({ color: 0x5bc8ff, transparent: true, opacity: 0.42 });
  const tickRadius = HANGAR_TURNTABLE_RADIUS_M - 0.78;
  for (let i = 0; i < 36; i += 1) {
    const major = i % 3 === 0;
    const angle = (TWO_PI * i) / 36;
    const tick = addMesh(
      hangarRoot,
      major ? majorTickGeo : minorTickGeo,
      major ? majorTickMat : minorTickMat,
      Math.cos(angle) * tickRadius, 0.03, Math.sin(angle) * tickRadius,
      major ? 'turntable-degree-tick-major' : 'turntable-degree-tick',
      { y: -angle },
    );
    tick.renderOrder = 1;
  }

  // Radial floor grid extending outward from the turntable apron.
  const floorGridPositions = [];
  const gridSpokes = 24;
  const gridInner = HANGAR_TURNTABLE_RADIUS_M + 0.6;
  const gridOuter = 96;
  for (let i = 0; i < gridSpokes; i += 1) {
    const angle = (TWO_PI * i) / gridSpokes;
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    floorGridPositions.push(c * gridInner, -0.33, s * gridInner, c * gridOuter, -0.33, s * gridOuter);
  }
  for (const radius of [24, 38, 56, 76, 94]) {
    const segments = 72;
    for (let i = 0; i < segments; i += 1) {
      const a0 = (TWO_PI * i) / segments;
      const a1 = (TWO_PI * (i + 1)) / segments;
      floorGridPositions.push(
        Math.cos(a0) * radius, -0.33, Math.sin(a0) * radius,
        Math.cos(a1) * radius, -0.33, Math.sin(a1) * radius,
      );
    }
  }
  addLineSegments(hangarRoot, floorGridPositions, 0x2b8fb8, 0.24, 'hangar-radial-floor-grid');

  // Vertical height ruler tower at x = -12 m: 0 .. 80 m, crisp 10 m tick bars + glowing markers.
  const rulerX = -12;
  const rulerHeight = HANGAR_RULER_MAX_M + 2;
  addMesh(
    hangarRoot,
    new THREE.BoxGeometry(0.34, rulerHeight, 0.34),
    steelMat,
    rulerX, rulerHeight / 2, 0, 'height-ruler-tower',
  );
  addMesh(
    hangarRoot,
    new THREE.BoxGeometry(0.07, HANGAR_RULER_MAX_M, 0.07),
    basicMat({ color: CYAN, transparent: true, opacity: 0.46 }),
    rulerX, HANGAR_RULER_MAX_M / 2, 0.22, 'height-ruler-glow-strip',
  );
  const rulerTickMat = basicMat({ color: 0xa9e6ff, transparent: true, opacity: 0.72 });
  const rulerMarkerMat = basicMat({ color: CYAN, transparent: true, opacity: 0.95 });
  const rulerMajorMarkerMat = basicMat({ color: AMBER, transparent: true, opacity: 0.95 });
  const tickBarGeo = new THREE.BoxGeometry(1.85, 0.11, 0.12);
  const tickMarkerGeo = new THREE.BoxGeometry(0.34, 0.34, 0.34);
  for (let k = 0; k <= HANGAR_RULER_TICKS; k += 1) {
    const y = k * HANGAR_RULER_TICK_M;
    const major = k % 2 === 0;
    addMesh(
      hangarRoot,
      tickBarGeo,
      rulerTickMat,
      rulerX + (major ? 1.02 : 0.68), y, 0.06,
      major ? 'height-ruler-tick-major' : 'height-ruler-tick',
    );
    addMesh(
      hangarRoot,
      tickMarkerGeo,
      major ? rulerMajorMarkerMat : rulerMarkerMat,
      rulerX, y, 0.24,
      major ? 'height-ruler-marker-major' : 'height-ruler-marker',
    );
  }

  /* ── rotating turntable group (vehicle + CoM ring ride this) ──────────── */

  const turntable = new THREE.Group();
  turntable.name = 'hangar-turntable';
  scene.add(turntable);

  // Subtle inner rotating deck plate flush below the vehicle base.
  addMesh(
    turntable,
    new THREE.CylinderGeometry(6.4, 6.8, 0.07, 48),
    basicMat({ color: CYAN, transparent: true, opacity: 0.09, side: THREE.DoubleSide }),
    0, -0.02, 0, 'turntable-inner-deck',
  );

  /* ── Center-of-mass marker (rebuilt per vehicle radius / height) ──────── */

  const comGroup = new THREE.Group();
  comGroup.name = 'center-of-mass-marker';
  turntable.add(comGroup);
  let showCom = true;

  function clearComGroup() {
    for (const child of [...comGroup.children]) {
      comGroup.remove(child);
      child?.geometry?.dispose?.();
      if (child?.geometry) ownedGeometries.delete(child.geometry);
      if (child?.material) {
        child.material.dispose?.();
        ownedMaterials.delete(child.material);
      }
    }
  }

  function buildComMarker(radius, worldY) {
    clearComGroup();
    comGroup.position.set(0, worldY, 0);
    comGroup.visible = showCom;

    // Translucent horizontal metrology band when the real Three RingGeometry is available.
    if (typeof THREE.RingGeometry === 'function') {
      const ringGeo = trackGeo(new THREE.RingGeometry(radius * 0.93, radius, 64));
      const ringMat = basicMat({ color: CYAN, transparent: true, opacity: 0.4, side: THREE.DoubleSide });
      const band = new THREE.Mesh(ringGeo, ringMat);
      band.rotation.x = -Math.PI / 2;
      band.name = 'com-ring-band';
      comGroup.add(band);
    }

    // Crisp glowing ring line (works in headless stubs too).
    const ringPositions = [];
    const ringSegments = 64;
    for (let i = 0; i <= ringSegments; i += 1) {
      const a = (TWO_PI * i) / ringSegments;
      ringPositions.push(Math.cos(a) * radius, 0.02, Math.sin(a) * radius);
    }
    try {
      const ringGeoCtor = new THREE.BufferGeometry();
      const ringGeo = trackGeo(ringGeoCtor);
      ringGeo.setAttribute('position', new THREE.Float32BufferAttribute(ringPositions, 3));
      const ringMat = trackMat(new THREE.LineBasicMaterial({ color: CYAN, transparent: true, opacity: 0.92 }));
      const ringLine = new THREE.Line(ringGeo, ringMat);
      ringLine.name = 'com-ring';
      comGroup.add(ringLine);
    } catch { /* optional */ }

    // Amber metrology crosshair + center beacon.
    const crossMat = basicMat({ color: AMBER, transparent: true, opacity: 0.78 });
    addMesh(comGroup, new THREE.BoxGeometry(radius * 2, 0.04, 0.06), crossMat, 0, 0.02, 0, 'com-crosshair-x');
    addMesh(comGroup, new THREE.BoxGeometry(0.06, 0.04, radius * 2), crossMat, 0, 0.02, 0, 'com-crosshair-z');
    addMesh(
      comGroup,
      new THREE.SphereGeometry(0.22, 12, 8),
      basicMat({ color: 0xffd166, transparent: true, opacity: 0.96 }),
      0, 0.02, 0, 'com-center-beacon',
    );
  }

  /* ── live vehicle state ───────────────────────────────────────────────── */

  let rig = null;
  let nodeInfo = [];
  let zMinOffset = 0;
  let currentHeightM = 0;
  let currentCenterOfMassZ = 0;
  let currentMeta = { vehicleId: null, heightM: 0, centerOfMassZ: 0, payloadName: null, meshCount: 0 };
  let lastVehicleError = null;

  let legsDeployed = false;
  let finsDeployed = false;
  let fairingSplit = false;
  let exploded = false;
  let wireframe = false;
  let autoSpin = !reducedMotion;
  let legFraction = 0;
  let finFraction = 0;
  let fairingFraction = 0;
  let explodeFraction = 0;
  let activeZone = 'full';
  let currentMarkerRadius = 4;
  let enginesY = 7.5;
  let interstageY = 24;
  let payloadY = 34;

  /* ── camera orbit ─────────────────────────────────────────────────────── */

  const orbit = {
    current: { theta: 0.72, phi: 1.3, radius: 128, targetX: 0, targetY: 36, targetZ: 0 },
    target: { theta: 0.72, phi: 1.3, radius: 128, targetX: 0, targetY: 36, targetZ: 0 },
  };

  function applyCamera() {
    const c = orbit.current;
    const sp = Math.sin(c.phi);
    camera.position.set(
      c.targetX + c.radius * sp * Math.sin(c.theta),
      c.targetY + c.radius * Math.cos(c.phi),
      c.targetZ + c.radius * sp * Math.cos(c.theta),
    );
    camera.lookAt(c.targetX, c.targetY, c.targetZ);
  }
  applyCamera();

  function resetCamera() {
    if (disposed) return getState();
    activeZone = 'full';
    const h = isNum(currentHeightM) && currentHeightM > 0 ? currentHeightM : 40;
    const next = {
      theta: 0.72,
      phi: 1.3,
      radius: Math.max(24, h * 1.55 + 16),
      targetX: 0,
      targetY: h * 0.5,
      targetZ: 0,
    };
    Object.assign(orbit.target, next);
    Object.assign(orbit.current, next);
    applyCamera();
    return getState();
  }

  // Hangar opens in crisp, readable Studio lighting.
  setLightMode('studio');

  // Default framing for the empty hangar before a vehicle is loaded.
  resetCamera();

  function orbitBy(dx, dy) {
    if (disposed) return;
    if (isNum(dx)) orbit.target.theta -= dx * ORBIT_SENSITIVITY_X;
    if (isNum(dy)) orbit.target.phi = clamp(orbit.target.phi - dy * ORBIT_SENSITIVITY_Y, PHI_MIN, PHI_MAX);
  }

  function zoomBy(delta) {
    if (disposed || !isNum(delta)) return;
    orbit.target.radius = clamp(orbit.target.radius * Math.exp(delta), ORBIT_MIN_RADIUS, ORBIT_MAX_RADIUS);
  }

  function focusZone(zone = 'full') {
    if (disposed) return getState();
    const h = isNum(currentHeightM) && currentHeightM > 0 ? currentHeightM : 40;
    const z = HANGAR_FOCUS_ZONES.includes(zone) ? zone : 'full';
    activeZone = z;
    if (z === 'engines') {
      orbit.target.targetY = clamp(enginesY, 1.8, h * 0.16);
      orbit.target.radius = clamp(currentMarkerRadius * 2.8 + 8.5, 14, 28);
      orbit.target.phi = 1.46;
    } else if (z === 'interstage') {
      orbit.target.targetY = clamp(interstageY + (exploded ? HANGAR_EXPLODE_TIER_GAP_M : 0), 6, h + 16);
      orbit.target.radius = 16;
      orbit.target.phi = 1.24;
    } else if (z === 'payload') {
      orbit.target.targetY = clamp(payloadY + (exploded ? HANGAR_EXPLODE_TIER_GAP_M * 3 : 0), 8, h + 26);
      orbit.target.radius = 27.5;
      orbit.target.phi = 1.28;
    } else {
      orbit.target.targetY = h * 0.50;
      orbit.target.radius = Math.max(24, h * 1.55 + 16);
      orbit.target.phi = 1.30;
    }
    orbit.target.targetX = 0;
    orbit.target.targetZ = 0;
    return getState();
  }

  function panVertical(deltaM) {
    if (disposed || !isNum(deltaM)) return getState();
    const maxY = (isNum(currentHeightM) && currentHeightM > 0 ? currentHeightM : 40) + 28;
    orbit.target.targetY = clamp(orbit.target.targetY + deltaM, -2, maxY);
    return getState();
  }

  /* ── vehicle mounting + live articulation ─────────────────────────────── */

  function applyNodeTransforms() {
    const effectiveFairing = Math.max(fairingFraction, explodeFraction);
    for (const info of nodeInfo) {
      const splitX = info.splitDir ? info.splitDir.dx * HANGAR_FAIRING_SPLIT_GAP_M * effectiveFairing : 0;
      const splitY = info.splitDir ? info.splitDir.dy * HANGAR_FAIRING_SPLIT_GAP_M * effectiveFairing : 0;
      const expX = info.radialGapX * explodeFraction;
      const expY = info.radialGapY * explodeFraction;
      info.node.position.x = info.baseX + splitX + expX;
      info.node.position.y = info.baseY + splitY + expY;
      info.node.position.z = info.baseZ + info.tier * HANGAR_EXPLODE_TIER_GAP_M * explodeFraction;
      if (info.isFairingHalf && info.splitDir) {
        // Gentle symmetric outward clamshell tilt around local Y as the halves separate.
        const tilt = FAIRING_SPLIT_TILT_RAD * effectiveFairing;
        const canQuatTilt = typeof THREE.Quaternion === 'function'
          && typeof THREE.Vector3 === 'function'
          && typeof info.node.quaternion?.set === 'function'
          && typeof info.node.quaternion?.copy === 'function'
          && typeof new THREE.Quaternion().setFromAxisAngle === 'function'
          && typeof new THREE.Quaternion().multiply === 'function';
        if (canQuatTilt) {
          const baseQ = new THREE.Quaternion(info.baseQuat.x, info.baseQuat.y, info.baseQuat.z, info.baseQuat.w);
          const tiltQ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), tilt);
          baseQ.multiply(tiltQ);
          info.node.quaternion.copy(baseQ);
        } else if (info.node.rotation) {
          info.node.rotation.y = info.baseRotY + info.splitDir.dx * tilt;
        }
      }
    }
  }

  function applyArticulation() {
    if (!rig) return;
    try {
      updateArticulation(rig, { legDeployFraction: legFraction, finDeployFraction: finFraction });
    } catch { /* keep the rig inspectable even if a material differs */ }
  }

  function disposeRig() {
    if (!rig) return;
    try { rig.dispose?.(); } catch { /* ignore */ }
    try { turntable.remove(rig.group); } catch { /* ignore */ }
    rig = null;
    nodeInfo = [];
  }

  /** Rotate local +X (1, 0, 0) by a Three.js quaternion (qx, qy, qz, qw) -> [vx, vy, vz]. */
  function quatRotatePosX(q) {
    const qx = isNum(q?.x) ? q.x : 0;
    const qy = isNum(q?.y) ? q.y : 0;
    const qz = isNum(q?.z) ? q.z : 0;
    const qw = isNum(q?.w) ? q.w : 1;
    return [
      1 - 2 * (qy * qy + qz * qz),
      2 * (qx * qy + qw * qz),
      2 * (qx * qz - qw * qy),
    ];
  }

  function collectRigNodes(nextRig, assembly) {
    const raw = [];
    const stageSums = new Map();
    const children = nextRig.group?.children ?? [];
    for (const node of children) {
      if (!node) continue;
      const id = node.name || node.userData?.partId || '';
      const part = assembly?.nodes?.get?.(id) ?? null;
      const kind = node.userData?.partKind ?? part?.kind ?? '';
      const renderType = node.userData?.renderType ?? '';
      const stage = String(part?.capabilities?.stage ?? '');
      // Group side boosters cleanly by stage id (or prefix before ':' / '/' if present).
      const groupKey = stage || (id.includes(':') ? id.split(':')[0] : (id.includes('/') ? id.split('/')[0] : 'core'));
      const baseX = isNum(node.position?.x) ? node.position.x : 0;
      const baseY = isNum(node.position?.y) ? node.position.y : 0;
      const baseZ = isNum(node.position?.z) ? node.position.z : 0;
      if (kind === 'tank' || kind === 'skirt') {
        const acc = stageSums.get(groupKey) ?? { x: 0, y: 0, n: 0 };
        acc.x += baseX;
        acc.y += baseY;
        acc.n += 1;
        stageSums.set(groupKey, acc);
      }
      raw.push({
        node, id, kind, renderType, stage, groupKey,
        baseX, baseY, baseZ,
        baseQuat: {
          x: isNum(node.quaternion?.x) ? node.quaternion.x : 0,
          y: isNum(node.quaternion?.y) ? node.quaternion.y : 0,
          z: isNum(node.quaternion?.z) ? node.quaternion.z : 0,
          w: isNum(node.quaternion?.w) ? node.quaternion.w : 1,
        },
        baseRotX: isNum(node.rotation?.x) ? node.rotation.x : 0,
        baseRotY: isNum(node.rotation?.y) ? node.rotation.y : 0,
        baseRotZ: isNum(node.rotation?.z) ? node.rotation.z : 0,
      });
    }

    // Determine radial explode direction per booster group (side-l -> -X, side-r -> +X, center -> 0).
    const groupRadial = new Map();
    for (const [key, acc] of stageSums) {
      const avgX = acc.x / Math.max(1, acc.n);
      const avgY = acc.y / Math.max(1, acc.n);
      const dist = Math.hypot(avgX, avgY);
      if (dist >= 1.5) {
        groupRadial.set(key, { ux: avgX / dist, uy: avgY / dist, isSideBooster: true });
      } else {
        groupRadial.set(key, { ux: 0, uy: 0, isSideBooster: false });
      }
    }

    // Compute symmetric outward normals for fairing halves (using quaternion-rotated local +X).
    const fairingHalves = raw.filter((item) => item.renderType === 'fairing-half' || (item.kind === 'fairing' && item.renderType !== 'nosecone'));
    const halfDirs = new Map();
    fairingHalves.forEach((item, index) => {
      const [vx, vy] = quatRotatePosX(item.baseQuat);
      const mag = Math.hypot(vx, vy);
      if (mag > 0.25) {
        halfDirs.set(item.node, { dx: vx / mag, dy: vy / mag });
      } else {
        halfDirs.set(item.node, { dx: index % 2 === 0 ? 1 : -1, dy: 0 });
      }
    });
    // Guard: if 2 fairing halves somehow ended up with the same direction vector, force opposite ±X!
    if (fairingHalves.length === 2) {
      const a = halfDirs.get(fairingHalves[0].node);
      const b = halfDirs.get(fairingHalves[1].node);
      if (a && b && (a.dx * b.dx + a.dy * b.dy) > 0.5) {
        halfDirs.set(fairingHalves[0].node, { dx: 1, dy: 0 });
        halfDirs.set(fairingHalves[1].node, { dx: -1, dy: 0 });
      }
    }

    return raw.map((item) => {
      const radial = groupRadial.get(item.groupKey) ?? { ux: 0, uy: 0, isSideBooster: false };
      const splitDir = halfDirs.get(item.node) ?? null;
      const isFairingHalf = Boolean(splitDir);
      const isSideNose = radial.isSideBooster && (item.renderType === 'nosecone' || item.kind === 'fairing' || item.kind === 'gridfin');
      let tier = 0;
      let radialGapX = 0;
      let radialGapY = 0;
      if (radial.isSideBooster) {
        radialGapX = radial.ux * HANGAR_SIDE_EXPLODE_GAP_M;
        radialGapY = radial.uy * HANGAR_SIDE_EXPLODE_GAP_M;
        tier = isSideNose ? 0.65 : 0;
      } else if (item.kind === 'payload') {
        tier = 3.0;
      } else if (isFairingHalf) {
        tier = 3.0; // flanks payload at the EXACT same height while splitting symmetrically sideways!
      } else if (item.kind === 'interstage') {
        tier = 1.0;
      } else if (item.kind === 'gridfin') {
        tier = 1.0;
        const finDist = Math.hypot(item.baseX, item.baseY);
        if (finDist > 0.2) {
          radialGapX = (item.baseX / finDist) * 0.75;
          radialGapY = (item.baseY / finDist) * 0.75;
        }
      } else if (item.stage === 's2' || item.stage.startsWith('s2')) {
        tier = 2.0;
      }
      return {
        ...item,
        isSideBooster: radial.isSideBooster,
        isFairingHalf,
        splitDir,
        tier,
        radialGapX,
        radialGapY,
      };
    });
  }

  function estimateMarkerRadius(assembly) {
    let maxRadial = 0;
    try {
      for (const part of assembly?.nodes?.values?.() ?? []) {
        const pose = assembly.transformOf?.(part.id);
        const pos = pose?.position;
        if (!pos) continue;
        const radial = Math.hypot(Number(pos[0]) || 0, Number(pos[1]) || 0);
        if (radial > maxRadial) maxRadial = radial;
      }
    } catch { /* fall back to default */ }
    return clamp(maxRadial * 1.45 + 0.8, 2.6, 9.2);
  }

  /**
   * Build and mount a real 1:1 vehicle mesh (vertically on the turntable, grounded flush).
   * @param {object} options
   * @param {object} options.assembly       built vehicle assembly
   * @param {object|null} [options.summary] evaluation summary (heightM, centerOfMass, id/name)
   * @param {number|null} [options.centerOfMassZ]
   * @param {object|null} [options.payloadSpec]
   */
  function setVehicle({ assembly, summary = null, centerOfMassZ = null, payloadSpec = null } = {}) {
    if (disposed) return getState();
    disposeRig();
    lastVehicleError = null;
    if (!assembly || typeof assembly !== 'object') {
      currentMeta = { vehicleId: null, heightM: 0, centerOfMassZ: 0, payloadName: payloadSpec?.name ?? null, meshCount: 0 };
      currentHeightM = 0;
      currentMarkerRadius = 4;
      clearComGroup();
      resetCamera();
      return getState();
    }

    let nextRig = null;
    try {
      nextRig = buildVehicleMesh(assembly, { THREE, detailLevel: 'medium' });
    } catch (error) {
      lastVehicleError = String(error?.message ?? error);
      nextRig = null;
    }
    if (!nextRig) {
      currentMeta = {
        vehicleId: summary?.id ?? null,
        heightM: isNum(summary?.heightM) ? summary.heightM : 0,
        centerOfMassZ: 0,
        payloadName: payloadSpec?.name ?? null,
        meshCount: 0,
      };
      clearComGroup();
      return getState();
    }

    // Measure local Z extent BEFORE standing the mesh upright so the lowest point rests at y = 0.
    let zMin = 0;
    if (typeof THREE.Box3 === 'function') {
      try {
        const box = new THREE.Box3().setFromObject(nextRig.group);
        if (isNum(box?.min?.z)) zMin = box.min.z;
      } catch { /* headless stub has no Box3 */ }
    }

    nextRig.group.rotation.x = -Math.PI / 2;
    nextRig.group.position.set(0, -zMin, 0);
    if (nextRig.group.name === '' || nextRig.group.name === undefined) nextRig.group.name = 'hangar-vehicle';
    for (const material of nextRig.materials ?? []) {
      if (material) material.wireframe = wireframe;
    }
    turntable.add(nextRig.group);

    rig = nextRig;
    zMinOffset = zMin;
    nodeInfo = collectRigNodes(nextRig, assembly);

    const heightM = isNum(summary?.heightM) && summary.heightM > 0
      ? summary.heightM
      : Math.max(8, ...nodeInfo.map((info) => info.baseZ + 6));
    const comSummary = Array.isArray(summary?.centerOfMass) ? summary.centerOfMass[2] : null;
    const comZ = isNum(centerOfMassZ)
      ? centerOfMassZ
      : (isNum(comSummary) ? comSummary : heightM * 0.5);
    currentHeightM = heightM;
    currentCenterOfMassZ = comZ;

    enginesY = Math.min(3.4, heightM * 0.055);
    const interstageInfo = nodeInfo.find((info) => info.kind === 'interstage');
    interstageY = interstageInfo ? (interstageInfo.baseZ - zMinOffset) + 2.8 : heightM * 0.62;
    const payloadInfo = nodeInfo.find((info) => info.kind === 'payload' || info.isFairingHalf);
    payloadY = payloadInfo ? (payloadInfo.baseZ - zMinOffset) + 4.8 : heightM * 0.87;

    const markerRadius = estimateMarkerRadius(assembly);
    currentMarkerRadius = markerRadius;
    buildComMarker(markerRadius, comZ - zMinOffset);
    currentMeta = {
      vehicleId: summary?.id ?? null,
      heightM,
      centerOfMassZ: comZ,
      payloadName: payloadSpec?.name ?? null,
      meshCount: nextRig.meshCount ?? 0,
    };

    applyArticulation();
    applyNodeTransforms();
    resetCamera();
    return getState();
  }

  /* ── interactive toggles ──────────────────────────────────────────────── */

  function setLegsDeployed(on) {
    if (!disposed) legsDeployed = Boolean(on);
    return getState();
  }

  function setFinsDeployed(on) {
    if (!disposed) finsDeployed = Boolean(on);
    return getState();
  }

  function setFairingSplit(on) {
    if (!disposed) fairingSplit = Boolean(on);
    return getState();
  }

  function setExploded(on) {
    if (!disposed) exploded = Boolean(on);
    return getState();
  }

  function setWireframe(on) {
    if (disposed) return getState();
    wireframe = Boolean(on);
    for (const material of rig?.materials ?? []) {
      if (material) material.wireframe = wireframe;
    }
    return getState();
  }

  function setShowCom(on) {
    if (disposed) return getState();
    showCom = Boolean(on);
    if (comGroup) comGroup.visible = showCom;
    return getState();
  }

  function setAutoSpin(on) {
    if (!disposed) autoSpin = Boolean(on);
    return getState();
  }

  /* ── simulation step / render ─────────────────────────────────────────── */

  function update(dt = 1 / 60) {
    if (disposed) return getState();
    const step = clamp(isNum(dt) ? dt : 0, 0, 0.25);

    legFraction = moveToward(legFraction, legsDeployed ? 1 : 0, legDeployRate() * step);
    finFraction = moveToward(finFraction, finsDeployed ? 1 : 0, gridFinDeployRate() * step);
    fairingFraction = moveToward(fairingFraction, fairingSplit ? 1 : 0, FAIRING_SPLIT_RATE_PER_S * step);
    explodeFraction = moveToward(explodeFraction, exploded ? 1 : 0, EXPLODE_RATE_PER_S * step);

    applyArticulation();
    applyNodeTransforms();

    if (autoSpin && !dragging) {
      turntable.rotation.y = (Number(turntable.rotation.y) || 0) + SPIN_RATE_RAD_S * step;
    }

    const blend = reducedMotion ? 1 : 1 - Math.exp(-CAMERA_SMOOTHING * step);
    const cur = orbit.current;
    const tgt = orbit.target;
    cur.theta += (tgt.theta - cur.theta) * blend;
    cur.phi += (tgt.phi - cur.phi) * blend;
    cur.radius += (tgt.radius - cur.radius) * blend;
    cur.targetX += (tgt.targetX - cur.targetX) * blend;
    cur.targetY += (tgt.targetY - cur.targetY) * blend;
    cur.targetZ += (tgt.targetZ - cur.targetZ) * blend;
    applyCamera();

    frameCount += 1;
    return getState();
  }

  function render() {
    if (disposed || !renderer) return false;
    try {
      renderer.render(scene, camera);
      return true;
    } catch {
      return false;
    }
  }

  function resize(newWidth, newHeight) {
    if (disposed) return { width, height };
    if (isNum(newWidth) && newWidth > 0) width = Math.floor(newWidth);
    if (isNum(newHeight) && newHeight > 0) height = Math.floor(newHeight);
    camera.aspect = width / Math.max(1, height);
    camera.updateProjectionMatrix?.();
    if (renderer) {
      const dpr = isNum(globalThis.devicePixelRatio) ? globalThis.devicePixelRatio : 1;
      renderer.setPixelRatio(Math.min(Math.max(dpr, 1), 2));
      renderer.setSize(width, height, false);
    }
    return { width, height };
  }

  /* ── pointer / wheel orbit controls ───────────────────────────────────── */

  const pointerTarget = orbitElement ?? canvas;
  const hasPointerEvents = Boolean(pointerTarget && typeof pointerTarget.addEventListener === 'function');

  if (pointerTarget?.style) {
    try { pointerTarget.style.touchAction = 'none'; } catch { /* ignore */ }
  }

  const activePointers = new Map();
  let pinchPrevDist = 0;
  let pinchPrevMidY = 0;

  function pinchMetrics() {
    if (activePointers.size < 2) return null;
    const pts = [...activePointers.values()];
    const a = pts[0];
    const b = pts[1];
    return {
      dist: Math.hypot(a.x - b.x, a.y - b.y),
      midY: (a.y + b.y) / 2,
    };
  }

  const onPointerDown = (event) => {
    if (disposed) return;
    const id = event.pointerId ?? 0;
    const x = event.clientX ?? 0;
    const y = event.clientY ?? 0;
    activePointers.set(id, { x, y });
    dragging = true;
    dragPointerId = id;
    lastPointerX = x;
    lastPointerY = y;
    if (activePointers.size === 2) {
      const m = pinchMetrics();
      if (m) {
        pinchPrevDist = m.dist;
        pinchPrevMidY = m.midY;
      }
    }
    try { pointerTarget.setPointerCapture?.(id); } catch { /* synthetic events */ }
  };

  const onPointerMove = (event) => {
    if (disposed) return;
    const id = event.pointerId ?? 0;
    const x = event.clientX ?? 0;
    const y = event.clientY ?? 0;
    if (!activePointers.has(id)) {
      if (dragging && activePointers.size === 0) {
        activePointers.set(id, { x, y });
        lastPointerX = x;
        lastPointerY = y;
      }
      return;
    }
    activePointers.set(id, { x, y });
    if (activePointers.size >= 2) {
      const m = pinchMetrics();
      if (!m) return;
      if (pinchPrevDist > 0) {
        if (pinchPrevDist > 4 && m.dist > 4) {
          zoomBy(Math.log(pinchPrevDist / m.dist));
        }
        panVertical((m.midY - pinchPrevMidY) * (orbit.target.radius * 0.0022));
      }
      pinchPrevDist = m.dist;
      pinchPrevMidY = m.midY;
      return;
    }
    const dx = x - lastPointerX;
    const dy = y - lastPointerY;
    if (event.shiftKey || event.buttons === 2) {
      panVertical(dy * (orbit.target.radius * 0.0022));
    } else {
      orbitBy(dx, dy);
    }
    lastPointerX = x;
    lastPointerY = y;
  };

  const onPointerUp = (event) => {
    const id = event?.pointerId;
    if (id !== undefined && id !== null) activePointers.delete(id);
    else activePointers.clear();
    try { pointerTarget.releasePointerCapture?.(id ?? dragPointerId); } catch { /* synthetic events */ }
    if (activePointers.size === 1) {
      const remaining = [...activePointers.values()][0];
      lastPointerX = remaining.x;
      lastPointerY = remaining.y;
      pinchPrevDist = 0;
      pinchPrevMidY = 0;
      dragging = true;
      dragPointerId = [...activePointers.keys()][0];
    } else if (activePointers.size === 0) {
      dragging = false;
      dragPointerId = null;
      pinchPrevDist = 0;
      pinchPrevMidY = 0;
    } else {
      const m = pinchMetrics();
      if (m) {
        pinchPrevDist = m.dist;
        pinchPrevMidY = m.midY;
      }
    }
  };

  const onWheel = (event) => {
    if (disposed) return;
    if (event?.cancelable) event.preventDefault?.();
    const deltaY = Number(event?.deltaY) || 0;
    if (deltaY !== 0) zoomBy(Math.sign(deltaY) * 0.085);
  };

  const onContextMenu = (event) => {
    if (disposed) return;
    event?.preventDefault?.();
  };

  if (hasPointerEvents) {
    pointerTarget.addEventListener('pointerdown', onPointerDown);
    pointerTarget.addEventListener('pointermove', onPointerMove);
    pointerTarget.addEventListener('pointerup', onPointerUp);
    pointerTarget.addEventListener('pointercancel', onPointerUp);
    pointerTarget.addEventListener('pointerleave', onPointerUp);
    pointerTarget.addEventListener('wheel', onWheel, { passive: false });
    pointerTarget.addEventListener('contextmenu', onContextMenu);
  }

  /* ── sizing: ResizeObserver + window resize ───────────────────────────── */

  const readCanvasSize = () => {
    if (disposed) return;
    const w = isNum(canvas?.clientWidth) && canvas.clientWidth > 0
      ? canvas.clientWidth
      : (isNum(orbitElement?.clientWidth) && orbitElement.clientWidth > 0 ? orbitElement.clientWidth : 0);
    const h = isNum(canvas?.clientHeight) && canvas.clientHeight > 0
      ? canvas.clientHeight
      : (isNum(orbitElement?.clientHeight) && orbitElement.clientHeight > 0 ? orbitElement.clientHeight : 0);
    if (w > 0 && h > 0) resize(w, h);
  };

  let resizeObserver = null;
  const observedElement = canvas ?? orbitElement;
  if (observedElement && typeof globalThis.ResizeObserver === 'function') {
    try {
      resizeObserver = new globalThis.ResizeObserver(() => readCanvasSize());
      resizeObserver.observe(observedElement);
    } catch {
      resizeObserver = null;
    }
  }
  if (typeof globalThis.addEventListener === 'function') {
    globalThis.addEventListener('resize', readCanvasSize);
  }
  readCanvasSize();

  /* ── animation loop ───────────────────────────────────────────────────── */

  const nowMs = () => (
    typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()
  );

  function start() {
    if (disposed || running || typeof globalThis.requestAnimationFrame !== 'function') return;
    running = true;
    let last = nowMs();
    const loop = (time) => {
      if (!running || disposed) return;
      const now = isNum(time) ? time : nowMs();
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

  /* ── introspection + idempotent disposal ──────────────────────────────── */

  function getState() {
    return {
      disposed,
      hasRenderer: Boolean(renderer),
      frameCount,
      vehicleId: currentMeta.vehicleId,
      heightM: currentMeta.heightM,
      centerOfMassZ: currentMeta.centerOfMassZ,
      payloadName: currentMeta.payloadName,
      meshCount: rig?.meshCount ?? currentMeta.meshCount ?? 0,
      nodeCount: nodeInfo.length,
      error: lastVehicleError,
      legsDeployed,
      finsDeployed,
      fairingSplit,
      exploded,
      wireframe,
      showCom,
      autoSpin,
      lightMode,
      focusZone: activeZone,
      deploy: {
        legsFraction: legFraction,
        finsFraction: finFraction,
        fairingFraction,
        explodeFraction,
      },
      orbit: {
        theta: orbit.current.theta,
        phi: orbit.current.phi,
        radius: orbit.current.radius,
        targetY: orbit.current.targetY,
      },
      turntable: {
        radiusM: HANGAR_TURNTABLE_RADIUS_M,
        spin: Number(turntable.rotation.y) || 0,
      },
      heightRuler: {
        maxM: HANGAR_RULER_MAX_M,
        tickM: HANGAR_RULER_TICK_M,
        ticks: HANGAR_RULER_TICKS,
        x: rulerX,
      },
    };
  }

  function dispose() {
    if (disposed) return false;
    disposed = true;
    stop();
    if (hasPointerEvents) {
      pointerTarget.removeEventListener?.('pointerdown', onPointerDown);
      pointerTarget.removeEventListener?.('pointermove', onPointerMove);
      pointerTarget.removeEventListener?.('pointerup', onPointerUp);
      pointerTarget.removeEventListener?.('pointercancel', onPointerUp);
      pointerTarget.removeEventListener?.('pointerleave', onPointerUp);
      pointerTarget.removeEventListener?.('wheel', onWheel);
      pointerTarget.removeEventListener?.('contextmenu', onContextMenu);
    }
    if (typeof globalThis.removeEventListener === 'function') {
      globalThis.removeEventListener('resize', readCanvasSize);
    }
    try { resizeObserver?.disconnect?.(); } catch { /* ignore */ }
    resizeObserver = null;
    disposeRig();
    clearComGroup();
    for (const geometry of ownedGeometries) geometry?.dispose?.();
    for (const material of ownedMaterials) material?.dispose?.();
    ownedGeometries.clear();
    ownedMaterials.clear();
    if (renderer && typeof renderer.dispose === 'function') {
      try { renderer.dispose(); } catch { /* ignore */ }
    }
    renderer = null;
    return true;
  }

  if (autoStart) start();

  return {
    scene,
    camera,
    renderer,
    setVehicle,
    setLegsDeployed,
    setFinsDeployed,
    setFairingSplit,
    setExploded,
    setWireframe,
    setShowCom,
    setAutoSpin,
    setLightMode,
    focusZone,
    panVertical,
    resetCamera,
    orbitBy,
    zoomBy,
    update,
    render,
    start,
    stop,
    resize,
    getState,
    dispose,
  };
}
