// CPU atmosphere and shadow math. Pure functions; pass `out` to avoid allocation.
import { EARTH } from '../../config/constants.js';
import * as P from './params.js';

const RG = P.ATMO_RG_KM;
const RT = P.ATMO_RT_KM;
const DEG = Math.PI / 180;

const finite = (x, fallback) => (Number.isFinite(x) ? x : fallback);
const clamp = (x, lo, hi) => Math.min(Math.max(x, lo), hi);

export function mediumDensity(hKm, out = { sR: [0, 0, 0], sM: 0, ext: [0, 0, 0] }) {
  const h = Math.max(finite(hKm, 0), 0);
  const dR = Math.exp(-h / P.RAYLEIGH_SCALE_HEIGHT_KM);
  const dM = Math.exp(-h / P.MIE_SCALE_HEIGHT_KM);
  const dO = Math.max(0, 1 - Math.abs(h - P.OZONE_CENTER_KM) / P.OZONE_HALF_WIDTH_KM);
  out.sM = P.MIE_SCATTER_KM * dM;
  for (let i = 0; i < 3; i += 1) {
    out.sR[i] = P.RAYLEIGH_SCATTER_KM[i] * dR;
    out.ext[i] = out.sR[i] + P.MIE_EXTINCTION_KM * dM + P.OZONE_ABSORB_KM[i] * dO;
  }
  return out;
}

export function distToAtmosphereTop(rKm, mu) {
  const disc = rKm * rKm * (mu * mu - 1) + RT * RT;
  return Math.max(0, -rKm * mu + Math.sqrt(Math.max(disc, 0)));
}

export function hitsGround(rKm, mu) {
  return mu < 0 && rKm * rKm * (mu * mu - 1) + RG * RG >= 0;
}

const medium = mediumDensity(0);
const tau = [0, 0, 0];

// Adds optical depth from tLow (lowest altitude) to tEnd, with samples packed near tLow.
function accumulate(r, mu, tLow, tEnd, n) {
  const span = tEnd - tLow;
  let prev = 0;
  for (let i = 1; i <= n; i += 1) {
    const next = (i / n) ** 2;
    const t = tLow + span * 0.5 * (prev + next);
    const h = Math.sqrt(Math.max(r * r + t * t + 2 * r * mu * t, 0)) - RG;
    mediumDensity(h, medium);
    const ds = Math.abs(span) * (next - prev);
    for (let c = 0; c < 3; c += 1) tau[c] += medium.ext[c] * ds;
    prev = next;
  }
}

export function transmittanceCPU(rKm, mu, steps = 40, out = [0, 0, 0]) {
  const r = Math.max(finite(rKm, RG), RG);
  const m = clamp(finite(mu, 1), -1, 1);
  if (hitsGround(r, m)) {
    out[0] = 0; out[1] = 0; out[2] = 0;
    return out;
  }
  let t0 = 0;
  let t1;
  if (r > RT) {
    const disc = RT * RT - r * r * (1 - m * m);
    const root = Math.sqrt(Math.max(disc, 0));
    if (disc <= 0 || -r * m + root <= 0) {
      out[0] = 1; out[1] = 1; out[2] = 1;
      return out;
    }
    t0 = Math.max(-r * m - root, 0);
    t1 = -r * m + root;
  } else {
    t1 = distToAtmosphereTop(r, m);
  }
  const n = Math.max(2, Math.floor(finite(steps, 40)));
  const tLow = clamp(-r * m, t0, t1);
  const share = t1 > t0 ? (tLow - t0) / (t1 - t0) : 0;
  const nDown = share > 0 ? clamp(Math.round(n * share), 1, n - 1) : 0;
  tau[0] = 0; tau[1] = 0; tau[2] = 0;
  if (nDown > 0) accumulate(r, m, tLow, t0, nDown);
  accumulate(r, m, tLow, t1, n - nDown);
  for (let c = 0; c < 3; c += 1) out[c] = Math.exp(-tau[c]);
  return out;
}

