// Texel-snapped sun shadow frustum, plus a stretched blob shadow for the low tier.
// THREE is injected.
import * as P from './params.js';
import { snapToTexel, quantizeDirectionDeg, blobShadowParams } from './math.js';

const PAD_FAR_M = 1500;
const FLIGHT_FAR_M = 400;
const QUANT_DEG = 0.1;
const BLOB_LIFT_M = 0.2;

const BLOB_VERT = `
#include <common>
#include <logdepthbuf_pars_vertex>
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  #include <logdepthbuf_vertex>
}
`;
const BLOB_FRAG = `
#include <logdepthbuf_pars_fragment>
uniform float uOpacity;
varying vec2 vUv;
void main() {
  #include <logdepthbuf_fragment>
  float r = length(vUv - 0.5) * 2.0;
  gl_FragColor = vec4(0.0, 0.0, 0.0, uOpacity * (1.0 - smoothstep(0.35, 1.0, r)));
}
`;

const copy = (v, out) => {
  out[0] = v.x ?? v[0]; out[1] = v.y ?? v[1]; out[2] = v.z ?? v[2];
  return out;
};
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const normalize = (a) => {
  const len = Math.hypot(a[0], a[1], a[2]);
  if (len > 0) { a[0] /= len; a[1] /= len; a[2] /= len; }
  return len;
};
const cross = (a, b, out) => {
  out[0] = a[1] * b[2] - a[2] * b[1];
  out[1] = a[2] * b[0] - a[0] * b[2];
  out[2] = a[0] * b[1] - a[1] * b[0];
  return out;
};

// ecefToRender: function(v, out), quaternion {x,y,z,w}, Matrix3/Matrix4,
// or a column-major array of 9. Rotation only.
function rotate(m, v, out) {
  if (typeof m === 'function') return copy(m(v, out) ?? out, out);
  const [x, y, z] = v;
  if (m.w !== undefined) {
    const tx = 2 * (m.y * z - m.z * y);
    const ty = 2 * (m.z * x - m.x * z);
    const tz = 2 * (m.x * y - m.y * x);
    out[0] = x + m.w * tx + m.y * tz - m.z * ty;
    out[1] = y + m.w * ty + m.z * tx - m.x * tz;
    out[2] = z + m.w * tz + m.x * ty - m.y * tx;
    return out;
  }
  const e = m.elements ?? m;
  const n = e.length === 16 ? 4 : 3;
  for (let i = 0; i < 3; i += 1) out[i] = e[i] * x + e[n + i] * y + e[2 * n + i] * z;
  return out;
}

const mapSizeFor = (name, mobile) => {
  const cfg = P.ATMO_TIERS[name];
  return !mobile && cfg.desktopUltraShadowMapSize ? cfg.desktopUltraShadowMapSize : cfg.shadowMapSize;
};

