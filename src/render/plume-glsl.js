// ZADS-6C: GLSL3 source builders for THREE.ShaderMaterial (glslVersion GLSL3). No three import.
// Plume local frame: +x downstream from the nozzle exit plane, metres, rigid modelMatrix (no scale).
// Proxy/shell geometry: open or capped cylinder along x in [0, 1], radius 1.

/**
 * Raymarch proxy material: side BackSide, depthTest false, depthWrite false,
 * CustomBlending with blendSrc One, blendDst OneMinusSrcAlpha (premultiplied).
 */
export const PLUME_CLUSTER_VERT_GLSL = `
uniform float uLen, uBoundR;
out vec3 vPos;
flat out vec3 vCam;
flat out vec3 vFwd;
void main() {
  vPos = position * vec3(uLen, uBoundR, uBoundR);
  mat3 rot = mat3(modelMatrix);
  vCam = transpose(rot) * (cameraPosition - modelMatrix[3].xyz);
  vFwd = transpose(rot) * -vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(vPos, 1.0);
}
`;

// Direct-to-screen output only (low tier). ACES and sRGB match post-fx.js.
export const DISPLAY_GLSL = `
uniform float uOutputSrgb, uExposure;
vec3 toDisplay(vec3 c) {
  const mat3 inM = mat3(0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777);
  const mat3 outM = mat3(1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602);
  c = inM * (c * uExposure / 0.6);
  c = (c * (c + 0.0245786) - 0.000090537) / (c * (0.983729 * c + 0.4329510) + 0.238081);
  c = clamp(outM * c, 0.0, 1.0);
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c));
}
`;

// Shared jet radius profile: matches computePlumeFlow.
const JET_GLSL = `
uniform float uRe, uRj, uExpK, uSpread;
float jetRadius(float x) {
  return max(uRe + (uRj - uRe) * (1.0 - exp(-x * uExpK)) + uSpread * x, 1e-3);
}
float diamonds(float x, float d, float sM, float L) {
  float a = 0.5 + 0.5 * cos(6.2831853 * (x + sM * d) / max(L, 1e-3));
  float b = 0.5 + 0.5 * cos(6.2831853 * (x - sM * d) / max(L, 1e-3));
  return pow(clamp(a * b, 0.0, 1.0), 3.0) * exp(-x / max(4.0 * L, 1e-3));
}
`;

/**
 * One draw per booster cluster. uRing[i] = (radius, count, phase, firstIndex); ring angle is
 * atan(z, y). uThr[k] = throttle of engine k (0 = out). uHalfGap = half the nozzle spacing,
 * 0 for a single engine. uBoundR = flow.boundR + outer ring radius (also uClusterR).
 * uAtmoT is the camera-to-plume transmittance: additive light is attenuated, never in-scattered.
 */
