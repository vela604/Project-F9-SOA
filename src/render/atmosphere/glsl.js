// GLSL ES 3.0 source builders for THREE.GLSL3 ShaderMaterial. No three import.
import * as P from './params.js';

const f = (n) => (Number.isInteger(n) ? n.toFixed(1) : String(n));
const v3 = (a) => `vec3(${a.map(f).join(', ')})`;

export const ATMO_COMMON_GLSL = `
#define ATMO_PI 3.14159265358979
#define RG ${f(P.ATMO_RG_KM)}
#define RT ${f(P.ATMO_RT_KM)}
#define BR ${v3(P.RAYLEIGH_SCATTER_KM)}
#define BMS ${f(P.MIE_SCATTER_KM)}
#define BME ${f(P.MIE_EXTINCTION_KM)}
#define BO ${v3(P.OZONE_ABSORB_KM)}
#define MIE_G ${f(P.MIE_G)}
#define SUN_RAD ${f(P.SUN_ANGULAR_RADIUS_RAD)}
uniform sampler2D uTransTex;
uniform sampler2D uMsTex;
uniform sampler2D uIrrTex;

float safeSqrt(float x) { return sqrt(max(x, 0.0)); }
float distTop(float r, float mu) { return max(0.0, -r * mu + safeSqrt(r * r * (mu * mu - 1.0) + RT * RT)); }
bool hitsGround(float r, float mu) { return mu < 0.0 && r * r * (mu * mu - 1.0) + RG * RG >= 0.0; }
float toSub(float x, float n) { return 0.5 / n + clamp(x, 0.0, 1.0) * (1.0 - 1.0 / n); }
float fromSub(float u, float n) { return clamp((u - 0.5 / n) / (1.0 - 1.0 / n), 0.0, 1.0); }

float atmoHash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
#ifdef ATMO_RGBA8_FALLBACK
float atmoDither() { return (atmoHash(gl_FragCoord.xy) - 0.5) / 255.0; }
vec3 encodeTrans(vec3 x) { return sqrt(clamp(x, 0.0, 1.0)); }
vec3 decodeTrans(vec3 x) { return x * x; }
vec3 encodeHdr(vec3 L) { vec3 l = max(L, 0.0); return clamp(sqrt(l / (1.0 + l)) + atmoDither(), 0.0, 1.0); }
vec3 decodeHdr(vec3 y) { vec3 y2 = y * y; return y2 / max(1.0 - y2, vec3(1e-4)); }
#else
vec3 encodeTrans(vec3 x) { return x; }
vec3 decodeTrans(vec3 x) { return x; }
vec3 encodeHdr(vec3 L) { return max(L, 0.0); }
vec3 decodeHdr(vec3 y) { return y; }
#endif

void medium(float h, out vec3 sR, out float sM, out vec3 ext) {
  h = max(h, 0.0);
  float dR = exp(-h / ${f(P.RAYLEIGH_SCALE_HEIGHT_KM)});
  float dM = exp(-h / ${f(P.MIE_SCALE_HEIGHT_KM)});
  float dO = max(0.0, 1.0 - abs(h - ${f(P.OZONE_CENTER_KM)}) / ${f(P.OZONE_HALF_WIDTH_KM)});
  sR = BR * dR;
  sM = BMS * dM;
  ext = sR + BME * dM + BO * dO;
}

vec2 transUv(float r, float mu) {
  r = clamp(r, RG, RT);
  float H = safeSqrt(RT * RT - RG * RG);
  float rho = safeSqrt(r * r - RG * RG);
  float dMin = RT - r;
  float xMu = (distTop(r, mu) - dMin) / max(rho + H - dMin, 1e-4);
  return vec2(toSub(xMu, ${f(P.LUT_SIZES.transmittance[0])}), toSub(rho / H, ${f(P.LUT_SIZES.transmittance[1])}));
}
vec3 transAt(float r, float mu) { return decodeTrans(texture(uTransTex, transUv(r, mu)).rgb); }

vec3 sunT(float r, float muS) {
  r = clamp(r, RG + 0.001, RT);
  float s = RG / r;
  float cosH = -safeSqrt(1.0 - s * s);
  float w = SUN_RAD * s;
  return transAt(r, max(muS, cosH + 1e-4)) * smoothstep(cosH - w, cosH + w, muS);
}

vec2 sunHeightUv(float r, float muS, vec2 size) {
  return vec2(toSub(muS * 0.5 + 0.5, size.x), toSub((r - RG) / (RT - RG), size.y));
}
vec3 msAt(float r, float muS) {
  return decodeHdr(texture(uMsTex, sunHeightUv(r, muS, vec2(${P.LUT_SIZES.multiScatter.map(f).join(', ')}))).rgb);
}
vec3 irradianceAt(float r, float muS) {
  return decodeHdr(texture(uIrrTex, sunHeightUv(r, muS, vec2(${P.LUT_SIZES.irradiance.map(f).join(', ')}))).rgb);
}

float phaseR(float nu) { return 3.0 / (16.0 * ATMO_PI) * (1.0 + nu * nu); }
float phaseM(float nu) {
  float g2 = MIE_G * MIE_G;
  float den = pow(max(1.0 + g2 - 2.0 * MIE_G * nu, 1e-4), 1.5);
  return 3.0 / (8.0 * ATMO_PI) * (1.0 - g2) * (1.0 + nu * nu) / ((2.0 + g2) * den);
}

// Sky-view mapping: u is azimuth from the sun, v is zenith angle packed at the horizon.
float horizonDip(float r) { return acos(clamp(safeSqrt(r * r - RG * RG) / r, -1.0, 1.0)); }
vec2 skyUv(float zen, float az, float r, vec2 size) {
  float beta = horizonDip(r);
  float zh = ATMO_PI - beta;
  float v = zen < zh
    ? 0.5 * (1.0 - safeSqrt(1.0 - zen / zh))
    : 0.5 + 0.5 * safeSqrt((zen - zh) / max(beta, 1e-4));
  return vec2(toSub(az / ATMO_PI, size.x), toSub(v, size.y));
}
vec2 invSkyUv(vec2 uv, float r, vec2 size) {
  float beta = horizonDip(r);
  float zh = ATMO_PI - beta;
  float u = fromSub(uv.x, size.x);
  float v = fromSub(uv.y, size.y);
  float a = 1.0 - 2.0 * v;
  float b = 2.0 * v - 1.0;
  float zen = v < 0.5 ? zh * (1.0 - a * a) : zh + beta * b * b;
  return vec2(zen, u * ATMO_PI);
}

// Atmosphere part of a ray, cut at the ground. Empty when x >= y.
vec2 atmoSegment(float r, float mu) {
  float t0 = 0.0;
  if (r > RT) {
    float disc = RT * RT - r * r * (1.0 - mu * mu);
    if (disc <= 0.0 || mu >= 0.0) return vec2(0.0);
    t0 = max(-r * mu - sqrt(disc), 0.0);
  }
  float t1 = hitsGround(r, mu)
    ? -r * mu - safeSqrt(r * r * (mu * mu - 1.0) + RG * RG)
    : distTop(r, mu);
  return vec2(t0, max(t1, t0));
}
`;

