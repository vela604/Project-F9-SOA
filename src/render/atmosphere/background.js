// Fullscreen Earth and sky mesh. THREE is injected.
// camFromEarthCenterM, camera.matrixWorld, sunDir and up share one world frame with y along
// the polar axis; theta is the Earth's spin about that axis and only moves the maps.
import * as P from './params.js';
import * as G from './glsl.js';
import { ellipsoidCameraParams } from './math.js';
import { EARTH } from '../../config/constants.js';

const WAVE_PERIOD_M = 256;
const TIME_PERIOD_S = 20 * Math.PI; // every wave frequency completes whole cycles
const MAPS = ['dayMap', 'nightMap', 'cloudMap', 'roughnessMap'];
const HAS = { dayMap: 'uHasDayMap', nightMap: 'uHasNightMap', cloudMap: 'uHasCloudMap', roughnessMap: 'uHasRoughMap' };
const UNIFORM_OF = { dayMap: 'uDayMap', nightMap: 'uNightMap', cloudMap: 'uCloudMap', roughnessMap: 'uRoughnessMap' };

const finite = (x, fallback) => (Number.isFinite(x) ? x : fallback);
const wrap = (v, period) => ((finite(v, 0) % period) + period) % period;

function swap(source, find, replacement) {
  if (!source.includes(find)) throw new Error(`atmosphere background: glsl.js no longer has "${find}"`);
  return source.replace(find, () => replacement);
}

// Maps the glsl.js background source onto this module's uniform set.
function adapt(source) {
  let s = source;
  s = swap(s, 'uniform float uCamRKm;', 'uniform float uCamH;\n#define uCamRKm (RG + uCamH * 0.001)');
  s = swap(s, 'uniform float uLogDepthFC;', 'uniform float uLogFar;\n#define uLogDepthFC (2.0 / uLogFar)');
  s = swap(s, 'uniform vec3 uCamRight, uCamUp, uCamForward, uUp, uSunDir;',
    'uniform mat4 uInvProj;\nuniform mat3 uCamRot;\nuniform vec3 uCamFwd, uUp, uSunDir;');
  s = swap(s, 'uniform vec2 uTanHalfFov, uSkySize;', `uniform vec2 uSkySize;
uniform float uTheta, uCityGain, uCloudShadow, uHasRoughMap;
uniform sampler2D uRoughnessMap;
vec3 earthFixed(vec3 v) {
  float c = cos(uTheta), s = sin(uTheta);
  return vec3(v.x * c - v.z * s, v.y, v.x * s + v.z * c);
}`);
  s = swap(s, 'vec3 d = normalize(uCamForward + uCamRight * vNdc.x * uTanHalfFov.x + uCamUp * vNdc.y * uTanHalfFov.y);',
    'vec4 view = uInvProj * vec4(vNdc, -1.0, 1.0);\n  vec3 d = normalize(uCamRot * (view.xyz / view.w));');
  s = swap(s, 'vec3 n = normalize(vec3(p.x, p.y * uYScale, p.z));\n  return',
    'vec3 n = earthFixed(normalize(vec3(p.x, p.y * uYScale, p.z)));\n  return');
  s = swap(s, 'normalize(p) * 900.0', 'normalize(earthFixed(p)) * 900.0');
  s = swap(s, '1.0 - 0.7 * cloudAlpha', '1.0 - 0.7 * uCloudShadow * cloudAlpha');
  s = swap(s, 'float a2 = 0.02;', `float rough = textureGrad(uRoughnessMap, uv, gx, gy).g;
    float a2 = mix(0.02, max(rough * rough * rough * rough, 0.002), uHasRoughMap);`);
  s = swap(s, '* 1.35;', '* (0.04 + 0.50 * smoothstep(2000.0, 30000.0, uCamH)) * uCityGain;');
  s = s.replaceAll('uWaveOriginM', 'uWaveOffset');
  return s.replace(/\buTransTex\b/g, 'uTrans').replace(/\buMsTex\b/g, 'uMS')
    .replace(/\buIrrTex\b/g, 'uIrradiance').replace(/\buSkyTex\b/g, 'uSkyView')
    .replace(/\buCamForward\b/g, 'uCamFwd');
}

const keyOf = (t, rgba8) => [t.marchSteps, t.waves, t.cloudShadow, t.cloudDetail, rgba8].join('|');

