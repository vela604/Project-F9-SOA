// ZADS-6D: ground exhaust, deluge steam, dust and spray. THREE is injected; no wall clock.
// Frames: originRender is a surface-fixed site anchor in render space (the mesh follows it, so a
// floating-origin rebase is safe). plumeOriginRender (the nozzle) is projected onto the surface
// plane to find the impingement point. Call update() once per rendered frame.
import { SIM_HZ, G0 } from '../../config/constants.js';
import { CINEMATIC_FX_TIERS } from '../plume/plume-physics.js';
import { DISPLAY_GLSL } from '../plume/plume-glsl.js';
import * as P from '../atmosphere/params.js';
import { ATMO_COMMON_GLSL, AERIAL_PARS_GLSL } from '../atmosphere/glsl.js';

const MAX_POOL = 2000;
const BOUND_RADIUS_M = 500;
const DECK_EDGE_M = 26;
const DEAD_TIME_S = -1e9;
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const num = (x, d = 0) => (Number.isFinite(x) ? x : d);

export function computeImpingementStrength({ thrustNorm, heightAboveSurfaceM, exitDiameterM = 0.92, activeEngines = 1 } = {}) {
  if (!(thrustNorm > 0) || !(activeEngines > 0)) return 0;
  const scale = Math.max(8 * exitDiameterM * Math.sqrt(Math.max(activeEngines, 1)), 0.5);
  return clamp(thrustNorm, 0, 1.5) * Math.exp(-Math.max(num(heightAboveSurfaceM), 0) / scale);
}

export function closedFormParticlePos(origin, vel, dragK, buoyancyVec, tauS, out = [0, 0, 0]) {
  const travel = dragK < 1e-4 ? tauS : (1 - Math.exp(-dragK * tauS)) / dragK;
  for (let i = 0; i < 3; i += 1) out[i] = origin[i] + vel[i] * travel + buoyancyVec[i] * tauS * tauS;
  return out;
}

// kind indexes uLife. speed [m/s], buoy = coefficient of tau^2 along up [m/s^2].
const layer = (kind, color, speed, buoy, drag, size, life) => Object.freeze({ kind, color: Object.freeze(color), speed, buoy, drag, size, life });
const LIFE_S = Object.freeze([6, 4, 1.6, 2.5]); // steam, dust, spray, mist
const STEAM = layer(0, [0.92, 0.9, 0.86], 48, 0.6, 1.1, 2.2, LIFE_S[0]);
const DUST = layer(1, [0.55, 0.43, 0.29], 32, 0.08, 1.3, 1.6, LIFE_S[1]);
const SPRAY = layer(2, [0.85, 0.9, 0.95], 45, -0.5 * G0, 0.7, 0.9, LIFE_S[2]);
const MIST = layer(3, [0.94, 0.93, 0.9], 7, 0.15, 0.9, 1.4, LIFE_S[3]);
export const SURFACE_PROFILES = Object.freeze({
  pad: Object.freeze({ main: STEAM, mist: MIST }),
  lz: Object.freeze({ main: DUST }),
  droneship: Object.freeze({ main: layer(0, [0.7, 0.68, 0.66], 36, 0.3, 1.3, 1.4, LIFE_S[0]), edge: SPRAY }),
  ocean: Object.freeze({ main: SPRAY }),
});