// Needs ATMO_COMMON_GLSL first. rel is fragment minus camera in metres.
export const AERIAL_PARS_GLSL = `
uniform vec3 uAerialUp;
uniform vec3 uAerialSunDir;
uniform vec3 uAerialSunColor;
uniform vec3 uAerialAmbient;
uniform float uAerialCamAltKm;

float odExp(float h0, float dh, float dist, float H) {
  float x = clamp(dh / H, -20.0, 20.0);
  float k = abs(x) < 1e-3 ? 1.0 - 0.5 * x : (1.0 - exp(-x)) / x;
  return dist * exp(-max(h0, 0.0) / H) * k;
}
void aerial(vec3 rel, out vec3 T, out vec3 S) {
  float len = length(rel);
  vec3 d = rel / max(len, 1e-4);
  float dist = len * 0.001;
  float dh = dot(rel, uAerialUp) * 0.001;
  float oR = odExp(uAerialCamAltKm, dh, dist, ${f(P.RAYLEIGH_SCALE_HEIGHT_KM)});
  float oM = odExp(uAerialCamAltKm, dh, dist, ${f(P.MIE_SCALE_HEIGHT_KM)});
  vec3 tau = BR * oR + BME * oM;
  T = exp(-tau);
  float nu = dot(d, uAerialSunDir);
  vec3 src = (BR * oR * phaseR(nu) + vec3(BMS * oM * phaseM(nu))) * uAerialSunColor
    + (BR * oR + BMS * oM) * uAerialAmbient;
  S = src * (1.0 - T) / max(tau, vec3(1e-6));
}
`;