export function buildPlumeRaymarchFrag({ steps = 28, useAtmoTransmittance = true } = {}) {
  const n = Math.max(1, Math.min(96, Math.floor(Number(steps)) || 28));
  return `
#define STEPS ${n}
uniform float uLen, uBoundR, uL, uSM, uShock, uAB, uTimeS, uTeaTeb, uSootExt, uGain;
uniform float uHalfGap, uClusterR, uActiveCount, uThrAvg;
uniform float uThr[33];
uniform vec4 uRing[3];
uniform int uStepCount;
uniform vec3 uCoreRgb, uShearRgb;
uniform sampler2D uDepth;
uniform vec2 uResolution;
uniform float uLogFar, uHasDepth;
${useAtmoTransmittance ? 'uniform vec3 uAtmoT;' : ''}
in vec3 vPos;
flat in vec3 vCam;
flat in vec3 vFwd;
out vec4 outColor;
${JET_GLSL}
float hash(vec3 p) {
  p = fract(mod(p, 289.0) * 0.1031);
  p += dot(p, p.yzx + 33.33);
  return fract((p.x + p.y) * p.z);
}
float noise(vec3 p) {
  vec3 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  vec2 o = vec2(0.0, 1.0);
  return mix(
    mix(mix(hash(i), hash(i + o.yxx), f.x), mix(hash(i + o.xyx), hash(i + o.yyx), f.x), f.y),
    mix(mix(hash(i + o.xxy), hash(i + o.yxy), f.x), mix(hash(i + o.xyy), hash(i + o.yyy), f.x), f.y),
    f.z);
}
// Nearest running nozzle: polar fold, three candidates per ring, constant cost.
vec2 nearest(vec2 q) {
  float best = 1e9, thr = 0.0;
  for (int i = 0; i < 3; i++) {
    vec4 ring = uRing[i];
    if (ring.y < 0.5) continue;
    float da = 6.2831853 / ring.y;
    float ang = dot(q, q) > 1e-8 ? atan(q.y, q.x) : 0.0;
    float k0 = floor((ang - ring.z) / da + 0.5);
    for (int j = -1; j <= 1; j++) {
      float k = k0 + float(j);
      int idx = int(ring.w + mod(k, ring.y) + 0.5);
      float t = uThr[clamp(idx, 0, 32)];
      if (t <= 0.0) continue;
      float a = ring.z + k * da;
      float d = length(q - ring.x * vec2(cos(a), sin(a)));
      if (d < best) { best = d; thr = t; }
    }
  }
  return vec2(best, thr);
}
void main() {
  vec3 rd = normalize(vPos - vCam);
  float ix = 1.0 / (abs(rd.x) > 1e-6 ? rd.x : 1e-6);
  float x0 = -vCam.x * ix, x1 = (uLen - vCam.x) * ix;
  float t0 = max(min(x0, x1), 0.0), t1 = max(x0, x1);
  float a = dot(rd.yz, rd.yz);
  float c = dot(vCam.yz, vCam.yz) - uBoundR * uBoundR;
  if (a > 1e-8) {
    float b = dot(vCam.yz, rd.yz);
    float h = b * b - a * c;
    if (h <= 0.0) discard;
    h = sqrt(h);
    t0 = max(t0, (-b - h) / a);
    t1 = min(t1, (-b + h) / a);
  } else if (c > 0.0) discard;
  if (uHasDepth > 0.5) {
    float d = texture(uDepth, gl_FragCoord.xy / max(uResolution, vec2(1.0))).r;
    float w = exp2(d * uLogFar) - 1.0;
    t1 = min(t1, w / max(dot(rd, vFwd), 1e-4));
  }
  if (t1 <= t0) discard;
  int count = clamp(uStepCount, 1, STEPS);
  float dt = (t1 - t0) / float(count);
  float t = t0 + dt * hash(vec3(gl_FragCoord.xy, 1.0));
  vec3 col = vec3(0.0);
  float trans = 1.0;
  float re = max(uRe, 1e-3);
  for (int i = 0; i < STEPS; i++) {
    if (i >= count) break;
    vec3 p = vCam + rd * t;
    t += dt;
    float x = max(p.x, 0.0);
    float r = jetRadius(x);
    float along = x / max(uLen, 1e-3);
    float fade = 1.0 - smoothstep(0.45, 1.0, along);
    vec2 nz = nearest(p.yz);
    float u = nz.x / r;
    float turb = noise(vec3((x - mod(uTimeS, 64.0) * 90.0) / (2.0 * re), p.yz / re));
    float edge = u + (turb - 0.5) * 0.7 * smoothstep(0.0, 8.0 * re, x);
    float dense = clamp(uAB / 0.88, 0.0, 1.0);
    float falloff = mix(2.0, 1.2, dense);
    float tube = min(pow(re / r, falloff), 4.0);
    float body = (1.0 - smoothstep(0.6, 1.25, edge)) * tube * nz.y;
    float core = exp(-3.0 * u * u) * (1.0 - smoothstep(0.0, max(uAB, 0.05) * uLen, x)) * tube * nz.y;
    float shock = u < 0.85 ? diamonds(x, nz.x, uSM, uL) * uShock * uAB * nz.y : 0.0;
    vec3 emit = uShearRgb * body * (0.35 + 0.4 * turb) + uCoreRgb * (core * 1.4 + shock * 2.5);
    float dens = body;
    // Far field: neighbouring jets merge into one column. Never for a single engine.
    if (uHalfGap > 1e-3) {
      float m = smoothstep(0.8, 2.0, r / uHalfGap);
      float R = max(uClusterR + r, 1e-3);
      float v = length(p.yz) / R;
      float md = (1.0 - smoothstep(0.6, 1.2, v + (turb - 0.5) * 0.5))
        * min(uActiveCount * pow(re / R, falloff), 4.0) * uThrAvg;
      emit = mix(emit, mix(uShearRgb, uCoreRgb, exp(-2.5 * v * v)) * md * (0.45 + 0.35 * turb), m);
      dens = mix(dens, md, m);
    }
    float flash = uTeaTeb * (1.0 - smoothstep(0.0, 2.5 * re, x)) * (1.0 - smoothstep(0.8, 1.6, u)) * step(0.0, nz.y - 1e-4);
    emit += vec3(0.25, 3.0, 0.45) * flash;
    emit *= mix(vec3(1.0), vec3(1.0, 0.7, 0.45), smoothstep(0.2, 0.85, along) * dense);
    float ds = dt / re;
    col += trans * emit * fade * ds * 0.35;
    trans *= exp(-max(uSootExt * dens * fade * ds, 0.0));
  }
  col *= uGain;
  ${useAtmoTransmittance ? 'col *= uAtmoT;' : ''}
  outColor = vec4(max(col, vec3(0.0)), clamp(1.0 - trans, 0.0, 1.0));
}
`;
}