// mulberry32
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const VERT = `
#include <common>
#include <logdepthbuf_pars_vertex>
in vec4 aOriginLife, aVelDrag, aBuoySize, aColorSeed;
uniform float uTime;
uniform float uLife[4];
out vec2 vUv;
out vec3 vColor, vRel, vWorld;
out float vAlpha, vSeed, vViewDist;
void main() {
  int kind = clamp(int(floor(aColorSeed.w)), 0, 3);
  float life = uLife[kind];
  float tau = uTime - aOriginLife.w;
  float live = (aBuoySize.w > 0.0 && tau >= 0.0 && tau <= life) ? 1.0 : 0.0;
  float t = clamp(tau, 0.0, life);
  float k = aVelDrag.w;
  float travel = k < 1e-4 ? t : (1.0 - exp(-k * t)) / k;
  vec3 p = aOriginLife.xyz + aVelDrag.xyz * travel + aBuoySize.xyz * t * t;
  vec4 world = modelMatrix * vec4(p, 1.0);
  vec4 mv = viewMatrix * world;
  float radius = aBuoySize.w * (1.0 + 1.8 * pow(t, 0.7)) * live;
  mv.xy += position.xy * 2.0 * radius;
  vUv = position.xy * 2.0;
  vColor = aColorSeed.rgb;
  vSeed = fract(aColorSeed.w);
  vAlpha = live * smoothstep(0.0, 0.12, t) * (1.0 - smoothstep(0.45, 1.0, t / life)) * (kind == 3 ? 0.3 : 0.6);
  vWorld = world.xyz;
  vRel = world.xyz - cameraPosition;
  vViewDist = -mv.z;
  gl_Position = projectionMatrix * mv;
  #include <logdepthbuf_vertex>
  if (live < 0.5) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
}
`;

const BRIDGE = `
uniform float uSunE, uCamH, uAtmoEnabled;
uniform vec3 uSunT, uSkyIrr, uSunDir, uUp;
`;
const AERIAL = `${ATMO_COMMON_GLSL}
#define uAerialUp uUp
#define uAerialSunDir uSunDir
#define uAerialCamAltKm (uCamH * 0.001)
#define uAerialSunColor (uSunT * uSunE)
#define uAerialAmbient (uSkyIrr / (2.0 * ATMO_PI))
${AERIAL_PARS_GLSL.replace(/^uniform \w+ uAerial\w+;\n/gm, '')}`;

const fragment = (aerialOn) => `
#include <logdepthbuf_pars_fragment>
${BRIDGE}
uniform vec3 uFirePos, uFireColor;
uniform sampler2D uDepthTex;
uniform float uHasDepthTex, uLogFar;
uniform vec2 uDepthRes;
${DISPLAY_GLSL}
${aerialOn ? AERIAL : ''}
in vec2 vUv;
in vec3 vColor, vRel, vWorld;
in float vAlpha, vSeed, vViewDist;
out vec4 outColor;
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + 1.0), f.x), f.y);
}
void main() {
  #include <logdepthbuf_fragment>
  float r2 = dot(vUv, vUv);
  if (r2 >= 1.0 || vAlpha <= 0.0) discard;
  float n2 = noise(vUv * 2.5 + vSeed * 37.0) * 0.65 + noise(vUv * 6.0 + vSeed * 91.0) * 0.35;
  float alpha = vAlpha * (1.0 - smoothstep(0.2, 1.0, r2)) * smoothstep(0.15, 0.75, n2 + 0.2);
  if (uHasDepthTex > 0.5) {
    float d = texture(uDepthTex, gl_FragCoord.xy / (uDepthRes.x > 0.0 ? uDepthRes : vec2(textureSize(uDepthTex, 0)))).r;
    alpha *= clamp((exp2(d * uLogFar) - 1.0 - vViewDist) * 0.5, 0.0, 1.0);
  }
  vec3 n = normalize(transpose(mat3(viewMatrix)) * vec3(vUv, sqrt(max(1.0 - r2, 0.0))));
  float nl = dot(n, uSunDir);
  float wrap = clamp((nl + 0.5) / 1.5, 0.0, 1.0);
  float selfShadow = mix(0.6, 1.0, clamp(nl * 0.5 + 0.5, 0.0, 1.0));
  float fd = length(vWorld - uFirePos) / 12.0;
  vec3 fireBounce = vColor * uFireColor / (1.0 + fd * fd);
  vec3 lit = vColor / 3.14159265 * (uSunT * uSunE * (0.25 + 0.75 * wrap) * selfShadow
    + uSkyIrr * (0.5 + 0.5 * dot(n, uUp))) + fireBounce;
  vec3 T = vec3(1.0), S = vec3(0.0);
  ${aerialOn ? 'if (uAtmoEnabled > 0.5) aerial(vRel, T, S);' : ''}
  vec3 rgb = lit * alpha;
  outColor = vec4(rgb * T + S * alpha, alpha);
  if (uOutputSrgb > 0.5) {
    vec3 straight = outColor.rgb / max(outColor.a, 1e-4);
    outColor.rgb = toDisplay(straight) * outColor.a;
  }
}
`;