export const FULLSCREEN_TRI_VERT_GLSL = `
out vec2 vUv;
out vec2 vNdc;
void main() {
  vNdc = position.xy;
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

// Three r170 declares no fragment output for GLSL3, so declare it here.
const header = (rgba8, extra = '') => `${rgba8 ? '#define ATMO_RGBA8_FALLBACK\n' : ''}${extra}
layout(location = 0) out highp vec4 pc_fragColor;
#define gl_FragColor pc_fragColor
in vec2 vUv;
in vec2 vNdc;
${ATMO_COMMON_GLSL}`;

const MARCH_GLSL = `
// Single plus multiple scattering per unit sun irradiance.
void march(float r, float mu, float muS, float nu, vec2 seg, int steps, out vec3 L, out vec3 T) {
  L = vec3(0.0);
  T = vec3(1.0);
  float len = seg.y - seg.x;
  if (len <= 0.0) return;
  float prev = 0.0;
  for (int i = 1; i <= steps; i++) {
    float next = float(i) / float(steps);
    if (r <= RT) next *= next;
    float t = seg.x + len * 0.5 * (prev + next);
    float ds = len * (next - prev);
    prev = next;
    float ri = clamp(safeSqrt(r * r + t * t + 2.0 * r * mu * t), RG, RT);
    float si = clamp((r * muS + t * nu) / ri, -1.0, 1.0);
    vec3 sR; float sM; vec3 ext;
    medium(ri - RG, sR, sM, ext);
    vec3 src = sunT(ri, si) * (sR * phaseR(nu) + vec3(sM * phaseM(nu))) + msAt(ri, si) * (sR + sM);
    vec3 stepT = exp(-ext * ds);
    L += T * src * (1.0 - stepT) / max(ext, vec3(1e-7));
    T *= stepT;
  }
}
`;

export function buildTransmittanceFrag({ rgba8Fallback = false } = {}) {
  const [w, h] = P.LUT_SIZES.transmittance.map(f);
  return `${header(rgba8Fallback)}
void main() {
  float H = safeSqrt(RT * RT - RG * RG);
  float rho = H * fromSub(vUv.y, ${h});
  float r = sqrt(rho * rho + RG * RG);
  float dMin = RT - r;
  float d = dMin + fromSub(vUv.x, ${w}) * (rho + H - dMin);
  float mu = d <= 0.0 ? 1.0 : clamp((H * H - rho * rho - d * d) / (2.0 * r * d), -1.0, 1.0);
  float tLow = clamp(-r * mu, 0.0, d);
  vec3 tau = vec3(0.0);
  for (int side = 0; side < 2; side++) {
    float span = (side == 0 ? 0.0 : d) - tLow;
    float prev = 0.0;
    for (int i = 1; i <= 20; i++) {
      float next = float(i) / 20.0;
      next *= next;
      float t = tLow + span * 0.5 * (prev + next);
      vec3 sR; float sM; vec3 ext;
      medium(safeSqrt(r * r + t * t + 2.0 * r * mu * t) - RG, sR, sM, ext);
      tau += ext * abs(span) * (next - prev);
      prev = next;
    }
  }
  gl_FragColor = vec4(encodeTrans(exp(-tau)), 1.0);
}
`;
}

export function buildMultiScatterFrag({ rgba8Fallback = false } = {}) {
  const [w, h] = P.LUT_SIZES.multiScatter.map(f);
  return `${header(rgba8Fallback)}
