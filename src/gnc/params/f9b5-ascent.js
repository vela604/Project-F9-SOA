// Tier 3: plain numbers only. [default, min, max]; booleans are [default].

export const F9B5_ASCENT_SCHEMA = Object.freeze({
  verticalHoldS: [1, 0, 30],
  kickPlaneOffsetDeg: [0, -180, 180],
  kickAmplitudeDeg: [0.5, 0, 8],
  kickPeriodS: [3, 0.5, 30],
  mecoFuelLeftKg: [40000, 0, 400000],
  inclinationDeg: [28.5, 0, 180], // used only when the mission gives no target orbit
  southbound: [false],
  spoolFraction: [0.999, 0.5, 1],
  // alpha/beta = 0 hold: fades in with airspeed, then latches.
  alphaFadeStartMps: [40, 1, 500],
  alphaFadeFullMps: [90, 2, 1000],
  alphaMinQPa: [500, 0, 50000],
  // Attitude PID (inertia-normalised).
  natFreqRadS: [1, 0.05, 10],
  damping: [0.9, 0, 3],
  integralGain: [0.15, 0, 5],
  integralLimitRadS: [0.2, 0, 2],
  rollNatFreqRadS: [1, 0.05, 10],
  rateFilterAlpha: [0.5, 0.01, 1],
  maxPadAltM: [200, 0, 2000], // unclamped above this at engage = in flight: skip ignition and kick
});
