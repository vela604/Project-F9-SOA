// Unit factors: the size of one named unit expressed in SI. Core code works in SI only;
// convert at the edges (data files, UI).
//
//   toSI(90, DEG)        -> radians
//   fromSI(thrustN, KN)  -> kilonewtons

import { AIR, G0 } from './constants.js';

// angle [rad]
export const DEG = Math.PI / 180;
export const RAD = 1;
export const REV = 2 * Math.PI;

// length [m]
export const M = 1;
export const KM = 1000;
export const FT = 0.3048; //           international foot (exact)
export const NMI = 1852; //            nautical mile (exact)

// mass [kg]
export const KG = 1;
export const TONNE = 1000;
export const LB = 0.45359237; //       avoirdupois pound (exact)

// time [s]
export const SEC = 1;
export const MINUTE = 60 * SEC;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

// speed [m/s]
export const KNOT = NMI / HOUR;

// force [N]
export const N = 1;
export const KN = 1e3;
export const MN = 1e6;
export const LBF = LB * G0;

// pressure [Pa]
export const PA = 1;
export const KPA = 1e3;
export const MPA = 1e6;
export const BAR = 1e5;
export const ATM = AIR.seaLevelPressure;
export const PSI = LBF / (FT / 12) ** 2;

/** Value expressed in `unit` -> SI. */
export function toSI(value, unit) {
  return value * unit;
}

/** SI value -> value expressed in `unit`. */
export function fromSI(value, unit) {
  return value / unit;
}

// Temperature scales have an offset, so they are functions rather than factors.
const CELSIUS_ZERO_K = 273.15;

export function celsiusToKelvin(c) {
  return c + CELSIUS_ZERO_K;
}

export function kelvinToCelsius(k) {
  return k - CELSIUS_ZERO_K;
}