void main() {
  float muS = fromSub(vUv.x, ${w}) * 2.0 - 1.0;
  float r = clamp(RG + fromSub(vUv.y, ${h}) * (RT - RG), RG + 0.001, RT - 0.001);
  vec3 sun = vec3(safeSqrt(1.0 - muS * muS), muS, 0.0);
  vec3 L2 = vec3(0.0);
  vec3 fms = vec3(0.0);
  for (int i = 0; i < 8; i++) for (int j = 0; j < 8; j++) {
    float mu = 1.0 - 2.0 * (float(j) + 0.5) / 8.0;
    float phi = 2.0 * ATMO_PI * (float(i) + 0.5) / 8.0;
    vec3 d = vec3(cos(phi) * safeSqrt(1.0 - mu * mu), mu, sin(phi) * safeSqrt(1.0 - mu * mu));
    float nu = dot(d, sun);
    float tMax = atmoSegment(r, mu).y;
    float ds = tMax / 20.0;
    vec3 T = vec3(1.0);
    for (int k = 0; k < 20; k++) {
      float t = (float(k) + 0.5) * ds;
      float ri = clamp(safeSqrt(r * r + t * t + 2.0 * r * mu * t), RG, RT);
      vec3 sR; float sM; vec3 ext;
      medium(ri - RG, sR, sM, ext);
      vec3 stepT = exp(-ext * ds);
      vec3 integ = T * (sR + sM) * (1.0 - stepT) / max(ext, vec3(1e-7));
      L2 += integ * sunT(ri, clamp((r * muS + t * nu) / ri, -1.0, 1.0)) / (4.0 * ATMO_PI);
      fms += integ;
      T *= stepT;
    }
    if (hitsGround(r, mu)) {
      float sg = clamp((r * muS + tMax * nu) / RG, -1.0, 1.0);
      L2 += T * sunT(RG + 0.001, sg) * max(sg, 0.0) * ${f(P.GROUND_ALBEDO)} / ATMO_PI;
    }
  }
  L2 /= 64.0;
  fms /= 64.0;
  gl_FragColor = vec4(encodeHdr(L2 / max(1.0 - fms, vec3(1e-3))), 1.0);
}
`;
}

export function buildIrradianceFrag({ rgba8Fallback = false } = {}) {
  const [w, h] = P.LUT_SIZES.irradiance.map(f);
  return `${header(rgba8Fallback)}
${MARCH_GLSL}
void main() {
  float muS = fromSub(vUv.x, ${w}) * 2.0 - 1.0;
  float r = clamp(RG + fromSub(vUv.y, ${h}) * (RT - RG), RG + 0.001, RT);
  vec3 sun = vec3(safeSqrt(1.0 - muS * muS), muS, 0.0);
  vec3 sum = vec3(0.0);
  for (int i = 0; i < 8; i++) for (int j = 0; j < 8; j++) {
    float u = (float(j) + 0.5) / 8.0;
    float mu = sqrt(u);
    float phi = 2.0 * ATMO_PI * (float(i) + 0.5) / 8.0;
    vec3 d = vec3(cos(phi) * safeSqrt(1.0 - u), mu, sin(phi) * safeSqrt(1.0 - u));
    vec3 L; vec3 T;
    march(r, mu, muS, dot(d, sun), atmoSegment(r, mu), 12, L, T);
    sum += L;
  }
  gl_FragColor = vec4(encodeHdr(sum * ATMO_PI / 64.0), 1.0);
}
`;
}

const stepsOf = (n) => Math.max(2, Math.floor(Number.isFinite(n) ? n : P.ATMO_TIERS.medium.marchSteps));

export function buildSkyViewFrag({ rgba8Fallback = false, marchSteps } = {}) {
  return `${header(rgba8Fallback, `#define MARCH_STEPS ${stepsOf(marchSteps)}\n`)}
uniform float uCamRKm;
uniform float uMuSun;
uniform float uSunE;
uniform vec2 uSkySize;
${MARCH_GLSL}
void main() {
  float r = clamp(uCamRKm, RG + 0.001, RT);
  vec2 za = invSkyUv(vUv, r, uSkySize);
  float mu = cos(za.x);
  float muS = clamp(uMuSun, -1.0, 1.0);
  float nu = sin(za.x) * cos(za.y) * safeSqrt(1.0 - muS * muS) + mu * muS;
  vec3 L; vec3 T;
  march(r, mu, muS, nu, atmoSegment(r, mu), MARCH_STEPS, L, T);
  gl_FragColor = vec4(encodeHdr(L * uSunE), 1.0);
}
`;
}

// All vectors are in the Earth-fixed frame with y along the polar axis.
export function buildBackgroundFrag({
  rgba8Fallback = false, marchSteps, waves = false, cloudShadow = false, cloudDetail = false,
} = {}) {
  const defines = `#define MARCH_STEPS ${stepsOf(marchSteps)}