const ATTRS = ['aOriginLife', 'aVelDrag', 'aBuoySize', 'aColorSeed'];

export function createGroundFx(THREE, { tier = 'medium', atmoUniforms = null } = {}) {
  if (!THREE) throw new TypeError('createGroundFx: THREE must be injected');
  const capacityOf = (name) => Math.min(CINEMATIC_FX_TIERS[name].groundParticles, MAX_POOL);
  let tierName = CINEMATIC_FX_TIERS[tier] ? tier : 'medium';
  let capacity = capacityOf(tierName);

  const geometry = new THREE.PlaneGeometry(1, 1);
  const attrs = ATTRS.map((name) => {
    const attr = new THREE.InstancedBufferAttribute(new Float32Array(MAX_POOL * 4), 4);
    if (THREE.DynamicDrawUsage) attr.setUsage?.(THREE.DynamicDrawUsage);
    geometry.setAttribute(name, attr);
    return attr;
  });
  const [origin, velDrag, buoySize, colorSeed] = attrs;

  const v3 = (x = 0, y = 0, z = 0) => ({ value: new THREE.Vector3(x, y, z) });
  const shared = (name, make) => atmoUniforms?.[name] ?? make();
  const uniforms = {
    uSunDir: shared('uSunDir', () => v3(0, 1, 0)),
    uUp: shared('uUp', () => v3(0, 1, 0)),
    uSunT: shared('uSunT', () => v3(1, 1, 1)),
    uSkyIrr: shared('uSkyIrr', () => v3(0.2 * P.SUN_IRRADIANCE_HDR, 0.25 * P.SUN_IRRADIANCE_HDR, 0.3 * P.SUN_IRRADIANCE_HDR)),
    uSunE: shared('uSunE', () => ({ value: P.SUN_IRRADIANCE_HDR })),
    uFirePos: shared('uFirePos', v3),
    uFireColor: shared('uFireColor', v3),
    uCamH: shared('uCamH', () => ({ value: 0 })),
    uAtmoEnabled: shared('uAtmoEnabled', () => ({ value: 0 })),
    uTime: { value: 0 },
    uLife: { value: [...LIFE_S] },
    uDepthTex: { value: null },
    uHasDepthTex: { value: 0 },
    uDepthRes: { value: [0, 0] },
    uOutputSrgb: { value: tierName === 'low' ? 1 : 0 },
    uExposure: { value: 1 },
    uLogFar: { value: Math.log2(5e8 + 1) },
  };
  const material = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3 ?? '300 es',
    vertexShader: VERT,
    fragmentShader: fragment(Boolean(atmoUniforms?.uCamH)),
    uniforms,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    premultipliedAlpha: true,
  });

  const mesh = new THREE.InstancedMesh(geometry, material, MAX_POOL);
  mesh.name = 'ground-fx-particles';
  mesh.count = capacity;
  // r170 culls an InstancedMesh with mesh.boundingSphere, not the geometry's.
  const sphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), BOUND_RADIUS_M);
  mesh.boundingSphere = sphere;
  geometry.boundingSphere = sphere;

  const light = new THREE.PointLight(0xffb266, 0, 220, 2);
  light.name = 'ground-fx-fire-light';
  const group = new THREE.Group();
  group.name = 'ground-fx';
  group.add(mesh);
  group.add(light);

  let head = 0;
  let carry = 0;
  let lastTick = null;
  let lastEpoch = null;
  let lastTimeS = null;
  // Stays set until a draw, so a later partial range cannot drop the upload of a reset.
  let fullUpload = false;
  mesh.onAfterRender = () => { fullUpload = false; };

  function upload(ranges) {
    for (const attr of attrs) {
      attr.clearUpdateRanges?.();
      if (fullUpload) attr.addUpdateRange?.(0, MAX_POOL * 4);
      else for (const [start, count] of ranges) attr.addUpdateRange?.(start * 4, count * 4);
      attr.needsUpdate = true;
    }
  }

  function resetPool() {
    for (let i = 0; i < MAX_POOL; i += 1) {
      origin.array[i * 4 + 3] = DEAD_TIME_S;
      buoySize.array[i * 4 + 3] = 0;
    }
    head = 0;
    carry = 0;
    lastTimeS = null;
    fullUpload = true;
    upload([]);
    light.intensity = 0;
    uniforms.uFireColor.value.set(0, 0, 0);
  }

  function write(slot, s) {
    origin.array.set([...s.o, s.time], slot * 4);
    velDrag.array.set([...s.v, s.drag], slot * 4);
    buoySize.array.set([...s.b, s.size], slot * 4);
    colorSeed.array.set([...s.color, s.seed], slot * 4);
  }

  function update({
    tick, alpha = 0, epoch = 0, surfaceKind = 'pad', originRender = [0, 0, 0], upRender = [0, 1, 0],
    siteHeadingRad = 0, deckVelocityRender = [0, 0, 0], thrustNorm = 0, heightAboveSurfaceM = 0,
    exitDiameterM = 0.92, activeEngines = 0, delugeActive = false, plumeColor = [1.0, 0.72, 0.35],
    plumeOriginRender = null, dtS = 1 / 60, exposure = 1.0,
  } = {}) {
    const kind = SURFACE_PROFILES[surfaceKind] ? surfaceKind : 'pad';
    const profile = SURFACE_PROFILES[kind];
    const I = computeImpingementStrength({ thrustNorm, heightAboveSurfaceM, exitDiameterM, activeEngines });
    if (!Number.isFinite(tick)) return { impingement: I, activeSpawned: 0, lightIntensity: light.intensity, surfaceKind: kind };
    if (lastTick !== null && (tick < lastTick || epoch !== lastEpoch)) resetPool();
    lastTick = tick;
    lastEpoch = epoch;

    const timeS = (tick + alpha) / SIM_HZ;
    const elapsed = clamp(lastTimeS === null ? num(dtS) : timeS - lastTimeS, 0, 0.1);
    lastTimeS = timeS;
    uniforms.uTime.value = timeS;
    uniforms.uExposure.value = num(exposure, 1);

    const len = Math.hypot(...upRender);
    const u = len > 1e-9 ? upRender.map((c) => c / len) : [0, 1, 0];
    if (!atmoUniforms?.uUp) uniforms.uUp.value.set(u[0], u[1], u[2]);
    // Horizontal basis. For up = +Y, heading 0 is +Z and +90 degrees is +X.
    const ref = Math.abs(u[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    const cross = (p, q) => [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]];
    const rawA = cross(ref, u);
    const lenA = Math.hypot(...rawA);
    const east = rawA.map((c) => c / lenA);
    const north = cross(u, east);
    const dirAt = (ang) => east.map((c, i) => c * Math.cos(ang) + north[i] * Math.sin(ang));

    const rel = plumeOriginRender ? plumeOriginRender.map((c, i) => c - originRender[i]) : [0, 0, 0];
    const h = rel[0] * u[0] + rel[1] * u[1] + rel[2] * u[2];
    const hit = rel.map((c, i) => c - h * u[i]);
    mesh.position.set(originRender[0], originRender[1], originRender[2]);

    const thrusting = I > 0.01;
    const misting = Boolean(profile.mist && delugeActive);
    const strength = thrusting ? Math.min(I, 1) : 0;
    const rate = capacity * (strength / profile.main.life + (misting ? 0.12 / MIST.life : 0));
    carry += rate * elapsed;
    const spawn = Math.min(Math.floor(carry), capacity);
    carry = rate > 0 ? carry - Math.floor(carry) : 0;

    if (spawn > 0) {
      const rand = prng(Math.imul(Math.floor(tick) + 1, 2654435761) ^ Math.imul(Math.floor(num(epoch)) + 1, 40503));
      const mistShare = misting ? (0.12 / MIST.life) * capacity / rate : 0;
      const drift = kind === 'droneship' ? deckVelocityRender : [0, 0, 0];
      for (let i = 0; i < spawn; i += 1) {
        const isMist = rand() < mistShare;
        const isEdge = !isMist && profile.edge && rand() < 0.35;
        const L = isMist ? profile.mist : isEdge ? profile.edge : profile.main;
        let ang = rand() * 2 * Math.PI;
        // Flame trench: two opposed jets along the site heading.
        if (kind === 'pad' && !isMist) ang = siteHeadingRad + (rand() < 0.5 ? 0 : Math.PI) + (rand() - 0.5) * 0.3;
        const d = dirAt(ang);
        const radius = isEdge ? DECK_EDGE_M : 0.5 + rand() * (isMist ? 8 : 3);
        const speed = L.speed * (0.55 + 0.6 * rand()) * (isEdge ? 0.25 : 1);
        const rise = L.speed * (L.kind === 2 ? 0.35 : 0.08) * rand();
        write(head, {
          o: hit.map((c, j) => c + d[j] * radius + u[j] * 0.3),
          time: timeS - rand() * elapsed,
          v: d.map((c, j) => c * speed + u[j] * rise + drift[j]),
          drag: L.drag,
          b: u.map((c) => c * L.buoy * (0.7 + 0.6 * rand())),
          size: L.size * (0.7 + 0.6 * rand()),
          color: L.color,
          seed: L.kind + rand() * 0.99,
        });
        head = (head + 1) % capacity;
      }
      const start = (head - spawn + capacity) % capacity;
      const first = Math.min(spawn, capacity - start);
      upload(spawn > first ? [[start, first], [0, spawn - first]] : [[start, first]]);
      sphere.center.set(hit[0], hit[1], hit[2]);
    }

    const fire = thrusting ? I * clamp(num(thrustNorm), 0, 1.5) : 0;
    light.intensity = 3000 * fire;
    const at = hit.map((c, i) => originRender[i] + c + u[i] * 2);
    light.position.set(at[0], at[1], at[2]);
    light.color.setRGB?.(plumeColor[0], plumeColor[1], plumeColor[2]);
    uniforms.uFirePos.value.set(at[0], at[1], at[2]);
    uniforms.uFireColor.value.set(plumeColor[0] * fire * 4, plumeColor[1] * fire * 4, plumeColor[2] * fire * 4);

    return { impingement: I, activeSpawned: spawn, lightIntensity: light.intensity, surfaceKind: kind };
  }

  return {
    group,
    mesh,
    light,
    uniforms,
    update,
    resetPool,
    setTier(nextTier) {
      if (!CINEMATIC_FX_TIERS[nextTier]) return;
      tierName = nextTier;
      capacity = capacityOf(tierName);
      mesh.count = capacity;
      head %= capacity;
      uniforms.uOutputSrgb.value = tierName === 'low' ? 1 : 0;
    },
    // Must not be the depth attachment of the target being drawn into.
    // width/height: size of the target being drawn into, when it differs from the depth texture.
    setDepthTexture(tex, width = 0, height = 0) {
      uniforms.uDepthRes.value = [width, height];
      uniforms.uDepthTex.value = tex ?? null;
      uniforms.uHasDepthTex.value = tex ? 1 : 0;
    },
    dispose() {
      light.intensity = 0;
      group.remove(mesh);
      group.remove(light);
      geometry.dispose();
      material.dispose();
      mesh.dispose?.();
      light.dispose?.();
    },
  };
}