export function createAtmosphereBackground(THREE, { luts, tier = 'medium', textures = {} } = {}) {
  if (!luts) throw new TypeError('createAtmosphereBackground: luts is required');
  let tierName = P.ATMO_TIERS[tier] ? tier : 'medium';
  let disposed = false;
  const first = luts.getTextures();
  let rgba8 = first.rgba8Fallback;

  const blank = new THREE.DataTexture(new Uint8Array(4), 1, 1);
  blank.needsUpdate = true;

  const num = (value) => ({ value });
  const v3 = (x = 0, y = 0, z = 0) => ({ value: new THREE.Vector3(x, y, z) });
  const uniforms = {
    uTrans: num(first.transmittance), uMS: num(first.multiScatter),
    uIrradiance: num(first.irradiance), uSkyView: num(first.skyView),
    uSkySize: { value: new THREE.Vector2(...first.skyViewSize) },
    uInvProj: { value: new THREE.Matrix4() }, uCamRot: { value: new THREE.Matrix3() },
    uO: v3(EARTH.a, 0, 0), uCamFwd: v3(0, 0, -1), uSunDir: v3(1, 0, 0), uUp: v3(0, 1, 0),
    uEast: v3(1, 0, 0), uNorth: v3(0, 0, -1),
    uC: num(0), uCCloud: num(0), uYScale: num(P.ELLIPSOID_Y_SCALE), uCamH: num(0),
    uLogFar: num(Math.log2(5e8 + 1)), uTheta: num(0), uSunE: num(P.SUN_IRRADIANCE_HDR),
    uWaveOffset: { value: new THREE.Vector2(0, 0) }, uTime: num(0),
    uCityGain: num(1), uCloudShadow: num(1), uCloudOffset: num(0),
  };
  for (const name of MAPS) {
    uniforms[UNIFORM_OF[name]] = num(blank);
    uniforms[HAS[name]] = num(0);
  }

  const makeMaterial = () => new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3 ?? '300 es',
    vertexShader: G.FULLSCREEN_TRI_VERT_GLSL,
    fragmentShader: adapt(G.buildBackgroundFrag({ ...P.ATMO_TIERS[tierName], rgba8Fallback: rgba8 })),
    uniforms,
    depthTest: true,
    depthFunc: THREE.AlwaysDepth ?? 1,
    depthWrite: true,
    side: THREE.FrontSide ?? 0,
  });

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
  let material = makeMaterial();
  let key = keyOf(P.ATMO_TIERS[tierName], rgba8);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'atmo-earth-sky';
  mesh.renderOrder = -1000;
  mesh.frustumCulled = false;

  const ellip = { o: [0, 0, 0], uC: 0, uCCloud: 0, altM: 0, rKm: 0 };

  const rebuildIfChanged = () => {
    const next = keyOf(P.ATMO_TIERS[tierName], rgba8);
    if (next === key) return false;
    const old = material;
    material = makeMaterial();
    mesh.material = material;
    old.dispose();
    key = next;
    return true;
  };

  const syncLuts = () => {
    const t = luts.getTextures();
    uniforms.uTrans.value = t.transmittance;
    uniforms.uMS.value = t.multiScatter;
    uniforms.uIrradiance.value = t.irradiance;
    uniforms.uSkyView.value = t.skyView;
    uniforms.uSkySize.value.set(t.skyViewSize[0], t.skyViewSize[1]);
    if (t.rgba8Fallback !== rgba8) {
      rgba8 = t.rgba8Fallback;
      rebuildIfChanged();
    }
  };

  const setDir = (target, v) => {
    const x = v.x ?? v[0];
    const y = v.y ?? v[1];
    const z = v.z ?? v[2];
    const len = Math.hypot(x, y, z);
    if (len > 0 && Number.isFinite(len)) target.set(x / len, y / len, z / len);
  };

  function update({
    camera, camFromEarthCenterM, theta = 0, sunDir, up, sunE = P.SUN_IRRADIANCE_HDR,
    waveEnuM = null, timeS = 0, cityGain = 1.0,
  }) {
    if (disposed) return;
    syncLuts();
    ellipsoidCameraParams(camFromEarthCenterM, ellip);
    uniforms.uO.value.set(ellip.o[0], ellip.o[1], ellip.o[2]);
    uniforms.uC.value = ellip.uC;
    uniforms.uCCloud.value = ellip.uCCloud;
    uniforms.uCamH.value = ellip.altM;

    camera.updateMatrixWorld?.();
    uniforms.uInvProj.value.copy(camera.projectionMatrixInverse);
    uniforms.uCamRot.value.setFromMatrix4(camera.matrixWorld);
    const e = camera.matrixWorld.elements;
    const fwd = Math.hypot(e[8], e[9], e[10]) || 1;
    uniforms.uCamFwd.value.set(-e[8] / fwd, -e[9] / fwd, -e[10] / fwd);
    const far = camera.far > 0 && Number.isFinite(camera.far) ? camera.far : 5e8;
    uniforms.uLogFar.value = Math.log2(far + 1);

    if (sunDir) setDir(uniforms.uSunDir.value, sunDir);
    if (up) setDir(uniforms.uUp.value, up);
    if (ellip.altM > 50e3 && camFromEarthCenterM) setDir(uniforms.uUp.value, camFromEarthCenterM);
    // East is polar axis cross up; at a pole any horizontal axis will do.
    const u = uniforms.uUp.value;
    const h = Math.hypot(u.x, u.z);
    const ex = h > 1e-9 ? u.z / h : 1;
    const ez = h > 1e-9 ? -u.x / h : 0;
    uniforms.uEast.value.set(ex, 0, ez);
    uniforms.uNorth.value.set(u.y * ez, u.z * ex - u.x * ez, -u.y * ex);

    uniforms.uTheta.value = wrap(theta, 2 * Math.PI);
    uniforms.uSunE.value = finite(sunE, P.SUN_IRRADIANCE_HDR);
    uniforms.uWaveOffset.value.set(
      wrap(waveEnuM?.[0], WAVE_PERIOD_M), wrap(waveEnuM?.[1], WAVE_PERIOD_M),
    );
    uniforms.uTime.value = wrap(timeS, TIME_PERIOD_S);
    uniforms.uCityGain.value = finite(cityGain, 1);
  }

  // undefined keeps the current map; null goes back to the fallback.
  function setTextures(next = {}) {
    if (disposed) return;
    for (const name of MAPS) {
      if (next[name] === undefined) continue;
      uniforms[UNIFORM_OF[name]].value = next[name] ?? blank;
      uniforms[HAS[name]].value = next[name] ? 1 : 0;
    }
  }
  setTextures(textures);

  return {
    mesh,
    uniforms,
    get material() { return material; },
    update,
    setTextures,
    setTier(nextTier) {
      if (disposed || !P.ATMO_TIERS[nextTier]) return false;
      tierName = nextTier;
      return rebuildIfChanged();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      geometry.dispose();
      material.dispose();
      blank.dispose();
      mesh.parent?.remove(mesh);
    },
  };
}
