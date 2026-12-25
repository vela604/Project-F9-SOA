/**
 * S16/S22/M1-FIX-3/ZADS-5C Earth, Rayleigh/Mie Daytime Sky Dome, Atmospheric Haze & Curved Ocean Cap.
 *
 * Adds a smooth procedural Rayleigh/Mie daytime Sky Dome (cobalt zenith -> cerulean mid-sky ->
 * warm sunlit horizon haze + high-altitude cirrus bands + solar glow) paired with distance
 * atmospheric FogExp2 (driven by camera altitude), a WGS84-curved ocean cap centred under the
 * focus body, shader-composited Earth (day albedo + per-pixel night lights + clouds), daytime-
 * safe stars and physically grounded sun/eclipse/hemisphere lighting.
 */

import { EARTH } from '../config/constants.js';
import { createPrng } from '../math/prng.js';
import {
  earthRotationAngle,
  ecefToGeodetic,
  eciToEcef,
  geodeticToEcef,
  ecefToEci,
  siteEciPosition,
} from '../frames/frames.js';
import { moonDirection, sunDirection } from '../world/ephemeris.js';
import { measureBody } from '../sim/events.js';
import { resolveQuality, QUALITY_PRESETS } from './quality.js';
import { createEarthTextures, createCloudTexture } from './textures.js';

const STAR_DISTANCE = 3e8;
const SUN_DISTANCE = 2.5e8;
const SUN_LIGHT_DISTANCE = 220;
const SUN_LIGHT_SHADOW_EXTENT = 70;
const SUN_LIGHT_SHADOW_FAR = 600;
const SUN_LIGHT_INTENSITY = 3.2;
const SPACE_BACKGROUND = [0x04 / 255, 0x07 / 255, 0x0d / 255];
const DAY_SKY_BACKGROUND = [0x4c / 255, 0x89 / 255, 0xd1 / 255];
const SKY_TRANSITION_ALTITUDE_M = 18000;
const SKY_DOME_RADIUS_M = 180e3;
const SUN_RADIUS = 5e6;
const MOON_DISTANCE = 2.2e8;
const MOON_RADIUS = 1.4e6;
const GROUND_ALTITUDE_M = 150e3;
const GROUND_PATCH_M = 240e3;
const PAD_RADIUS_M = 950;
const NEAREST_LAND_MAX_M = 35000;
const ATMOSPHERE_SCALE = 1.018;
const DEG_RAD = Math.PI / 180;
const OCEAN_ALT_M = -0.2;
const HORIZON_FADE_ALTITUDE_M = 120000;
const ECLIPSE_PENUMBRA_M = 35000;
const HAZE_DENSITY = 0.00014;
const TWO_PI = Math.PI * 2;

const isFiniteNumber = (x) => typeof x === 'number' && Number.isFinite(x);
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);

/**
 * Pure zero-dependency curved ocean cap builder. A disc of `maxRadiusM` whose vertices follow the
 * exact spherical curvature drop `y = -(R - sqrt(R^2 - r^2))` and radial spacing `r = maxR * t^2`
 * so vertices are dense near the pads (0-15 km) and still reach the 120 km horizon in one draw
 * call (~1,150 vertices, indexed).
 */
