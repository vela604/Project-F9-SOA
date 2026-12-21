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

import { EARTH } from '../config/constants.js';

export const PAD_LIGHT_MODES = Object.freeze(['studio', 'bright', 'night', 'dim']);
export const PAD_VIEW_MODES = Object.freeze(['asset', 'earth']);
export const PAD_ASSET_TYPES = Object.freeze(['strongback', 'mechazilla', 'landingZone', 'droneship']);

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
  mechazilla: 82.0,
  landingZone: 0.5,
  droneship: 6.0,
});

const CAMERA_PRESETS = Object.freeze({
  strongback: Object.freeze({ theta: 0.68, phi: 1.16, radius: 150, targetX: 0, targetY: 22, targetZ: 0, compassRadius: 54 }),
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
  const inferredMechazilla = parts.includes('catchArms') || parts.includes('catchTower');
  let padStyle = siteEntry.padStyle ?? null;
  if (type === 'launchPad' && !padStyle) padStyle = inferredMechazilla ? 'mechazilla' : 'strongback';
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
  if (type === 'launchPad') assetType = padStyle === 'mechazilla' ? 'mechazilla' : 'strongback';
  else if (type === 'landingZone') assetType = 'landingZone';
  else if (type === 'droneship') assetType = 'droneship';
  else if (padStyle === 'mechazilla') assetType = 'mechazilla';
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

  function createPalette() {
    const s = (color, roughness = 0.78, metalness = 0.12, extra = {}) => stdMat({ color, roughness, metalness, ...extra });
    const b = (color, extra = {}) => basicMat({ color, ...extra });
    const doubleSide = THREE.DoubleSide !== undefined ? THREE.DoubleSide : undefined;
    return {
      apron: s(0x6e737a, 0.9, 0.08),
      apronRim: s(0x4e545c, 0.92, 0.08),
      concrete: s(0x7d8288, 0.92, 0.04),
      concreteDark: s(0x4c5056, 0.94, 0.05),
      concreteWedge: s(0x747980, 0.93, 0.04, doubleSide !== undefined ? { side: doubleSide } : {}),
      trench: s(0x191d22, 0.95, 0.05),
      steel: s(0xc9d2dc, 0.44, 0.62),
      steelRaw: s(0x8d99a6, 0.5, 0.58),
      steelWarm: s(0xbfc9d4, 0.48, 0.55),
      steelDark: s(0x4a525c, 0.55, 0.5),
      white: s(0xeef3f7, 0.5, 0.15),
      whitePaint: s(0xe9eef3, 0.82, 0.05),
      darkPaint: s(0x222830, 0.9, 0.05),
      hazard: s(0xf5a623, 0.62, 0.15),
      hazardDark: s(0x14171c, 0.68, 0.15),
      deck: s(0x2a3037, 0.72, 0.35),
      hull: s(0x1b232c, 0.62, 0.42),
      hullDeep: s(0x10161c, 0.7, 0.35),
      antifouling: s(0x6b2622, 0.82, 0.2),
      wingWhite: s(0xd9dfe4, 0.6, 0.22),
      container: s(0xd7dde2, 0.68, 0.22),
      containerDark: s(0x3b4652, 0.7, 0.25),
      ocean: s(0x0a2a46, 0.28, 0.22, { transparent: true, opacity: 0.95 }),
      oceanDeep: s(0x06182b, 0.36, 0.16),
      light: b(0xdff4ff),
      beacon: b(0xff4a3d),
      amberLight: b(0xffc857),
      cyan: b(CYAN, { transparent: true, opacity: 0.75, side: doubleSide }),
      cyanSoft: b(CYAN, { transparent: true, opacity: 0.4, side: doubleSide }),
      ripple: b(CYAN, { transparent: true, opacity: 0.16, side: doubleSide }),
      radar: b(CYAN, { transparent: true, opacity: 0.5, side: doubleSide }),
      radarOuter: b(CYAN, { transparent: true, opacity: 0.24, side: doubleSide }),
      radarTick: b(0xa9ecff, { transparent: true, opacity: 0.72, side: doubleSide }),
    };
  }

  let buildPalette = null;

  function addSiteFloodlight(parent, {
    x = 0, y = 0, z = 0, aimX = 0, aimY = 0, aimZ = 0,
    color = 0xfff1d6, intensity = 520, distance = 150, angle = 0.78,
    castShadow = false, bulbRadius = 0.52,
  } = {}) {
    const palette = buildPalette;
    const steel = palette?.steelDark ?? stdMat({ color: 0x4a525c, roughness: 0.55, metalness: 0.5 });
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

  /* ── ground asset builders ───────────────────────────────────────────── */

  function wedgeGeometry(width, height, depth) {
    const geometry = new THREE.BufferGeometry();
    const positions = new Float32Array([
      // front triangle (z = -depth/2)
      0, 0, -depth / 2, width, 0, -depth / 2, 0, height, -depth / 2,
      // back triangle (z = +depth/2) reversed winding
      0, 0, depth / 2, 0, height, depth / 2, width, 0, depth / 2,
      // bottom quad
      0, 0, -depth / 2, 0, 0, depth / 2, width, 0, depth / 2,
      0, 0, -depth / 2, width, 0, depth / 2, width, 0, -depth / 2,
      // vertical back quad (x = 0)
      0, 0, -depth / 2, 0, height, -depth / 2, 0, height, depth / 2,
      0, 0, -depth / 2, 0, height, depth / 2, 0, 0, depth / 2,
      // sloped face
      0, height, -depth / 2, 0, height, depth / 2, width, 0, depth / 2,
      0, height, -depth / 2, width, 0, depth / 2, width, 0, -depth / 2,
    ]);
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    if (typeof geometry.computeVertexNormals === 'function') geometry.computeVertexNormals();
    return geometry;
  }

  function buildStrongbackPad(palette) {
    const group = new THREE.Group();
    group.name = 'ground-strongback-pad';

    // Concrete apron + flame trench.
    cyl(group, 42.4, 42.4, 0.34, 56, palette.apronRim, 0, -0.26, 0, 'apron-rim');
    cyl(group, 42, 42, 0.5, 56, palette.apron, 0, -0.25, 0, 'launch-apron');
    box(group, 7.5, 0.14, 30, palette.trench, 0, 0.09, 22, 'flame-trench');
    box(group, 1.2, 1.5, 30, palette.concreteDark, -4.35, 0.75, 22, 'flame-trench-wall');
    box(group, 1.2, 1.5, 30, palette.concreteDark, 4.35, 0.75, 22, 'flame-trench-wall');

    // Raised steel launch pedestal + 4 hold-down clamps.
    box(group, 16.4, 0.5, 16.4, palette.concreteDark, 0, 0.25, 0, 'pedestal-plinth');
    box(group, 13, 4.2, 13, palette.concrete, 0, 2.1, 0, 'launch-pedestal');
    box(group, 8.2, 0.5, 8.2, palette.steelDark, 0, 4.35, 0, 'mount-ring');
    const clamps = [];
    for (let k = 0; k < 4; k += 1) {
      const angle = Math.PI / 4 + (Math.PI / 2) * k;
      const clamp = box(
        group, 1.1, 1.15, 1.5, palette.steelDark,
        Math.cos(angle) * 3.35, 4.55, Math.sin(angle) * 3.35, 'hold-down-clamp',
      );
      clamp.rotation.y = -angle;
      clamps.push(clamp);
    }

    // Open steel lattice Transporter-Erector strongback tower.
    const tower = new THREE.Group();
    tower.name = 'strongback-tower';
    tower.position.set(-6.1, 0, 0);
    const height = 62;
    const hx = 1.15;
    const hz = 1.15;
    const levels = 10;
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        box(tower, 0.34, height, 0.34, palette.steel, sx * hx, height / 2, sz * hz, 'strongback-rail');
      }
    }
    const bay = height / levels;
    for (let level = 0; level <= levels; level += 1) {
      const y = Math.min(height, level * bay);
      for (const sz of [-1, 1]) {
        box(tower, hx * 2, 0.2, 0.2, palette.steelWarm, 0, y, sz * hz, 'strongback-rung');
      }
      for (const sx of [-1, 1]) {
        box(tower, 0.2, 0.2, hz * 2, palette.steelWarm, sx * hx, y, 0, 'strongback-rung');
      }
    }
    for (let bayIndex = 0; bayIndex < levels; bayIndex += 1) {
      const y0 = bayIndex * bay;
      const y1 = (bayIndex + 1) * bay;
      const flip = bayIndex % 2 === 0 ? 1 : -1;
      for (const sz of [-1, 1]) {
        strut(tower, -flip * hx, y0, sz * hz, flip * hx, y1, sz * hz, 0.17, palette.steelWarm, 'strongback-brace');
      }
      const side = bayIndex % 2 === 0 ? 1 : -1;
      strut(tower, side * hx, y0, -hz, side * hx, y1, hz, 0.17, palette.steelWarm, 'strongback-brace');
    }
    box(tower, 3.4, 0.5, 0.6, palette.steel, hx + 1.2, height * 0.86, 0, 'umbilical-arm');
    box(tower, 2.2, 0.5, 0.6, palette.steelDark, hx + 1.0, height * 0.7, 0, 'umbilical-arm');
    box(tower, hx * 2 + 1.4, 1.2, hz * 2 + 1.4, palette.steelDark, 0, 0.6, 0, 'strongback-base');
    group.add(tower);

    // Four corner lightning protection masts with beacons.
    const masts = [];
    for (let k = 0; k < 4; k += 1) {
      const angle = Math.PI / 4 + (Math.PI / 2) * k;
      const x = Math.cos(angle) * 30;
      const z = Math.sin(angle) * 30;
      box(group, 2.2, 1.4, 2.2, palette.concreteDark, x, 0.7, z, 'mast-plinth');
      const mast = cyl(group, 0.3, 0.55, 70, 8, palette.steelWarm, x, 35, z, 'lightning-mast');
      box(group, 2.6, 0.22, 0.22, palette.steelWarm, x, 60.2, z, 'mast-crossarm');
      const beacon = sphere(group, 0.5, palette.beacon, x, 70.35, z, 'mast-beacon');
      const light = box(group, 1.1, 0.42, 0.62, palette.light, x * 0.94, 43.4, z * 0.94, 'pad-light');
      light.rotation.y = -angle;
      masts.push({ x, z, mast, beacon, light });
    }

    // Twin white LOX/RP-1 Hortonspheres on support legs.
    const tankFarm = new THREE.Group();
    tankFarm.name = 'tank-farm';
    tankFarm.position.set(-29, 0, 0);
    for (const zOff of [-7, 7]) {
      box(tankFarm, 6.8, 0.35, 6.8, palette.concreteDark, 0, 0.18, zOff, 'tank-plinth');
      sphere(tankFarm, 3.1, palette.white, 0, 6.2, zOff, 'hortonsphere');
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          cyl(tankFarm, 0.26, 0.32, 6.2, 8, palette.steelDark, sx * 2.0, 3.1, zOff + sz * 2.0, 'tank-leg');
        }
      }
    }
    group.add(tankFarm);

    for (const sx of [-1, 1]) {
      box(group, 0.35, 4.6, 0.35, palette.steelDark, sx * 35, 2.3, 18, 'pad-light-pole');
      box(group, 1.5, 0.4, 0.75, palette.light, sx * 35, 4.7, 17.7, 'pad-light');
    }

    // Real cast-shadow floodlights: 4 corner mast banks aimed at the pedestal (2 cast shadows)
    // + 2 low-level apron spots aimed at the hold-down clamps + 2 strongback work lamps.
    for (let k = 0; k < masts.length; k += 1) {
      const { x, z } = masts[k];
      addSiteFloodlight(group, {
        x: x * 0.98, y: 32.5, z: z * 0.98,
        aimX: 0, aimY: 14, aimZ: 0,
        color: 0xfff1d6, intensity: 560, distance: 165, angle: 0.8,
        castShadow: k < 2, bulbRadius: 0.56,
      });
    }
    for (const sx of [-1, 1]) {
      addSiteFloodlight(group, {
        x: sx * 35, y: 4.75, z: 17.7,
        aimX: 0, aimY: 4.5, aimZ: 0,
        color: 0xfff1d6, intensity: 320, distance: 110, angle: 0.9,
        castShadow: false, bulbRadius: 0.42,
      });
      addSiteFloodlight(group, {
        x: -6.1 + sx * 1.6, y: 30, z: 1.8,
        aimX: -6.1, aimY: 20, aimZ: 0,
        color: 0xe6f2ff, intensity: 220, distance: 90, angle: 0.85,
        castShadow: false, bulbRadius: 0.34,
      });
    }

    group.userData = {
      assetType: 'strongback',
      parts: { apron: group.children[1], pedestal: group.children[4], clamps, strongback: tower, masts, tankFarm },
    };
    return { group, assetType: 'strongback', animation: null };
  }

  function buildMechazillaPad(palette, contactAltM = 82.0) {
    const group = new THREE.Group();
    group.name = 'ground-mechazilla-pad';

    // Concrete apron.
    cyl(group, 42.4, 42.4, 0.34, 56, palette.apronRim, 0, -0.26, 0, 'apron-rim');
    cyl(group, 42, 42, 0.5, 56, palette.apron, 0, -0.25, 0, 'launch-apron');

    // Pad 2 concrete-arch Orbital Launch Mount (OLM) with open flame trench.
    const olm = new THREE.Group();
    olm.name = 'orbital-launch-mount';
    for (const side of [-1, 1]) {
      box(olm, 4.6, 17.5, 15, palette.concrete, side * 8.8, 8.75, 0, 'olm-arch-pier');
      box(olm, 6.2, 5.0, 16, palette.concreteDark, side * 8.8, 2.5, 0, 'olm-arch-pier-footing');
    }
    addMesh(olm, wedgeGeometry(7.2, 14.2, 15), palette.concreteWedge, 11.0, 0, 0, 'olm-blast-buttress');
    box(olm, 6.4, 4.7, 15, palette.concrete, -7.8, 17.15, 0, 'olm-bridge-deck');
    box(olm, 6.4, 4.7, 15, palette.concrete, 7.8, 17.15, 0, 'olm-bridge-deck');
    box(olm, 9.2, 4.7, 2.9, palette.concrete, 0, 17.15, -6.05, 'olm-bridge-deck');
    box(olm, 9.2, 4.7, 2.9, palette.concrete, 0, 17.15, 6.05, 'olm-bridge-deck');
    box(olm, 9.2, 3.8, 9.2, palette.trench, 0, 16.8, 0, 'olm-flame-trench-interior');
    cyl(olm, 4.58, 4.58, 0.34, 40, palette.steelDark, 0, 19.24, 0, 'olm-blast-shield');
    cyl(olm, 4.55, 4.55, 1.6, 48, palette.steelDark, 0, 19.0, 0, 'olm-table-inner-collar', { openEnded: true });
    latheRing(olm, 4.55, 5.4, 1.6, palette.steelWarm, 0, 18.2, 0, 'olm-table-ring');
    const clamps = [];
    for (let k = 0; k < 4; k += 1) {
      const angle = Math.PI / 4 + (Math.PI / 2) * k;
      const clamp = box(
        olm, 1.1, 1.15, 1.5, palette.steelDark,
        Math.cos(angle) * 4.95, 18.75, Math.sin(angle) * 4.95, 'hold-down-clamp',
      );
      clamp.rotation.y = -angle;
      clamps.push(clamp);
    }
    group.add(olm);

    // 16-bay lattice Mechazilla catch tower with base bunker & crane penthouse.
    const towerX = -22.5;
    const towerZ = 0;
    const towerHalf = 4.3;
    const tower = new THREE.Group();
    tower.name = 'mechazilla-tower';
    box(tower, 14, 11, 14, palette.concrete, towerX, 5.5, towerZ, 'tower-bunker-lower');
    box(tower, 11, 4.5, 11, palette.concreteDark, towerX, 13.25, towerZ, 'tower-bunker-plinth');
    for (const bayZ of [-2.8, 2.8]) {
      box(tower, 0.28, 5.4, 2.4, palette.trench, towerX + 7.02, 4.3, towerZ + bayZ, 'tower-bunker-bay');
    }
    box(tower, 0.28, 2.7, 2.0, palette.trench, towerX + 5.52, 13.0, towerZ, 'tower-bunker-door');
    box(tower, 2.6, 5.0, 0.28, palette.trench, towerX, 4.4, towerZ + 7.02, 'tower-bunker-bay');

    const towerBaseY = 15.5;
    const towerTopY = 106;
    const columnHeight = towerTopY - towerBaseY;
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        box(
          tower, 1.32, columnHeight, 1.32, palette.steelRaw,
          towerX + sx * towerHalf, towerBaseY + columnHeight / 2, towerZ + sz * towerHalf, 'tower-column',
        );
      }
    }
    for (const sz of [-1, 1]) {
      box(
        tower, 0.44, columnHeight - 10, 0.46, palette.steel,
        towerX + towerHalf + 0.78, towerBaseY + (columnHeight - 10) / 2, towerZ + sz * (towerHalf - 0.15), 'tower-guide-rail',
      );
    }
    box(tower, 2.4, columnHeight - 4, 3.6, palette.steelDark, towerX - towerHalf - 1.2, towerBaseY + (columnHeight - 4) / 2, towerZ, 'tower-stair-core');

    const towerLevels = 16;
    const levelHeight = (towerTopY - towerBaseY) / towerLevels;
    for (let level = 0; level <= towerLevels; level += 1) {
      const y = towerBaseY + level * levelHeight;
      for (const sz of [-1, 1]) {
        box(tower, towerHalf * 2, 0.46, 0.46, palette.steelWarm, towerX, y, towerZ + sz * towerHalf, 'tower-frame');
      }
      for (const sx of [-1, 1]) {
        box(tower, 0.46, 0.46, towerHalf * 2, palette.steelWarm, towerX + sx * towerHalf, y, towerZ, 'tower-frame');
      }
    }
    for (let bayIndex = 0; bayIndex < towerLevels; bayIndex += 1) {
      const y0 = towerBaseY + bayIndex * levelHeight;
      const y1 = y0 + levelHeight;
      for (const sz of [-1, 1]) {
        strut(tower, towerX - towerHalf, y0, towerZ + sz * towerHalf, towerX + towerHalf, y1, towerZ + sz * towerHalf, 0.28, palette.steelWarm, 'tower-brace');
        strut(tower, towerX + towerHalf, y0, towerZ + sz * towerHalf, towerX - towerHalf, y1, towerZ + sz * towerHalf, 0.28, palette.steelWarm, 'tower-brace');
      }
      for (const sx of [-1, 1]) {
        strut(tower, towerX + sx * towerHalf, y0, towerZ - towerHalf, towerX + sx * towerHalf, y1, towerZ + towerHalf, 0.28, palette.steelWarm, 'tower-brace');
        strut(tower, towerX + sx * towerHalf, y0, towerZ + towerHalf, towerX + sx * towerHalf, y1, towerZ - towerHalf, 0.28, palette.steelWarm, 'tower-brace');
      }
      if (bayIndex % 2 === 1) {
        const ym = (y0 + y1) / 2;
        for (const sx of [-1, 1]) {
          box(tower, 0.28, levelHeight, 0.28, palette.steelWarm, towerX + sx * towerHalf, ym, towerZ, 'tower-k-brace');
          strut(tower, towerX + sx * towerHalf, y0, towerZ - towerHalf, towerX + sx * towerHalf, ym, towerZ, 0.20, palette.steelWarm, 'tower-k-brace');
          strut(tower, towerX + sx * towerHalf, y0, towerZ + towerHalf, towerX + sx * towerHalf, ym, towerZ, 0.20, palette.steelWarm, 'tower-k-brace');
        }
      }
    }
    // Top crane penthouse, sheave overhang, cool window and lightning rod.
    box(tower, 11.2, 7.5, 11.2, palette.steelRaw, towerX, 109.75, towerZ, 'tower-penthouse');
    box(tower, 13, 1.1, 12, palette.steelDark, towerX + 1.1, 113.3, towerZ, 'tower-penthouse-overhang');
    box(tower, 2.2, 3.2, 9.2, palette.steelDark, towerX + towerHalf + 1.7, 108.4, towerZ, 'tower-sheave-box');
    box(tower, 0.28, 1.1, 4.8, palette.light, towerX + 5.62, 110.1, towerZ, 'tower-penthouse-window');
    const rodBaseY = 113.6;
    cyl(tower, 0.22, 0.32, 22, 8, palette.steelWarm, towerX + 3.8, rodBaseY + 11, towerZ + 3.8, 'tower-lightning-rod');
    sphere(tower, 0.55, palette.beacon, towerX + 3.8, rodBaseY + 22.3, towerZ + 3.8, 'tower-beacon');
    for (const y of [32, 56, 78, 100]) {
      box(tower, 0.8, 0.35, 0.5, palette.light, towerX + towerHalf + 0.62, y, towerZ, 'tower-light');
    }
    group.add(tower);

    // Open skeletal carriage with twin tapered 3D box-truss chopstick arms.
    const carriage = new THREE.Group();
    carriage.name = 'mechazilla-carriage';
    const carriageY = clamp(contactAltM, 20, 100);
    carriage.position.set(0, carriageY, 0);
    const cTop = 8.4;
    const cBot = -9.6;
    const cRearX = towerX - towerHalf - 1.15;
    const cFrontX = towerX + towerHalf + 1.25;
    const cHalfZ = towerHalf + 1.15;
    for (const cx of [cRearX, cFrontX]) {
      for (const cz of [-cHalfZ, cHalfZ]) {
        box(carriage, 0.92, cTop - cBot, 0.92, palette.steelRaw, cx, (cTop + cBot) / 2, cz, 'carriage-rail-column');
      }
    }
    for (const cy of [cBot, -3.8, 2.0, cTop]) {
      for (const cz of [-cHalfZ, cHalfZ]) {
        box(carriage, cFrontX - cRearX, 0.68, 0.68, palette.steelRaw, (cRearX + cFrontX) / 2, cy, cz, 'carriage-side-beam');
      }
      for (const cx of [cRearX, cFrontX]) {
        box(carriage, 0.68, 0.68, cHalfZ * 2, palette.steelDark, cx, cy, 0, 'carriage-cross-beam');
      }
    }
    for (const cz of [-cHalfZ, cHalfZ]) {
      strut(carriage, cRearX, cBot, cz, cFrontX, -3.8, cz, 0.34, palette.steelWarm, 'carriage-brace');
      strut(carriage, cFrontX, -3.8, cz, cRearX, 2.0, cz, 0.34, palette.steelWarm, 'carriage-brace');
      strut(carriage, cRearX, 2.0, cz, cFrontX, cTop, cz, 0.34, palette.steelWarm, 'carriage-brace');
    }
    const cableTopLocal = 109 - carriageY;
    for (const cz of [-3.4, 3.4]) {
      const cableLen = Math.max(2, cableTopLocal - cTop);
      cyl(carriage, 0.14, 0.14, cableLen, 8, palette.steel, cFrontX + 0.25, cTop + cableLen / 2, cz, 'chopstick-hoist-cable');
    }

    const hingeX = cFrontX + 0.35;
    const armEndX = 9.0;
    const armRootZ = 6.35;
    const armTipZ = 5.45;
    const armY = 0.85;
    const armBays = 9;
    const armRootHalfH = 2.25;
    const armTipHalfH = 0.7;
    const armHalfW = 0.86;
    const chopstickArms = [];
    for (const side of [-1, 1]) {
      const zRoot = side * armRootZ;
      const zTip = side * armTipZ;
      const zAt = (t) => zRoot + (zTip - zRoot) * t;
      const hAt = (t) => armRootHalfH + (armTipHalfH - armRootHalfH) * t;
      box(carriage, 2.4, 5.2, 2.2, palette.steelRaw, hingeX - 0.55, armY, zRoot, 'chopstick-hinge-yoke');
      cyl(carriage, 0.55, 0.55, 5.6, 16, palette.steelDark, hingeX - 0.15, armY, zRoot, 'chopstick-hinge-pin');
      for (const hSign of [-1, 1]) {
        for (const wSign of [-1, 1]) {
          strut(
            carriage,
            hingeX, armY + hSign * armRootHalfH, zRoot + wSign * armHalfW,
            armEndX, armY + hSign * armTipHalfH, zTip + wSign * armHalfW,
            0.34, palette.steelRaw, 'chopstick-chord',
          );
        }
      }
      for (let bay = 0; bay <= armBays; bay += 1) {
        const t = bay / armBays;
        const x = hingeX + (armEndX - hingeX) * t;
        const zc = zAt(t);
        const halfH = hAt(t);
        for (const wSign of [-1, 1]) {
          strut(carriage, x, armY - halfH, zc + wSign * armHalfW, x, armY + halfH, zc + wSign * armHalfW, 0.20, palette.steelRaw, 'chopstick-post');
        }
        for (const hSign of [-1, 1]) {
          strut(carriage, x, armY + hSign * halfH, zc - armHalfW, x, armY + hSign * halfH, zc + armHalfW, 0.18, palette.steelDark, 'chopstick-transverse');
        }
      }
      for (let bay = 0; bay < armBays; bay += 1) {
        const t0 = bay / armBays;
        const t1 = (bay + 1) / armBays;
        const xa = hingeX + (armEndX - hingeX) * t0;
        const xb = hingeX + (armEndX - hingeX) * t1;
        const za = zAt(t0);
        const zb = zAt(t1);
        const ha = hAt(t0);
        const hb = hAt(t1);
        const flip = bay % 2 === 0 ? 1 : -1;
        strut(carriage, xa, armY + flip * ha, za - side * armHalfW, xb, armY - flip * hb, zb - side * armHalfW, 0.20, palette.steelWarm, 'chopstick-lattice-web');
        strut(carriage, xa, armY - flip * ha, za + side * armHalfW, xb, armY + flip * hb, zb + side * armHalfW, 0.20, palette.steelWarm, 'chopstick-lattice-web');
        strut(carriage, xa, armY + ha, za - flip * armHalfW, xb, armY + hb, zb + flip * armHalfW, 0.18, palette.steelDark, 'chopstick-lattice-web');
        strut(carriage, xa, armY - ha, za + flip * armHalfW, xb, armY - hb, zb - flip * armHalfW, 0.18, palette.steelDark, 'chopstick-lattice-web');
      }
      box(carriage, 14.5, 0.48, 0.56, palette.steelDark, -2.2, armY + 0.05, zAt(0.64) - side * (armHalfW + 0.34), 'chopstick-catch-rail');
      box(carriage, 13.8, 0.12, 0.38, palette.steel, -2.2, armY + 0.33, zAt(0.64) - side * (armHalfW + 0.34), 'chopstick-track-cap');
      chopstickArms.push(carriage);
    }
    group.add(carriage);

    // Lower Ship Quick Disconnect (SQD) umbilical arm.
    const sqdArm = new THREE.Group();
    sqdArm.name = 'ship-qd-arm';
    sqdArm.position.set(0, 46, 0);
    const qdStart = towerX + towerHalf + 0.9;
    const qdEnd = -3.8;
    box(sqdArm, 1.8, 7.2, 2.0, palette.steelRaw, qdStart - 0.35, 0, 0, 'qd-arm-hinge-block');
    strut(sqdArm, qdStart, 3.2, 0, qdEnd, 0.65, 0, 0.36, palette.steelRaw, 'qd-arm-top-chord');
    strut(sqdArm, qdStart, -3.2, 0.72, qdEnd, -0.65, 0.72, 0.32, palette.steelRaw, 'qd-arm-bottom-chord');
    strut(sqdArm, qdStart, -3.2, -0.72, qdEnd, -0.65, -0.72, 0.32, palette.steelRaw, 'qd-arm-bottom-chord');
    const qdBays = 7;
    for (let bay = 0; bay <= qdBays; bay += 1) {
      const t = bay / qdBays;
      const x = qdStart + (qdEnd - qdStart) * t;
      const yTop = 3.2 + (0.65 - 3.2) * t;
      const yBot = -3.2 + (-0.65 + 3.2) * t;
      for (const zSide of [-0.72, 0.72]) {
        strut(sqdArm, x, yBot, zSide, x, yTop, 0, 0.20, palette.steelWarm, 'qd-arm-web-post');
      }
      strut(sqdArm, x, yBot, -0.72, x, yBot, 0.72, 0.16, palette.steelDark, 'qd-arm-bottom-tie');
      if (bay < qdBays) {
        const t1 = (bay + 1) / qdBays;
        const xb = qdStart + (qdEnd - qdStart) * t1;
        const yTopB = 3.2 + (0.65 - 3.2) * t1;
        const yBotB = -3.2 + (-0.65 + 3.2) * t1;
        const flip = bay % 2 === 0 ? 1 : -1;
        strut(sqdArm, x, flip > 0 ? yBot : yTop, 0.72, xb, flip > 0 ? yTopB : yBotB, 0, 0.18, palette.steelDark, 'qd-arm-web');
        strut(sqdArm, x, flip > 0 ? yTop : yBot, 0, xb, flip > 0 ? yBotB : yTopB, -0.72, 0.18, palette.steelDark, 'qd-arm-web');
      }
    }
    const pipeLen = Math.abs(qdEnd - qdStart) - 0.5;
    for (const zPipe of [-0.24, 0.24]) {
      const pipe = cyl(sqdArm, 0.16, 0.16, pipeLen, 10, palette.steel, (qdStart + qdEnd) / 2, -0.18, zPipe, 'qd-cryo-pipe');
      pipe.rotation.z = Math.PI / 2;
    }
    box(sqdArm, 1.1, 1.8, 2.2, palette.steelRaw, qdEnd, 0, 0, 'qd-arm-head');
    box(sqdArm, 0.36, 1.25, 1.35, palette.steelDark, qdEnd - 0.18, 0, 0, 'qd-clamp-hood');
    group.add(sqdArm);

    // Lightning protection mast & beacon.
    cyl(group, 0.32, 0.58, 58, 8, palette.steelWarm, 30, 29, 26, 'lightning-mast');
    sphere(group, 0.5, palette.beacon, 30, 58.4, 26, 'mast-beacon');

    // Real floodlights: 2 OLM pier spots illuminating the flame trench & launch ring + 2 tower
    // column floodlight banks aimed at the OLM/chopstick arms (2 cast shadows).
    for (const sx of [-1, 1]) {
      addSiteFloodlight(group, {
        x: sx * 13.6, y: 13.2, z: 0,
        aimX: 0, aimY: 16, aimZ: 0,
        color: 0xfff1d6, intensity: 460, distance: 130, angle: 0.85,
        castShadow: false, bulbRadius: 0.48,
      });
      addSiteFloodlight(group, {
        x: towerX + towerHalf + 1.4, y: 44, z: sx * 4.2,
        aimX: 0, aimY: 20, aimZ: 0,
        color: 0xfff1d6, intensity: 620, distance: 190, angle: 0.78,
        castShadow: true, bulbRadius: 0.58,
      });
    }

    group.userData = {
      assetType: 'mechazilla',
      parts: { olm, tower, carriage, chopstickArms, sqdArm, clamps },
    };
    return { group, assetType: 'mechazilla', animation: null };
  }

  function buildLandingZone(palette) {
    const group = new THREE.Group();
    group.name = 'ground-landing-zone';

    // Circular concrete landing pad (r = 26 m).
    cyl(group, 44, 44, 0.4, 56, palette.concreteDark, 0, -0.2, 0, 'lz-apron');
    const pad = cyl(group, 26, 26, 0.5, 56, palette.concrete, 0, 0.15, 0, 'lz-pad');
    const targetRing = latheRing(group, 21.0, 23.4, 0.08, palette.whitePaint, 0, 0.41, 0, 'lz-target-ring');
    // Hazard perimeter ring: alternating orange / dark paint segments.
    const hazardSegments = [];
    const hazardCount = 24;
    for (let k = 0; k < hazardCount; k += 1) {
      const a = (TWO_PI * k) / hazardCount;
      const seg = box(
        group, 5.4, 0.07, 1.15, k % 2 === 0 ? palette.hazard : palette.hazardDark,
        Math.cos(a) * 24.7, 0.42, Math.sin(a) * 24.7, 'lz-hazard-ring-segment',
      );
      seg.rotation.y = -a - Math.PI / 2;
      hazardSegments.push(seg);
    }
    // Painted ZADS / X bullseye.
    latheRing(group, 10.2, 12.0, 0.08, palette.whitePaint, 0, 0.44, 0, 'lz-bullseye-ring');
    const cross = [];
    for (const angle of [Math.PI / 4, -Math.PI / 4]) {
      const bar = box(group, 2.3, 0.1, 19.5, palette.whitePaint, 0, 0.47, 0, 'lz-target-cross-bar');
      bar.rotation.y = angle;
      cross.push(bar);
    }
    // Center painted diamond markers hinting the ZADS wordmark.
    for (let k = 0; k < 4; k += 1) {
      const a = Math.PI / 4 + (Math.PI / 2) * k;
      const mark = box(group, 1.6, 0.06, 3.2, palette.darkPaint, Math.cos(a) * 5.2, 0.45, Math.sin(a) * 5.2, 'lz-mark');
      mark.rotation.y = -a + Math.PI / 4;
    }

    // Perimeter floodlight pylons.
    const floodlights = [];
    for (let k = 0; k < 4; k += 1) {
      const angle = Math.PI / 4 + (Math.PI / 2) * k;
      const x = Math.cos(angle) * 35;
      const z = Math.sin(angle) * 35;
      box(group, 1.8, 1.0, 1.8, palette.concreteDark, x, 0.5, z, 'floodlight-plinth');
      const pole = cyl(group, 0.32, 0.52, 14, 8, palette.steelWarm, x, 7, z, 'floodlight-pylon');
      const head = box(group, 2.4, 0.9, 0.6, palette.light, x * 0.94, 13.6, z * 0.94, 'floodlight-head');
      head.rotation.y = -angle;
      addSiteFloodlight(group, {
        x: x * 0.94, y: 13.6, z: z * 0.94,
        aimX: 0, aimY: 0.5, aimZ: 0,
        color: 0xfff1d6, intensity: 520, distance: 150, angle: 0.8,
        castShadow: k < 2, bulbRadius: 0.52,
      });
      floodlights.push({ x, z, pole, head });
    }

    // Concrete blast berm arc on the far side of the pad.
    const bermSegments = [];
    for (let k = 0; k < 7; k += 1) {
      const angle = (128 + k * 17.2) * Math.PI / 180;
      const x = Math.cos(angle) * 39;
      const z = Math.sin(angle) * 39;
      const seg = box(group, 9.4, 2.6, 3.2, palette.concreteDark, x, 1.1, z, 'lz-blast-berm');
      seg.rotation.y = -angle - Math.PI / 2;
      bermSegments.push(seg);
    }

    // Small telemetry equipment shelter.
    const shelter = new THREE.Group();
    shelter.name = 'lz-telemetry-shelter';
    shelter.position.set(29, 0, -25);
    shelter.rotation.y = 0.6;
    box(shelter, 8.2, 3.2, 5.4, palette.steelDark, 0, 1.6, 0, 'shelter-body');
    box(shelter, 8.8, 0.35, 6.0, palette.steelRaw, 0, 3.37, 0, 'shelter-roof');
    box(shelter, 1.5, 2.3, 0.16, palette.trench, -1.6, 1.2, 2.77, 'shelter-door');
    const windowLight = box(shelter, 2.0, 0.7, 0.14, palette.light, 1.7, 2.2, 2.77, 'shelter-window');
    cyl(shelter, 0.1, 0.14, 4.4, 6, palette.steelWarm, 3.4, 5.6, -2.2, 'shelter-antenna');
    sphere(shelter, 0.22, palette.beacon, 3.4, 7.86, -2.2, 'shelter-beacon');
    group.add(shelter);

    group.userData = {
      assetType: 'landingZone',
      parts: { pad, targetRing, cross, hazardSegments, floodlights, bermSegments, shelter, windowLight },
    };
    return { group, assetType: 'landingZone', animation: null };
  }

  function buildDroneship(palette, dynamic, contactAltM = 6.0) {
    const group = new THREE.Group();
    group.name = 'ground-droneship';

    // Animated dark Atlantic ocean disc + slow rotating ripple rings.
    const ocean = new THREE.Group();
    ocean.name = 'atlantic-ocean';
    cyl(ocean, 300, 300, 0.5, 64, palette.oceanDeep, 0, -1.35, 0, 'ocean-floor');
    cyl(ocean, 280, 280, 0.18, 84, palette.ocean, 0, -0.25, 0, 'ocean-surface');
    latheRing(ocean, 66, 67.6, 0.06, palette.ripple, 0, 0.01, 0, 'ocean-ripple-ring');
    latheRing(ocean, 82, 84.2, 0.06, palette.ripple, 0, 0.01, 0, 'ocean-ripple-ring');
    group.add(ocean);

    // Marmac 300/303/304 ASDS: 91 × 52 m cantilevered wing-wall deck over a 32 m lower hull.
    const barge = new THREE.Group();
    barge.name = 'asds-barge';
    const bargeBaseY = 0;
    barge.position.y = bargeBaseY;
    const deckLength = 91;
    const deckWidth = 52;
    const lowerHullWidth = 32;
    const deckTop = Math.max(1.8, contactAltM);
    const deckSlabThickness = 1.1;
    const lowerHullHeight = Math.max(1.2, deckTop - deckSlabThickness);

    // Lower marine barge hull + rust-red antifouling waterline band (1.2 m).
    const hull = box(
      barge, lowerHullWidth, lowerHullHeight, deckLength, palette.hull,
      0, lowerHullHeight / 2, 0, 'barge-lower-hull',
    );
    box(barge, lowerHullWidth + 0.6, 1.2, deckLength + 0.6, palette.antifouling, 0, 0.6, 0, 'barge-antifouling-band');

    // Full-width 52 × 91 m cantilevered deck slab; deck top at y = deckTop (contactAltM).
    const deckSlab = box(
      barge, deckWidth, deckSlabThickness, deckLength, palette.deck,
      0, deckTop - deckSlabThickness / 2, 0, 'barge-deck-slab',
    );
    // Outer white/light-grey wing-wall fascia + 12 angled structural gusset ribs per side.
    const wingRibs = [];
    for (const sx of [-1, 1]) {
      box(barge, 0.55, 1.55, deckLength - 0.6, palette.wingWhite, sx * (deckWidth / 2 - 0.28), deckTop - 0.68, 0, 'wing-wall-fascia');
      for (let i = 0; i < 12; i += 1) {
        const z = -40.5 + (81 * i) / 11;
        wingRibs.push(strut(
          barge,
          sx * (lowerHullWidth / 2 + 0.1), deckTop - 2.35, z,
          sx * (deckWidth / 2 - 0.7), deckTop - deckSlabThickness - 0.05, z,
          0.34, palette.steelDark, 'wing-wall-gusset-rib',
        ));
      }
    }

    // Hazard edge markings + low perimeter safety stanchions.
    const hazardStrips = [];
    for (const sx of [-1, 1]) {
      hazardStrips.push(box(barge, 0.55, 0.2, deckLength - 2.2, palette.hazardDark, sx * (deckWidth / 2 - 1.35), deckTop + 0.08, 0, 'hazard-coaming'));
      for (let z = -42; z <= 42; z += 7) {
        box(barge, 0.5, 0.14, 3.0, palette.hazard, sx * (deckWidth / 2 - 1.35), deckTop + 0.1, z, 'hazard-strip');
        box(barge, 0.16, 1.0, 0.16, palette.steelRaw, sx * (deckWidth / 2 - 0.62), deckTop + 0.5, z, 'deck-stanchion');
      }
    }
    for (const sz of [-1, 1]) {
      hazardStrips.push(box(barge, deckWidth - 2.2, 0.2, 0.55, palette.hazardDark, 0, deckTop + 0.08, sz * (deckLength / 2 - 1.35), 'hazard-coaming'));
      for (let x = -19; x <= 19; x += 7) {
        box(barge, 3.0, 0.14, 0.5, palette.hazard, x, deckTop + 0.1, sz * (deckLength / 2 - 1.35), 'hazard-strip');
      }
    }

    // Bold SpaceX white landing target ring + stylized X + central exhaust scorch.
    const targetRing = latheRing(barge, 14.4, 16.2, 0.08, palette.whitePaint, 0, deckTop + 0.05, 0, 'deck-target-ring-outer');
    latheRing(barge, 7.4, 8.5, 0.08, palette.whitePaint, 0, deckTop + 0.06, 0, 'deck-target-ring-inner');
    const scorch = cyl(barge, 4.4, 4.8, 0.04, 28, palette.hazardDark, 0, deckTop + 0.035, 0, 'deck-exhaust-scorch');
    const cross = [];
    for (const angle of [Math.PI / 4, -Math.PI / 4]) {
      const bar = box(barge, 2.6, 0.12, 21, palette.whitePaint, 0, deckTop + 0.1, 0, 'deck-target-x');
      bar.rotation.y = angle;
      cross.push(bar);
    }

    // Heavy 38 m × 4.8 m steel blast walls at BOTH bow (z=-31) and stern (z=+31) with 6 angled braces.
    const blastWalls = [];
    for (const sz of [-1, 1]) {
      const wallZ = sz * 31;
      const wall = box(barge, 38, 4.8, 1.0, palette.steelDark, 0, deckTop + 2.4, wallZ, 'blast-wall');
      box(barge, 39.4, 0.32, 1.3, palette.steelRaw, 0, deckTop + 4.86, wallZ, 'blast-wall-cap');
      blastWalls.push(wall);
      for (let i = 0; i < 6; i += 1) {
        const x = -15 + i * 6;
        strut(barge, x, deckTop + 4.4, wallZ + sz * 0.5, x, deckTop + 0.15, wallZ + sz * 3.2, 0.34, palette.steelDark, 'blast-wall-brace');
        strut(barge, x, deckTop + 2.2, wallZ + sz * 0.5, x, deckTop + 0.15, wallZ + sz * 2.0, 0.26, palette.steelRaw, 'blast-wall-brace');
      }
    }

    // Aft equipment deck (z = +33..+44): Octagrabber garage + robot, twin generator containers,
    // radar mast & satcom radomes.
    const garage = new THREE.Group();
    garage.name = 'octagrabber-blast-garage';
    garage.position.set(0, deckTop, 39.0);
    box(garage, 7.4, 3.2, 5.2, palette.steelDark, 0, 1.6, 0, 'garage-body');
    box(garage, 6.8, 0.5, 4.8, palette.steelRaw, 0, 3.35, 0, 'garage-sloped-roof');
    box(garage, 4.6, 2.2, 0.18, palette.trench, 0, 1.3, 2.62, 'garage-door');
    box(garage, 7.5, 0.3, 0.35, palette.hazard, 0, 3.02, 2.62, 'garage-hazard-stripe');
    barge.add(garage);

    const octagrabber = new THREE.Group();
    octagrabber.name = 'octagrabber';
    octagrabber.position.set(0, deckTop, 34.2);
    cyl(octagrabber, 2.3, 2.3, 1.1, 8, palette.steelDark, 0, 0.55, 0, 'octagrabber-body');
    cyl(octagrabber, 1.2, 1.5, 0.35, 8, palette.hazard, 0, 1.28, 0, 'octagrabber-top');
    for (let k = 0; k < 4; k += 1) {
      const a = Math.PI / 4 + (Math.PI / 2) * k;
      const arm = box(octagrabber, 1.9, 0.28, 0.42, palette.steelWarm, Math.cos(a) * 2.6, 0.45, Math.sin(a) * 2.6, 'octagrabber-arm');
      arm.rotation.y = -a;
    }
    barge.add(octagrabber);

    const containers = [];
    // Twin white/light-grey generator & hydraulic containers flanking the aft garage.
    for (const sx of [-1, 1]) {
      const container = new THREE.Group();
      container.name = 'generator-container';
      container.position.set(sx * 15.5, deckTop, 38.6);
      box(container, 8, 2.8, 4.4, palette.container, 0, 1.4, 0, 'container-body');
      box(container, 6.4, 0.18, 3.2, palette.steelDark, 0, 2.88, 0, 'container-roof-vent');
      box(container, 3.0, 0.4, 0.14, palette.light, 0, 1.7, 2.24, 'container-status-light');
      barge.add(container);
      containers.push(container);
    }

    // Bow equipment deck (z = -33..-44): secondary power & telemetry containers, coiled hydraulic
    // winch/reel housing and compact deck utility davit crane.
    for (const sx of [-1, 1]) {
      const container = new THREE.Group();
      container.name = 'power-container';
      container.position.set(sx * 15.5, deckTop, -38.6);
      box(container, 8, 2.8, 4.4, palette.container, 0, 1.4, 0, 'container-body');
      box(container, 6.4, 0.18, 3.2, palette.steelDark, 0, 2.88, 0, 'container-roof-vent');
      box(container, 3.0, 0.4, 0.14, palette.light, 0, 1.7, -2.24, 'container-status-light');
      barge.add(container);
      containers.push(container);
    }

    const winch = new THREE.Group();
    winch.name = 'hydraulic-winch-housing';
    winch.position.set(0, deckTop, -38.6);
    box(winch, 7.2, 1.4, 4.2, palette.steelDark, 0, 0.7, 0, 'winch-skid');
    const reel = cyl(winch, 1.7, 1.7, 3.4, 16, palette.steelRaw, 0, 2.4, 0, 'winch-reel');
    reel.rotation.z = Math.PI / 2;
    barge.add(winch);

    const davit = new THREE.Group();
    davit.name = 'deck-davit-crane';
    davit.position.set(20.5, deckTop, -41.0);
    cyl(davit, 0.32, 0.42, 5.2, 10, palette.steelRaw, 0, 2.6, 0, 'davit-column');
    strut(davit, 0, 4.8, 0, -5.6, 6.2, 1.2, 0.3, palette.steelWarm, 'davit-boom');
    cyl(davit, 0.06, 0.06, 2.6, 6, palette.steelDark, -5.2, 4.9, 1.1, 'davit-cable');
    barge.add(davit);

    // Twin white spherical Starlink / satcom radomes on white steel pedestals + radar/telemetry mast.
    const radomes = [];
    for (const sx of [-1, 1]) {
      const radome = new THREE.Group();
      radome.name = 'satcom-radome';
      radome.position.set(sx * 21.0, deckTop, 37.4);
      cyl(radome, 0.55, 0.75, 2.4, 10, palette.wingWhite, 0, 1.2, 0, 'radome-pedestal');
      sphere(radome, 1.55, palette.white, 0, 3.9, 0, 'radome-sphere');
      barge.add(radome);
      radomes.push(radome);
    }
    const radarMast = new THREE.Group();
    radarMast.name = 'radar-telemetry-mast';
    radarMast.position.set(8.4, deckTop, 41.4);
    cyl(radarMast, 0.16, 0.24, 6.2, 8, palette.steelWarm, 0, 3.1, 0, 'radar-mast');
    box(radarMast, 2.4, 0.22, 0.22, palette.steelRaw, 0, 6.1, 0, 'radar-antenna-bar');
    sphere(radarMast, 0.3, palette.beacon, 0, 6.5, 0, 'radar-beacon');
    barge.add(radarMast);

    // 4 iconic corner Thrustmaster portable azimuth thrusters on cantilevered outrigger sponsons.
    const thrusters = [];
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const pod = new THREE.Group();
        pod.name = 'azimuth-thruster';
        pod.position.set(sx * 25.5, 0, sz * 41.5);
        box(pod, 4.8, 1.0, 6.4, palette.hull, 0, deckTop - 0.55, 0, 'outrigger-sponson');
        box(pod, 3.8, 2.4, 4.6, palette.hazard, 0, deckTop + 1.2, 0, 'thrustmaster-powerpack');
        box(pod, 3.2, 0.35, 4.0, palette.steelDark, 0, deckTop + 2.45, 0, 'thrustmaster-powerpack-roof');
        box(pod, 0.5, 1.1, 1.4, palette.hazardDark, sx * -1.92, deckTop + 1.2, 0, 'thrustmaster-intake');
        const shaftBottom = -2.6;
        const shaftHeight = deckTop - shaftBottom;
        cyl(pod, 0.55, 0.55, shaftHeight, 12, palette.steelDark, 0, (deckTop + shaftBottom) / 2, 0, 'thruster-shaft-column');
        cyl(pod, 2.0, 1.9, 2.3, 18, palette.steelDark, 0, shaftBottom, 0, 'kort-nozzle');
        cyl(pod, 1.75, 1.75, 0.28, 18, palette.steelRaw, 0, shaftBottom + 1.1, 0, 'kort-nozzle-cap');
        box(pod, 2.8, 0.24, 0.5, palette.steelWarm, 0, shaftBottom, 0, 'thruster-blade');
        barge.add(pod);
        thrusters.push(pod);
      }
    }

    // 4 corner deck floodlight masts (x = ±23.8, z = ±29.5) aimed inward at the landing X.
    const floodlightMasts = [];
    const lightCorners = [
      [-23.8, -29.5], [23.8, -29.5], [-23.8, 29.5], [23.8, 29.5],
    ];
    for (let k = 0; k < lightCorners.length; k += 1) {
      const [lx, lz] = lightCorners[k];
      cyl(barge, 0.2, 0.32, 8.4, 10, palette.steelWarm, lx, deckTop + 4.2, lz, 'floodlight-mast');
      box(barge, 0.6, 0.3, 0.6, palette.steelDark, lx, deckTop + 8.35, lz, 'floodlight-mast-head');
      addSiteFloodlight(barge, {
        x: lx, y: deckTop + 8.5, z: lz,
        aimX: 0, aimY: deckTop, aimZ: 0,
        color: 0xfff1d6, intensity: 520, distance: 150, angle: 0.78,
        castShadow: k < 2, bulbRadius: 0.52,
      });
      floodlightMasts.push({ x: lx, z: lz });
    }
    // 2 warm blast-wall work lamps illuminating the Octagrabber bay.
    for (const sx of [-1, 1]) {
      addSiteFloodlight(barge, {
        x: sx * 11.5, y: deckTop + 4.6, z: 32.4,
        aimX: 0, aimY: deckTop + 1.0, aimZ: 38.2,
        color: 0xffd9a0, intensity: 260, distance: 90, angle: 0.85,
        castShadow: false, bulbRadius: 0.4,
      });
    }

    // Corner navigation beacon masts.
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const x = sx * 23.6;
        const z = sz * 43.6;
        cyl(barge, 0.1, 0.14, 3.4, 6, palette.steelWarm, x, deckTop + 1.7, z, 'nav-mast');
        sphere(barge, 0.28, sx * sz > 0 ? palette.beacon : palette.amberLight, x, deckTop + 3.6, z, 'nav-beacon');
      }
    }
    group.add(barge);

    // Dynamic-stationing radar ring (active only when positionMode === 'dynamic').
    let radarGroup = null;
    let radarMats = null;
    if (dynamic) {
      radarGroup = new THREE.Group();
      radarGroup.name = 'dynamic-stationing-radar';
      radarGroup.position.set(0, 0.05, 0);
      latheRing(radarGroup, 50.5, 53.5, 0.18, palette.radar, 0, 0, 0, 'dynamic-stationing-radar-ring');
      latheRing(radarGroup, 56.5, 59.0, 0.12, palette.radarOuter, 0, 0.02, 0, 'dynamic-stationing-radar-halo');
      for (let k = 0; k < 24; k += 1) {
        const a = (TWO_PI * k) / 24;
        const tick = box(
          radarGroup, k % 6 === 0 ? 4.2 : 2.0, 0.2, k % 6 === 0 ? 0.62 : 0.34,
          palette.radarTick, Math.cos(a) * 54.6, 0.2, Math.sin(a) * 54.6, 'dynamic-radar-tick',
        );
        tick.rotation.y = -a - Math.PI / 2;
      }
      for (let k = 0; k < 4; k += 1) {
        const a = (Math.PI / 2) * k;
        const marker = box(radarGroup, 1.2, 0.42, 1.2, palette.cyan, Math.cos(a) * 53.0, 0.34, Math.sin(a) * 53.0, 'dynamic-radar-node');
        marker.rotation.y = -a;
      }
      group.add(radarGroup);
      radarMats = [palette.radar, palette.radarOuter];
    }

    group.userData = {
      assetType: 'droneship',
      parts: {
        ocean, barge, hull, deckSlab, hazardStrips, targetRing, cross, scorch,
        wingRibs, blastWalls, thrusters, garage, octagrabber, containers,
        winch, davit, radomes, radarMast, floodlightMasts, radarRing: radarGroup,
      },
    };
    return {
      group,
      assetType: 'droneship',
      animation: {
        ocean,
        barge,
        bargeBaseY,
        radarGroup,
        radarMats,
      },
    };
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
    const palette = createPalette();
    buildPalette = palette;
    activeSiteLights = [];
    let built;
    if (meta.assetType === 'mechazilla') built = buildMechazillaPad(palette, meta.contactAltM);
    else if (meta.assetType === 'landingZone') built = buildLandingZone(palette);
    else if (meta.assetType === 'droneship') built = buildDroneship(palette, meta.positionMode === 'dynamic', meta.contactAltM);
    else built = buildStrongbackPad(palette);
    buildPalette = null;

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
