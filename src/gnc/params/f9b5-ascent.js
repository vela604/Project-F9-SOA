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

export const F9B5_ASCENT_IMPORTANT_FIELDS = Object.freeze([
  'kickAmplitudeDeg',
  'kickPeriodS',
  'kickPlaneOffsetDeg',
  'verticalHoldS',
  'mecoFuelLeftKg',
  'inclinationDeg',
  'southbound',
]);

export const F9B5_ASCENT_FIELD_META = Object.freeze({
  kickAmplitudeDeg: Object.freeze({ label: 'Kick amplitude', unit: 'deg', step: 0.05, group: 'Kick & Ascent' }),
  kickPeriodS: Object.freeze({ label: 'Kick duration (T)', unit: 's', step: 0.1, group: 'Kick & Ascent' }),
  kickPlaneOffsetDeg: Object.freeze({ label: 'Kick plane offset', unit: 'deg', step: 0.5, group: 'Kick & Ascent' }),
  verticalHoldS: Object.freeze({ label: 'Vertical hold', unit: 's', step: 0.1, group: 'Kick & Ascent' }),
  mecoFuelLeftKg: Object.freeze({ label: 'MECO fuel reserve', unit: 'kg', step: 1000, group: 'MECO & Orbit' }),
  inclinationDeg: Object.freeze({ label: 'Fallback inclination', unit: 'deg', step: 0.5, group: 'MECO & Orbit' }),
  southbound: Object.freeze({ label: 'Southbound launch', unit: '', group: 'MECO & Orbit' }),
  spoolFraction: Object.freeze({ label: 'Spool release threshold', unit: '', step: 0.001, group: 'Liftoff & Mode' }),
  maxPadAltM: Object.freeze({ label: 'Pad engage max alt', unit: 'm', step: 10, group: 'Liftoff & Mode' }),
  alphaFadeStartMps: Object.freeze({ label: 'AoA fade-in start', unit: 'm/s', step: 5, group: 'AoA / Sideslip Hold' }),
  alphaFadeFullMps: Object.freeze({ label: 'AoA fade-in full', unit: 'm/s', step: 5, group: 'AoA / Sideslip Hold' }),
  alphaMinQPa: Object.freeze({ label: 'AoA hold min q', unit: 'Pa', step: 50, group: 'AoA / Sideslip Hold' }),
  natFreqRadS: Object.freeze({ label: 'Pitch/Yaw nat freq', unit: 'rad/s', step: 0.05, group: 'Attitude PID' }),
  damping: Object.freeze({ label: 'Pitch/Yaw damping', unit: '', step: 0.05, group: 'Attitude PID' }),
  integralGain: Object.freeze({ label: 'Integral gain', unit: '', step: 0.05, group: 'Attitude PID' }),
  integralLimitRadS: Object.freeze({ label: 'Integral clamp', unit: 'rad/s', step: 0.05, group: 'Attitude PID' }),
  rollNatFreqRadS: Object.freeze({ label: 'Roll nat freq', unit: 'rad/s', step: 0.05, group: 'Attitude PID' }),
  rateFilterAlpha: Object.freeze({ label: 'Gyro LPF alpha', unit: '', step: 0.05, group: 'Attitude PID' }),
});
