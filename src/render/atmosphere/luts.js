// Atmosphere LUT baker. THREE is injected.
import * as P from './params.js';
import * as G from './glsl.js';

const DEG = Math.PI / 180;

export function detectHalfFloatRenderSupport(renderer, { forceRgba8Fallback = false } = {}) {
  if (forceRgba8Fallback || !renderer || renderer.capabilities?.isWebGL2 === false) return false;
  const gl = renderer.extensions ? null : renderer.getContext?.();
  const has = (name) => (renderer.extensions ? renderer.extensions.has(name) : !!gl?.getExtension(name));
  return !!(has('EXT_color_buffer_float') || has('EXT_color_buffer_half_float'));
}

const unit = (v) => {
  const len = Math.hypot(v.x ?? v[0], v.y ?? v[1], v.z ?? v[2]) || 1;
  return [(v.x ?? v[0]) / len, (v.y ?? v[1]) / len, (v.z ?? v[2]) / len];
};
const angleBetween = (a, b) => Math.atan2(
  Math.hypot(a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]),
  a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
);

export function createAtmosphereLuts(THREE, { tier = 'medium', forceRgba8Fallback = false } = {}) {
  let tierName = P.ATMO_TIERS[tier] ? tier : 'medium';
  let rgba8 = !!forceRgba8Fallback;
  let staticDirty = true;
  let skyDirty = true;
  let disposed = false;
  let last = null;

  const target = ([w, h]) => new THREE.WebGLRenderTarget(w, h, {
    type: rgba8 ? THREE.UnsignedByteType : THREE.HalfFloatType,
    format: THREE.RGBAFormat,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
  });
  const targets = {
    transmittance: target(P.LUT_SIZES.transmittance),
    multiScatter: target(P.LUT_SIZES.multiScatter),
    irradiance: target(P.LUT_SIZES.irradiance),
    skyView: target(P.ATMO_TIERS[tierName].skyViewSize),
  };

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const scene = new THREE.Scene();

  const sources = () => ({
    transmittance: G.buildTransmittanceFrag({ rgba8Fallback: rgba8 }),
    multiScatter: G.buildMultiScatterFrag({ rgba8Fallback: rgba8 }),
    irradiance: G.buildIrradianceFrag({ rgba8Fallback: rgba8 }),
    skyView: G.buildSkyViewFrag({ rgba8Fallback: rgba8, marchSteps: P.ATMO_TIERS[tierName].marchSteps }),
  });
  const tex = (name) => ({ value: targets[name].texture });
  const uniforms = {
    transmittance: {},
    multiScatter: { uTransTex: tex('transmittance') },
    irradiance: { uTransTex: tex('transmittance'), uMsTex: tex('multiScatter') },
    skyView: {
      uTransTex: tex('transmittance'),
      uMsTex: tex('multiScatter'),
      uCamRKm: { value: P.ATMO_RG_KM + 0.001 },
      uMuSun: { value: 1 },
      uSunE: { value: P.SUN_IRRADIANCE_HDR },
      uSkySize: { value: new THREE.Vector2(...P.ATMO_TIERS[tierName].skyViewSize) },
    },
  };
  const initial = sources();
  const materials = {};
  for (const name of Object.keys(targets)) {
    materials[name] = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: G.FULLSCREEN_TRI_VERT_GLSL,
      fragmentShader: initial[name],
      uniforms: uniforms[name],
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
  }
  const mesh = new THREE.Mesh(geometry, materials.transmittance);
  mesh.frustumCulled = false;
  scene.add(mesh);

  const rebuild = () => {
    const next = sources();
    for (const name of Object.keys(materials)) {
      materials[name].fragmentShader = next[name];
      materials[name].needsUpdate = true;
    }
  };

  // Texture objects are kept, so uniforms held by callers stay valid.
  const checkSupport = (renderer) => {
    const want = !detectHalfFloatRenderSupport(renderer, { forceRgba8Fallback });
    if (want === rgba8) return;
    rgba8 = want;
    for (const t of Object.values(targets)) {
      t.texture.type = rgba8 ? THREE.UnsignedByteType : THREE.HalfFloatType;
      t.dispose();
    }
    rebuild();
    staticDirty = true;
    skyDirty = true;
  };

  const draw = (renderer, names) => {
    const previous = renderer.getRenderTarget();
    const autoClear = renderer.autoClear;
    try {
      renderer.autoClear = true;
      for (const name of names) {
        mesh.material = materials[name];
        renderer.setRenderTarget(targets[name]);
        renderer.render(scene, camera);
      }
    } finally {
      renderer.setRenderTarget(previous);
      renderer.autoClear = autoClear;
    }
  };

  function bakeStatic(renderer) {
    if (disposed) return false;
    checkSupport(renderer);
    if (!staticDirty) return false;
    draw(renderer, ['transmittance', 'multiScatter', 'irradiance']);
    staticDirty = false;
    skyDirty = true;
    return true;
  }

  function needsSkyViewUpdate({ sunDir, up, altM }) {
    if (skyDirty || !last) return true;
    // The 100 m floor stops centimetre jitter near the ground from re-baking.
    return angleBetween(unit(sunDir), last.sunDir) >= 0.1 * DEG
      || angleBetween(unit(up), last.up) >= 0.5 * DEG
      || Math.abs(altM - last.altM) >= 0.01 * Math.max(Math.abs(last.altM), 100);
  }

  function updateSkyView(renderer, { sunDir, up, altM, sunE = P.SUN_IRRADIANCE_HDR, force = false }) {
    if (disposed) return false;
    bakeStatic(renderer);
    if (!force && !needsSkyViewUpdate({ sunDir, up, altM }) && sunE === last.sunE) return false;
    const s = unit(sunDir);
    const u = unit(up);
    const alt = Number.isFinite(altM) ? altM : 0;
    const uni = uniforms.skyView;
    uni.uCamRKm.value = Math.min(P.ATMO_RG_KM + Math.max(alt, 1) * 1e-3, P.ATMO_RT_KM);
    uni.uMuSun.value = s[0] * u[0] + s[1] * u[1] + s[2] * u[2];
    uni.uSunE.value = sunE;
    draw(renderer, ['skyView']);
    last = { sunDir: s, up: u, altM: alt, sunE };
    skyDirty = false;
    return true;
  }

  return {
    bakeStatic,
    needsSkyViewUpdate,
    updateSkyView,
    setTier(next) {
      if (disposed || next === tierName || !P.ATMO_TIERS[next]) return false;
      const before = P.ATMO_TIERS[tierName].marchSteps;
      tierName = next;
      const { skyViewSize, marchSteps } = P.ATMO_TIERS[tierName];
      targets.skyView.setSize(...skyViewSize);
      uniforms.skyView.uSkySize.value.set(...skyViewSize);
      if (marchSteps !== before) {
        materials.skyView.fragmentShader = sources().skyView;
        materials.skyView.needsUpdate = true;
      }
      skyDirty = true;
      return true;
    },
    onContextRestored(renderer) {
      staticDirty = true;
      skyDirty = true;
      bakeStatic(renderer);
      if (last) updateSkyView(renderer, { ...last, force: true });
    },
    getTextures: () => ({
      transmittance: targets.transmittance.texture,
      multiScatter: targets.multiScatter.texture,
      irradiance: targets.irradiance.texture,
      skyView: targets.skyView.texture,
      rgba8Fallback: rgba8,
      skyViewSize: [...P.ATMO_TIERS[tierName].skyViewSize],
    }),
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const t of Object.values(targets)) t.dispose();
      for (const m of Object.values(materials)) m.dispose();
      geometry.dispose();
      scene.remove(mesh);
    },
  };
}
