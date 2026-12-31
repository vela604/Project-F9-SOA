// ZADS-6C: HDR scene target, dual-filter bloom and ACES composite. THREE is injected.
import { CINEMATIC_FX_TIERS } from '../plume/plume-physics.js';

const VERT = `
out vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;
const HEAD = `
uniform sampler2D tSrc;
uniform vec2 uTexel;
in vec2 vUv;
out vec4 outColor;
vec3 tap(float x, float y) { return max(texture(tSrc, vUv + uTexel * vec2(x, y)).rgb, vec3(0.0)); }
float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
`;
// 5-tap Karis average: a single hot pixel cannot flicker the whole bloom.
const KARIS = `
vec3 karis() {
  vec3 sum = vec3(0.0);
  float total = 0.0;
  for (int i = 0; i < 5; i++) {
    vec2 o = i == 4 ? vec2(0.0) : vec2(i < 2 ? -1.0 : 1.0, mod(float(i), 2.0) < 0.5 ? -1.0 : 1.0);
    vec3 c = min(tap(o.x, o.y), vec3(16.0));
    float w = 1.0 / (1.0 + luma(c));
    sum += c * w;
    total += w;
  }
  return sum / total;
}
`;
const PREFILTER = `${HEAD}${KARIS}
uniform float uThreshold, uHasFx, uFxGlow;
uniform sampler2D tFx;
vec3 bright(vec3 c, float threshold) {
  float l = luma(c);
  float knee = 0.5 * threshold;
  float soft = clamp(l - threshold + knee, 0.0, 2.0 * knee);
  float w = max(soft * soft / (4.0 * knee + 1e-4), l - threshold) / max(l, 1e-4);
  return c * max(w, 0.0);
}
void main() {
  vec3 c = karis();
  vec3 glow = vec3(0.0);
  if (uHasFx > 0.5) {
    vec4 f = 0.25 * (texture(tFx, vUv + uTexel * vec2(-1.0)) + texture(tFx, vUv + uTexel * vec2(1.0, -1.0))
      + texture(tFx, vUv + uTexel * vec2(-1.0, 1.0)) + texture(tFx, vUv + uTexel));
    c *= 1.0 - clamp(f.a, 0.0, 1.0);
    glow = bright(min(max(f.rgb, vec3(0.0)), vec3(16.0)), 0.7 * uThreshold) * uFxGlow;
  }
  outColor = vec4(bright(c, uThreshold) + glow, 1.0);
}
`;
const DOWNSAMPLE = `${HEAD}${KARIS}
void main() { outColor = vec4(karis(), 1.0); }
`;
const UPSAMPLE = `${HEAD}
void main() {
  vec3 c = tap(0.0, 0.0) * 4.0
    + (tap(-1.0, 0.0) + tap(1.0, 0.0) + tap(0.0, -1.0) + tap(0.0, 1.0)) * 2.0
    + tap(-1.0, -1.0) + tap(1.0, -1.0) + tap(-1.0, 1.0) + tap(1.0, 1.0);
  outColor = vec4(c / 16.0, 1.0);
}
`;
// ACES matches three's ACESFilmicToneMapping, so the bypassed tier looks alike.
const COMPOSITE = `
uniform sampler2D tSrc, tBloom, tFx;
uniform float uBloom, uExposure, uHasFx, uHaze, uTimeS, uAspect;
uniform vec2 uHazeCenter;
in vec2 vUv;
out vec4 outColor;
vec3 aces(vec3 c) {
  const mat3 inM = mat3(0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777);
  const mat3 outM = mat3(1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602);
  c = inM * (c * uExposure / 0.6);
  c = (c * (c + 0.0245786) - 0.000090537) / (c * (0.983729 * c + 0.4329510) + 0.238081);
  return clamp(outM * c, 0.0, 1.0);
}
void main() {
  vec2 uv = vUv;
  vec4 fxRaw = uHasFx > 0.5 ? texture(tFx, vUv) : vec4(0.0);
  if (uHaze > 0.0) {
    vec2 d = (vUv - uHazeCenter) * vec2(uAspect, 1.0);
    float fall = 1.0 - smoothstep(0.01, 0.14, length(d));
    float plumeMask = uHasFx > 0.5
      ? smoothstep(0.01, 0.22, clamp(fxRaw.a + length(fxRaw.rgb) * 0.45, 0.0, 1.0))
      : 1.0;
    uv += vec2(sin(vUv.y * 190.0 + uTimeS * 25.0), cos(vUv.x * 165.0 + uTimeS * 21.0))
      * uHaze * fall * plumeMask * 0.0014;
  }
  vec3 c = texture(tSrc, uv).rgb;
  if (uHasFx > 0.5) {
    vec4 fx = uHaze > 0.0 ? texture(tFx, uv) : fxRaw;
    c = c * (1.0 - clamp(fx.a, 0.0, 1.0)) + fx.rgb;
  }
  c += uBloom * texture(tBloom, uv).rgb;
  c = aces(max(c, vec3(0.0)));
  outColor = vec4(mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c)), 1.0);
}
`;

export function createPostFx(THREE, {
  tier = 'medium', width = 1280, height = 720, forceRgba8Fallback = false, useMsaa = false,
} = {}) {
  if (!THREE) throw new TypeError('createPostFx: THREE must be injected');
  let tierName = CINEMATIC_FX_TIERS[tier] ? tier : 'medium';
  let w = Math.max(1, Math.floor(width));
  let h = Math.max(1, Math.floor(height));
  let main = null;
  let fx = null;
  let fxUsed = false;
  let savedAutoClear = null;
  let disposed = false;
  const mipTargets = [];
  const type = forceRgba8Fallback ? THREE.UnsignedByteType : THREE.HalfFloatType;
  const savedClear = new THREE.Color();
  const bypassed = () => CINEMATIC_FX_TIERS[tierName].bloomMips === 0;
  const fxSize = () => {
    const s = CINEMATIC_FX_TIERS[tierName].resScale;
    return { width: Math.max(1, Math.round(w * s)), height: Math.max(1, Math.round(h * s)) };
  };

  const pass = (fragmentShader, uniforms, extra) => new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3 ?? '300 es', vertexShader: VERT, fragmentShader, uniforms,
    depthTest: false, depthWrite: false, blending: THREE.NoBlending, ...extra,
  });
  const filterUniforms = () => ({ tSrc: { value: null }, uTexel: { value: new THREE.Vector2() } });
  const materials = {
    // An 8-bit target clips at 1, so the fallback needs a lower threshold.
    prefilter: pass(PREFILTER, { ...filterUniforms(), uThreshold: { value: forceRgba8Fallback ? 0.85 : 1.1 }, tFx: { value: null }, uHasFx: { value: 0 }, uFxGlow: { value: 2 } }),
    downsample: pass(DOWNSAMPLE, filterUniforms()),
    upsample: pass(UPSAMPLE, filterUniforms(), { blending: THREE.AdditiveBlending, transparent: true }),
    composite: pass(COMPOSITE, {
      tSrc: { value: null }, tBloom: { value: null }, tFx: { value: null },
      uBloom: { value: 0 }, uExposure: { value: 1 }, uHasFx: { value: 0 }, uHaze: { value: 0 },
      uTimeS: { value: 0 }, uAspect: { value: 1 }, uHazeCenter: { value: new THREE.Vector2(0.5, 0.5) },
    }),
  };

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
  const quad = new THREE.Mesh(geometry, materials.composite);
  quad.frustumCulled = false;
  const scene = new THREE.Scene();
  scene.add(quad);
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  const target = (tw, th, options = {}) => new THREE.WebGLRenderTarget(tw, th, {
    type, depthBuffer: false, stencilBuffer: false,
    minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, ...options,
  });

  function release() {
    main?.depthTexture?.dispose();
    main?.dispose();
    fx?.dispose();
    main = null;
    fx = null;
    fxUsed = false;
    for (const t of mipTargets) t.dispose();
    mipTargets.length = 0;
  }

  function allocate() {
    release();
    if (bypassed() || disposed) return;
    const config = CINEMATIC_FX_TIERS[tierName];
    // Multisampled FBO plus DepthTexture is incomplete on many GPUs: choose one.
    const msaa = useMsaa && config.msaa > 0;
    const options = { depthBuffer: true, samples: msaa ? config.msaa : 0 };
    if (!msaa) {
      options.depthTexture = new THREE.DepthTexture(w, h);
      options.depthTexture.type = THREE.UnsignedIntType;
    }
    main = target(w, h, options);
    for (let i = 0; i < config.bloomMips; i += 1) {
      mipTargets.push(target(Math.max(1, w >> (i + 1)), Math.max(1, h >> (i + 1))));
    }
  }
  allocate();

  function draw(renderer, material, out, src, srcW, srcH) {
    if (src) {
      material.uniforms.tSrc.value = src;
      material.uniforms.uTexel?.value.set(1 / srcW, 1 / srcH);
    }
    quad.material = material;
    renderer.setRenderTarget(out);
    renderer.render(scene, camera);
  }

  return {
    mipTargets,
    isBypassed: bypassed,
    getDepthTexture: () => main?.depthTexture ?? null,
    getSceneTarget: () => main,
    getFxSize: fxSize,
    beginScene(renderer) {
      if (savedAutoClear !== null) {
        renderer.autoClear = savedAutoClear;
        savedAutoClear = null;
      }
      fxUsed = false;
      renderer.setRenderTarget(main);
      renderer.clear();
      return main;
    },
    /**
     * Optional second pass for effects that sample scene depth: a depth-less HDR layer, composited
     * premultiplied over the scene. Returns null when bypassed or MSAA is on (draw in the scene).
     */
    beginFx(renderer) {
      if (!main?.depthTexture) return null;
      fx ??= target(fxSize().width, fxSize().height);
      if (savedAutoClear === null) savedAutoClear = renderer.autoClear;
      renderer.getClearColor(savedClear);
      const alpha = renderer.getClearAlpha();
      renderer.setRenderTarget(fx);
      renderer.setClearColor(0x000000, 0);
      renderer.clear();
      renderer.setClearColor(savedClear, alpha);
      renderer.autoClear = false;
      fxUsed = true;
      return fx;
    },
    endAndPresent(renderer, {
      bloomStrength = 0.35, exposure = 1.0, heatHazeCenter = null, heatHazeStrength = 0, timeS = 0,
    } = {}) {
      if (!main) return;
      const restoreAutoClear = savedAutoClear !== null ? savedAutoClear : renderer.autoClear;
      savedAutoClear = null;
      renderer.autoClear = false;
      try {
        // Five or more mips (high/ultra) spread the halo wide, so it can carry more energy.
        materials.prefilter.uniforms.uFxGlow.value = mipTargets.length >= 5 ? 3 : 2;
        materials.prefilter.uniforms.tFx.value = fxUsed ? fx.texture : null;
        materials.prefilter.uniforms.uHasFx.value = fxUsed ? 1 : 0;
        draw(renderer, materials.prefilter, mipTargets[0], main.texture, w, h);
        for (let i = 1; i < mipTargets.length; i += 1) {
          const from = mipTargets[i - 1];
          draw(renderer, materials.downsample, mipTargets[i], from.texture, from.width, from.height);
        }
        for (let i = mipTargets.length - 2; i >= 0; i -= 1) {
          const from = mipTargets[i + 1];
          draw(renderer, materials.upsample, mipTargets[i], from.texture, from.width, from.height);
        }
        const u = materials.composite.uniforms;
        u.tSrc.value = main.texture;
        u.tBloom.value = mipTargets[0].texture;
        u.tFx.value = fxUsed ? fx.texture : null;
        u.uHasFx.value = fxUsed ? 1 : 0;
        u.uBloom.value = bloomStrength / mipTargets.length;
        u.uExposure.value = exposure;
        u.uAspect.value = w / h;
        u.uTimeS.value = timeS % 1000;
        const haze = CINEMATIC_FX_TIERS[tierName].heatHaze && heatHazeCenter;
        u.uHaze.value = haze ? heatHazeStrength : 0;
        if (haze) u.uHazeCenter.value.set(heatHazeCenter[0], heatHazeCenter[1]);
        draw(renderer, materials.composite, null);
      } finally {
        renderer.autoClear = restoreAutoClear;
      }
    },
    // Depth texture identity changes on resize, tier change and context restore: rebind it.
    setSize(nextW, nextH) {
      const nw = Math.max(1, Math.floor(nextW));
      const nh = Math.max(1, Math.floor(nextH));
      if (nw === w && nh === h) return;
      w = nw;
      h = nh;
      allocate();
    },
    setTier(nextTier) {
      if (!CINEMATIC_FX_TIERS[nextTier] || nextTier === tierName) return;
      tierName = nextTier;
      allocate();
    },
    onContextRestored() {
      allocate();
      for (const m of Object.values(materials)) m.needsUpdate = true;
    },
    dispose() {
      disposed = true;
      release();
      geometry.dispose();
      for (const m of Object.values(materials)) m.dispose();
    },
  };
}