${waves ? '#define ATMO_WAVES\n' : ''}${cloudShadow ? '#define ATMO_CLOUD_SHADOW\n' : ''}${cloudDetail ? '#define ATMO_CLOUD_DETAIL\n' : ''}`;
  return `${header(rgba8Fallback, defines)}
uniform sampler2D uSkyTex;
uniform sampler2D uDayMap;
uniform sampler2D uNightMap;
uniform sampler2D uCloudMap;
uniform float uHasDayMap, uHasNightMap, uHasCloudMap, uCloudOffset;
uniform vec3 uO;            // camera, ellipsoid-scaled metres
uniform float uC, uCCloud;  // from ellipsoidCameraParams
uniform float uYScale;
uniform vec3 uCamRight, uCamUp, uCamForward, uUp, uSunDir;
uniform vec2 uTanHalfFov, uSkySize;
uniform float uCamRKm;      // RG + altitude, not clamped
uniform float uSunE;
uniform float uLogDepthFC;  // 2 / log2(far + 1)
uniform vec3 uEast, uNorth;
uniform vec2 uWaveOriginM;  // camera east/north metres mod 256
uniform float uTime;
${MARCH_GLSL}
vec2 equirect(vec3 p) {
  vec3 n = normalize(vec3(p.x, p.y * uYScale, p.z));
  return vec2(fract(atan(n.z, -n.x) / (2.0 * ATMO_PI)), 0.5 + asin(clamp(n.y, -1.0, 1.0)) / ATMO_PI);
}
vec2 unwrap(vec2 g) { g.x -= floor(g.x + 0.5); return g; }

