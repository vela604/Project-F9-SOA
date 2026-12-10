/**
 * S16 Earth, atmosphere, sky and local ground reference.
 *
 * The Earth is an exact WGS84 ellipsoid (`radius = EARTH.a`, scaled by `EARTH.b / EARTH.a`) whose
 * rotation follows `earthRotationAngle(tick, theta0)`. Above it sits a Fresnel/Rayleigh-style
 * additive atmosphere shell. The sun and moon use the S06 ephemeris (no clocks); the starfield is
 * generated from a seeded PRNG. Near the ground a local ocean/pad patch gives immediate liftoff and
 * landing feedback.
 *
 * Three.js is injected; the render layer never imports it directly.
 */

import { EARTH } from '../config/constants.js';
import { createPrng } from '../math/prng.js';
import { earthRotationAngle, siteEciPosition } from '../frames/frames.js';
import { moonDirection, sunDirection } from '../world/ephemeris.js';
import { measureBody } from '../sim/events.js';
import { resolveQuality, QUALITY_PRESETS } from './quality.js';
import { createEarthTextures, createCloudTexture } from './textures.js';

const STAR_DISTANCE = 3e8;
const SUN_DISTANCE = 2.5e8;
const SUN_RADIUS = 5e6;
const MOON_DISTANCE = 2.2e8;
const MOON_RADIUS = 1.4e6;
const GROUND_ALTITUDE_M = 150e3;
const GROUND_PATCH_M = 240e3;
const PAD_RADIUS_M = 900;
const ATMOSPHERE_SCALE = 1.018;
const CLOUD_SCALE = 1.0035;

const isFiniteNumber = (x) => typeof x === 'number' && Number.isFinite(x);

