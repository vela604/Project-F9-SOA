/**
 * ZADS Ground Control — Interactive 3D Ground Asset Stage.
 *
 * Dependency-injected `THREE` (zero top-level `'three'` import — the render layer stays headless
 * and boundary-clean). One WebGLRenderer (DPR capped at 2) renders the selected ground asset:
 *
 *   strongback  — launchPad with concrete apron, flame trench, pedestal, 4 hold-down clamps,
 *                 open lattice Transporter-Erector strongback, 4 lightning masts and twin
 *                 LOX/RP-1 Hortonspheres.
 *   mechazilla  — launcherPad with Pad 2 concrete-arch Orbital Launch Mount, sloped blast
 *                 buttress, 16-bay lattice Mechazilla catch tower, skeletal carriage, twin tapered
 *                 box-truss chopstick arms and lower Ship QD arm.
 *   landingZone — circular concrete landing pad (r = 26 m) with painted bullseye/X, hazard ring,
 *                 perimeter floodlight pylons, concrete blast berm arc and telemetry shelter.
 *   droneship   — animated Atlantic ocean disc + floating 91 × 52 m ASDS barge hull, hazard
 *                 coaming, painted target ring/X, 4 azimuth thruster pods, Octagrabber garage,
 *                 twin generator containers, and a pulsing cyan dynamic-stationing radar ring.
 *
 * Drag-to-orbit, two-finger pinch zoom, wheel zoom, 3-mode lighting (studio/bright/dim),
 * wireframe, auto-spin, reset camera, live heading compass ring, ResizeObserver and idempotent
 * dispose().
 */

import { EARTH } from '../../config/constants.js';
import { GROUND_ASSET_BUILDERS } from '../models/ground-assets.js';

export const PAD_LIGHT_MODES = Object.freeze(['studio', 'bright', 'night', 'dim']);
export const PAD_VIEW_MODES = Object.freeze(['asset', 'earth']);
export const PAD_ASSET_TYPES = Object.freeze(['strongback', 'heavy-strongback', 'mechazilla', 'landingZone', 'droneship']);

const TWO_PI = Math.PI * 2;
const CYAN = 0x35d6ff;
const AMBER = 0xffc857;
const COOL_WHITE = 0xdff2ff;
const WARM_BOUNCE = 0xffb37a;
const GLOBE_RADIUS = 100;
const EARTH_MEAN_RADIUS_M = EARTH.meanRadius;

const LIGHT_PRESETS = Object.freeze({
  dim: Object.freeze({
    bg: 0x04070e, fogNear: 150, fogFar: 720, exposure: 1.0,
    hemi: 0.72, key: 1.95, rim: 1.7, fill: 0.4, bounce: 0.7,
    padLightScale: 0.85, bulbEmissive: 2.6,
  }),
  studio: Object.freeze({
    bg: 0x070d19, fogNear: 200, fogFar: 980, exposure: 1.26,
    hemi: 1.35, key: 2.85, rim: 1.8, fill: 1.15, bounce: 1.2,
    padLightScale: 0.25, bulbEmissive: 1.1,
  }),
  bright: Object.freeze({
    bg: 0x152236, fogNear: 240, fogFar: 1200, exposure: 1.54,
    hemi: 2.15, key: 3.8, rim: 1.6, fill: 2.2, bounce: 1.7,
    padLightScale: 0, bulbEmissive: 0.05,
  }),
  night: Object.freeze({
    bg: 0x02040a, fogNear: 180, fogFar: 820, exposure: 1.18,
    hemi: 0.16, key: 0.18, rim: 0.28, fill: 0.08, bounce: 0.10,
    padLightScale: 1.0, bulbEmissive: 3.2,
  }),
});

const DEFAULT_CONTACT_ALT_M = Object.freeze({
  strongback: 4.5,
  'heavy-strongback': 4.5,
  mechazilla: 82.0,
  landingZone: 0.5,
  droneship: 6.0,
});

const CAMERA_PRESETS = Object.freeze({
  strongback: Object.freeze({ theta: 0.68, phi: 1.16, radius: 150, targetX: 0, targetY: 22, targetZ: 0, compassRadius: 54 }),
  'heavy-strongback': Object.freeze({ theta: 0.72, phi: 1.15, radius: 205, targetX: 2, targetY: 28, targetZ: 0, compassRadius: 62 }),
  mechazilla: Object.freeze({ theta: 0.62, phi: 1.14, radius: 232, targetX: -5, targetY: 48, targetZ: 0, compassRadius: 68 }),
  landingZone: Object.freeze({ theta: 0.72, phi: 1.1, radius: 108, targetX: 0, targetY: 6, targetZ: 0, compassRadius: 38 }),
  droneship: Object.freeze({ theta: 0.74, phi: 1.12, radius: 172, targetX: 0, targetY: 5, targetZ: 0, compassRadius: 64 }),
  empty: Object.freeze({ theta: 0.72, phi: 1.2, radius: 150, targetX: 0, targetY: 18, targetZ: 0, compassRadius: 52 }),
});

const ORBIT_SENSITIVITY_X = 0.0055;
const ORBIT_SENSITIVITY_Y = 0.0036;
const PHI_MIN = 0.26;
const PHI_MAX = 1.5;
const CAMERA_SMOOTHING = 6;
const SPIN_RATE = 0.055;
const MAX_FRAME_DT = 0.05;

const isNum = (value) => typeof value === 'number' && Number.isFinite(value);
const clamp = (value, lo, hi) => (value < lo ? lo : value > hi ? hi : value);

/** Exact geodetic (latDeg, lonDeg) -> Three.js SphereGeometry surface vector. */
function latLonToGlobeVec(latDeg, lonDeg, radius = GLOBE_RADIUS) {
  const lat = (latDeg * Math.PI) / 180;
  const lon = (lonDeg * Math.PI) / 180;
  const cl = Math.cos(lat);
  return [
    radius * cl * Math.cos(lon),
    radius * Math.sin(lat),
    -radius * cl * Math.sin(lon),
  ];
}

/** Orthonormal tangent frame (U, V) at a unit globe normal N. */
function tangentFrameAt(N) {
  let ux = N[2];
  let uy = 0;
  let uz = -N[0];
  let ul = Math.hypot(ux, uy, uz);
  if (ul < 1e-6) {
    ux = 1; uy = 0; uz = 0; ul = 1;
  }
  ux /= ul; uy /= ul; uz /= ul;
  const vx = N[1] * uz - N[2] * uy;
  const vy = N[2] * ux - N[0] * uz;
  const vz = N[0] * uy - N[1] * ux;
  return { U: [ux, uy, uz], V: [vx, vy, vz] };
}

