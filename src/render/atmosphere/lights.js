// Physical sun light from CPU transmittance. THREE is injected. Ambient comes from env.js.
import * as P from './params.js';
import { sunAt, targetExposure, smoothExposure } from './math.js';

// Clear-sky diffuse irradiance per unit sun irradiance at sea level, high sun (linear RGB).
const SKY_IRR_ZENITH = Object.freeze([0.04, 0.07, 0.13]);

const clamp01 = (x) => Math.min(Math.max(x, 0), 1);
const comp = (v, i) => (i === 0 ? v.x ?? v.r ?? v[0] : i === 1 ? v.y ?? v.g ?? v[1] : v.z ?? v.b ?? v[2]);
const luminance = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

export function createAtmosphereLights(THREE, { sunE = P.SUN_IRRADIANCE_HDR } = {}) {
  const sunLight = new THREE.DirectionalLight(0xffffff, sunE);
  sunLight.castShadow = true;
  let baseSunE = sunE;
  let exposure = 1.0;
  let scene = null;

  const sun = { color: [0, 0, 0], intensity: 0, T: [0, 0, 0], vis: 0, elevRad: 0, horizonRad: 0 };
  const out = {
    sunColor: [0, 0, 0], intensity: 0, sunT: [0, 0, 0], skyIrr: [0, 0, 0],
    vis: 0, elevRad: 0, exposure,
  };

  // Does not move the light: shadows.js (or the caller) owns position and target.
  function update({
    altM = 0, sunDir, up, dtS = 0.016, sunE: nextSunE, skyIrrEstimate = null, renderer = null,
  }) {
    if (Number.isFinite(nextSunE)) baseSunE = nextSunE;
    let dot = 0;
    let ls = 0;
    let lu = 0;
    for (let i = 0; i < 3; i += 1) {
      const s = comp(sunDir, i);
      const u = comp(up, i);
      dot += s * u;
      ls += s * s;
      lu += u * u;
    }
    const norm = Math.sqrt(ls * lu);
    const muS = norm > 0 ? dot / norm : 0;
    sunAt(altM, muS, baseSunE, sun);

    sunLight.color.setRGB(sun.color[0], sun.color[1], sun.color[2]);
    sunLight.intensity = sun.intensity;

    const altKm = Math.max(Number.isFinite(altM) ? altM : 0, 0) * 1e-3;
    const density = Math.exp(-altKm / P.RAYLEIGH_SCALE_HEIGHT_KM);
    const height = 0.15 + 0.85 * Math.sqrt(clamp01(muS));
    for (let c = 0; c < 3; c += 1) {
      out.sunColor[c] = sun.color[c];
      out.sunT[c] = sun.T[c] * sun.vis;
      // An estimate is taken as already scaled by sunE, like uSkyIrr.
      out.skyIrr[c] = skyIrrEstimate
        ? comp(skyIrrEstimate, c)
        : SKY_IRR_ZENITH[c] * Math.max(baseSunE, 0) * sun.vis * density * height;
    }

    const eDirect = Math.max(baseSunE, 0) * luminance(out.sunT) * clamp01(muS);
    exposure = smoothExposure(exposure, targetExposure(eDirect, luminance(out.skyIrr)), dtS);
    if (renderer) renderer.toneMappingExposure = exposure;

    out.intensity = sun.intensity;
    out.vis = sun.vis;
    out.elevRad = sun.elevRad;
    out.exposure = exposure;
    return out;
  }

  return {
    sunLight,
    target: sunLight.target,
    update,
    getExposure: () => exposure,
    attachTo(next) {
      scene = next;
      scene.add(sunLight);
      scene.add(sunLight.target);
    },
    dispose() {
      scene?.remove?.(sunLight);
      scene?.remove?.(sunLight.target);
      scene = null;
      sunLight.dispose?.();
    },
  };
}