export function createAtmosphereShadows(THREE, { tier = 'medium', isMobile = false } = {}) {
  let tierName = P.ATMO_TIERS[tier] ? tier : 'medium';
  let mobile = !!isMobile;
  let light = null;
  let disposed = false;
  let enabled = true;

  const geometry = new THREE.PlaneGeometry(1, 1);
  const material = new THREE.ShaderMaterial({
    vertexShader: BLOB_VERT,
    fragmentShader: BLOB_FRAG,
    uniforms: { uOpacity: { value: 0 } },
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const blobMesh = new THREE.Mesh(geometry, material);
  blobMesh.name = 'atmo-blob-shadow';
  blobMesh.renderOrder = -50;
  blobMesh.visible = false;
  blobMesh.matrixAutoUpdate = false;
  blobMesh.frustumCulled = false;

  const sun = [0, 1, 0];
  const quant = [0, 1, 0];
  const ecef = [0, 0, 0];
  const right = [1, 0, 0];
  const up = [0, 0, 1];
  const ref = [0, 1, 0];
  const anchor = [0, 0, 0];
  const centre = [0, 0, 0];
  const groundUp = [0, 1, 0];
  const body = [0, 0, 0];
  const pad = [0, 0, 0];
  const along = [0, 0, 1];
  const side = [1, 0, 0];
  const state = {
    regime: 'pad', halfExtent: 0, far: 0, sunDir: quant, right, up, centre,
  };

  function setMapSize(shadow, size) {
    if (size <= 0 || (shadow.mapSize.x === size && shadow.mapSize.y === size)) return;
    shadow.mapSize.set(size, size);
    // Three only reallocates the depth map when it is missing.
    shadow.map?.dispose();
    shadow.map = null;
  }

  function applyFrustum(sunLight, halfExtent, far) {
    const cam = sunLight.shadow.camera;
    const size = mapSizeFor(tierName, mobile);
    cam.left = -halfExtent;
    cam.right = halfExtent;
    cam.top = halfExtent;
    cam.bottom = -halfExtent;
    cam.near = 1;
    cam.far = far;
    cam.updateProjectionMatrix();
    if (size > 0) sunLight.shadow.normalBias = 1.5 * ((2 * halfExtent) / size);
  }

  function configureLight(sunLight, opts = {}) {
    if (P.ATMO_TIERS[opts.tier]) tierName = opts.tier;
    if (opts.isMobile !== undefined) mobile = !!opts.isMobile;
    if (opts.enabled !== undefined) enabled = !!opts.enabled;
    light = sunLight;
    const cfg = P.ATMO_TIERS[tierName];
    sunLight.castShadow = enabled && !cfg.useBlobShadow;
    sunLight.shadow.bias = -0.0001;
    setMapSize(sunLight.shadow, mapSizeFor(tierName, mobile));
    applyFrustum(sunLight, cfg.padShadowHalfExtentM, PAD_FAR_M);
    if (!cfg.useBlobShadow) blobMesh.visible = false;
  }

  const blobParams = { lengthM: 0, opacity: 0 };

  function updateBlob(altM, hasPad, vis, elevRad, vehicleHeightM) {
    blobShadowParams(altM, elevRad, vis, vehicleHeightM, blobParams);
    const { lengthM, opacity } = blobParams;
    const height = hasPad
      ? (body[0] - pad[0]) * groundUp[0] + (body[1] - pad[1]) * groundUp[1] + (body[2] - pad[2]) * groundUp[2]
      : altM;
    // Shadow points away from the sun, along the ground.
    const vertical = dot(sun, groundUp);
    for (let i = 0; i < 3; i += 1) along[i] = groundUp[i] * vertical - sun[i];
    if (normalize(along) < 1e-6) {
      cross(groundUp, Math.abs(groundUp[0]) < 0.9 ? [1, 0, 0] : [0, 0, 1], along);
      normalize(along);
    }
    normalize(cross(along, groundUp, side));
    const width = Math.max(vehicleHeightM * 0.12, 1);
    const length = lengthM + width;
    const p = centre;
    for (let i = 0; i < 3; i += 1) {
      p[i] = body[i] - groundUp[i] * (height - BLOB_LIFT_M) + along[i] * (lengthM / 2);
    }
    blobMesh.matrix.set(
      side[0] * width, along[0] * length, groundUp[0], p[0],
      side[1] * width, along[1] * length, groundUp[1], p[1],
      side[2] * width, along[2] * length, groundUp[2], p[2],
      0, 0, 0, 1,
    );
    blobMesh.matrixWorldNeedsUpdate = true;
    material.uniforms.uOpacity.value = 0.6 * opacity;
    blobMesh.visible = opacity > 0.001;
  }

  function update({
    sunLight, altM = 0, bodyPosRender = [0, 0, 0], padPosRender = null, padUp = [0, 1, 0],
    sunDirRender, sunDirEcef = null, ecefToRender = null, vis = 1, elevRad = 0.5, vehicleHeightM = 70,
  }) {
    if (disposed || !sunLight) return null;
    if (sunLight !== light) configureLight(sunLight);
    const cfg = P.ATMO_TIERS[tierName];

    if (sunDirEcef && ecefToRender) {
      quantizeDirectionDeg(copy(sunDirEcef, ecef), QUANT_DEG, ecef);
      rotate(ecefToRender, ecef, quant);
    } else {
      quantizeDirectionDeg(copy(sunDirRender, sun), QUANT_DEG, quant);
    }
    normalize(quant);
    copy(sunDirRender ?? quant, sun);
    normalize(sun);

    const onPad = altM < cfg.padShadowAltThresholdM;
    const halfExtent = onPad ? cfg.padShadowHalfExtentM : cfg.flightShadowHalfExtentM;
    const far = onPad ? PAD_FAR_M : FLIGHT_FAR_M;
    state.regime = onPad ? 'pad' : 'flight';
    state.halfExtent = halfExtent;
    state.far = far;

    copy(padUp, groundUp);
    normalize(groundUp);
    copy(bodyPosRender, body);
    if (padPosRender) copy(padPosRender, pad);

    sunLight.castShadow = enabled && !cfg.useBlobShadow;
    if (cfg.useBlobShadow) {
      // The light still needs its direction.
      for (let i = 0; i < 3; i += 1) centre[i] = body[i];
    } else {
      blobMesh.visible = false;
      // On the pad the snapping anchor is the static pad (not the jittering vehicle or a
      // camera-offset floating-origin point), so panning never moves the shadow texel grid.
      copy(onPad && padPosRender ? pad : body, anchor);
      copy(groundUp, ref);
      if (Math.abs(dot(ref, quant)) > 0.99) {
        const useX = Math.abs(quant[0]) < 0.9;
        ref[0] = useX ? 1 : 0; ref[1] = 0; ref[2] = useX ? 0 : 1;
      }
      normalize(cross(ref, quant, right));
      cross(quant, right, up);
      snapToTexel(anchor, right, up, halfExtent, mapSizeFor(tierName, mobile), centre);
      sunLight.shadow.camera.up.set(up[0], up[1], up[2]);
      applyFrustum(sunLight, halfExtent, far);
    }

    const distance = far / 2;
    sunLight.position.set(
      centre[0] + quant[0] * distance, centre[1] + quant[1] * distance, centre[2] + quant[2] * distance,
    );
    sunLight.target.position.set(centre[0], centre[1], centre[2]);
    sunLight.updateMatrixWorld?.();
    sunLight.target.updateMatrixWorld();

    if (cfg.useBlobShadow) updateBlob(altM, !!padPosRender, vis, elevRad, vehicleHeightM);
    return state;
  }

  return {
    configureLight,
    update,
    setEnabled(next) {
      enabled = !!next;
      if (light) light.castShadow = enabled && !P.ATMO_TIERS[tierName].useBlobShadow;
      return enabled;
    },
    setTier(next, opts = {}) {
      if (disposed || !P.ATMO_TIERS[next]) return false;
      tierName = next;
      if (opts.isMobile !== undefined) mobile = !!opts.isMobile;
      if (light) configureLight(light);
      if (!P.ATMO_TIERS[tierName].useBlobShadow) blobMesh.visible = false;
      return true;
    },
    getBlobMesh: () => blobMesh,
    dispose() {
      if (disposed) return;
      disposed = true;
      blobMesh.visible = false;
      blobMesh.parent?.remove(blobMesh);
      geometry.dispose();
      material.dispose();
    },
  };
}