function normalizeSiteEntry(siteEntry) {
  if (!siteEntry || typeof siteEntry !== 'object') return null;
  const type = typeof siteEntry.type === 'string' ? siteEntry.type : '';
  const parts = Array.isArray(siteEntry.parts) ? siteEntry.parts : [];
  const vehicles = Array.isArray(siteEntry.compatibleVehicles) ? siteEntry.compatibleVehicles : [];
  const inferredMechazilla = parts.includes('catchArms') || parts.includes('catchTower');
  const inferredHeavy = parts.includes('fssTower') || (vehicles.includes('fh') && !parts.includes('catchTower'));
  let padStyle = siteEntry.padStyle ?? null;
  if (type === 'launchPad' && !padStyle) {
    padStyle = inferredMechazilla ? 'mechazilla' : (inferredHeavy ? 'heavy-strongback' : 'strongback');
  }
  const isBuilt = Boolean(siteEntry.frame);
  let headingRad = 0;
  if (isBuilt) {
    headingRad = isNum(siteEntry.heading) ? siteEntry.heading : 0;
  } else if (isNum(siteEntry.heading)) {
    headingRad = (siteEntry.heading * Math.PI) / 180;
  } else if (isNum(siteEntry.headingRad)) {
    headingRad = siteEntry.headingRad;
  }
  const positionMode = siteEntry.positionMode ?? (type === 'droneship' ? 'dynamic' : 'fixed');
  let assetType = 'strongback';
  if (type === 'launchPad') {
    assetType = padStyle === 'mechazilla'
      ? 'mechazilla'
      : (padStyle === 'heavy-strongback' ? 'heavy-strongback' : 'strongback');
  } else if (type === 'landingZone') assetType = 'landingZone';
  else if (type === 'droneship') assetType = 'droneship';
  else if (padStyle === 'mechazilla') assetType = 'mechazilla';
  else if (padStyle === 'heavy-strongback') assetType = 'heavy-strongback';
  const defaultContactAltM = DEFAULT_CONTACT_ALT_M[assetType] ?? 0;
  const contactAltM = isNum(siteEntry.contactAltM) && siteEntry.contactAltM >= 0
    ? siteEntry.contactAltM
    : defaultContactAltM;
  return {
    id: typeof siteEntry.id === 'string' ? siteEntry.id : null,
    name: typeof siteEntry.name === 'string' && siteEntry.name.length > 0 ? siteEntry.name : (siteEntry.id ?? 'Ground Asset'),
    type,
    padStyle,
    positionMode,
    assetType,
    headingRad,
    oceanAreaId: typeof siteEntry.oceanAreaId === 'string' ? siteEntry.oceanAreaId : null,
    contactAltM,
    parts,
  };
}

/**
 * Create the single-WebGL-context 3D ground asset stage.
 *
 * @param {object} options
 * @param {object} options.THREE                  injected Three.js namespace (required)
 * @param {HTMLCanvasElement|object|null} [options.canvas]
 * @param {Element|null} [options.orbitElement]   pointer target for drag-to-orbit (default canvas)
 * @param {boolean} [options.autoStart=true]      start the requestAnimationFrame loop when available
 * @param {boolean} [options.reducedMotion=false] disable idle drift by default
 */
