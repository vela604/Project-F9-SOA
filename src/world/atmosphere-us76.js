// U.S. Standard Atmosphere 1976: temperature, pressure, density, speed of sound and dynamic
// viscosity as functions of GEOMETRIC altitude above the reference surface [m].
//
// Model
//   The table is defined in geopotential altitude H = r0 z / (r0 + z) (r0 = US76.effectiveRadius).
//   Inside a layer with base (Hb, Tb, pb) and gradient L = dT/dH:
//     T = Tb + L (H - Hb)
//     L != 0:  p = pb (T / Tb)^(-g0 M / (R* L))
//     L == 0:  p = pb exp(-g0 M (H - Hb) / (R* T))
//   rho = p M / (R* T) = p / (R T),  a = sqrt(gamma R T),  mu = Sutherland(T).
//   Base temperatures and pressures are DERIVED here from the layer table and the sea-level
//   values in AIR (nothing physical is typed in this file). R* is the US76 gas constant
//   (AIR.gasConstantUS76), not R_GAS.
//
// Altitude limits and extrapolation (documented behaviour)
//   Below US76.lowerGeometricAltitude (-5 km) values are CLAMPED to that altitude.
//   Above US76.topGeometricAltitude (86 km) the model is EXTRAPOLATED, not US76: the last
//   point's temperature is held (isothermal) and the pressure decays hydrostatically with the
//   geopotential height, with constant molar mass. Against the published US76 densities it is
//   about 3 % high at 100 km, about 25 % low at 120 km and about a factor 20 low at 150 km (the
//   real atmosphere warms above ~91 km). Use it for "essentially vacuum" drag above ~100 km,
//   not for orbit decay.
//   Sutherland's law for viscosity is likewise only valid in the continuum regime (< ~90 km).
//
// Temperature offset ("hot/cold day" knob): `deltaT` [K] is added to the standard temperature at
// every altitude. Pressure is kept at its standard value (a simple, common approximation);
// density, speed of sound and viscosity follow the offset temperature.
//
// All functions are allocation-free apart from the one-time table setup at import.

import { AIR, G0, US76 } from '../config/constants.js';

const { effectiveRadius: R0, layers: LAYER_DEFS, topGeometricAltitude, lowerGeometricAltitude } = US76;
const { gasConstantUS76: R_STAR, molarMass: M_AIR, R: R_AIR, gamma: GAMMA, sutherlandBeta, sutherlandS } = AIR;

const GRAVITY_OVER_R = (G0 * M_AIR) / R_STAR; // g0 M / R* [K/m]

/** Geometric -> geopotential altitude [m]. */
export function geopotentialAltitude(z) {
  return (R0 * z) / (R0 + z);
}

/** Geopotential -> geometric altitude [m]. */
export function geometricAltitude(h) {
  return (R0 * h) / (R0 - h);
}

// ---------------------------------------------------------------- Layer table (derived)

const H_TOP = geopotentialAltitude(topGeometricAltitude);
const H_LOW = geopotentialAltitude(lowerGeometricAltitude);

const layerCount = LAYER_DEFS.length + 1; // + the isothermal extrapolation layer above the table
const baseH = new Float64Array(layerCount);
const baseT = new Float64Array(layerCount);
const baseP = new Float64Array(layerCount);
const lapse = new Float64Array(layerCount);

function pressureInLayer(i, h) {
  const t = baseT[i] + lapse[i] * (h - baseH[i]);
  if (lapse[i] === 0) return baseP[i] * Math.exp((-GRAVITY_OVER_R * (h - baseH[i])) / baseT[i]);
  return baseP[i] * Math.pow(t / baseT[i], -GRAVITY_OVER_R / lapse[i]);
}

{
  for (let i = 0; i < LAYER_DEFS.length; i += 1) {
    baseH[i] = LAYER_DEFS[i].H;
    lapse[i] = LAYER_DEFS[i].lapse;
  }
  baseH[layerCount - 1] = H_TOP;
  lapse[layerCount - 1] = 0;
  baseT[0] = AIR.seaLevelTemperature;
  baseP[0] = AIR.seaLevelPressure;
  for (let i = 1; i < layerCount; i += 1) {
    const dh = baseH[i] - baseH[i - 1];
    baseT[i] = baseT[i - 1] + lapse[i - 1] * dh;
    baseP[i] = pressureInLayer(i - 1, baseH[i]);
  }
  for (let i = 1; i < layerCount; i += 1) {
    if (!(baseH[i] > baseH[i - 1])) throw new RangeError('US76 layer bases must increase');
  }
}

/** Standard temperature at the table top (86 km geometric), also held above it [K]. */
export const TOP_TEMPERATURE = baseT[layerCount - 1];

/** Layer index containing geopotential altitude h (the last layer is the extrapolation). */
function layerIndex(h) {
  let i = layerCount - 1;
  while (i > 0 && h < baseH[i]) i -= 1;
  return i;
}

// ---------------------------------------------------------------- Public API

/** Allocate the result object once and reuse it with `atmosphere`. */
export function createAtmosphereState() {
  return { T: 0, p: 0, rho: 0, a: 0, mu: 0 };
}

/** Sutherland dynamic viscosity [Pa s] at temperature T [K]. */
export function sutherlandViscosity(T) {
  return (sutherlandBeta * T * Math.sqrt(T)) / (T + sutherlandS);
}

/**
 * Evaluate the atmosphere at geometric altitude `z` [m].
 * Writes { T [K], p [Pa], rho [kg/m^3], a [m/s], mu [Pa s] } into `out` and returns it.
 * @param {{T:number,p:number,rho:number,a:number,mu:number}} out
 * @param {number} z Geometric altitude [m]. NaN gives NaN fields; +-Infinity throws.
 * @param {number} [deltaT=0] Temperature offset from the standard day [K].
 */
export function atmosphere(out, z, deltaT = 0) {
  if (Number.isNaN(z) || Number.isNaN(deltaT)) {
    out.T = out.p = out.rho = out.a = out.mu = NaN;
    return out;
  }
  if (!Number.isFinite(z) || !Number.isFinite(deltaT)) {
    throw new RangeError(`atmosphere: altitude and deltaT must be finite, got ${z}, ${deltaT}`);
  }
  const h = z <= lowerGeometricAltitude ? H_LOW : geopotentialAltitude(z);
  const i = layerIndex(h);
  const tStd = baseT[i] + lapse[i] * (h - baseH[i]);
  const T = tStd + deltaT;
  if (!(T > 0)) throw new RangeError(`atmosphere: temperature offset ${deltaT} K gives T <= 0`);
  const p = pressureInLayer(i, h);
  out.T = T;
  out.p = p;
  out.rho = p / (R_AIR * T);
  out.a = Math.sqrt(GAMMA * R_AIR * T);
  out.mu = sutherlandViscosity(T);
  return out;
}

const _s = createAtmosphereState();

/** Temperature [K] at geometric altitude z [m]. */
export function temperatureAt(z, deltaT = 0) {
  return atmosphere(_s, z, deltaT).T;
}

/** Pressure [Pa]. */
export function pressureAt(z, deltaT = 0) {
  return atmosphere(_s, z, deltaT).p;
}

/** Density [kg/m^3]. */
export function densityAt(z, deltaT = 0) {
  return atmosphere(_s, z, deltaT).rho;
}

/** Speed of sound [m/s]. */
export function speedOfSoundAt(z, deltaT = 0) {
  return atmosphere(_s, z, deltaT).a;
}

/** Dynamic viscosity [Pa s]. */
export function viscosityAt(z, deltaT = 0) {
  return atmosphere(_s, z, deltaT).mu;
}