// Cape Canaveral regional detail: (longitude + 81, latitude) in degrees.
vec2 capeCoord(vec2 uv) { return vec2(uv.x * 360.0 - 99.0, (uv.y - 0.5) * 180.0); }
float capeNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  vec4 h = fract(sin(vec4(0.0, 1.0, 57.0, 58.0) + dot(i, vec2(1.0, 57.0))) * 43758.5453);
  return mix(mix(h.x, h.y, f.x), mix(h.z, h.w, f.x), f.y);
}
float capeEast(float y) {
  float x = 0.650;
  if (y > 25.200) x = mix(0.650, 0.880, clamp((y - 25.200) / 0.600, 0.0, 1.0));
  if (y > 25.800) x = mix(0.880, 0.960, clamp((y - 25.800) / 0.900, 0.0, 1.0));
  if (y > 26.700) x = mix(0.960, 0.830, clamp((y - 26.700) / 0.500, 0.0, 1.0));
  if (y > 27.200) x = mix(0.830, 0.550, clamp((y - 27.200) / 0.660, 0.0, 1.0));
  if (y > 27.860) x = mix(0.550, 0.410, clamp((y - 27.860) / 0.340, 0.0, 1.0));
  if (y > 28.200) x = mix(0.410, 0.410, clamp((y - 28.200) / 0.200, 0.0, 1.0));
  if (y > 28.400) x = mix(0.410, 0.473, clamp((y - 28.400) / 0.055, 0.0, 1.0));
  if (y > 28.455) x = mix(0.473, 0.465, clamp((y - 28.455) / 0.035, 0.0, 1.0));
  if (y > 28.490) x = mix(0.465, 0.434, clamp((y - 28.490) / 0.070, 0.0, 1.0));
  if (y > 28.560) x = mix(0.434, 0.405, clamp((y - 28.560) / 0.050, 0.0, 1.0));
  if (y > 28.610) x = mix(0.405, 0.345, clamp((y - 28.610) / 0.090, 0.0, 1.0));
  if (y > 28.700) x = mix(0.345, -0.020, clamp((y - 28.700) / 0.500, 0.0, 1.0));
  if (y > 29.200) x = mix(-0.020, -0.290, clamp((y - 29.200) / 0.700, 0.0, 1.0));
  if (y > 29.900) x = mix(-0.290, -0.430, clamp((y - 29.900) / 0.800, 0.0, 1.0));
  if (y > 30.700) x = mix(-0.430, -0.250, clamp((y - 30.700) / 0.800, 0.0, 1.0));
  return x;
}
float capeWest(float y) {
  float x = -0.100;
  if (y > 25.200) x = mix(-0.100, -0.750, clamp((y - 25.200) / 0.800, 0.0, 1.0));
  if (y > 26.000) x = mix(-0.750, -1.250, clamp((y - 26.000) / 0.700, 0.0, 1.0));
  if (y > 26.700) x = mix(-1.250, -1.800, clamp((y - 26.700) / 1.100, 0.0, 1.0));
  if (y > 27.800) x = mix(-1.800, -1.700, clamp((y - 27.800) / 1.100, 0.0, 1.0));
  if (y > 28.900) x = mix(-1.700, -2.600, clamp((y - 28.900) / 0.800, 0.0, 1.0));
  if (y > 29.700) x = mix(-2.600, -3.200, clamp((y - 29.700) / 0.400, 0.0, 1.0));
  if (y > 30.100) x = mix(-3.200, -5.000, clamp((y - 30.100) / 0.300, 0.0, 1.0));
  return x;
}
// rgb = albedo, a = water. fw = pixel footprint in degrees.
vec4 capeSurface(vec2 c, float fw, vec3 base, float baseWater) {
  float weight = smoothstep(25.3, 26.0, c.y) * (1.0 - smoothstep(30.3, 30.9, c.y))
    * smoothstep(-4.5, -3.0, c.x) * (1.0 - smoothstep(1.6, 3.0, c.x));
  if (weight <= 0.0) return vec4(base, baseWater);
  float aa = max(fw, 0.0004);
  float n1 = capeNoise(c * 14.0), n2 = capeNoise(c * 90.0), n3 = capeNoise(c * 700.0);
  float detail = 1.0 - smoothstep(0.0005, 0.004, fw);
  float wobble = (n2 - 0.5) * 0.004;
  float coast = capeEast(c.y) + wobble;
  float dEast = coast - c.x;
  float land = smoothstep(-aa, aa, min(dEast, c.x - capeWest(c.y) - wobble));
  float banana = (1.0 - smoothstep(0.008 - aa, 0.008 + aa, abs(dEast - 0.04 - wobble)))
    * smoothstep(28.2, 28.3, c.y) * (1.0 - smoothstep(28.58, 28.64, c.y));
  float indian = (1.0 - smoothstep(0.012 - aa, 0.012 + aa, abs(dEast - 0.15 - (n1 - 0.5) * 0.02)))
    * smoothstep(27.7, 27.9, c.y) * (1.0 - smoothstep(28.72, 28.8, c.y));
  float lagoon = max(banana, indian) * min(1.0, 0.012 / aa);
  land *= 1.0 - lagoon;
  vec3 ground = mix(vec3(0.045, 0.072, 0.028), vec3(0.135, 0.125, 0.070), smoothstep(0.35, 0.8, n1 * 0.6 + n2 * 0.4));
  ground *= 1.0 + (n3 - 0.5) * 0.5 * detail;
  float beach = (1.0 - smoothstep(0.0012, 0.0012 + aa * 2.0, dEast)) * step(0.0, dEast) * min(1.0, 0.002 / aa);
  ground = mix(ground, vec3(0.42, 0.34, 0.21), beach);
  vec3 sea = mix(vec3(0.030, 0.105, 0.115), vec3(0.010, 0.040, 0.095), smoothstep(0.0, 0.25, -dEast));
  float surf = (1.0 - smoothstep(0.0006, 0.0006 + aa, abs(dEast + 0.0012))) * min(1.0, 0.001 / aa) * n3;
  sea = mix(sea, vec3(0.35, 0.40, 0.40), surf);
  return vec4(mix(base, mix(sea, ground, land), weight), mix(baseWater, 1.0 - land, weight));
}