/**
 * Low tier: InstancedBufferGeometry with aOffset (vec3 nozzle position) and aThrottle per engine,
 * any count. AdditiveBlending, depthWrite false, frustumCulled false. Log-depth tested.
 */
export function buildLowTierPlumeVert() {
  return `
#include <common>
#include <logdepthbuf_pars_vertex>
in vec3 aOffset;
in float aThrottle;
uniform float uLen;
${JET_GLSL}
out float vX, vThr, vRim;
void main() {
  float x = position.x * uLen;
  float on = step(1e-4, aThrottle);
  vec2 n = length(position.yz) > 1e-4 ? normalize(position.yz) : vec2(0.0);
  vec3 p = aOffset + vec3(x, n * jetRadius(x)) * on;
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  vec3 nv = normalize(normalMatrix * vec3(0.0, n) + vec3(0.0, 0.0, 1e-5));
  vRim = abs(dot(nv, normalize(-mv.xyz)));
  vX = x;
  vThr = aThrottle * on;
  gl_Position = projectionMatrix * mv;
  #include <logdepthbuf_vertex>
}
`;
}

export function buildLowTierPlumeFrag() {
  return `
#include <logdepthbuf_pars_fragment>
uniform float uLen, uL, uShock, uAB, uGain, uTeaTeb;
uniform vec3 uCoreRgb, uShearRgb, uAtmoT;
${JET_GLSL}${DISPLAY_GLSL}
in float vX, vThr, vRim;
out vec4 outColor;
void main() {
  #include <logdepthbuf_fragment>
  if (vThr <= 0.0) discard;
  float re = max(uRe, 1e-3);
  float soft = pow(clamp(vRim, 0.0, 1.0), 1.5);
  float fade = 1.0 - smoothstep(0.1, 1.0, vX / max(uLen, 1e-3));
  float tube = clamp(re / jetRadius(vX), 0.0, 1.5);
  float shock = diamonds(vX, 0.0, 0.0, uL) * uShock * uAB;
  vec3 col = mix(uCoreRgb, uShearRgb, smoothstep(0.0, 12.0 * re, vX)) * tube * fade + uCoreRgb * shock * 2.0;
  col += vec3(0.25, 3.0, 0.45) * uTeaTeb * (1.0 - smoothstep(0.0, 2.5 * re, vX));
  vec3 hdr = max(col * soft * vThr * uGain * uAtmoT, vec3(0.0));
  outColor = vec4(uOutputSrgb > 0.5 ? toDisplay(hdr) : hdr, 1.0);
}
`;
}

/**
 * RCS puffs: one InstancedMesh (unit sphere), per-instance aStartS from deterministicPlumeTimeS.
 * instanceMatrix places the nozzle with +x along the jet. AdditiveBlending, depthWrite false.
 */
export function buildRcsPuffVert() {
  return `
#include <common>
#include <logdepthbuf_pars_vertex>
in float aStartS;
uniform float uTimeS, uPuffRadius;
out float vFade, vRim;
void main() {
  float age = uTimeS - aStartS;
  float live = step(0.0, age) * step(age, 0.1);
  float k = clamp(age / 0.1, 0.0, 1.0);
  vec3 p = (position * (0.4 + 1.6 * k) * uPuffRadius + vec3(k * 6.0 * uPuffRadius, 0.0, 0.0)) * live;
  vec4 mv = modelViewMatrix * instanceMatrix * vec4(p, 1.0);
  vec3 nv = normalize(normalMatrix * mat3(instanceMatrix) * normal);
  vRim = abs(dot(nv, normalize(-mv.xyz + vec3(1e-6))));
  vFade = (1.0 - k) * live;
  gl_Position = projectionMatrix * mv;
  #include <logdepthbuf_vertex>
}
`;
}

export function buildRcsPuffFrag() {
  return `
#include <logdepthbuf_pars_fragment>
uniform vec3 uAtmoT;
${DISPLAY_GLSL}
in float vFade, vRim;
out vec4 outColor;
void main() {
  #include <logdepthbuf_fragment>
  if (vFade <= 0.0) discard;
  float a = vFade * pow(clamp(vRim, 0.0, 1.0), 2.0);
  vec3 straight = vec3(0.75, 0.78, 0.82) * uAtmoT;
  outColor = vec4((uOutputSrgb > 0.5 ? toDisplay(straight) : straight) * a, a);
}
`;
}
