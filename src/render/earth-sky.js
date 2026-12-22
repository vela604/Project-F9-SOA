/**
 * S16/S22/M1-FIX-3 Earth, Rayleigh/Mie Daytime Sky Dome, Atmospheric Haze & Coastal Ground.
 *
 * Adds a smooth procedural Rayleigh/Mie daytime Sky Dome (cobalt zenith -> cerulean mid-sky ->
 * warm sunlit horizon haze + high-altitude cirrus bands + solar glow) paired with distance
 * atmospheric FogExp2 and procedural Cape Canaveral coastal terrain texture so launch-pad views
 * look genuinely photorealistic while seamlessly fading into starlit black space above 25 km.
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
const SUN_LIGHT_DISTANCE = 220;
const SUN_LIGHT_SHADOW_EXTENT = 70;
const SUN_LIGHT_SHADOW_FAR = 600;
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
const ATMOSPHERE_SCALE = 1.018;
const CLOUD_SCALE = 1.0035;
const DEG_RAD = Math.PI / 180;

const isFiniteNumber = (x) => typeof x === 'number' && Number.isFinite(x);
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);

const ATMOSPHERE_VERTEX = `
varying vec3 vWorldNormal;
varying vec3 vWorldPosition;
void main() {
  vWorldNormal = normalize(mat3(modelMatrix) * normal);
  vWorldPosition = (modelMatrix * vec4(position, 1.0)).xyz;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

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

const SKYDOME_VERTEX = `
varying vec3 vLocalDir;
void main() {
  vLocalDir = normalize(position);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

// Realistic Florida coastal daytime sky gradient + subtle sun glow + soft cirrus clouds.
const SKYDOME_FRAGMENT = `
uniform vec3 uSunLocal;
uniform float uOpacity;
varying vec3 vLocalDir;
void main() {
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
  if (earthTextureUrl && THREE.TextureLoader) {
    try {
      texture = new THREE.TextureLoader().load(earthTextureUrl);
    } catch {
      texture = earthTextures.map;
    }
  }
  let nightTexture = null;
  if (earthNightUrl && THREE.TextureLoader) {
    try {
      nightTexture = new THREE.TextureLoader().load(earthNightUrl);
    } catch {
      nightTexture = null;
    }
  }
  const earthMaterial = texture
    ? new THREE.MeshStandardMaterial({
      map: texture,
      roughnessMap: earthTextures.roughnessMap ?? null,
      emissiveMap: nightTexture ?? earthTextures.emissiveMap ?? null,
      emissive: nightTexture ? 0xffffff : 0xffb347,
      emissiveIntensity: nightTexture ? 0.6 : 0.35,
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

  // Orbital atmosphere limb shell.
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
  const starsMaterial = new THREE.PointsMaterial({ color: 0xdfe8ff, size: 1.2, sizeAttenuation: false });
  const stars = new THREE.Points(starGeometry, starsMaterial);
  stars.name = 'stars';
  scene.add(stars);

  // Lights: warm sunlight key + crisp sky/ground bounce + subtle rim fill.
  const sunLight = new THREE.DirectionalLight(0xfff6e8, 3.2);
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

  // Local ocean & Cape Canaveral coastal terrain patch.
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
  const groundGeometry = new THREE.PlaneGeometry(GROUND_PATCH_M, GROUND_PATCH_M);
  if (groundGeometry.rotateX) groundGeometry.rotateX(-Math.PI / 2);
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
  const _up = new Float64Array(3);
  const _upEci = new Float64Array(3);
  const _eastEci = new Float64Array(3);
  const _northEci = new Float64Array(3);
  const _overrideUpR = new Float64Array(3);
  const _overrideEastR = new Float64Array(3);
  const _overrideNorthR = new Float64Array(3);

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
  }

  function pickSite() {
    if (!sites?.get) return null;
    if (sites.has?.('launch-f9-fl')) return sites.get('launch-f9-fl');
    return sites.sites?.[0] ?? null;
  }

  function setQuality(next = {}) {
    q = { ...q, ...next };
    atmosphere.visible = q.atmosphere;
    clouds.visible = q.clouds !== false;
    sunLight.castShadow = q.shadows;
    earth.receiveShadow = q.shadows;
    clouds.receiveShadow = q.shadows;
    ocean.receiveShadow = q.shadows;
    pad.receiveShadow = q.shadows;
    if (!q.ocean) groundGroup.visible = false;
    return { ...q };
  }

  function update(sim, focusBody, origin) {
    const tick = sim?.state?.tick ?? 0;
    const theta = earthRotationAngle(tick, sim?.state?.theta0 ?? 0);
    origin.eciToRenderPos(_earthRender, ZERO_ECI);
    earthGroup.position.set(_earthRender[0], _earthRender[1], _earthRender[2]);
    earthGroup.rotation.y = theta;
    clouds.rotation.y = theta * 0.02;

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

    const altitude = focusBody ? measureBody(sim, focusBody).altitudeM : Infinity;
    atmosphere.visible = q.atmosphere;
    if (site && altitude < GROUND_ALTITUDE_M) {
      siteEciPosition(_siteEci, site.frame, theta);
      origin.eciToRenderPos(_siteRender, _siteEci);
      origin.localUpRender(_up, _siteEci, theta);
      ocean.position.set(
        _siteRender[0] - _up[0] * 1.2,
        _siteRender[1] - _up[1] * 1.2,
        _siteRender[2] - _up[2] * 1.2,
      );
      pad.position.set(
        _siteRender[0] - _up[0] * 0.35,
        _siteRender[1] - _up[1] * 0.35,
        _siteRender[2] - _up[2] * 0.35,
      );
      if (ocean.quaternion?.setFromUnitVectors && THREE.Vector3) {
        ocean.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(_up[0], _up[1], _up[2]));
        pad.quaternion.copy?.(ocean.quaternion);
        skyDome.quaternion.copy?.(ocean.quaternion);
      }
      groundGroup.visible = q.ocean;
    } else {
      groundGroup.visible = false;
    }

    const sunUp = _up[0] * sunDirectionRender[0] + _up[1] * sunDirectionRender[1] + _up[2] * sunDirectionRender[2];
    const dayFactor = clamp01(sunUp * 2.2 + 0.45);
    if (nightTexture && earthMaterial) {
      earthMaterial.emissiveIntensity = 0.12 + (1 - dayFactor) * 0.95;
    }
    const atmoFactor = Number.isFinite(altitude) ? Math.exp(-Math.max(0, altitude) / SKY_TRANSITION_ALTITUDE_M) : 0;
    const skyBlend = dayFactor * atmoFactor;

    skyDome.visible = q.atmosphere && skyBlend > 0.04;
    skyDomeUniforms.uOpacity.value = skyBlend;
    if (skyDomeUniforms.uSunLocal.value?.set) {
      skyDomeUniforms.uSunLocal.value.set(0.35, Math.max(0.25, sunUp), 0.55);
    }

    // Distance atmospheric horizon haze near sea level (fades to zero in space).
    if (fog) {
      const hazeDensity = skyBlend > 0.05 ? 0.00018 * skyBlend : 0;
      fog.density = hazeDensity;
      scene.fog = hazeDensity > 0 ? fog : null;
    }

    const background = scene.background;
    if (background && typeof background.setRGB === 'function') {
      background.setRGB(
        SPACE_BACKGROUND[0] + (DAY_SKY_BACKGROUND[0] - SPACE_BACKGROUND[0]) * skyBlend,
        SPACE_BACKGROUND[1] + (DAY_SKY_BACKGROUND[1] - SPACE_BACKGROUND[1]) * skyBlend,
        SPACE_BACKGROUND[2] + (DAY_SKY_BACKGROUND[2] - SPACE_BACKGROUND[2]) * skyBlend,
      );
    }
    return { theta, sunDirection: sunDirectionRender, moonDirection: moonDirectionRender, dayFactor, atmoFactor };
  }

  function dispose() {
    scene.remove?.(earthGroup);
    scene.remove?.(skyDome);
    scene.remove?.(stars);
    scene.remove?.(groundGroup);
    scene.remove?.(sun);
    scene.remove?.(moon);
    scene.remove?.(sunLight);
    scene.fog = null;
    earthGeometry.dispose?.();
    cloudsGeometry.dispose?.();
    atmosphereGeometry.dispose?.();
    skyDomeGeometry.dispose?.();
    starGeometry.dispose?.();
    groundGeometry.dispose?.();
    padGeometry.dispose?.();
    for (const material of [earthMaterial, cloudsMaterial, atmosphereMaterial, skyDomeMaterial, starsMaterial, padMaterial, waterMaterial]) {
      material?.dispose?.();
    }
    texture?.dispose?.();
    nightTexture?.dispose?.();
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