float cloudAlpha(vec2 uv, vec2 gx, vec2 gy, vec3 p) {
  float a = textureGrad(uCloudMap, vec2(fract(uv.x + uCloudOffset), uv.y), gx, gy).a * uHasCloudMap * 0.78;
#ifdef ATMO_CLOUD_DETAIL
  vec3 q = normalize(p) * 900.0;
  float n = sin(q.x + 2.0 * sin(q.y)) * sin(q.y + 2.0 * sin(q.z)) * sin(q.z + 2.0 * sin(q.x));
  a *= clamp(1.0 + 0.35 * n, 0.0, 1.25);
#endif
  vec2 away = (capeCoord(uv) - vec2(0.4, 28.5)) * vec2(0.88, 1.0);
  a *= smoothstep(2.0, 9.0, length(away));
  return clamp(a, 0.0, 1.0);
}

// Light seen through the atmosphere from a surface at distKm.
vec3 throughAir(vec3 radiance, vec3 d, float distKm, int steps) {
  float mu = clamp(dot(d, uUp), -1.0, 1.0);
  vec2 seg = atmoSegment(uCamRKm, mu);
  seg.y = max(min(seg.y, distKm), seg.x);
  vec3 L; vec3 T;
  march(uCamRKm, mu, dot(uUp, uSunDir), dot(d, uSunDir), seg, steps, L, T);
  return radiance * T + L * uSunE;
}

vec3 sky(vec3 d) {
  float mu = clamp(dot(d, uUp), -1.0, 1.0);
  float muS = clamp(dot(uUp, uSunDir), -1.0, 1.0);
  vec3 L;
  vec3 T = vec3(1.0);
  if (uCamRKm < RT) {
    vec3 dh = d - uUp * mu;
    vec3 sh = uSunDir - uUp * muS;
    float ca = dot(dh, sh) / max(length(dh) * length(sh), 1e-6);
    float az = acos(clamp(ca, -1.0, 1.0));
    L = decodeHdr(texture(uSkyTex, skyUv(acos(mu), az, max(uCamRKm, RG + 0.001), uSkySize)).rgb);
    T = hitsGround(uCamRKm, mu) ? vec3(0.0) : transAt(uCamRKm, mu);
  } else {
    march(uCamRKm, mu, muS, dot(d, uSunDir), atmoSegment(uCamRKm, mu), MARCH_STEPS, L, T);
    L *= uSunE;
    if (hitsGround(uCamRKm, mu)) T = vec3(0.0);
  }
  float ang = length(d - uSunDir);
  float disc = 1.0 - smoothstep(SUN_RAD * 0.9, SUN_RAD * 1.1, ang);
  float omega = ATMO_PI * SUN_RAD * SUN_RAD;
  return L + T * min(disc * uSunE / omega, ${f(P.SUN_DISC_MAX_HDR)});
}