const ATMOSPHERE_VERTEX = `
varying vec3 vWorldNormal;
varying vec3 vWorldPosition;
void main() {
  vWorldNormal = normalize(mat3(modelMatrix) * normal);
  vWorldPosition = (modelMatrix * vec4(position, 1.0)).xyz;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

// View-dependent Rayleigh/Mie limb scattering with a warm sunset terminator band.
const ATMOSPHERE_FRAGMENT = `
uniform vec3 uSunDir;
varying vec3 vWorldNormal;
varying vec3 vWorldPosition;
void main() {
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

/**
 * @param {object} options
 * @param {object} options.THREE
 * @param {object} options.scene
 * @param {string|object} [options.quality='medium']
 * @param {object|null} [options.ephemeris]
 * @param {object|null} [options.sites]     createSitesRegistry() result (optional)
 * @param {string|null} [options.earthTextureUrl]
 * @param {string|null} [options.cloudsTextureUrl]
 */
export function createEarthSky({ THREE, scene, quality = 'medium', ephemeris = null, sites = null, earthTextureUrl = null, cloudsTextureUrl = null } = {}) {
  if (!THREE) throw new TypeError('createEarthSky: THREE must be injected');
  if (!scene) throw new TypeError('createEarthSky: pass a Three.js scene');
  let q = typeof quality === 'string' ? resolveQuality(quality) : { ...QUALITY_PRESETS.medium, ...quality };
  const eph = ephemeris;

  const earthGroup = new THREE.Group();
  earthGroup.name = 'earth';
  const earthGeometry = new THREE.SphereGeometry(EARTH.a, q.earthSegments, Math.max(8, Math.round(q.earthSegments / 2)));

  // S22: procedural realistic Earth (continents, bathymetry, glossy ocean, night city lights).
  const earthWidth = isFiniteNumber(q.earthTexWidth) ? q.earthTexWidth : 1024;
  const earthTextures = createEarthTextures(THREE, { width: earthWidth, height: Math.round(earthWidth / 2) });
  let texture = earthTextures.map;
  if (earthTextureUrl && THREE.TextureLoader) {
    try {
      texture = new THREE.TextureLoader().load(earthTextureUrl);
    } catch {
      texture = earthTextures.map;
    }
  }
  const earthMaterial = texture
    ? new THREE.MeshStandardMaterial({
      map: texture,
      roughnessMap: earthTextures.roughnessMap ?? null,
      emissiveMap: earthTextures.emissiveMap ?? null,
      emissive: 0xffb347,
      emissiveIntensity: 0.35,
      roughness: 1,
      metalness: 0.02,
    })
    : new THREE.MeshStandardMaterial({ color: 0x0b1e36, roughness: 0.92, metalness: 0.02 });
  const earth = new THREE.Mesh(earthGeometry, earthMaterial);
  earth.name = 'earth-sphere';
  earth.receiveShadow = q.shadows;
  earthGroup.add(earth);
  earthGroup.scale.set(1, EARTH.b / EARTH.a, 1);
  scene.add(earthGroup);

  // S22 rotating 3D cloud deck.
  const cloudWidth = isFiniteNumber(q.earthTexWidth) ? q.earthTexWidth : 1024;
  const cloudTextures = createCloudTexture(THREE, { width: cloudWidth, height: Math.round(cloudWidth / 2) });
  let cloudMap = cloudTextures.map;
  if (cloudsTextureUrl && THREE.TextureLoader) {
    try {
      cloudMap = new THREE.TextureLoader().load(cloudsTextureUrl);
    } catch {
      cloudMap = cloudTextures.map;
    }
  }
  const cloudsMaterial = new THREE.MeshStandardMaterial({
    map: cloudMap ?? null,
    color: 0xffffff,
    transparent: true,
    opacity: 0.78,
    depthWrite: false,
    roughness: 1,
    metalness: 0,
  });
  const cloudsGeometry = new THREE.SphereGeometry(
    EARTH.a * CLOUD_SCALE,
    Math.max(12, Math.round(q.earthSegments * 0.75)),
    Math.max(8, Math.round(q.earthSegments * 0.4)),
  );
  const clouds = new THREE.Mesh(cloudsGeometry, cloudsMaterial);
  clouds.name = 'clouds';
  clouds.visible = q.clouds !== false;
  earthGroup.add(clouds);

  // Atmosphere shell (GLSL Fresnel limb).
  const atmosphereUniforms = { uSunDir: { value: new THREE.Vector3(0, 1, 0) } };
  const atmosphereMaterial = new THREE.ShaderMaterial({
    uniforms: atmosphereUniforms,
    vertexShader: ATMOSPHERE_VERTEX,
    fragmentShader: ATMOSPHERE_FRAGMENT,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.BackSide !== undefined ? THREE.BackSide : undefined,
  });
  const atmosphereGeometry = new THREE.SphereGeometry(EARTH.a * ATMOSPHERE_SCALE, q.earthSegments, Math.max(8, Math.round(q.earthSegments / 2)));
  const atmosphere = new THREE.Mesh(atmosphereGeometry, atmosphereMaterial);
  atmosphere.name = 'atmosphere';
  atmosphere.visible = q.atmosphere;
  earthGroup.add(atmosphere);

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
  const starsMaterial = new THREE.PointsMaterial({ color: 0xdfe8ff, size: 1.2, sizeAttenuation: false });
  const stars = new THREE.Points(starGeometry, starsMaterial);
  stars.name = 'stars';
  scene.add(stars);

  // Lights.
  const sunLight = new THREE.DirectionalLight(0xffffff, 3);
  sunLight.name = 'sun-light';
  sunLight.castShadow = q.shadows;
  if (sunLight.shadow?.mapSize?.set) sunLight.shadow.mapSize.set(q.shadowMapSize, q.shadowMapSize);
  scene.add(sunLight);
  scene.add(new THREE.HemisphereLight(0x93b4d6, 0x0b0d10, 0.55));
  scene.add(new THREE.AmbientLight(0xffffff, 0.12));

  // Sun and moon discs (scaled to sit safely inside the camera far plane).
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

  // Local ground / ocean / pad patch.
  const groundGroup = new THREE.Group();
  groundGroup.name = 'local-ground';
  groundGroup.visible = false;
  const waterMaterial = new THREE.MeshStandardMaterial({
    color: 0x0a2b46,
    roughness: 0.35,
    metalness: 0.15,
    transparent: true,
    opacity: 0.9,
  });
  const groundGeometry = new THREE.PlaneGeometry(GROUND_PATCH_M, GROUND_PATCH_M);
  if (groundGeometry.rotateX) groundGeometry.rotateX(-Math.PI / 2);
  const ocean = new THREE.Mesh(groundGeometry, waterMaterial);
  ocean.name = 'ocean-patch';
  ocean.receiveShadow = q.shadows;
  groundGroup.add(ocean);
  const padMaterial = new THREE.MeshStandardMaterial({ color: 0x3a3f47, roughness: 0.8, metalness: 0.1 });
  const padGeometry = new THREE.CircleGeometry(PAD_RADIUS_M, 32);
  if (padGeometry.rotateX) padGeometry.rotateX(-Math.PI / 2);
  const pad = new THREE.Mesh(padGeometry, padMaterial);
  pad.name = 'pad-marker';
  pad.position.y = 1;
  groundGroup.add(pad);
  scene.add(groundGroup);

  const sunDirectionRender = new Float64Array(3);
  const moonDirectionRender = new Float64Array(3);
  const ZERO_ECI = Object.freeze([0, 0, 0]);
  const _earthRender = new Float64Array(3);
  const _sunEci = new Float64Array(3);
  const _moonEci = new Float64Array(3);
  const _siteEci = new Float64Array(3);
  const _siteRender = new Float64Array(3);
  const _up = new Float64Array(3);

  function pickSite() {
    if (!sites?.get) return null;
    if (sites.has?.('launch-f9-fl')) return sites.get('launch-f9-fl');
    return sites.sites?.[0] ?? null;
  }

  /** Live quality update: atmosphere, clouds, shadows and the local ocean patch. */
  function setQuality(next = {}) {
    q = { ...q, ...next };
    atmosphere.visible = q.atmosphere;
    clouds.visible = q.clouds !== false;
    sunLight.castShadow = q.shadows;
    earth.receiveShadow = q.shadows;
    clouds.receiveShadow = q.shadows;
    ocean.receiveShadow = q.shadows;
    if (!q.ocean) groundGroup.visible = false;
    return { ...q };
  }

  /** Update the sky and Earth for the current tick. Read-only with respect to simulation state. */
  function update(sim, focusBody, origin) {
    const tick = sim?.state?.tick ?? 0;
    const theta = earthRotationAngle(tick, sim?.state?.theta0 ?? 0);
    // The Earth centre is a real ECI point: relocate it through the floating origin, otherwise the
    // planet swallows the focus body at [0, 0, 0].
    origin.eciToRenderPos(_earthRender, ZERO_ECI);
    earthGroup.position.set(_earthRender[0], _earthRender[1], _earthRender[2]);
    earthGroup.rotation.y = theta;
    // The cloud deck drifts slowly relative to the surface.
    clouds.rotation.y = theta * 0.02;

    if (eph) {
      sunDirection(_sunEci, eph, tick);
      moonDirection(_moonEci, eph, tick);
    } else {
      _sunEci[0] = 1; _sunEci[1] = 0; _sunEci[2] = 0;
      _moonEci[0] = -1; _moonEci[1] = 0; _moonEci[2] = 0;
    }
    origin.eciDirToRenderDir(sunDirectionRender, _sunEci);
    origin.eciDirToRenderDir(moonDirectionRender, _moonEci);

    sunLight.position.set(sunDirectionRender[0] * SUN_DISTANCE, sunDirectionRender[1] * SUN_DISTANCE, sunDirectionRender[2] * SUN_DISTANCE);
    sun.position.set(sunDirectionRender[0] * SUN_DISTANCE, sunDirectionRender[1] * SUN_DISTANCE, sunDirectionRender[2] * SUN_DISTANCE);
    moon.position.set(moonDirectionRender[0] * MOON_DISTANCE, moonDirectionRender[1] * MOON_DISTANCE, moonDirectionRender[2] * MOON_DISTANCE);
    if (atmosphereUniforms.uSunDir.value?.set) {
      atmosphereUniforms.uSunDir.value.set(sunDirectionRender[0], sunDirectionRender[1], sunDirectionRender[2]);
    }

    const site = pickSite();
    const altitude = focusBody ? measureBody(sim, focusBody).altitudeM : Infinity;
    atmosphere.visible = q.atmosphere;
    if (site && altitude < GROUND_ALTITUDE_M) {
      siteEciPosition(_siteEci, site.frame, theta);
      origin.eciToRenderPos(_siteRender, _siteEci);
      origin.localUpRender(_up, _siteEci, theta);
      ocean.position.set(_siteRender[0], _siteRender[1], _siteRender[2]);
      pad.position.set(
        _siteRender[0] + _up[0] * 0.5,
        _siteRender[1] + _up[1] * 0.5,
        _siteRender[2] + _up[2] * 0.5,
      );
      if (ocean.quaternion?.setFromUnitVectors && THREE.Vector3) {
        ocean.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(_up[0], _up[1], _up[2]));
        pad.quaternion.copy?.(ocean.quaternion);
      }
      groundGroup.visible = q.ocean;
    } else {
      groundGroup.visible = false;
    }
    return { theta, sunDirection: sunDirectionRender, moonDirection: moonDirectionRender };
  }

  function dispose() {
    scene.remove?.(earthGroup);
    scene.remove?.(stars);
    scene.remove?.(groundGroup);
    scene.remove?.(sun);
    scene.remove?.(moon);
    scene.remove?.(sunLight);
    earthGeometry.dispose?.();
    cloudsGeometry.dispose?.();
    atmosphereGeometry.dispose?.();
    starGeometry.dispose?.();
    groundGeometry.dispose?.();
    padGeometry.dispose?.();
    for (const material of [earthMaterial, cloudsMaterial, atmosphereMaterial, starsMaterial, padMaterial, waterMaterial]) material?.dispose?.();
    texture?.dispose?.();
    earthTextures.dispose?.();
    cloudTextures.dispose?.();
  }

  return {
    earthGroup,
    earth,
    clouds,
    atmosphere,
    stars,
    sun,
    moon,
    sunLight,
    groundGroup,
    ocean,
    pad,
    sunDirectionRender,
    moonDirectionRender,
    setQuality,
    update,
    dispose,
  };
}