export function buildCurvedOceanGeometry(
  THREE,
  { maxRadiusM = GROUND_PATCH_M / 2, rings = 24, sectors = 48, radiusM = EARTH.a } = {},
) {
  if (!THREE) throw new TypeError('buildCurvedOceanGeometry: THREE must be injected');
  const ringCount = Math.max(1, Math.floor(rings));
  const sectorCount = Math.max(3, Math.floor(sectors));
  const maxR = Math.max(1, maxRadiusM);
  const R = Math.max(1, radiusM);
  const vertexCount = 1 + ringCount * sectorCount;
  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);

  // Centre vertex (r = 0): tangent-plane origin, outward normal straight up.
  positions[0] = 0;
  positions[1] = 0;
  positions[2] = 0;
  normals[0] = 0;
  normals[1] = 1;
  normals[2] = 0;
  uvs[0] = 0.5;
  uvs[1] = 0.5;

  for (let i = 1; i <= ringCount; i += 1) {
    const t = i / ringCount;
    const r = maxR * t * t;
    const drop = R - Math.sqrt(Math.max(0, R * R - r * r));
    const y = -drop;
    const ny = (R + y) / R;
    for (let j = 0; j < sectorCount; j += 1) {
      const phi = (TWO_PI * j) / sectorCount;
      const x = r * Math.cos(phi);
      const z = r * Math.sin(phi);
      const idx = 1 + (i - 1) * sectorCount + j;
      positions[idx * 3 + 0] = x;
      positions[idx * 3 + 1] = y;
      positions[idx * 3 + 2] = z;
      normals[idx * 3 + 0] = x / R;
      normals[idx * 3 + 1] = ny;
      normals[idx * 3 + 2] = z / R;
      uvs[idx * 2 + 0] = 0.5 + x / (2 * maxR);
      uvs[idx * 2 + 1] = 0.5 + z / (2 * maxR);
    }
  }

  const triangles = sectorCount * (1 + 2 * (ringCount - 1));
  const indices = vertexCount > 65535 ? new Uint32Array(triangles * 3) : new Uint16Array(triangles * 3);
  let ptr = 0;
  // Centre fan (first ring), CCW from above (+Y).
  for (let j = 0; j < sectorCount; j += 1) {
    const aNext = 1 + ((j + 1) % sectorCount);
    const a = 1 + j;
    indices[ptr++] = 0;
    indices[ptr++] = aNext;
    indices[ptr++] = a;
  }
  // Ring-to-ring quads.
  for (let i = 1; i < ringCount; i += 1) {
    const innerBase = 1 + (i - 1) * sectorCount;
    const outerBase = 1 + i * sectorCount;
    for (let j = 0; j < sectorCount; j += 1) {
      const jNext = (j + 1) % sectorCount;
      const a = innerBase + j;
      const aNext = innerBase + jNext;
      const b = outerBase + j;
      const bNext = outerBase + jNext;
      indices[ptr++] = a;
      indices[ptr++] = bNext;
      indices[ptr++] = b;
      indices[ptr++] = a;
      indices[ptr++] = aNext;
      indices[ptr++] = bNext;
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  // Three.js r170 BufferGeometry.setIndex() only auto-wraps plain Arrays; raw TypedArrays are
  // assigned as-is and leave geometry.index.array undefined, crashing the WebGL2 backend.
  const IndexAttr = vertexCount > 65535
    ? (THREE.Uint32BufferAttribute ?? THREE.BufferAttribute)
    : (THREE.Uint16BufferAttribute ?? THREE.BufferAttribute);
  if (IndexAttr) {
    geometry.setIndex?.(new IndexAttr(indices, 1));
  } else {
    geometry.setIndex?.(Array.from(indices));
  }
  return geometry;
}

const ATMOSPHERE_VERTEX = `
varying vec3 vWorldNormal;
varying vec3 vWorldPosition;
#include <common>
#include <logdepthbuf_pars_vertex>
void main() {
  vWorldNormal = normalize(mat3(modelMatrix) * normal);
  vWorldPosition = (modelMatrix * vec4(position, 1.0)).xyz;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  #include <logdepthbuf_vertex>
}
`;

const ATMOSPHERE_FRAGMENT = `
uniform vec3 uSunDir;
varying vec3 vWorldNormal;
varying vec3 vWorldPosition;
#include <common>
#include <logdepthbuf_pars_fragment>
void main() {
  #include <logdepthbuf_fragment>
  vec3 n = normalize(vWorldNormal);
  vec3 sunDir = normalize(uSunDir);
  vec3 viewDir = normalize(cameraPosition - vWorldPosition);
  float sun = max(dot(n, sunDir), 0.0);
  float rim = pow(1.0 - abs(dot(n, viewDir)), 2.2);
  float day = smoothstep(-0.10, 0.18, dot(n, sunDir));
  float terminator = 1.0 - smoothstep(0.0, 0.24, abs(dot(n, sunDir)));
  vec3 dayColor = vec3(0.28, 0.58, 1.0);
  vec3 sunsetColor = vec3(1.0, 0.45, 0.16);
  vec3 nightColor = vec3(0.02, 0.03, 0.08);
  vec3 color = mix(dayColor, sunsetColor, terminator * 0.85);
  color = mix(nightColor, color, day);
  float alpha = (0.10 + 0.72 * sun) * (0.35 + 0.65 * rim);
  gl_FragColor = vec4(color, alpha * 0.9);
}
`;

const SKYDOME_VERTEX = `
varying vec3 vLocalDir;
#include <common>
#include <logdepthbuf_pars_vertex>
void main() {
  vLocalDir = normalize(position);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  #include <logdepthbuf_vertex>
}
`;

// Realistic Florida coastal daytime sky gradient + subtle sun glow + soft cirrus clouds.
const SKYDOME_FRAGMENT = `
uniform vec3 uSunLocal;
uniform float uOpacity;
varying vec3 vLocalDir;
#include <common>
#include <logdepthbuf_pars_fragment>
void main() {
  #include <logdepthbuf_fragment>
  vec3 d = normalize(vLocalDir);
  float h = clamp(d.y, 0.0, 1.0);
  vec3 zenith = vec3(0.11, 0.30, 0.62);
  vec3 midSky = vec3(0.32, 0.58, 0.88);
  vec3 horizon = vec3(0.76, 0.87, 0.96);
  vec3 col = mix(horizon, midSky, smoothstep(0.0, 0.24, h));
  col = mix(col, zenith, smoothstep(0.20, 0.88, h));
  // Subtle warm solar halo
  float sunDot = max(dot(d, normalize(uSunLocal)), 0.0);
  col += vec3(1.0, 0.92, 0.76) * pow(sunDot, 24.0) * 0.35;
  col += vec3(0.95, 0.88, 0.78) * pow(sunDot, 4.0) * 0.08;
  // Soft wispy high-altitude clouds above horizon
  float band = sin(d.x * 11.0 + d.z * 7.0) * cos(d.z * 14.0 - d.x * 5.0);
  float cloud = smoothstep(0.35, 0.88, band * 0.5 + 0.5) * smoothstep(0.04, 0.22, h) * (1.0 - smoothstep(0.45, 0.85, h));
  col = mix(col, vec3(0.95, 0.97, 1.0), cloud * 0.28);
  gl_FragColor = vec4(col, uOpacity);
}
`;

// Shader-composited Earth: day albedo + per-pixel night lights + cloud layer (no intersecting sphere).
const EARTH_VERTEX = `
varying vec2 vUv;
varying vec3 vWorldNormal;
#include <common>
#include <logdepthbuf_pars_vertex>
void main() {
  vUv = uv;
  vWorldNormal = normalize(mat3(modelMatrix) * normal);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  #include <logdepthbuf_vertex>
}
`;

const EARTH_FRAGMENT = `
uniform sampler2D uDayMap;
uniform sampler2D uNightMap;
uniform sampler2D uCloudMap;
uniform float uHasDayMap;
uniform float uHasNightMap;
uniform float uHasCloudMap;
uniform float uCloudsEnabled;
uniform float uCloudOffset;
uniform vec3 uSunDir;
varying vec2 vUv;
varying vec3 vWorldNormal;
#include <common>
#include <logdepthbuf_pars_fragment>
void main() {
  #include <logdepthbuf_fragment>
  vec3 n = normalize(vWorldNormal);
  vec3 sunDir = normalize(uSunDir);
  float ndotl = dot(n, sunDir);
  vec3 daySample = texture2D(uDayMap, vUv).rgb;
  vec3 dayAlbedo = mix(vec3(0.05, 0.14, 0.28), daySample, uHasDayMap);
  vec2 cloudUv = vec2(fract(vUv.x + uCloudOffset), vUv.y);
  vec4 cloudSample = texture2D(uCloudMap, cloudUv);
  float cloudAlpha = uCloudsEnabled * uHasCloudMap * cloudSample.a * 0.78;
  dayAlbedo = mix(dayAlbedo, vec3(0.96, 0.98, 1.0), cloudAlpha);
  float dayLit = smoothstep(-0.08, 0.22, ndotl) * (0.14 + 0.92 * max(ndotl, 0.0));
  vec3 dayColor = dayAlbedo * dayLit;
  vec3 nightSample = texture2D(uNightMap, vUv).rgb;
  float nightMask = smoothstep(0.08, -0.20, ndotl);
  vec3 nightColor = nightSample * uHasNightMap * nightMask * (1.0 - cloudAlpha * 0.6) * 1.35;
  gl_FragColor = vec4(dayColor + nightColor, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

function createCoastalTerrainTexture(THREE) {
  if (typeof document === 'undefined' || !document.createElement || !THREE.CanvasTexture) return null;
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 512;
  const ctx = c.getContext?.('2d');
  if (!ctx) return null;
  ctx.fillStyle = '#47573e';
  ctx.fillRect(0, 0, 512, 512);
  let s = 4242;
  for (let i = 0; i < 18000; i += 1) {
    s = (s * 1664525 + 1013904223) >>> 0;
    const x = s & 511;
    s = (s * 1664525 + 1013904223) >>> 0;
    const y = s & 511;
    const pick = s & 7;
    ctx.fillStyle = pick === 0
      ? 'rgba(136, 128, 102, 0.28)'
      : pick < 3
        ? 'rgba(56, 72, 45, 0.30)'
        : 'rgba(84, 100, 68, 0.24)';
    ctx.fillRect(x, y, 3, 3);
  }
  const tex = new THREE.CanvasTexture(c);
  if (THREE.SRGBColorSpace !== undefined) tex.colorSpace = THREE.SRGBColorSpace;
  if (THREE.RepeatWrapping !== undefined) {
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat?.set?.(14, 14);
  }
  tex.needsUpdate = true;
  return tex;
}

function loadExternalTexture(THREE, url) {
  if (!url || !THREE.TextureLoader) return null;
  try {
    const tex = new THREE.TextureLoader().load(url);
    if (THREE.SRGBColorSpace !== undefined) tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  } catch {
    return null;
  }
}

export function createEarthSky({ THREE, scene, quality = 'medium', ephemeris = null, sites = null, earthTextureUrl = null, earthNightUrl = null, cloudsTextureUrl = null } = {}) {
  if (!THREE) throw new TypeError('createEarthSky: THREE must be injected');
  if (!scene) throw new TypeError('createEarthSky: pass a Three.js scene');
  let q = typeof quality === 'string' ? resolveQuality(quality) : { ...QUALITY_PRESETS.medium, ...quality };
  const eph = ephemeris;
  let localSolarHour = null;

  const earthGroup = new THREE.Group();
  earthGroup.name = 'earth';
  const earthGeometry = new THREE.SphereGeometry(EARTH.a, q.earthSegments, Math.max(8, Math.round(q.earthSegments / 2)));

  const earthWidth = isFiniteNumber(q.earthTexWidth) ? q.earthTexWidth : 1024;
  const earthTextures = createEarthTextures(THREE, { width: earthWidth, height: Math.round(earthWidth / 2) });
  let texture = earthTextures.map;
  const loadedDay = loadExternalTexture(THREE, earthTextureUrl);
  if (loadedDay) texture = loadedDay;
  const hasExternalEarthTex = Boolean(earthTextureUrl && texture && texture !== earthTextures.map);
  let nightTexture = loadExternalTexture(THREE, earthNightUrl);
  const cloudWidth = isFiniteNumber(q.earthTexWidth) ? q.earthTexWidth : 1024;
  const cloudTextures = createCloudTexture(THREE, { width: cloudWidth, height: Math.round(cloudWidth / 2) });
  let cloudMap = cloudTextures.map;
  const loadedClouds = loadExternalTexture(THREE, cloudsTextureUrl);
  if (loadedClouds) cloudMap = loadedClouds;
  const nightMap = nightTexture ?? earthTextures.emissiveMap ?? null;

  const earthUniforms = {
    uDayMap: { value: texture ?? null },
    uNightMap: { value: nightMap },
    uCloudMap: { value: cloudMap ?? null },
    uHasDayMap: { value: texture ? 1 : 0 },
    uHasNightMap: { value: nightMap ? 1 : 0 },
    uHasCloudMap: { value: cloudMap ? 1 : 0 },
    uCloudsEnabled: { value: q.clouds !== false ? 1 : 0 },
    uCloudOffset: { value: 0 },
    uSunDir: { value: new THREE.Vector3(0, 1, 0) },
  };

  const usingEarthShader = typeof THREE.ShaderMaterial === 'function';
  let earthMaterial;
  if (usingEarthShader) {
    earthMaterial = new THREE.ShaderMaterial({
      uniforms: earthUniforms,
      vertexShader: EARTH_VERTEX,
      fragmentShader: EARTH_FRAGMENT,
      fog: false,
    });
  } else if (texture) {
    earthMaterial = new THREE.MeshStandardMaterial({
      map: texture,
      roughnessMap: hasExternalEarthTex ? null : (earthTextures.roughnessMap ?? null),
      emissiveMap: nightMap,
      emissive: nightTexture ? 0xffffff : 0xffb347,
      emissiveIntensity: nightTexture ? 0.6 : 0.35,
      roughness: 1,
      metalness: 0.02,
    });
  } else {
    earthMaterial = new THREE.MeshStandardMaterial({ color: 0x0b1e36, roughness: 0.92, metalness: 0.02 });
  }
  const earth = new THREE.Mesh(earthGeometry, earthMaterial);
  earth.name = 'earth-sphere';
  earth.receiveShadow = q.shadows;
  earthGroup.add(earth);
  earthGroup.scale.set(1, EARTH.b / EARTH.a, 1);
  scene.add(earthGroup);

  // ZADS-5C: zero-geometry cloud compatibility handle (clouds live in the Earth shader).
  const clouds = new THREE.Group();
  clouds.name = 'clouds';
  clouds.visible = q.clouds !== false;
  earthGroup.add(clouds);

  // Orbital atmosphere limb shell.
  const atmosphereUniforms = { uSunDir: { value: new THREE.Vector3(0, 1, 0) } };
  const atmosphereMaterial = new THREE.ShaderMaterial({
    uniforms: atmosphereUniforms,
    vertexShader: ATMOSPHERE_VERTEX,
    fragmentShader: ATMOSPHERE_FRAGMENT,
    transparent: true,
    depthWrite: false,
    fog: false,
    blending: THREE.AdditiveBlending,
    side: THREE.BackSide !== undefined ? THREE.BackSide : undefined,
  });
  const atmosphereGeometry = new THREE.SphereGeometry(EARTH.a * ATMOSPHERE_SCALE, q.earthSegments, Math.max(8, Math.round(q.earthSegments / 2)));
  const atmosphere = new THREE.Mesh(atmosphereGeometry, atmosphereMaterial);
  atmosphere.name = 'atmosphere';
  atmosphere.visible = q.atmosphere;
  earthGroup.add(atmosphere);

  // M1-FIX-3 Daytime Sky Dome (aligned to local Up, smoothly fades out in space).
  const skyDomeUniforms = {
    uSunLocal: { value: new THREE.Vector3(0.4, 0.7, 0.5) },
    uOpacity: { value: 0 },
  };
  const skyDomeMaterial = new THREE.ShaderMaterial({
    uniforms: skyDomeUniforms,
    vertexShader: SKYDOME_VERTEX,
    fragmentShader: SKYDOME_FRAGMENT,
    transparent: true,
    depthWrite: false,
    fog: false,
    side: THREE.BackSide !== undefined ? THREE.BackSide : undefined,
  });
  const skyDomeGeometry = new THREE.SphereGeometry(SKY_DOME_RADIUS_M, 32, 18);
  const skyDome = new THREE.Mesh(skyDomeGeometry, skyDomeMaterial);
  skyDome.name = 'daytime-sky-dome';
  skyDome.visible = false;
  scene.add(skyDome);

  // Deterministic stars.
  const starRng = createPrng('s16-starfield');
  const starPositions = new Float32Array(q.starsCount * 3);
  const starScratch = new Float64Array(3);
  for (let i = 0; i < q.starsCount; i += 1) {
    starRng.unitVec3(starScratch);
    starPositions[i * 3 + 0] = starScratch[0] * STAR_DISTANCE;
    starPositions[i * 3 + 1] = starScratch[1] * STAR_DISTANCE;
    starPositions[i * 3 + 2] = starScratch[2] * STAR_DISTANCE;
  }
  const starGeometry = new THREE.BufferGeometry();
  starGeometry.setAttribute('position', new THREE.Float32BufferAttribute(starPositions, 3));
  const starsMaterial = new THREE.PointsMaterial({
    color: 0xdfe8ff,
    size: 1.2,
    sizeAttenuation: false,
    transparent: true,
    opacity: 1,
    depthWrite: false,
    fog: false,
  });
  const stars = new THREE.Points(starGeometry, starsMaterial);
  stars.name = 'stars';
  scene.add(stars);

  // Lights: warm sunlight key + crisp sky/ground bounce + subtle rim fill.
  const sunLight = new THREE.DirectionalLight(0xfff6e8, SUN_LIGHT_INTENSITY);
  sunLight.name = 'sun-light';
  sunLight.castShadow = q.shadows;
  if (sunLight.shadow?.mapSize?.set) sunLight.shadow.mapSize.set(q.shadowMapSize, q.shadowMapSize);
  if (sunLight.shadow?.camera) {
    Object.assign(sunLight.shadow.camera, {
      left: -SUN_LIGHT_SHADOW_EXTENT,
      right: SUN_LIGHT_SHADOW_EXTENT,
      top: SUN_LIGHT_SHADOW_EXTENT,
      bottom: -SUN_LIGHT_SHADOW_EXTENT,
      near: 1,
      far: SUN_LIGHT_SHADOW_FAR,
    });
    sunLight.shadow.camera.updateProjectionMatrix?.();
  }
  scene.add(sunLight);
  const hemisphere = new THREE.HemisphereLight(0xb8d9fa, 0x4f564c, 1.05);
  hemisphere.name = 'hemisphere-fill';
  scene.add(hemisphere);
  scene.add(new THREE.AmbientLight(0xdce8f8, 0.22));

  // Sun and moon discs.
  const sun = new THREE.Mesh(
    new THREE.SphereGeometry(SUN_RADIUS, 24, 12),
    new THREE.MeshBasicMaterial({ color: 0xfff2c4 }),
  );
  sun.name = 'sun-disc';
  scene.add(sun);
  const moon = new THREE.Mesh(
    new THREE.SphereGeometry(MOON_RADIUS, 24, 12),
    new THREE.MeshStandardMaterial({ color: 0xb9c2cf, roughness: 0.9, metalness: 0 }),
  );
  moon.name = 'moon-disc';
  scene.add(moon);

  // Local curved ocean cap & Cape Canaveral coastal terrain patch.
  const groundGroup = new THREE.Group();
  groundGroup.name = 'local-ground';
  groundGroup.visible = false;
  const waterMaterial = new THREE.MeshStandardMaterial({
    color: 0x164a78,
    roughness: 0.24,
    metalness: 0.18,
    transparent: true,
    opacity: 0.95,
  });
  const groundGeometry = buildCurvedOceanGeometry(THREE);
  const ocean = new THREE.Mesh(groundGeometry, waterMaterial);
  ocean.name = 'ocean-patch';
  ocean.receiveShadow = q.shadows;
  groundGroup.add(ocean);

  const terrainTex = createCoastalTerrainTexture(THREE);
  const padMaterial = new THREE.MeshStandardMaterial({
    color: terrainTex ? 0xffffff : 0x4c5b42,
    map: terrainTex ?? null,
    roughness: 0.92,
    metalness: 0.04,
  });
  const padGeometry = new THREE.CircleGeometry(PAD_RADIUS_M, 48);
  if (padGeometry.rotateX) padGeometry.rotateX(-Math.PI / 2);
  const pad = new THREE.Mesh(padGeometry, padMaterial);
  pad.name = 'pad-marker';
  pad.position.y = -0.35;
  pad.receiveShadow = q.shadows;
  groundGroup.add(pad);
  scene.add(groundGroup);

  const fog = typeof THREE.FogExp2 === 'function' ? new THREE.FogExp2(0xc2dcf2, 0) : null;

  const sunDirectionRender = new Float64Array(3);
  const moonDirectionRender = new Float64Array(3);
  const ZERO_ECI = Object.freeze([0, 0, 0]);
  const _earthRender = new Float64Array(3);
  const _sunEci = new Float64Array(3);
  const _moonEci = new Float64Array(3);
  const _siteEci = new Float64Array(3);
  const _siteRender = new Float64Array(3);
  const _candEci = new Float64Array(3);
  const _landEci = new Float64Array(3);
  const _siteUp = new Float64Array(3);
  const _up = new Float64Array(3);
  const _upEci = new Float64Array(3);
  const _eastEci = new Float64Array(3);
  const _northEci = new Float64Array(3);
  const _overrideUpR = new Float64Array(3);
  const _overrideEastR = new Float64Array(3);
  const _overrideNorthR = new Float64Array(3);
  const _eciEcef = new Float64Array(3);
  const _lla = new Float64Array(3);
  const _seaEcef = new Float64Array(3);
  const _seaEci = new Float64Array(3);
  const _seaRender = new Float64Array(3);
  const _seaUp = new Float64Array(3);
  const _eastRender = new Float64Array(3);
  const _northRender = new Float64Array(3);
  const _threeUp = THREE.Vector3 ? new THREE.Vector3(0, 1, 0) : null;
  const _threeTarget = THREE.Vector3 ? new THREE.Vector3(0, 1, 0) : null;
  const _threeEast = THREE.Vector3 ? new THREE.Vector3(1, 0, 0) : null;
  const _threeNorth = THREE.Vector3 ? new THREE.Vector3(0, 0, 1) : null;
  const _basisMatrix = typeof THREE.Matrix4 === 'function' ? new THREE.Matrix4() : null;

  function setLocalSolarHour(hour) {
    if (hour === null || hour === undefined) {
      localSolarHour = null;
      return null;
    }
    if (!isFiniteNumber(hour)) throw new TypeError('setLocalSolarHour: hour must be a finite number or null');
    localSolarHour = ((hour % 24) + 24) % 24;
    return localSolarHour;
  }

  function getLocalSolarHour() {
    return localSolarHour;
  }

  /** Rotate the sun to a requested local solar hour (0-24) at the active pad. */
  function writeSolarOverride(site, theta, origin) {
    if (!origin || typeof origin.eciDirToRenderDir !== 'function') return;
    siteEciPosition(_siteEci, site.frame, theta);
    const rLen = Math.hypot(_siteEci[0], _siteEci[1], _siteEci[2]) || 1;
    _upEci[0] = _siteEci[0] / rLen;
    _upEci[1] = _siteEci[1] / rLen;
    _upEci[2] = _siteEci[2] / rLen;
    // East = north-pole x up, north = up x east (ECI +Z is the spin pole).
    _eastEci[0] = -_upEci[1];
    _eastEci[1] = _upEci[0];
    _eastEci[2] = 0;
    const eLen = Math.hypot(_eastEci[0], _eastEci[1], _eastEci[2]);
    if (eLen > 1e-9) {
      _eastEci[0] /= eLen; _eastEci[1] /= eLen; _eastEci[2] /= eLen;
    } else {
      _eastEci[0] = 1; _eastEci[1] = 0; _eastEci[2] = 0;
    }
    _northEci[0] = _upEci[1] * _eastEci[2] - _upEci[2] * _eastEci[1];
    _northEci[1] = _upEci[2] * _eastEci[0] - _upEci[0] * _eastEci[2];
    _northEci[2] = _upEci[0] * _eastEci[1] - _upEci[1] * _eastEci[0];
    origin.eciDirToRenderDir(_overrideUpR, _upEci);
    origin.eciDirToRenderDir(_overrideEastR, _eastEci);
    origin.eciDirToRenderDir(_overrideNorthR, _northEci);
    const latRad = Number.isFinite(site.frame?.lat) ? site.frame.lat : 28.5 * DEG_RAD;
    const declRad = 10 * DEG_RAD;
    const hourAngle = ((localSolarHour - 12) / 24) * Math.PI * 2;
    const sinLat = Math.sin(latRad);
    const cosLat = Math.cos(latRad);
    const sinDecl = Math.sin(declRad);
    const cosDecl = Math.cos(declRad);
    const sinH = Math.sin(hourAngle);
    const cosH = Math.cos(hourAngle);
    const upComp = sinLat * sinDecl + cosLat * cosDecl * cosH;
    const eastComp = -cosDecl * sinH;
    const northComp = cosLat * sinDecl - sinLat * cosDecl * cosH;
    for (let i = 0; i < 3; i += 1) {
      sunDirectionRender[i] = _overrideEastR[i] * eastComp
        + _overrideNorthR[i] * northComp
        + _overrideUpR[i] * upComp;
    }
    const len = Math.hypot(sunDirectionRender[0], sunDirectionRender[1], sunDirectionRender[2]) || 1;
    for (let i = 0; i < 3; i += 1) sunDirectionRender[i] /= len;
    // ZADS-5C-HOTFIX: keep _sunEci in sync with the override so the eclipse check
    // cannot extinguish local noon when the real ephemeris has Florida at night.
    _sunEci[0] = sunDirectionRender[0];
    _sunEci[1] = -sunDirectionRender[2];
    _sunEci[2] = sunDirectionRender[1];
  }

  function pickSite() {
    if (!sites?.get) return null;
    if (sites.has?.('launch-f9-fl')) return sites.get('launch-f9-fl');
    return sites.sites?.[0] ?? null;
  }

  function findNearestLandSite(focusBody, theta) {
    if (!Array.isArray(sites?.sites)) return null;
    let best = null;
    let bestDist = NEAREST_LAND_MAX_M;
    for (const candidate of sites.sites) {
      if (candidate.type !== 'launchPad' && candidate.type !== 'landingZone') continue;
      siteEciPosition(_candEci, candidate.frame, theta);
      const d = Math.hypot(
        _candEci[0] - focusBody.r[0],
        _candEci[1] - focusBody.r[1],
        _candEci[2] - focusBody.r[2],
      );
      if (d < bestDist) {
        bestDist = d;
        best = candidate;
        _landEci[0] = _candEci[0];
        _landEci[1] = _candEci[1];
        _landEci[2] = _candEci[2];
      }
    }
    return best;
  }

  function setQuality(next = {}) {
    q = { ...q, ...next };
    atmosphere.visible = q.atmosphere;
    clouds.visible = q.clouds !== false;
    if (earthUniforms.uCloudsEnabled?.value !== undefined) {
      earthUniforms.uCloudsEnabled.value = clouds.visible ? 1 : 0;
    }
    sunLight.castShadow = q.shadows;
    earth.receiveShadow = q.shadows;
    ocean.receiveShadow = q.shadows;
    pad.receiveShadow = q.shadows;
    if (!q.ocean) groundGroup.visible = false;
    return { ...q };
  }

  function update(sim, focusBody, origin, options = {}) {
    const tick = sim?.state?.tick ?? 0;
    const theta = earthRotationAngle(tick, sim?.state?.theta0 ?? 0);
    origin.eciToRenderPos(_earthRender, ZERO_ECI);
    earthGroup.position.set(_earthRender[0], _earthRender[1], _earthRender[2]);
    earthGroup.rotation.y = theta;
    clouds.rotation.y = theta * 0.02;
    if (earthUniforms.uCloudOffset?.value !== undefined) {
      earthUniforms.uCloudOffset.value = (theta * 0.02) / TWO_PI;
    }
    const cloudsVisible = Boolean(q.clouds !== false && clouds.visible);
    if (earthUniforms.uCloudsEnabled?.value !== undefined) {
      earthUniforms.uCloudsEnabled.value = cloudsVisible ? 1 : 0;
    }

    const site = pickSite();
    let solarOverrideActive = false;
    if (localSolarHour !== null && site) {
      writeSolarOverride(site, theta, origin);
      solarOverrideActive = true;
    } else if (eph) {
      sunDirection(_sunEci, eph, tick);
    } else {
      _sunEci[0] = 1; _sunEci[1] = 0; _sunEci[2] = 0;
    }
    if (eph) {
      moonDirection(_moonEci, eph, tick);
    } else {
      _moonEci[0] = -1; _moonEci[1] = 0; _moonEci[2] = 0;
    }
    if (!solarOverrideActive) origin.eciDirToRenderDir(sunDirectionRender, _sunEci);
    origin.eciDirToRenderDir(moonDirectionRender, _moonEci);

    sunLight.position.set(
      sunDirectionRender[0] * SUN_LIGHT_DISTANCE,
      sunDirectionRender[1] * SUN_LIGHT_DISTANCE,
      sunDirectionRender[2] * SUN_LIGHT_DISTANCE,
    );
    sunLight.target?.position?.set?.(0, 0, 0);
    sun.position.set(sunDirectionRender[0] * SUN_DISTANCE, sunDirectionRender[1] * SUN_DISTANCE, sunDirectionRender[2] * SUN_DISTANCE);
    moon.position.set(moonDirectionRender[0] * MOON_DISTANCE, moonDirectionRender[1] * MOON_DISTANCE, moonDirectionRender[2] * MOON_DISTANCE);
    if (atmosphereUniforms.uSunDir.value?.set) {
      atmosphereUniforms.uSunDir.value.set(sunDirectionRender[0], sunDirectionRender[1], sunDirectionRender[2]);
    }
    if (earthUniforms.uSunDir.value?.set) {
      earthUniforms.uSunDir.value.set(sunDirectionRender[0], sunDirectionRender[1], sunDirectionRender[2]);
    }

    const altitude = focusBody ? measureBody(sim, focusBody).altitudeM : Infinity;
    const planetMode = Boolean(options.planetMode);
    const camAlt = isFiniteNumber(options.cameraAltitudeM) ? options.cameraAltitudeM : altitude;
    const effAlt = Math.max(0, isFiniteNumber(camAlt) ? camAlt : (isFiniteNumber(altitude) ? altitude : Infinity));
    atmosphere.visible = q.atmosphere;

    if (focusBody) origin.localUpRender(_up, focusBody.r, theta);
    else { _up[0] = 0; _up[1] = 1; _up[2] = 0; }

    const sunUp = _up[0] * sunDirectionRender[0] + _up[1] * sunDirectionRender[1] + _up[2] * sunDirectionRender[2];
    const dayFactor = clamp01(sunUp * 2.2 + 0.45);
    const atmoFactor = Number.isFinite(effAlt) ? Math.exp(-effAlt / SKY_TRANSITION_ALTITUDE_M) : 0;
    const skyBlend = dayFactor * atmoFactor;

    // Local curved ocean cap & nearest coastal land patch.
    if (!planetMode && focusBody && altitude < GROUND_ALTITUDE_M) {
      eciToEcef(_eciEcef, focusBody.r, theta);
      ecefToGeodetic(_lla, _eciEcef);
      geodeticToEcef(_seaEcef, _lla[0], _lla[1], OCEAN_ALT_M);
      ecefToEci(_seaEci, _seaEcef, theta);
      origin.eciToRenderPos(_seaRender, _seaEci);
      origin.localUpRender(_seaUp, _seaEci, theta);
      ocean.position.set(_seaRender[0], _seaRender[1], _seaRender[2]);
      if (ocean.quaternion?.setFromUnitVectors && THREE.Vector3) {
        _threeUp?.set(0, 1, 0);
        _threeTarget?.set(_seaUp[0], _seaUp[1], _seaUp[2]);
        ocean.quaternion.setFromUnitVectors(_threeUp, _threeTarget);
      }

      const land = findNearestLandSite(focusBody, theta);
      if (land) {
        origin.eciToRenderPos(_siteRender, _landEci);
        origin.localUpRender(_siteUp, _landEci, theta);
        pad.position.set(
          _siteRender[0] - _siteUp[0] * 0.35,
          _siteRender[1] - _siteUp[1] * 0.35,
          _siteRender[2] - _siteUp[2] * 0.35,
        );
        if (pad.quaternion?.setFromUnitVectors && THREE.Vector3) {
          _threeUp?.set(0, 1, 0);
          _threeTarget?.set(_siteUp[0], _siteUp[1], _siteUp[2]);
          pad.quaternion.setFromUnitVectors(_threeUp, _threeTarget);
        }
        pad.visible = true;
      } else {
        pad.visible = false;
      }
    } else if (!planetMode && focusBody) {
      pad.visible = false;
    }

    if (planetMode) {
      skyDome.visible = false;
      skyDomeUniforms.uOpacity.value = 0;
      groundGroup.visible = false;
      if (fog) fog.density = 0;
      scene.fog = null;
      starsMaterial.opacity = 1;
      stars.visible = true;
      const background = scene.background;
      if (background && typeof background.setRGB === 'function') {
        background.setRGB(SPACE_BACKGROUND[0], SPACE_BACKGROUND[1], SPACE_BACKGROUND[2]);
      }
    } else {
      groundGroup.visible = Boolean(q.ocean && altitude < GROUND_ALTITUDE_M);

      // Local geodetic horizon basis in render space (pole is render +Y).
      const ux = _up[0], uy = _up[1], uz = _up[2];
      let ex = uz;
      let ey = 0;
      let ez = -ux;
      const eLen = Math.hypot(ex, ey, ez);
      if (eLen > 1e-9) {
        ex /= eLen; ey /= eLen; ez /= eLen;
      } else {
        ex = 1; ey = 0; ez = 0;
      }
      // north = up x east
      const nx = uy * ez - uz * ey;
      const ny = uz * ex - ux * ez;
      const nz = ux * ey - uy * ex;
      _eastRender[0] = ex; _eastRender[1] = ey; _eastRender[2] = ez;
      _northRender[0] = nx; _northRender[1] = ny; _northRender[2] = nz;

      if (_basisMatrix && _threeEast && _threeUp && _threeNorth && skyDome.quaternion?.setFromRotationMatrix) {
        _threeEast.set(ex, ey, ez);
        _threeUp.set(ux, uy, uz);
        _threeNorth.set(-nx, -ny, -nz);
        _basisMatrix.makeBasis(_threeEast, _threeUp, _threeNorth);
        skyDome.quaternion.setFromRotationMatrix(_basisMatrix);
      } else if (skyDome.quaternion?.setFromUnitVectors && _threeUp && _threeTarget) {
        _threeUp.set(0, 1, 0);
        _threeTarget.set(ux, uy, uz);
        skyDome.quaternion.setFromUnitVectors(_threeUp, _threeTarget);
      }

      const sunLocalX = sunDirectionRender[0] * ex + sunDirectionRender[1] * ey + sunDirectionRender[2] * ez;
      const sunLocalY = sunDirectionRender[0] * ux + sunDirectionRender[1] * uy + sunDirectionRender[2] * uz;
      const sunLocalZ = -(sunDirectionRender[0] * nx + sunDirectionRender[1] * ny + sunDirectionRender[2] * nz);
      const sunLocalLen = Math.hypot(sunLocalX, sunLocalY, sunLocalZ) || 1;
      if (skyDomeUniforms.uSunLocal.value?.set) {
        skyDomeUniforms.uSunLocal.value.set(sunLocalX / sunLocalLen, sunLocalY / sunLocalLen, sunLocalZ / sunLocalLen);
      }

      skyDome.visible = Boolean(q.atmosphere && skyBlend > 0.04);
      skyDomeUniforms.uOpacity.value = skyBlend;
      starsMaterial.opacity = clamp01(1 - skyBlend * 1.6);
      stars.visible = starsMaterial.opacity > 0.02;

      if (fog) {
        const hazeDensity = skyBlend > 0.05 ? HAZE_DENSITY * skyBlend : 0;
        fog.density = hazeDensity;
        scene.fog = hazeDensity > 0 ? fog : null;
      } else {
        scene.fog = null;
      }
      const background = scene.background;
      if (background && typeof background.setRGB === 'function') {
        background.setRGB(
          SPACE_BACKGROUND[0] + (DAY_SKY_BACKGROUND[0] - SPACE_BACKGROUND[0]) * skyBlend,
          SPACE_BACKGROUND[1] + (DAY_SKY_BACKGROUND[1] - SPACE_BACKGROUND[1]) * skyBlend,
          SPACE_BACKGROUND[2] + (DAY_SKY_BACKGROUND[2] - SPACE_BACKGROUND[2]) * skyBlend,
        );
      }
    }

    if (!usingEarthShader && earthMaterial) {
      earthMaterial.emissiveIntensity = 0.12 + (1 - dayFactor) * 0.95;
    }

    // Real sun intensity: surface horizon fade + orbital Earth eclipse penumbra.
    let eclipseLit = 1;
    if (focusBody) {
      const r = focusBody.r;
      const r2 = r[0] * r[0] + r[1] * r[1] + r[2] * r[2];
      const rDotS = r[0] * _sunEci[0] + r[1] * _sunEci[1] + r[2] * _sunEci[2];
      if (rDotS < 0) {
        const dPerp = Math.sqrt(Math.max(0, r2 - rDotS * rDotS));
        eclipseLit = clamp01((dPerp - EARTH.b) / ECLIPSE_PENUMBRA_M);
      }
    }
    const horizonLit = clamp01((sunUp + 0.06) / 0.18);
    const sunLit = altitude < HORIZON_FADE_ALTITUDE_M
      ? Math.min(eclipseLit, horizonLit)
      : eclipseLit;
    sunLight.intensity = SUN_LIGHT_INTENSITY * sunLit;
    hemisphere.position.set(_up[0], _up[1], _up[2]);
    hemisphere.intensity = planetMode ? 0.35 : (0.18 + 0.87 * dayFactor);

    return {
      theta,
      sunDirection: sunDirectionRender,
      moonDirection: moonDirectionRender,
      dayFactor,
      atmoFactor,
      skyBlend: planetMode ? 0 : skyBlend,
      sunUp,
      sunLit,
    };
  }

  function dispose() {
    scene.remove?.(earthGroup);
    scene.remove?.(skyDome);
    scene.remove?.(stars);
    scene.remove?.(groundGroup);
    scene.remove?.(sun);
    scene.remove?.(moon);
    scene.remove?.(sunLight);
    scene.remove?.(hemisphere);
    scene.fog = null;
    earthGeometry.dispose?.();
    atmosphereGeometry.dispose?.();
    skyDomeGeometry.dispose?.();
    starGeometry.dispose?.();
    groundGeometry.dispose?.();
    padGeometry.dispose?.();
    for (const material of [earthMaterial, atmosphereMaterial, skyDomeMaterial, starsMaterial, padMaterial, waterMaterial]) {
      material?.dispose?.();
    }
    if (texture && texture !== earthTextures.map) texture?.dispose?.();
    if (nightTexture) nightTexture?.dispose?.();
    if (cloudMap && cloudMap !== cloudTextures.map) cloudMap?.dispose?.();
    terrainTex?.dispose?.();
    earthTextures.dispose?.();
    cloudTextures.dispose?.();
  }

  return {
    earthGroup,
    earth,
    clouds,
    atmosphere,
    skyDome,
    stars,
    sun,
    moon,
    sunLight,
    hemisphere,
    groundGroup,
    ocean,
    pad,
    sunDirectionRender,
    moonDirectionRender,
    earthNightUrl,
    setLocalSolarHour,
    getLocalSolarHour,
    setQuality,
    update,
    dispose,
  };
}