void main() {
  vec3 d = normalize(uCamForward + uCamRight * vNdc.x * uTanHalfFov.x + uCamUp * vNdc.y * uTanHalfFov.y);
  vec3 ds = vec3(d.x, d.y * uYScale, d.z);
  float A = dot(ds, ds);
  float B = dot(uO, ds);

  // Surface and cloud points are found for every pixel so derivatives stay valid.
  float disc = B * B - A * uC;
  bool hit = disc > 0.0 && B < 0.0;
  float t = hit ? max(uC, 0.0) / max(-B + sqrt(disc), 1.0) : max(-B / A, 0.0);
  vec3 p = uO + ds * t;

  float discC = B * B - A * uCCloud;
  bool inside = uCCloud < 0.0;
  bool hitC = discC > 0.0 && (inside || B < 0.0);
  float tc = !hitC ? max(-B / A, 0.0)
    : inside ? (-B + sqrt(discC)) / A
    : uCCloud / max(-B + sqrt(discC), 1.0);
  if (hit && tc > t) hitC = false;
  vec3 pc = uO + ds * tc;

  vec2 uv = equirect(p);
  vec2 gx = unwrap(dFdx(uv)), gy = unwrap(dFdy(uv));
  vec2 uvc = equirect(pc);
  vec2 cx = unwrap(dFdx(uvc)), cy = unwrap(dFdy(uvc));

  vec3 color;
  float depth = 1.0;
  if (hit) {
    vec3 n = normalize(vec3(p.x, p.y * uYScale, p.z));
    float muS = dot(n, uSunDir);
    vec3 albedo = mix(vec3(0.02, 0.07, 0.16), textureGrad(uDayMap, uv, gx, gy).rgb, uHasDayMap);
    float baseWater = smoothstep(0.0, 0.04, albedo.b - max(albedo.r, albedo.g * 0.9));
    float fw = max(length(gx * vec2(360.0, 180.0)), length(gy * vec2(360.0, 180.0)));
    vec4 cape = capeSurface(capeCoord(uv), fw, albedo, baseWater);
    albedo = cape.rgb;
    float shadow = 1.0;
#ifdef ATMO_CLOUD_SHADOW
    vec3 ss = vec3(uSunDir.x, uSunDir.y * uYScale, uSunDir.z);
    float As = dot(ss, ss);
    float Bs = dot(p, ss);
    float s = (-Bs + safeSqrt(Bs * Bs - As * (uCCloud - uC))) / As;
    vec3 ps = p + ss * s;
    shadow = 1.0 - 0.7 * cloudAlpha(equirect(ps), gx, gy, ps) * step(0.0, muS);
#endif
    vec3 sunCol = sunT(RG + 0.001, muS) * uSunE * shadow;
    color = albedo / ATMO_PI * (sunCol * max(muS, 0.0) + irradianceAt(RG + 0.001, muS) * uSunE);

    // Water: Cape coastline mask, else blue-dominant albedo.
    float water = cape.a;
    vec3 nw = n;
#ifdef ATMO_WAVES
    vec2 w = mod(uWaveOriginM + vec2(dot(d, uEast), dot(d, uNorth)) * t, 256.0) * (2.0 * ATMO_PI / 256.0);
    vec2 slope = vec2(3.0, 1.0) * cos(dot(w, vec2(3.0, 1.0)) + uTime * 0.9)
      + vec2(-4.0, 7.0) * cos(dot(w, vec2(-4.0, 7.0)) + uTime * 1.4) * 0.5
      + vec2(11.0, 9.0) * cos(dot(w, vec2(11.0, 9.0)) + uTime * 2.1) * 0.25;
    float fade = 1.0 - smoothstep(500.0, 8000.0, t);
    nw = normalize(n - (uEast * slope.x + uNorth * slope.y) * 0.012 * fade);
#endif
    vec3 h = normalize(uSunDir - d);
    float nh = max(dot(nw, h), 0.0);
    float nv = max(dot(nw, -d), 0.1);
    float nl = max(dot(nw, uSunDir), 0.0);
    float a2 = 0.02;
    float q = nh * nh * (a2 - 1.0) + 1.0;
    float D = a2 / max(ATMO_PI * q * q, 1e-6);
    float F = 0.02 + 0.98 * pow(clamp(1.0 - dot(h, -d), 0.0, 1.0), 5.0);
    float spec = D * F * nl / (4.0 * nv * max(nl, 0.1));
    color += min(sunCol * spec * water, vec3(${f(P.SUN_DISC_MAX_HDR)}));

    color = throughAir(color, d, t * 0.001, MARCH_STEPS);
    vec3 night = textureGrad(uNightMap, uv, gx, gy).rgb * uHasNightMap;
    color += night * (1.0 - smoothstep(-0.2, 0.08, muS)) * 1.35;
    float z = max(t * dot(d, uCamForward), 0.0);
    depth = clamp(log2(1.0 + z) * uLogDepthFC * 0.5, 0.0, 0.9999999);
  } else {
    color = sky(d);
  }

  float alpha = hitC ? cloudAlpha(uvc, cx, cy, pc) : 0.0;
  if (alpha > 0.001) {
    vec3 nc = normalize(vec3(pc.x, pc.y * uYScale, pc.z));
    float muS = dot(nc, uSunDir);
    float rc = RG + ${f(P.CLOUD_SHELL_ALT_M)} * 0.001;
    vec3 lit = 0.8 / ATMO_PI * uSunE * (sunT(rc, muS) * max(muS, 0.0) + irradianceAt(rc, muS));
    color = mix(color, throughAir(lit, d, tc * 0.001, max(MARCH_STEPS / 2, 4)), alpha);
  }

  gl_FragDepth = depth;
  gl_FragColor = vec4(color, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;
}