export function createPadStage({
  THREE,
  canvas = null,
  orbitElement = null,
  earthTextureUrl = null,
  earthNightUrl = null,
  autoStart = true,
  reducedMotion = false,
} = {}) {
  if (!THREE) throw new TypeError('createPadStage: THREE must be injected');
  if (!THREE.Group || !THREE.Mesh || !THREE.Scene) {
    throw new TypeError('createPadStage: the injected THREE is missing Group/Mesh/Scene');
  }

  let disposed = false;
  let frameCount = 0;
  let animationTime = 0;
  let lightMode = 'studio';
  let wireframe = false;
  let autoSpin = !reducedMotion;
  let dragging = false;
  let dragPointerId = null;
  let lastPointerX = 0;
  let lastPointerY = 0;
  let rafId = null;
  let running = false;

  let activeMeta = null;
  let activeGroup = null;
  let activeAnimation = null;
  let activeSiteLights = [];
  let compassGroup = null;
  let compassRadius = CAMERA_PRESETS.empty.compassRadius;
  let viewMode = 'asset';

  /* ── viewport size + single WebGL renderer ───────────────────────────── */

  let width = isNum(canvas?.clientWidth) && canvas.clientWidth > 0
    ? canvas.clientWidth
    : (isNum(globalThis.innerWidth) ? Math.min(globalThis.innerWidth, 960) : 900);
  let height = isNum(canvas?.clientHeight) && canvas.clientHeight > 0
    ? canvas.clientHeight
    : (isNum(globalThis.innerHeight) ? Math.max(340, Math.min(globalThis.innerHeight * 0.62, 660)) : 580);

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
      if (renderer.shadowMap) {
        renderer.shadowMap.enabled = true;
        if (THREE.PCFSoftShadowMap !== undefined) renderer.shadowMap.type = THREE.PCFSoftShadowMap;
      }
      if (THREE.ACESFilmicToneMapping !== undefined) renderer.toneMapping = THREE.ACESFilmicToneMapping;
      if ('toneMappingExposure' in renderer) renderer.toneMappingExposure = 1.1;
      if (THREE.SRGBColorSpace !== undefined && 'outputColorSpace' in renderer) {
        renderer.outputColorSpace = THREE.SRGBColorSpace;
      }
    } catch {
      renderer = null;
    }
  }

  /* ── scene, camera, lights ───────────────────────────────────────────── */

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(LIGHT_PRESETS.studio.bg);
  if (typeof THREE.Fog === 'function') {
    try {
      scene.fog = new THREE.Fog(LIGHT_PRESETS.studio.bg, LIGHT_PRESETS.studio.fogNear, LIGHT_PRESETS.studio.fogFar);
    } catch { /* optional */ }
  }
  const camera = new THREE.PerspectiveCamera(40, width / Math.max(1, height), 0.1, 2200);

  const hemiLight = new THREE.HemisphereLight(0x9ed8ff, 0x070b12, LIGHT_PRESETS.studio.hemi);
  scene.add(hemiLight);
  const keyLight = new THREE.DirectionalLight(COOL_WHITE, LIGHT_PRESETS.studio.key);
  keyLight.position.set(160, 220, 140);
  keyLight.castShadow = true;
  if (keyLight.shadow) {
    if (keyLight.shadow.mapSize && typeof keyLight.shadow.mapSize.set === 'function') {
      keyLight.shadow.mapSize.set(1024, 1024);
    }
    if (keyLight.shadow.camera) {
      Object.assign(keyLight.shadow.camera, {
        left: -95, right: 95, top: 95, bottom: -95, near: 1, far: 640,
      });
      keyLight.shadow.camera.updateProjectionMatrix?.();
    }
    keyLight.shadow.bias = -0.0006;
  }
  scene.add(keyLight);
  const rimLight = new THREE.DirectionalLight(CYAN, LIGHT_PRESETS.studio.rim);
  rimLight.position.set(-180, 120, -170);
  scene.add(rimLight);
  const fillLight = new THREE.DirectionalLight(0xcfe8ff, LIGHT_PRESETS.studio.fill);
  fillLight.position.set(-120, 90, 180);
  scene.add(fillLight);
  const bounceLight = new THREE.DirectionalLight(WARM_BOUNCE, LIGHT_PRESETS.studio.bounce);
  bounceLight.position.set(60, -75, 120);
  scene.add(bounceLight);

  /* ── tracked primitives ──────────────────────────────────────────────── */

  const ownedGeometries = new Set();
  const ownedMaterials = new Set();

  const trackGeo = (geometry) => { if (geometry) ownedGeometries.add(geometry); return geometry; };
  const trackMat = (material) => { if (material) ownedMaterials.add(material); return material; };

  const stdMat = (options) => {
    const material = trackMat(new THREE.MeshStandardMaterial({ roughness: 0.78, metalness: 0.12, ...options }));
    if (wireframe) material.wireframe = true;
    return material;
  };
  const basicMat = (options) => {
    const material = trackMat(new THREE.MeshBasicMaterial(options));
    if (wireframe) material.wireframe = true;
    return material;
  };

  const addMesh = (parent, geometry, material, x = 0, y = 0, z = 0, name = '') => {
    const mesh = new THREE.Mesh(trackGeo(geometry), material);
    mesh.position.set(x, y, z);
    const transparent = Boolean(
      material && (material.transparent || material.depthWrite === false || material.blending === THREE.AdditiveBlending),
    );
    mesh.castShadow = !transparent;
    mesh.receiveShadow = !transparent;
    if (name) mesh.name = name;
    parent.add(mesh);
    return mesh;
  };
  const box = (parent, w, h, d, material, x = 0, y = 0, z = 0, name = '') => (
    addMesh(parent, new THREE.BoxGeometry(w, h, d), material, x, y, z, name)
  );
  const cyl = (parent, rt, rb, h, seg, material, x = 0, y = 0, z = 0, name = '', opts = {}) => (
    addMesh(
      parent,
      new THREE.CylinderGeometry(rt, rb, h, seg, 1, Boolean(opts.openEnded)),
      material, x, y, z, name,
    )
  );
  const sphere = (parent, radius, material, x = 0, y = 0, z = 0, name = '') => (
    addMesh(parent, new THREE.SphereGeometry(radius, 18, 12), material, x, y, z, name)
  );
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
  const latheRing = (parent, rInner, rOuter, thickness, material, x = 0, y = 0, z = 0, name = '') => {
    const points = [
      new THREE.Vector2(rInner, 0),
      new THREE.Vector2(rOuter, 0),
      new THREE.Vector2(rOuter, thickness),
      new THREE.Vector2(rInner, thickness),
      new THREE.Vector2(rInner, 0),
    ];
    return addMesh(parent, new THREE.LatheGeometry(points, 64), material, x, y, z, name);
  };

  function addSiteFloodlight(parent, {
    x = 0, y = 0, z = 0, aimX = 0, aimY = 0, aimZ = 0,
    color = 0xfff1d6, intensity = 520, distance = 150, angle = 0.78,
    castShadow = false, bulbRadius = 0.52,
  } = {}) {
    const steel = stdMat({ color: 0x4a525c, roughness: 0.55, metalness: 0.5 });
    const housing = box(
      parent, bulbRadius * 2.8, bulbRadius * 1.5, bulbRadius * 1.9, steel,
      x, y, z, 'floodlight-housing',
    );
    if (housing && isNum(aimX) && isNum(aimZ)) {
      housing.rotation.y = Math.atan2(aimX - x, aimZ - z);
    }
    const bulbMat = stdMat({
      color, emissive: color, emissiveIntensity: 1.0, roughness: 0.28, metalness: 0.05,
    });
    const bulb = sphere(parent, bulbRadius, bulbMat, x, y + 0.04, z, 'floodlight-bulb');
    const haloMat = basicMat({
      color,
      transparent: true,
      opacity: 0.2,
      blending: THREE.AdditiveBlending !== undefined ? THREE.AdditiveBlending : 1,
      depthWrite: false,
      side: THREE.DoubleSide !== undefined ? THREE.DoubleSide : undefined,
    });
    const halo = sphere(parent, bulbRadius * 1.85, haloMat, x, y + 0.04, z, 'floodlight-halo');
    if (halo && 'castShadow' in halo) {
      halo.castShadow = false;
      halo.receiveShadow = false;
    }
    if (bulb && 'castShadow' in bulb) {
      bulb.castShadow = false;
      bulb.receiveShadow = false;
    }

    let light = null;
    if (typeof THREE.SpotLight === 'function') {
      try {
        light = new THREE.SpotLight(color, 0, distance, angle, 0.55, 1.4);
        light.position.set(x, y + 0.05, z);
        if (light.target) {
          light.target.position.set(aimX, aimY, aimZ);
          parent.add(light.target);
        }
        if (light.shadow) {
          if (light.shadow.mapSize && typeof light.shadow.mapSize.set === 'function') {
            light.shadow.mapSize.set(1024, 1024);
          }
          if (light.shadow.camera) light.shadow.camera.far = Math.max(distance, 120);
          light.shadow.bias = -0.0008;
        }
        parent.add(light);
      } catch {
        light = null;
      }
    }
    if (!light && typeof THREE.PointLight === 'function') {
      try {
        light = new THREE.PointLight(color, 0, distance, 1.4);
        light.position.set(x, y + 0.05, z);
        parent.add(light);
      } catch {
        light = null;
      }
    }
    const fixture = {
      light,
      baseIntensity: intensity,
      bulbMat,
      haloMat,
      haloBaseOpacity: 0.2,
      castShadow: Boolean(castShadow),
      bulb,
      halo,
      housing,
    };
    activeSiteLights.push(fixture);
    return fixture;
  }

  function applySiteLights() {
    const preset = LIGHT_PRESETS[lightMode] ?? LIGHT_PRESETS.studio;
    const scale = isNum(preset.padLightScale) ? preset.padLightScale : 0;
    const emissive = isNum(preset.bulbEmissive) ? preset.bulbEmissive : 0.05;
    for (const fixture of activeSiteLights) {
      if (!fixture) continue;
      if (fixture.bulbMat) fixture.bulbMat.emissiveIntensity = emissive;
      if (fixture.haloMat) {
        fixture.haloMat.opacity = fixture.haloBaseOpacity * Math.min(1, 0.15 + scale);
      }
      if (fixture.light) {
        fixture.light.intensity = fixture.baseIntensity * scale;
        if ('castShadow' in fixture.light) {
          fixture.light.castShadow = Boolean(fixture.castShadow) && scale > 0.55;
        }
        if ('visible' in fixture.light) fixture.light.visible = scale > 0.02;
      }
    }
  }

  function buildCompass(radius, headingRad) {
    const group = new THREE.Group();
    group.name = 'heading-compass-ring';
    group.position.y = 0.08;
    const ringMat = basicMat({ color: CYAN, transparent: true, opacity: 0.28, side: THREE.DoubleSide });
    latheRing(group, radius - 0.4, radius + 0.4, 0.05, ringMat, 0, 0, 0, 'compass-ring-line');
    const majorMat = basicMat({ color: CYAN, transparent: true, opacity: 0.78 });
    const minorMat = basicMat({ color: 0x8fdcff, transparent: true, opacity: 0.42 });
    const cardinalMat = basicMat({ color: AMBER, transparent: true, opacity: 0.95 });
    const cardinalNames = ['N', 'E', 'S', 'W'];
    for (let i = 0; i < 36; i += 1) {
      const major = i % 3 === 0;
      const cardinal = i % 9 === 0;
      const a = (TWO_PI * i) / 36;
      const width = cardinal ? 3.4 : (major ? 2.0 : 1.1);
      const depth = cardinal ? 0.44 : (major ? 0.26 : 0.18);
      const tick = box(
        group, width, cardinal ? 0.16 : 0.09, depth,
        cardinal ? cardinalMat : (major ? majorMat : minorMat),
        Math.cos(a) * (radius - (cardinal ? 0.7 : 0.45)), 0.04, Math.sin(a) * (radius - (cardinal ? 0.7 : 0.45)),
        cardinal ? `compass-${cardinalNames[i / 9]}` : (major ? 'compass-tick-major' : 'compass-tick'),
      );
      tick.rotation.y = -a;
    }
    group.rotation.y = headingRad;
    scene.add(group);
    compassRadius = radius;
    return group;
  }

  /* ── asset lifecycle ─────────────────────────────────────────────────── */

  const assetRoot = new THREE.Group();
  assetRoot.name = 'ground-asset-root';
  scene.add(assetRoot);

  const compassAnchor = new THREE.Group();
  compassAnchor.name = 'compass-anchor';

  /* ── interactive 3D Earth globe (single-WebGL dual-mode) ─────────────── */

  const globeRoot = new THREE.Group();
  globeRoot.name = 'earth-globe-root';
  globeRoot.visible = false;
  scene.add(globeRoot);
  const globeOverlayGroup = new THREE.Group();
  globeOverlayGroup.name = 'globe-overlay';
  globeRoot.add(globeOverlayGroup);

  let earthMat = null;
  let globePulse = null;
  let globeMarkers = 0;
  let globePins = 0;
  let globeOceanCaps = 0;
  const ownedTextures = new Set();

  function loadGlobeTexture(url, onLoad = null) {
    if (!url || typeof THREE.TextureLoader !== 'function') return null;
    try {
      const loader = new THREE.TextureLoader();
      const texture = loader.load(url, (loaded) => {
        if (!loaded) return;
        if (THREE.SRGBColorSpace !== undefined) loaded.colorSpace = THREE.SRGBColorSpace;
        if ('needsUpdate' in loaded) loaded.needsUpdate = true;
        onLoad?.(loaded);
      });
      if (texture) {
        ownedTextures.add(texture);
        if (THREE.SRGBColorSpace !== undefined) texture.colorSpace = THREE.SRGBColorSpace;
      }
      return texture ?? null;
    } catch {
      return null;
    }
  }

  const applyEarthDayMap = (texture) => {
    if (!earthMat || !texture) return;
    earthMat.map = texture;
    if (earthMat.color && typeof earthMat.color.setHex === 'function') earthMat.color.setHex(0xffffff);
    else earthMat.color = 0xffffff;
    earthMat.needsUpdate = true;
  };
  const earthDayTexture = loadGlobeTexture(earthTextureUrl, applyEarthDayMap);
  const earthNightTexture = loadGlobeTexture(earthNightUrl, null);
  const earthMaterialOptions = {
    color: earthDayTexture ? 0xffffff : 0x0d2847,
    roughness: 0.84,
    metalness: 0.05,
    emissive: 0xffc878,
    emissiveIntensity: 0.08,
  };
  if (earthDayTexture) earthMaterialOptions.map = earthDayTexture;
  if (earthNightTexture) earthMaterialOptions.emissiveMap = earthNightTexture;
  earthMat = trackMat(new THREE.MeshStandardMaterial(earthMaterialOptions));
  if (earthDayTexture) applyEarthDayMap(earthDayTexture);
  const earthGlobe = addMesh(
    globeRoot, new THREE.SphereGeometry(GLOBE_RADIUS, 64, 32), earthMat,
    0, 0, 0, 'earth-globe',
  );
  if (earthGlobe) {
    earthGlobe.castShadow = false;
    earthGlobe.receiveShadow = false;
  }

  const globeDoubleSide = THREE.DoubleSide !== undefined ? THREE.DoubleSide : undefined;
  const atmoMat = basicMat({
    color: 0x46b8ff,
    transparent: true,
    opacity: 0.14,
    depthWrite: false,
    side: THREE.BackSide !== undefined ? THREE.BackSide : globeDoubleSide,
  });
  const atmosphereMesh = addMesh(
    globeRoot, new THREE.SphereGeometry(102.2, 48, 24), atmoMat,
    0, 0, 0, 'earth-atmosphere-rim',
  );
  if (atmosphereMesh) {
    atmosphereMesh.castShadow = false;
    atmosphereMesh.receiveShadow = false;
  }

  // Subtle latitude graticule rings (equator + ±30° + ±60° at r = 100.18).
  const graticuleMat = basicMat({
    color: 0x7ad8ff, transparent: true, opacity: 0.13, depthWrite: false, side: globeDoubleSide,
  });
  for (const latDeg of [-60, -30, 0, 30, 60]) {
    const latRad = (latDeg * Math.PI) / 180;
    const ringR = 100.18 * Math.cos(latRad);
    const ringY = 100.18 * Math.sin(latRad);
    latheRing(globeRoot, Math.max(0.2, ringR - 0.15), ringR + 0.15, 0.02, graticuleMat, 0, ringY, 0, 'globe-graticule-lat');
  }

  function clearGlobeOverlay() {
    for (const child of [...(globeOverlayGroup.children ?? [])]) {
      globeOverlayGroup.remove(child);
      disposeObject(child);
    }
  }

  function globeLatLon(item) {
    let lat = isNum(item?.lat) ? item.lat : null;
    let lon = isNum(item?.lon) ? item.lon : null;
    if ((lat === null || lon === null) && item?.frame) {
      if (lat === null && isNum(item.frame.lat)) lat = (item.frame.lat * 180) / Math.PI;
      if (lon === null && isNum(item.frame.lon)) lon = (item.frame.lon * 180) / Math.PI;
    }
    return lat !== null && lon !== null ? [lat, lon] : null;
  }

  function setGlobeData({ sites = [], oceanAreas = [], selectedId = null, selectedKind = null } = {}) {
    if (disposed) return getState();
    clearGlobeOverlay();
    globePulse = null;
    globeMarkers = 0;
    globePins = 0;
    globeOceanCaps = 0;

    // Every Ocean Recovery Zone: curved translucent spherical-cap disc + crisp
    // perimeter ring + center beacon.
    for (const area of Array.isArray(oceanAreas) ? oceanAreas : []) {
      if (!area) continue;
      const coord = globeLatLon(area);
      if (!coord) continue;
      const [latDeg, lonDeg] = coord;
      const radiusM = isNum(area.radius) ? area.radius : 500000;
      const angR = clamp(radiusM / EARTH_MEAN_RADIUS_M, 0.008, 0.45);
      const selected = area.id === selectedId;
      const N = latLonToGlobeVec(latDeg, lonDeg, 1);
      const { U, V } = tangentFrameAt(N);
      const capRad = GLOBE_RADIUS + 0.42;
      const pointOnCap = (angularRadius, azimuth, radiusScale) => {
        const c = Math.cos(angularRadius);
        const s = Math.sin(angularRadius);
        const ca = Math.cos(azimuth);
        const sa = Math.sin(azimuth);
        const vx = N[0] * c + (U[0] * ca + V[0] * sa) * s;
        const vy = N[1] * c + (U[1] * ca + V[1] * sa) * s;
        const vz = N[2] * c + (U[2] * ca + V[2] * sa) * s;
        const len = Math.hypot(vx, vy, vz) || 1;
        const r = radiusScale;
        return [(vx / len) * r, (vy / len) * r, (vz / len) * r];
      };

      const rings = 4;
      const segs = 40;
      const grid = [];
      for (let ri = 0; ri <= rings; ri += 1) {
        const r = (angR * ri) / rings;
        grid[ri] = [];
        for (let ai = 0; ai <= segs; ai += 1) {
          grid[ri][ai] = pointOnCap(r, (TWO_PI * ai) / segs, capRad);
        }
      }
      const capPositions = [];
      for (let ri = 0; ri < rings; ri += 1) {
        for (let ai = 0; ai < segs; ai += 1) {
          const a = grid[ri][ai];
          const b = grid[ri + 1][ai];
          const c = grid[ri + 1][ai + 1];
          const d = grid[ri][ai + 1];
          capPositions.push(...a, ...b, ...c, ...a, ...c, ...d);
        }
      }
      const capGeo = trackGeo(new THREE.BufferGeometry());
      capGeo.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(capPositions), 3));
      if (typeof capGeo.computeVertexNormals === 'function') capGeo.computeVertexNormals();
      const capMat = trackMat(new THREE.MeshBasicMaterial({
        color: 0x35d6ff,
        transparent: true,
        opacity: selected ? 0.36 : 0.20,
        side: globeDoubleSide,
        depthWrite: false,
      }));
      const capMesh = new THREE.Mesh(capGeo, capMat);
      capMesh.name = 'ocean-zone-cap';
      capMesh.castShadow = false;
      capMesh.receiveShadow = false;
      globeOverlayGroup.add(capMesh);

      // Crisp bright perimeter ring ribbon.
      const ringPositions = [];
      const rIn = Math.max(0.002, angR - 0.0065);
      const rOut = angR + 0.0065;
      const ringRad = GLOBE_RADIUS + 0.58;
      for (let ai = 0; ai < segs; ai += 1) {
        const a0 = (TWO_PI * ai) / segs;
        const a1 = (TWO_PI * (ai + 1)) / segs;
        const p0 = pointOnCap(rIn, a0, ringRad);
        const p1 = pointOnCap(rOut, a0, ringRad);
        const p2 = pointOnCap(rOut, a1, ringRad);
        const p3 = pointOnCap(rIn, a1, ringRad);
        ringPositions.push(...p0, ...p1, ...p2, ...p0, ...p2, ...p3);
      }
      const ringGeo = trackGeo(new THREE.BufferGeometry());
      ringGeo.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(ringPositions), 3));
      if (typeof ringGeo.computeVertexNormals === 'function') ringGeo.computeVertexNormals();
      const ringMat = trackMat(new THREE.MeshBasicMaterial({
        color: 0x7ee9ff,
        transparent: true,
        opacity: selected ? 0.95 : 0.58,
        side: globeDoubleSide,
        depthWrite: false,
      }));
      const perimeter = new THREE.Mesh(ringGeo, ringMat);
      perimeter.name = 'ocean-zone-perimeter-ring';
      perimeter.castShadow = false;
      perimeter.receiveShadow = false;
      globeOverlayGroup.add(perimeter);

      // Center beacon dot.
      const beaconMat = basicMat({ color: 0x9feeff, transparent: true, opacity: 0.92 });
      const beaconR = selected ? 0.95 : 0.72;
      const beacon = sphere(
        globeOverlayGroup, beaconR, beaconMat,
        N[0] * (GLOBE_RADIUS + 0.95), N[1] * (GLOBE_RADIUS + 0.95), N[2] * (GLOBE_RADIUS + 0.95),
        'ocean-zone-beacon',
      );
      if (beacon) { beacon.castShadow = false; beacon.receiveShadow = false; }
      globeOceanCaps += 1;
      globeMarkers += 1;
    }

    // Every Launch Pad / Landing Zone / ASDS Droneship: color-coded 3D surface pin.
    for (const site of Array.isArray(sites) ? sites : []) {
      if (!site) continue;
      const coord = globeLatLon(site);
      if (!coord) continue;
      const [latDeg, lonDeg] = coord;
      const isMech = site.padStyle === 'mechazilla'
        || (Array.isArray(site.parts) && (site.parts.includes('catchArms') || site.parts.includes('catchTower')));
      let pinColor = 0x35d6ff;
      if (site.type === 'landingZone') pinColor = 0x34d399;
      else if (site.type === 'droneship') pinColor = 0xffc857;
      else if (site.type === 'launchPad' && isMech) pinColor = 0xff9248;
      const selected = site.id === selectedId;
      const P = latLonToGlobeVec(latDeg, lonDeg, 1);
      const pin = new THREE.Group();
      pin.name = 'globe-site-pin';
      const surfR = GLOBE_RADIUS + 0.35;
      pin.position.set(P[0] * surfR, P[1] * surfR, P[2] * surfR);
      if (pin.quaternion?.setFromUnitVectors && THREE.Vector3) {
        pin.quaternion.setFromUnitVectors(
          new THREE.Vector3(0, 1, 0),
          new THREE.Vector3(P[0], P[1], P[2]),
        );
      }
      const stemH = selected ? 5.2 : 3.2;
      const pinMat = basicMat({ color: pinColor });
      cyl(pin, 0.26, 0.32, stemH, 8, pinMat, 0, stemH / 2, 0, 'globe-pin-stem');
      cyl(pin, 1.55, 1.7, 0.24, 18, pinMat, 0, 0.12, 0, 'globe-pin-collar');
      const headMat = stdMat({
        color: pinColor, emissive: pinColor, emissiveIntensity: 0.9, roughness: 0.35, metalness: 0.1,
      });
      sphere(pin, selected ? 1.55 : 0.95, headMat, 0, stemH + 0.7, 0, 'globe-pin-head');
      if (selected) {
        const pulseMat = basicMat({
          color: pinColor,
          transparent: true,
          opacity: 0.6,
          side: globeDoubleSide,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        });
        const pulseMesh = latheRing(pin, 2.3, 3.0, 0.16, pulseMat, 0, stemH + 0.45, 0, 'globe-pin-pulse-halo');
        globePulse = { mesh: pulseMesh, mat: pulseMat };
      }
      globeOverlayGroup.add(pin);
      globePins += 1;
      globeMarkers += 1;
    }
    void selectedKind;
    return getState();
  }

  function disposeObject(object) {
    if (!object) return;
    const geometries = new Set();
    const materials = new Set();
    object.traverse?.((node) => {
      if (!node) return;
      if (node.geometry) geometries.add(node.geometry);
      const material = node.material;
      if (Array.isArray(material)) {
        for (const item of material) if (item) materials.add(item);
      } else if (material) {
        materials.add(material);
      }
    });
    for (const geometry of geometries) {
      try { geometry.dispose?.(); } catch { /* ignore */ }
      ownedGeometries.delete(geometry);
    }
    for (const material of materials) {
      try { material.dispose?.(); } catch { /* ignore */ }
      ownedMaterials.delete(material);
    }
  }

  function clearAsset() {
    if (activeGroup) {
      assetRoot.remove(activeGroup);
      disposeObject(activeGroup);
    }
    activeGroup = null;
    activeAnimation = null;
    activeMeta = null;
    activeSiteLights = [];
  }

  function addContactPlane(group, assetType, contactAltM) {
    const radiusByType = {
      strongback: 10.5,
      'heavy-strongback': 12.5,
      mechazilla: 8.6,
      landingZone: 13.0,
      droneship: 14.6,
    };
    const r = radiusByType[assetType] ?? 10;
    const contactGroup = new THREE.Group();
    contactGroup.name = 'contact-plane-group';
    contactGroup.position.y = contactAltM;
    const ringMat = basicMat({
      color: contactAltM > 0 ? CYAN : AMBER,
      transparent: true,
      opacity: 0.55,
      side: THREE.DoubleSide !== undefined ? THREE.DoubleSide : undefined,
      depthWrite: false,
    });
    latheRing(contactGroup, Math.max(0.5, r - 0.35), r + 0.35, 0.1, ringMat, 0, 0, 0, 'contact-plane-ring');
    latheRing(contactGroup, r + 0.85, r + 1.05, 0.08, ringMat, 0, 0.02, 0, 'contact-plane-ring-outer');
    group.add(contactGroup);
    return contactGroup;
  }

  function clearCompass() {
    if (compassGroup) {
      scene.remove(compassGroup);
      disposeObject(compassGroup);
      compassGroup = null;
    }
  }

  function rebuildCompass(radius, headingRad) {
    clearCompass();
    compassGroup = buildCompass(radius, headingRad);
  }

  /* ── camera orbit ────────────────────────────────────────────────────── */

  const orbit = {
    current: { theta: CAMERA_PRESETS.empty.theta, phi: CAMERA_PRESETS.empty.phi, radius: CAMERA_PRESETS.empty.radius, targetX: 0, targetY: CAMERA_PRESETS.empty.targetY, targetZ: 0 },
    target: { theta: CAMERA_PRESETS.empty.theta, phi: CAMERA_PRESETS.empty.phi, radius: CAMERA_PRESETS.empty.radius, targetX: 0, targetY: CAMERA_PRESETS.empty.targetY, targetZ: 0 },
  };
  let homePreset = { ...CAMERA_PRESETS.empty };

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

  let savedAssetFog = scene.fog ?? null;

  function resetCamera() {
    if (disposed) return getState();
    const preset = viewMode === 'earth'
      ? { theta: 0.68, phi: 1.15, radius: 255, targetX: 0, targetY: 0, targetZ: 0 }
      : homePreset;
    const next = {
      theta: preset.theta,
      phi: preset.phi,
      radius: preset.radius,
      targetX: preset.targetX,
      targetY: preset.targetY,
      targetZ: preset.targetZ,
    };
    Object.assign(orbit.target, next);
    Object.assign(orbit.current, next);
    applyCamera();
    return getState();
  }

  function orbitBy(dx = 0, dy = 0) {
    if (disposed) return getState();
    if (isNum(dx)) orbit.target.theta -= dx * ORBIT_SENSITIVITY_X;
    if (isNum(dy)) orbit.target.phi = clamp(orbit.target.phi - dy * ORBIT_SENSITIVITY_Y, PHI_MIN, PHI_MAX);
    return getState();
  }

  function zoomBy(delta) {
    if (disposed || !isNum(delta)) return getState();
    if (viewMode === 'earth') {
      orbit.target.radius = clamp(orbit.target.radius * Math.exp(delta), 128, 460);
      return getState();
    }
    const base = homePreset.radius;
    orbit.target.radius = clamp(orbit.target.radius * Math.exp(delta), base * 0.34, base * 2.1);
    return getState();
  }

  function focusLatLon(latDeg, lonDeg) {
    if (disposed || !isNum(latDeg) || !isNum(lonDeg)) return getState();
    const [nx, ny, nz] = latLonToGlobeVec(latDeg, lonDeg, 1);
    orbit.target.theta = Math.atan2(nx, nz);
    orbit.target.phi = clamp(Math.acos(clamp(ny, -1, 1)), PHI_MIN, PHI_MAX);
    orbit.target.radius = clamp(orbit.target.radius || 255, 128, 460);
    orbit.target.targetX = 0;
    orbit.target.targetY = 0;
    orbit.target.targetZ = 0;
    return getState();
  }

  function setViewMode(mode) {
    if (disposed) return getState();
    const next = typeof mode === 'string' ? mode.toLowerCase() : '';
    if (!PAD_VIEW_MODES.includes(next) || next === viewMode) return getState();
    viewMode = next;
    if (next === 'earth') {
      assetRoot.visible = false;
      if (compassGroup) compassGroup.visible = false;
      globeRoot.visible = true;
      if (scene.fog) savedAssetFog = scene.fog;
      scene.fog = null;
      orbit.target.targetX = 0;
      orbit.target.targetY = 0;
      orbit.target.targetZ = 0;
      orbit.target.radius = 255;
      orbit.target.phi = clamp(orbit.target.phi, PHI_MIN, PHI_MAX);
      return getState();
    }
    globeRoot.visible = false;
    assetRoot.visible = true;
    if (compassGroup) compassGroup.visible = true;
    if (!scene.fog && typeof THREE.Fog === 'function') {
      const preset = LIGHT_PRESETS[lightMode] ?? LIGHT_PRESETS.studio;
      try {
        scene.fog = new THREE.Fog(preset.bg, preset.fogNear, preset.fogFar);
      } catch {
        scene.fog = savedAssetFog;
      }
    } else if (!scene.fog) {
      scene.fog = savedAssetFog;
    }
    return resetCamera();
  }

  /* ── lighting / wireframe / site selection ───────────────────────────── */

  function paintTargetColor(target, hex) {
    if (!target) return;
    if (typeof target.setHex === 'function') { target.setHex(hex); return; }
    if (typeof target.copy === 'function' && typeof THREE.Color === 'function') {
      target.copy(new THREE.Color(hex));
      return;
    }
    if (typeof target === 'object' && typeof THREE.Color === 'function') target.value = hex;
  }

  function setLightMode(mode) {
    if (disposed) return getState();
    const next = typeof mode === 'string' ? mode.toLowerCase() : '';
    if (!PAD_LIGHT_MODES.includes(next)) return getState();
    lightMode = next;
    const preset = LIGHT_PRESETS[next];
    if (scene.background) paintTargetColor(scene.background, preset.bg);
    else scene.background = typeof THREE.Color === 'function' ? new THREE.Color(preset.bg) : preset.bg;
    if (scene.fog) {
      paintTargetColor(scene.fog.color, preset.bg);
      scene.fog.near = preset.fogNear;
      scene.fog.far = preset.fogFar;
    }
    if (renderer) renderer.toneMappingExposure = preset.exposure;
    hemiLight.intensity = preset.hemi;
    keyLight.intensity = preset.key;
    rimLight.intensity = preset.rim;
    fillLight.intensity = preset.fill;
    bounceLight.intensity = preset.bounce;
    if (earthMat) {
      earthMat.emissiveIntensity = next === 'night' ? 0.45 : next === 'studio' ? 0.08 : next === 'dim' ? 0.32 : 0;
    }
    applySiteLights();
    return getState();
  }

  function setWireframe(on) {
    if (disposed) return getState();
    wireframe = Boolean(on);
    for (const material of ownedMaterials) {
      if (material) material.wireframe = wireframe;
    }
    return getState();
  }

  function setAutoSpin(on) {
    if (!disposed) autoSpin = Boolean(on);
    return getState();
  }

  function setSite(siteEntry) {
    if (disposed) return getState();
    clearAsset();
    const meta = normalizeSiteEntry(siteEntry);
    if (!meta) {
      clearCompass();
      homePreset = { ...CAMERA_PRESETS.empty };
      rebuildCompass(homePreset.compassRadius, 0);
      if (viewMode === 'earth') {
        assetRoot.visible = false;
        if (compassGroup) compassGroup.visible = false;
        applySiteLights();
        return getState();
      }
      applySiteLights();
      return resetCamera();
    }
    activeSiteLights = [];
    const ctx = {
      THREE,
      material: (color, extra = {}) => stdMat({ color, ...extra }),
      trackGeo,
      addFloodlight: (parent, options) => addSiteFloodlight(parent, options),
      mountTopY: 4.5,
      includeStudioOcean: true,
      includeRadarRing: meta.assetType === 'droneship' && meta.positionMode === 'dynamic',
    };
    let built;
    if (meta.assetType === 'mechazilla') built = GROUND_ASSET_BUILDERS.mechazilla(meta, ctx);
    else if (meta.assetType === 'heavy-strongback') built = GROUND_ASSET_BUILDERS['heavy-strongback'](meta, ctx);
    else if (meta.assetType === 'landingZone') built = GROUND_ASSET_BUILDERS.landingZone(meta, ctx);
    else if (meta.assetType === 'droneship') built = GROUND_ASSET_BUILDERS.droneship(meta, ctx);
    else built = GROUND_ASSET_BUILDERS.strongback(meta, ctx);

    const group = built.group;
    const parts = group.userData?.parts ?? {};
    parts.contactPlane = addContactPlane(group, meta.assetType, meta.contactAltM);
    group.userData = {
      ...group.userData,
      siteId: meta.id,
      siteType: meta.type,
      assetType: meta.assetType,
      padStyle: meta.padStyle,
      positionMode: meta.positionMode,
      headingRad: meta.headingRad,
      contactAltM: meta.contactAltM,
      dynamicStationing: meta.assetType === 'droneship' && meta.positionMode === 'dynamic',
      parts,
      siteLights: activeSiteLights,
    };
    assetRoot.rotation.y = meta.headingRad;
    assetRoot.add(group);
    activeGroup = group;
    activeAnimation = built.animation ?? null;
    activeMeta = meta;

    homePreset = { ...CAMERA_PRESETS[meta.assetType] ?? CAMERA_PRESETS.empty };
    rebuildCompass(homePreset.compassRadius, meta.headingRad);
    applySiteLights();
    if (viewMode === 'earth') {
      assetRoot.visible = false;
      if (compassGroup) compassGroup.visible = false;
      return getState();
    }
    return resetCamera();
  }

  /* ── pointer / touch orbit + pinch zoom ──────────────────────────────── */

  const pointerTarget = orbitElement ?? canvas;
  const hasPointerEvents = Boolean(pointerTarget && typeof pointerTarget.addEventListener === 'function');
  if (pointerTarget?.style) {
    try { pointerTarget.style.touchAction = 'none'; } catch { /* ignore */ }
  }

  const activePointers = new Map();
  let pinchPrevDist = 0;

  function pinchMetrics() {
    if (activePointers.size < 2) return null;
    const pts = [...activePointers.values()];
    return { dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) };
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
      if (m) pinchPrevDist = m.dist;
    }
    try { pointerTarget.setPointerCapture?.(id); } catch { /* synthetic events */ }
  };

  const onPointerMove = (event) => {
    if (disposed) return;
    const id = event.pointerId ?? 0;
    const x = event.clientX ?? 0;
    const y = event.clientY ?? 0;
    if (!activePointers.has(id)) return;
    activePointers.set(id, { x, y });
    if (activePointers.size >= 2) {
      const m = pinchMetrics();
      if (!m) return;
      if (pinchPrevDist > 0 && pinchPrevDist > 4 && m.dist > 4) {
        zoomBy(Math.log(pinchPrevDist / m.dist));
      }
      pinchPrevDist = m.dist;
      return;
    }
    orbitBy(x - lastPointerX, y - lastPointerY);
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
      dragging = true;
      dragPointerId = [...activePointers.keys()][0];
      pinchPrevDist = 0;
    } else if (activePointers.size === 0) {
      dragging = false;
      dragPointerId = null;
      pinchPrevDist = 0;
    } else {
      const m = pinchMetrics();
      if (m) pinchPrevDist = m.dist;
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

  /* ── sizing: ResizeObserver + window resize ──────────────────────────── */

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

  /* ── animation loop ──────────────────────────────────────────────────── */

  const nowMs = () => (
    typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()
  );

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

  function update(dt = 1 / 60) {
    if (disposed) return getState();
    const step = clamp(isNum(dt) ? dt : 0, 0, MAX_FRAME_DT);
    animationTime += step;
    if (autoSpin && !dragging) {
      orbit.target.theta += SPIN_RATE * step;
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

    const animation = activeAnimation;
    if (animation) {
      if (animation.ocean) animation.ocean.rotation.y += step * 0.025;
      if (animation.barge) {
        animation.barge.position.y = animation.bargeBaseY + Math.sin(animationTime * 0.9) * 0.16;
        animation.barge.rotation.z = Math.sin(animationTime * 0.62) * 0.012;
      }
      if (animation.radarGroup) {
        const pulse = 0.5 + 0.5 * Math.sin(animationTime * 2.4);
        const scale = 0.97 + pulse * 0.055;
        animation.radarGroup.scale.set(scale, 1, scale);
        if (animation.radarMats?.[0]) animation.radarMats[0].opacity = 0.34 + pulse * 0.32;
        if (animation.radarMats?.[1]) animation.radarMats[1].opacity = 0.15 + (1 - pulse) * 0.2;
      }
    }
    if (globePulse && globeRoot.visible) {
      const pulse = 0.5 + 0.5 * Math.sin(animationTime * 3.0);
      const s = 1 + pulse * 0.4;
      if (globePulse.mesh?.scale?.set) globePulse.mesh.scale.set(s, 1, s);
      if (globePulse.mat) globePulse.mat.opacity = 0.3 + pulse * 0.55;
    }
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

  /* ── introspection + idempotent disposal ─────────────────────────────── */

  function getState() {
    const preset = LIGHT_PRESETS[lightMode] ?? LIGHT_PRESETS.studio;
    let maxBulbEmissive = 0;
    let maxLightIntensity = 0;
    let castShadowLights = 0;
    for (const fixture of activeSiteLights) {
      if (!fixture) continue;
      if (fixture.bulbMat && isNum(fixture.bulbMat.emissiveIntensity)) {
        maxBulbEmissive = Math.max(maxBulbEmissive, fixture.bulbMat.emissiveIntensity);
      }
      if (fixture.light) {
        if (isNum(fixture.light.intensity)) {
          maxLightIntensity = Math.max(maxLightIntensity, fixture.light.intensity);
        }
        if (fixture.light.castShadow) castShadowLights += 1;
      }
    }
    return {
      disposed,
      hasRenderer: Boolean(renderer),
      frameCount,
      siteId: activeMeta?.id ?? null,
      siteType: activeMeta?.type ?? null,
      assetType: activeMeta?.assetType ?? null,
      padStyle: activeMeta?.padStyle ?? null,
      positionMode: activeMeta?.positionMode ?? null,
      headingRad: activeMeta?.headingRad ?? 0,
      dynamicStationing: Boolean(activeMeta?.assetType === 'droneship' && activeMeta?.positionMode === 'dynamic'),
      contactAltM: activeMeta?.contactAltM ?? null,
      contactPlaneY: activeGroup?.userData?.parts?.contactPlane?.position?.y ?? null,
      carriageY: activeGroup?.userData?.parts?.carriage?.position?.y ?? null,
      lightMode,
      padLightScale: preset.padLightScale,
      bulbEmissive: preset.bulbEmissive,
      siteLights: activeSiteLights.length,
      maxBulbEmissive,
      maxLightIntensity,
      castShadowLights,
      viewMode,
      globeMarkers,
      globePins,
      globeOceanCaps,
      wireframe,
      autoSpin,
      orbit: {
        theta: orbit.current.theta,
        phi: orbit.current.phi,
        radius: orbit.current.radius,
        targetY: orbit.current.targetY,
      },
      compass: {
        radius: compassRadius,
        headingRad: activeMeta?.headingRad ?? 0,
        ticks: compassGroup ? 36 : 0,
      },
      hasRadarRing: Boolean(activeAnimation?.radarGroup),
      meshCount: activeGroup ? (activeGroup.children?.length ?? 0) : 0,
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
    clearAsset();
    clearCompass();
    clearGlobeOverlay();
    globeRoot.visible = false;
    for (const geometry of ownedGeometries) geometry?.dispose?.();
    for (const material of ownedMaterials) material?.dispose?.();
    for (const texture of ownedTextures) texture?.dispose?.();
    ownedTextures.clear();
    ownedGeometries.clear();
    ownedMaterials.clear();
    if (renderer && typeof renderer.dispose === 'function') {
      try { renderer.dispose(); } catch { /* ignore */ }
    }
    renderer = null;
    return true;
  }

  // Boot with an empty studio stage + heading compass.
  rebuildCompass(CAMERA_PRESETS.empty.compassRadius, 0);
  resize(width, height);
  setLightMode('studio');
  resetCamera();
  if (autoStart) start();

  return {
    scene,
    camera,
    renderer,
    setSite,
    setLightMode,
    setViewMode,
    setGlobeData,
    focusLatLon,
    setWireframe,
    setAutoSpin,
    zoomBy,
    orbitBy,
    resetCamera,
    update,
    render,
    start,
    stop,
    resize,
    getState,
    dispose,
  };
}
