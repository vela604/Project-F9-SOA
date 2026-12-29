// Shared aerial-perspective uniforms and PBR material patching. No three import.
import * as P from './params.js';
import * as G from './glsl.js';

// Binds the AERIAL_PARS_GLSL names to the shared uniform set.
const BRIDGE_GLSL = `
uniform float uSunE, uCamH, uAtmoEnabled;
uniform vec3 uSunT, uSkyIrr, uSunDir, uUp;
#define uAerialUp uUp
#define uAerialSunDir uSunDir
#define uAerialCamAltKm (uCamH * 0.001)
#define uAerialSunColor (uSunT * uSunE)
#define uAerialAmbient (uSkyIrr / (2.0 * ATMO_PI))
`;

// The bridge declares these, so drop the originals.
const AERIAL_BODY = G.AERIAL_PARS_GLSL.replace(/^uniform \w+ uAerial\w+;\n/gm, '');

function setVec(target, v) {
  const x = v.x ?? v.r ?? v[0];
  const y = v.y ?? v.g ?? v[1];
  const z = v.z ?? v.b ?? v[2];
  if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) target.set(x, y, z);
}

function syncLuts(U, luts) {
  if (!luts) return;
  const t = luts.getTextures();
  U.uTrans.value = t.transmittance;
  U.uMS.value = t.multiScatter;
  U.uIrradiance.value = t.irradiance;
  U.uSkyView.value = t.skyView;
  U.uSkySize.value.set(t.skyViewSize[0], t.skyViewSize[1]);
}

export function createAtmosphereUniforms(THREE, luts) {
  const v3 = (x = 0, y = 0, z = 0) => ({ value: new THREE.Vector3(x, y, z) });
  const U = {
    uTrans: { value: null }, uMS: { value: null }, uIrradiance: { value: null }, uSkyView: { value: null },
    uSkySize: { value: new THREE.Vector2(...P.ATMO_TIERS.medium.skyViewSize) },
    uSunDir: v3(0, 1, 0), uUp: v3(0, 1, 0), uCamH: { value: 0 },
    uSunE: { value: P.SUN_IRRADIANCE_HDR }, uSunT: v3(1, 1, 1), uSkyIrr: v3(),
    uFirePos: v3(), uFireColor: v3(), uAtmoEnabled: { value: 1 },
  };
  syncLuts(U, luts);
  return U;
}

// sunT: sun transmittance times disc visibility. skyIrr: HDR sky irradiance, already scaled by sunE.
export function updateAtmosphereUniforms(U, {
  luts, sunDir, up, altM = 0, sunE = P.SUN_IRRADIANCE_HDR, sunT = null, skyIrr = null, enabled = true,
} = {}) {
  syncLuts(U, luts);
  if (sunDir) setVec(U.uSunDir.value, sunDir);
  if (up) setVec(U.uUp.value, up);
  U.uCamH.value = Number.isFinite(altM) ? altM : 0;
  U.uSunE.value = Number.isFinite(sunE) ? sunE : P.SUN_IRRADIANCE_HDR;
  if (sunT) {
    setVec(U.uSunT.value, sunT);
  } else {
    // No transmittance supplied: a white sun that fades out at the horizon.
    const s = U.uSunDir.value;
    const u = U.uUp.value;
    const vis = Math.min(Math.max((s.x * u.x + s.y * u.y + s.z * u.z + 0.02) * 10, 0), 1);
    U.uSunT.value.set(vis, vis, vis);
  }
  if (skyIrr) setVec(U.uSkyIrr.value, skyIrr);
  else U.uSkyIrr.value.set(0, 0, 0);
  U.uAtmoEnabled.value = enabled ? 1 : 0;
  return U;
}

export function patchAtmosphere(mat, U, { rgba8Fallback = false } = {}) {
  if (!mat || typeof mat !== 'object' || mat.userData?.atmo) return false;
  if (
    mat.transparent === true
    || mat.isPointsMaterial
    || mat.isLineMaterial
    || mat.isLineBasicMaterial
    || mat.isLineDashedMaterial
    || mat.userData?.noAtmo === true
  ) return false;
  // ShaderMaterial uniforms are live objects: merging U would replace its own uSunDir, uUp and others.
  if (mat.isShaderMaterial) return false;
  const prev = mat.onBeforeCompile;
  const prevKey = typeof mat.customProgramCacheKey === 'function' ? mat.customProgramCacheKey() : '';
  mat.userData = { ...(mat.userData ?? {}), atmo: true };
  mat.onBeforeCompile = (shader, renderer) => {
    prev?.call(mat, shader, renderer);
    if (!shader.vertexShader.includes('#include <fog_vertex>')
      || !shader.fragmentShader.includes('#include <opaque_fragment>')) return;
    Object.assign(shader.uniforms, U);
    shader.vertexShader = `varying vec3 vAtmoRel;\n${shader.vertexShader.replace(
      '#include <fog_vertex>',
      '#include <fog_vertex>\n  vAtmoRel = transpose(mat3(viewMatrix)) * mvPosition.xyz;',
    )}`;
    const pars = `${rgba8Fallback ? '#define ATMO_RGBA8_FALLBACK\n' : ''}varying vec3 vAtmoRel;
${G.ATMO_COMMON_GLSL}${BRIDGE_GLSL}${AERIAL_BODY}`;
    shader.fragmentShader = `${pars}\n${shader.fragmentShader.replace(
      '#include <opaque_fragment>',
      `#include <opaque_fragment>
  if (uAtmoEnabled > 0.5) {
    vec3 T, S;
    aerial(vAtmoRel, T, S);
    gl_FragColor.rgb = gl_FragColor.rgb * T + S;
  }`,
    )}`;
  };
  mat.customProgramCacheKey = () => `${prevKey}|atmo1:${rgba8Fallback ? '8' : '16'}`;
  mat.needsUpdate = true;
  return true;
}

export function patchAtmosphereTree(root, U, opts) {
  let count = 0;
  root?.traverse?.((object) => {
    for (const material of [object.material].flat()) {
      if (patchAtmosphere(material, U, opts)) count += 1;
    }
  });
  return count;
}