// color * intensity equals sunE * T * vis.
export function sunAt(altM, muS, sunE = P.SUN_IRRADIANCE_HDR,
  out = { color: [0, 0, 0], intensity: 0, T: [0, 0, 0], vis: 0, elevRad: 0, horizonRad: 0 }) {
  const r = RG + Math.max(finite(altM, 1), 1) * 1e-3;
  const elev = Math.asin(clamp(finite(muS, 0), -1, 1));
  const horizon = -Math.acos(clamp(RG / r, -1, 1));
  const a = P.SUN_ANGULAR_RADIUS_RAD;
  const x = clamp((elev - horizon + a) / (2 * a), 0, 1);
  const vis = x * x * (3 - 2 * x);
  transmittanceCPU(r, Math.sin(Math.max(elev, horizon + 1e-4)), 40, out.T);
  const peak = Math.max(out.T[0], out.T[1], out.T[2]);
  for (let c = 0; c < 3; c += 1) out.color[c] = peak > 0 ? out.T[c] / peak : 0;
  out.intensity = Math.max(finite(sunE, 0), 0) * peak * vis;
  out.vis = vis;
  out.elevRad = elev;
  out.horizonRad = horizon;
  return out;
}

export function targetExposure(eDirectGround, eSky) {
  const e = Math.max(finite(eDirectGround, 0), 0) + Math.max(finite(eSky, 0), 0);
  return clamp(4.2 / (e + 0.15), 0.6, 2.0);
}

export function smoothExposure(current, target, dtS, tauS = 1.5) {
  const goal = finite(target, 1);
  const from = finite(current, goal);
  const dt = Math.max(finite(dtS, 0), 0);
  if (!(tauS > 0)) return goal;
  return from + (goal - from) * (1 - Math.exp(-dt / tauS));
}

// Camera position is in metres from Earth's centre, with y along the polar axis.
export function ellipsoidCameraParams(camPosFromEarthCenterM,
  out = { o: [0, 0, 0], uC: 0, uCCloud: 0, altM: 0, rKm: 0 }) {
  const x = finite(camPosFromEarthCenterM[0], 0);
  const y = finite(camPosFromEarthCenterM[1], 0) * P.ELLIPSOID_Y_SCALE;
  const z = finite(camPosFromEarthCenterM[2], 0);
  const len = Math.hypot(x, y, z);
  const cloud = EARTH.a + P.CLOUD_SHELL_ALT_M;
  out.o[0] = x; out.o[1] = y; out.o[2] = z;
  out.uC = (len - EARTH.a) * (len + EARTH.a);
  out.uCCloud = (len - cloud) * (len + cloud);
  out.altM = len - EARTH.a;
  out.rKm = clamp(RG + out.altM * 1e-3, RG + 1e-3, RT);
  return out;
}

export function snapToTexel(centre, right, up, halfExtent, mapSize, out = [0, 0, 0]) {
  let du = 0;
  let dv = 0;
  if (halfExtent > 0 && mapSize > 0) {
    const texel = (2 * halfExtent) / mapSize;
    const u = centre[0] * right[0] + centre[1] * right[1] + centre[2] * right[2];
    const v = centre[0] * up[0] + centre[1] * up[1] + centre[2] * up[2];
    du = Math.round(u / texel) * texel - u;
    dv = Math.round(v / texel) * texel - v;
  }
  for (let i = 0; i < 3; i += 1) out[i] = centre[i] + right[i] * du + up[i] * dv;
  return out;
}

// y is up; azimuth is measured from +z towards +x.
export function quantizeDirectionDeg(dir, stepDeg = 0.1, out = [0, 0, 0]) {
  const x = finite(dir[0], 0);
  const y = finite(dir[1], 0);
  const z = finite(dir[2], 0);
  const len = Math.hypot(x, y, z);
  if (!(len > 0)) {
    out[0] = 0; out[1] = 1; out[2] = 0;
    return out;
  }
  let az = Math.atan2(x, z);
  let el = Math.asin(clamp(y / len, -1, 1));
  if (stepDeg > 0) {
    const step = stepDeg * DEG;
    az = Math.round(az / step) * step;
    el = Math.round(el / step) * step;
  }
  out[0] = Math.cos(el) * Math.sin(az);
  out[1] = Math.sin(el);
  out[2] = Math.cos(el) * Math.cos(az);
  return out;
}

export function blobShadowParams(altM, sunElevRad, vis, vehicleHeightM = 70, out = null) {
  const elev = clamp(finite(sunElevRad, 0), 0.05, Math.PI / 2);
  const height = Math.max(finite(vehicleHeightM, 70), 0);
  const target = out ?? { lengthM: 0, opacity: 0 };
  target.lengthM = Math.min(height / Math.tan(elev), 300);
  target.opacity = Math.exp(-Math.max(finite(altM, 0), 0) / 150) * clamp(finite(vis, 0), 0, 1);
  return target;
}
