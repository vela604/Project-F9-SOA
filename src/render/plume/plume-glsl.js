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

// high/ultra march body: rhombic Mach disks, hot core, heat colour ramp, sooty tail, vacuum bell.
const CINE_BODY = `    vec3 p = vCam + rd * t;
    t += dt;
    float x = max(p.x, 0.0);
    float vac = clamp(1.0 - uAB / 0.88, 0.0, 1.0);
    float r = jetRadius(x);
    // First-stage cluster at altitude: extra bell flare.
    if (uHalfGap > 1e-3) r *= 1.0 + vac * vac * (1.0 - exp(-x / (14.0 * max(uRe, 1e-3))));
    float along = x / max(uLen, 1e-3);
    vec2 nz = nearest(p.yz);
    float u = nz.x / r;
    float adv = x - mod(uTimeS, 64.0) * 90.0;
    vec3 q = vec3(adv / (2.6 * re), p.yz / (0.9 * re));
    float turb = 0.55 * noise(q) + 0.30 * noise(q * 2.03 + 17.0) + 0.15 * noise(q * 4.11 + 41.0);
    float mixing = smoothstep(1.5 * re, 18.0 * re, x);
    float edge = u + (turb - 0.5) * 2.1 * mixing;
    float soot = clamp(uSootExt / 0.08, 0.0, 1.0);
    float dense = 1.0 - vac;
    float falloff = mix(2.0, 1.2, dense);
    float tube = min(pow(re / r, falloff), 4.0);
    float body = (1.0 - smoothstep(0.55, 1.2, edge)) * tube * nz.y;
    float fade = 1.0 - smoothstep(0.45, 1.0, along);
    fade *= mix(1.0, smoothstep(0.25, 0.75, turb) * 1.8, smoothstep(0.25, 0.75, along));
    // Heat ramp: white-yellow, orange-amber, sooty red. Presets keep their hue.
    float heatX = x / re + 7.0 * (edge - 0.4);
    vec3 ember = uShearRgb * mix(vec3(1.0), vec3(0.55, 0.22, 0.14), soot);
    vec3 flame = mix(uCoreRgb, uShearRgb * vec3(1.0, 0.82, 0.6), smoothstep(-1.0, 13.0, heatX));
    flame = mix(flame, ember, smoothstep(28.0, 70.0, heatX));
    vec3 jet = flame * body * (0.08 + 0.75 * turb * turb) * mix(1.0, 0.45, smoothstep(20.0 * re, 70.0 * re, x));
    // Under-expanded: limb-bright translucent bell.
    float rim = exp(-12.0 * (edge - 0.8) * (edge - 0.8));
    vec3 bell = mix(uShearRgb, vec3(0.42, 0.52, 0.85), 0.45 * rim) * (0.25 + 1.1 * rim) * body * (0.7 + 0.6 * turb) * 2.2;
    jet = mix(jet, bell, vac);
    float dens = body;
    // Far field: neighbouring jets merge into one column. Never for a single engine.
    if (uHalfGap > 1e-3) {
      float m = smoothstep(1.1, 2.6, r / uHalfGap);
      float R = max(uClusterR + r, 1e-3);
      float v = length(p.yz) / R;
      float ve = v + (turb - 0.5) * 0.9 * mixing;
      float md = (1.0 - smoothstep(0.5, 1.2, ve)) * min(uActiveCount * pow(re / R, falloff), 4.0) * uThrAvg;
      vec3 mc = mix(uCoreRgb, uShearRgb * vec3(1.0, 0.82, 0.6), smoothstep(0.0, 18.0, heatX + 14.0 * v));
      mc = mix(mc, ember, smoothstep(30.0, 75.0, x / re + 18.0 * (v - 0.3)));
      vec3 merged = mc * md * (0.06 + 0.85 * turb * turb) * mix(1.0, 0.5, smoothstep(20.0 * re, 70.0 * re, x));
      merged = mix(merged, vec3(0.62, 0.6, 0.82) * md * (0.3 + 0.7 * turb), 0.6 * vac) * (1.0 + 1.6 * vac);
      jet = mix(jet, merged, m);
      dens = mix(dens, md, m);
    }
    // Core and diamonds are added after the merge, so a cluster keeps them.
    float cell = max(uL, 1e-3);
    float k = floor(x / cell + 0.5);
    float shockK = clamp(uShock * 3.0, 0.0, 1.0) * dense * dense * dense * dense;
    float node = abs(x - k * cell - (turb - 0.5) * 0.5 * re * mixing) / (0.27 * cell) + nz.x / (0.58 * r);
    float disk = (1.0 - smoothstep(0.45, 1.05, node)) * step(0.5, k) * exp(-pow(max(k - 1.0, 0.0) / 2.8, 2.0));
    float lattice = u < 0.9 ? diamonds(x, nz.x, uSM, uL) : 0.0;
    float gapDim = 1.0 - 0.7 * shockK * exp(-x / (5.0 * cell)) * (1.0 - disk) * smoothstep(0.25 * cell, 0.7 * cell, x);
    float core = exp(-4.0 * u * u) * (1.0 - smoothstep(3.0 * re, max(0.4 * uAB * uLen, 6.0 * re), x)) * tube * nz.y;
    vec3 white = mix(uCoreRgb, vec3(1.0), 0.45);
    vec3 hotEmit = mix(uCoreRgb, white, exp(-x / (6.0 * re))) * core * 1.05 * gapDim * mix(1.0, 0.6, vac)
      + white * (disk * 6.5 + lattice * 0.5) * shockK * nz.y;
    vec3 emit = jet + hotEmit;
    float flash = uTeaTeb * (1.0 - smoothstep(0.0, 2.5 * re, x)) * (1.0 - smoothstep(0.8, 1.6, u)) * step(0.0, nz.y - 1e-4);
    emit += vec3(0.25, 3.0, 0.45) * flash;
    float ds = dt / re;
    col += trans * emit * fade * ds * 0.35;
    float smoke = 1.0 + 1.6 * soot * smoothstep(0.2, 0.6, along);
    trans *= exp(-max(uSootExt * dens * smoke * (1.0 - 0.8 * vac) * fade * ds, 0.0));`;

