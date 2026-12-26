// Local-up sky environment baked to PMREM. No sun disc: the sun light supplies specular.
// THREE is injected. The caller updates the sky-view LUT before calling update().
import * as P from './params.js';
import * as G from './glsl.js';

const DEG = Math.PI / 180;

const VERT_GLSL = `
out vec3 vWorldDir;
void main() {
  vWorldDir = (modelMatrix * vec4(position, 0.0)).xyz;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const fragGlsl = (rgba8) => `${rgba8 ? '#define ATMO_RGBA8_FALLBACK\n' : ''}
layout(location = 0) out highp vec4 pc_fragColor;
in vec3 vWorldDir;
${G.ATMO_COMMON_GLSL}
uniform sampler2D uSkyView;
uniform vec2 uSkySize;
uniform vec3 uUp, uSunDir;
uniform float uCamH, uSunE;

void main() {
  vec3 d = normalize(vWorldDir);
  float mu = clamp(dot(d, uUp), -1.0, 1.0);
  float muS = clamp(dot(uUp, uSunDir), -1.0, 1.0);
  float rr = RG + max(uCamH, 1.0) * 0.001;
  float rl = clamp(rr, RG + 0.001, RT);

  vec3 dh = d - uUp * mu;
  vec3 sh = uSunDir - uUp * muS;
  float ca = dot(dh, sh) / max(length(dh) * length(sh), 1e-6);
  float az = acos(clamp(ca, -1.0, 1.0));

  // Above the atmosphere, look up the ray from where it enters the top.
  float muL = mu;
  float seen = 1.0;
  if (rr > RT) {
    float disc = RT * RT - rr * rr * (1.0 - mu * mu);
    seen = (disc > 0.0 && mu < 0.0) ? 1.0 : 0.0;
    muL = -safeSqrt(disc) / RT;
  }
  vec3 sky = seen * decodeHdr(texture(uSkyView, skyUv(acos(clamp(muL, -1.0, 1.0)), az, rl, uSkySize)).rgb);

  float s = RG / rr;
  float muH = -safeSqrt(1.0 - s * s);
  // Lambert ground lit by sun and sky; this is also the Earthshine seen from orbit.
  vec3 ground = ${P.GROUND_ALBEDO.toFixed(3)} / ATMO_PI * uSunE
    * (sunT(RG + 0.001, muS) * max(muS, 0.0) + irradianceAt(RG + 0.001, muS));
  // Keep some in-scatter in front of the ground near the surface.
  ground += sky * (rr > RT ? 1.0 : 0.35);
  float above = smoothstep(muH - 0.01, muH + 0.01, mu);
  pc_fragColor = vec4(mix(ground, sky, above), 1.0);
}
`;

const read = (v, out) => {
  const x = v.x ?? v[0];
  const y = v.y ?? v[1];
  const z = v.z ?? v[2];
  const len = Math.hypot(x, y, z);
  if (len > 0) { out[0] = x / len; out[1] = y / len; out[2] = z / len; }
  return out;
};
const elevation = (s, u) => Math.asin(Math.min(Math.max(s[0] * u[0] + s[1] * u[1] + s[2] * u[2], -1), 1));

export function createAtmosphereEnv(THREE, { luts, tier = 'medium' } = {}) {
  let tierName = P.ATMO_TIERS[tier] ? tier : 'medium';
  let rgba8 = !!luts?.getTextures().rgba8Fallback;
  let dirty = true;
  let disposed = false;
  let last = null;
  let pmremRT = null;
  let staleRT = null;
  let boundScene = null;

  const uniforms = {
    uTransTex: { value: null },
    uIrrTex: { value: null },
    uSkyView: { value: null },
    uSkySize: { value: new THREE.Vector2(...P.ATMO_TIERS[tierName].skyViewSize) },
    uUp: { value: new THREE.Vector3(0, 1, 0) },
    uSunDir: { value: new THREE.Vector3(0, 1, 0) },
    uCamH: { value: 0 },
    uSunE: { value: P.SUN_IRRADIANCE_HDR },
  };
  const geometry = new THREE.SphereGeometry(10, 32, 16);
  const material = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: VERT_GLSL,
    fragmentShader: fragGlsl(rgba8),
    uniforms,
    side: THREE.BackSide,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;
  const envScene = new THREE.Scene();
  envScene.add(mesh);

  let cubeRT = null;
  let cubeCamera = null;
  let pmrem = null;

  // The old PMREM target stays bound until the next bake replaces it.
  function release() {
    cubeRT?.dispose();
    pmrem?.dispose();
    cubeRT = null;
    cubeCamera = null;
    pmrem = null;
    if (pmremRT) {
      staleRT?.dispose();
      staleRT = pmremRT;
      pmremRT = null;
    }
  }

  function allocate(renderer) {
    cubeRT = new THREE.WebGLCubeRenderTarget(P.ATMO_TIERS[tierName].envSize, {
      type: rgba8 ? THREE.UnsignedByteType : THREE.HalfFloatType,
      generateMipmaps: false,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
    });
    cubeCamera = new THREE.CubeCamera(0.1, 100, cubeRT);
    pmrem = new THREE.PMREMGenerator(renderer);
  }

  const s = [0, 1, 0];
  const u = [0, 1, 0];

  function needsUpdate({ sunDir, up, altM = 0, nowMs = 0 }) {
    if (disposed) return false;
    if (dirty || !last) return true;
    if (nowMs - last.nowMs < P.ATMO_TIERS[tierName].envMinIntervalMs) return false;
    read(sunDir, s);
    read(up, u);
    const elev = elevation(s, u);
    const nearHorizon = Math.min(Math.abs(elev), Math.abs(last.elev)) < 12 * DEG;
    if (Math.abs(elev - last.elev) >= (nearHorizon ? 0.25 : 1) * DEG) return true;
    const cos = u[0] * last.up[0] + u[1] * last.up[1] + u[2] * last.up[2];
    if (Math.acos(Math.min(Math.max(cos, -1), 1)) >= 2 * DEG) return true;
    // 100 m floor: metre-level jitter on the pad must not re-bake.
    return Math.abs(altM - last.altM) >= 0.15 * Math.max(Math.abs(last.altM), 100);
  }

  function update(renderer, scene, {
    sunDir, up, altM = 0, sunE = P.SUN_IRRADIANCE_HDR, nowMs = 0, force = false,
  }) {
    if (disposed) return false;
    const textures = luts.getTextures();
    if (!!textures.rgba8Fallback !== rgba8) {
      rgba8 = !!textures.rgba8Fallback;
      material.fragmentShader = fragGlsl(rgba8);
      material.needsUpdate = true;
      release();
      dirty = true;
    }
    if (!force && !needsUpdate({ sunDir, up, altM, nowMs })) {
      if (pmremRT && scene && scene !== boundScene) {
        scene.environment = pmremRT.texture;
        scene.environmentIntensity = 1.0;
        boundScene = scene;
      }
      return false;
    }
    if (!cubeRT) allocate(renderer);
    read(sunDir, s);
    read(up, u);
    uniforms.uTransTex.value = textures.transmittance;
    uniforms.uIrrTex.value = textures.irradiance;
    uniforms.uSkyView.value = textures.skyView;
    uniforms.uSkySize.value.set(textures.skyViewSize[0], textures.skyViewSize[1]);
    uniforms.uSunDir.value.set(s[0], s[1], s[2]);
    uniforms.uUp.value.set(u[0], u[1], u[2]);
    uniforms.uCamH.value = Number.isFinite(altM) ? altM : 0;
    uniforms.uSunE.value = sunE;

    const previous = renderer.getRenderTarget();
    try {
      cubeCamera.update(renderer, envScene);
      const next = pmrem.fromCubemap(cubeRT.texture, pmremRT);
      if (pmremRT && next !== pmremRT) pmremRT.dispose();
      pmremRT = next;
    } finally {
      renderer.setRenderTarget(previous);
    }
    if (scene) {
      scene.environment = pmremRT.texture;
      scene.environmentIntensity = 1.0;
      boundScene = scene;
    }
    staleRT?.dispose();
    staleRT = null;
    if (!last) last = { elev: 0, up: [0, 1, 0], altM: 0, nowMs: 0 };
    last.elev = elevation(s, u);
    last.up[0] = u[0]; last.up[1] = u[1]; last.up[2] = u[2];
    last.altM = Number.isFinite(altM) ? altM : 0;
    last.nowMs = nowMs;
    dirty = false;
    return true;
  }

  return {
    material,
    uniforms,
    needsUpdate,
    update,
    setTier(next) {
      if (disposed || next === tierName || !P.ATMO_TIERS[next]) return false;
      const before = P.ATMO_TIERS[tierName].envSize;
      tierName = next;
      if (P.ATMO_TIERS[tierName].envSize !== before) release();
      dirty = true;
      return true;
    },
    onContextRestored() { dirty = true; },
    getTexture: () => pmremRT?.texture ?? staleRT?.texture ?? null,
    dispose() {
      if (disposed) return;
      disposed = true;
      if (boundScene) boundScene.environment = null;
      release();
      staleRT?.dispose();
      staleRT = null;
      geometry.dispose();
      material.dispose();
      envScene.remove(mesh);
    },
  };
}