// Cone around the visible jet: concentrates the samples where there is gas.
const CINE_CLIP = `  {
    float r0 = uClusterR + 2.8 * max(uRe, uRj);
    float kc = 2.8 * uSpread;
    float rad = r0 + kc * vCam.x;
    float qa = a - kc * kc * rd.x * rd.x;
    float qb = dot(vCam.yz, rd.yz) - kc * rd.x * rad;
    float qc = dot(vCam.yz, vCam.yz) - rad * rad;
    if (qa > 1e-6) {
      float h = qb * qb - qa * qc;
      if (h <= 0.0) discard;
      h = sqrt(h);
      t0 = max(t0, (-qb - h) / qa);
      t1 = min(t1, (-qb + h) / qa);
    }
  }
`;

const CLASSIC_BODY = `    vec3 p = vCam + rd * t;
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
    trans *= exp(-max(uSootExt * dens * fade * ds, 0.0));`;

/**
 * One draw per booster cluster. uRing[i] = (radius, count, phase, firstIndex); ring angle is
 * atan(z, y). uThr[k] = throttle of engine k (0 = out). uHalfGap = half the nozzle spacing,
 * 0 for a single engine. uBoundR = flow.boundR + outer ring radius (also uClusterR).
 * uAtmoT is the camera-to-plume transmittance: additive light is attenuated, never in-scattered.
 */
export function buildPlumeRaymarchFrag({ steps = 28, useAtmoTransmittance = true } = {}) {
  const n = Math.max(1, Math.min(96, Math.floor(Number(steps)) || 28));
  const cine = n >= 28;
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
${cine ? CINE_CLIP : ''}  if (uHasDepth > 0.5) {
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
${cine ? CINE_BODY : CLASSIC_BODY}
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
out float vFade, vRim, vT;
out vec2 vAround;
void main() {
  // age stays near zero while the valve is open; after it closes the gas drifts off and thins.
  float age = max(uTimeS - aStartS, 0.0);
  float live = step(age, 0.3);
  float t = clamp(position.x * 0.5 + 0.5, 0.0, 1.0);
  float ring = length(position.yz);
  vec2 radial = ring > 1e-4 ? position.yz / ring : vec2(0.0);
  float width = uPuffRadius * mix(0.3, 3.4, t) * (1.0 - smoothstep(0.82, 1.0, t)) * (1.0 + 3.0 * age);
  vec3 p = vec3(t * 19.0 * uPuffRadius + age * 22.0, radial * width) * live;
  vec4 mv = modelViewMatrix * instanceMatrix * vec4(p, 1.0);
  vec3 nv = normalize(normalMatrix * mat3(instanceMatrix) * vec3(0.0, radial + vec2(1e-5)));
  vRim = abs(dot(nv, normalize(-mv.xyz + vec3(1e-6))));
  vFade = (1.0 - age / 0.3) * live;
  vT = t;
  vAround = radial;
  gl_Position = projectionMatrix * mv;
  #include <logdepthbuf_vertex>
}
`;
}

export function buildRcsPuffFrag() {
  return `
#include <logdepthbuf_pars_fragment>
uniform vec3 uAtmoT;
uniform float uTimeS;
${DISPLAY_GLSL}
in float vFade, vRim, vT;
in vec2 vAround;
out vec4 outColor;
void main() {
  #include <logdepthbuf_fragment>
  if (vFade <= 0.0) discard;
  // Clumps of condensed gas racing away from the nozzle.
  float flow = vT * 26.0 - uTimeS * 55.0;
  float clump = 0.72 + 0.28 * sin(flow + vAround.x * 3.1) * sin(flow * 0.53 + vAround.y * 4.7);
  float body = pow(1.0 - vT, 1.25) * pow(clamp(vRim, 0.0, 1.0), 1.4) * clump;
  float core = (1.0 - smoothstep(0.0, 0.22, vT)) * 0.5;
  float a = clamp((body + core) * vFade, 0.0, 0.92);
  vec3 straight = mix(vec3(0.82, 0.86, 0.92), vec3(1.0), core) * uAtmoT;
  outColor = vec4((uOutputSrgb > 0.5 ? toDisplay(straight) : straight) * a, a);
}
`;
}
