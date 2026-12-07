// Single source of truth for values (Plan §4.2). SI units unless a name says otherwise.
// This module imports nothing. Everything derivable is derived from the primaries.

function deepFreeze(obj) {
  for (const value of Object.values(obj)) {
    if (value !== null && typeof value === 'object') deepFreeze(value);
  }
  return Object.freeze(obj);
}

// ---------------------------------------------------------------- Time

/** Simulation tick rate [Hz]. */
export const SIM_HZ = 80;

/** Guidance update rate [Hz]. */
export const GUIDANCE_HZ = 80;

/** Fixed timestep [s]. */
export const DT = 1 / SIM_HZ;

/** Average simulation ticks per guidance update; may be fractional. */
export const GUIDANCE_EVERY_N_TICKS = SIM_HZ / GUIDANCE_HZ;

if (
  !Number.isInteger(SIM_HZ) ||
  SIM_HZ < 1 ||
  !Number.isInteger(GUIDANCE_HZ) ||
  GUIDANCE_HZ < 1 ||
  GUIDANCE_HZ > SIM_HZ
) {
  throw new RangeError(
    `SIM_HZ (${SIM_HZ}) and GUIDANCE_HZ (${GUIDANCE_HZ}) must be positive integer rates with GUIDANCE_HZ <= SIM_HZ`,
  );
}

/** Duration in seconds -> nearest whole number of ticks. */
export function TICKS(sec) {
  if (!Number.isFinite(sec) || sec < 0) {
    throw new RangeError(`TICKS: duration must be a finite number >= 0, got ${sec}`);
  }
  return Math.round(sec * SIM_HZ);
}

/** Integer tick count -> time in seconds (t = tick * DT). */
export function SECONDS(tick) {
  if (!Number.isInteger(tick)) {
    throw new RangeError(`SECONDS: tick must be an integer, got ${tick}`);
  }
  return tick * DT;
}

/** True when the rational guidance schedule selects this zero-based simulation tick. */
export function isGuidanceTick(tick) {
  if (!Number.isSafeInteger(tick) || tick < 0) {
    throw new RangeError(`isGuidanceTick: tick must be a non-negative safe integer, got ${tick}`);
  }
  // Integer phase accumulation: exactly GUIDANCE_HZ updates per SIM_HZ ticks.
  const phase = ((tick % SIM_HZ) * GUIDANCE_HZ) % SIM_HZ;
  return phase + GUIDANCE_HZ >= SIM_HZ;
}

// ---------------------------------------------------------------- Physical

/** Standard gravity [m/s^2] (exact by definition). */
export const G0 = 9.80665;

/** Universal gas constant [J/(mol*K)] (CODATA 2018, exact). */
export const R_GAS = 8.314462618;

/** Speed of light in vacuum [m/s] (exact). */
const SPEED_OF_LIGHT = 299792458;

// WGS84 defining parameters.
const WGS84_A = 6378137.0;
const WGS84_INV_F = 298.257223563;
const WGS84_F = 1 / WGS84_INV_F;
const WGS84_B = WGS84_A * (1 - WGS84_F);

export const EARTH = deepFreeze({
  a: WGS84_A, //                      equatorial radius [m]
  invF: WGS84_INV_F, //               inverse flattening [-]
  f: WGS84_F, //                      flattening [-]
  b: WGS84_B, //                      polar radius [m]
  meanRadius: (2 * WGS84_A + WGS84_B) / 3, // IUGG mean radius R1 [m]
  omega: 7.292115e-5, //              rotation rate [rad/s]
  GM: 3.986004418e14, //              gravitational parameter, atmosphere included [m^3/s^2]
  J2: 1.08262982131e-3, //            second zonal harmonic (WGS84) [-]
});

const AU = 149597870700; //           astronomical unit [m] (IAU 2012, exact)
const SOLAR_IRRADIANCE = 1361; //     total irradiance at 1 AU [W/m^2] (IAU 2015 nominal)

export const SOLAR = deepFreeze({
  AU,
  GM: 1.32712440018e20, //            Sun gravitational parameter [m^3/s^2]
  radius: 6.957e8, //                 nominal solar radius [m] (IAU 2015)
  irradiance1AU: SOLAR_IRRADIANCE,
  speedOfLight: SPEED_OF_LIGHT,
  radiationPressure1AU: SOLAR_IRRADIANCE / SPEED_OF_LIGHT, // on an absorbing surface [Pa]
});

// Dry air, as used by the US Standard Atmosphere 1976. US76 fixes its own gas constant,
// which differs slightly from R_GAS; the atmosphere model needs the US76 one.
const AIR_MOLAR_MASS = 0.0289644; //  sea-level mean molar mass [kg/mol]
const US76_GAS_CONSTANT = 8.31432; // [J/(mol*K)]

export const AIR = deepFreeze({
  molarMass: AIR_MOLAR_MASS,
  gasConstantUS76: US76_GAS_CONSTANT,
  R: US76_GAS_CONSTANT / AIR_MOLAR_MASS, // specific gas constant [J/(kg*K)]
  gamma: 1.4, //                      ratio of specific heats [-]
  seaLevelPressure: 101325, //        [Pa]
  seaLevelTemperature: 288.15, //     [K]
  seaLevelDensity: 1.225, //          [kg/m^3]
  sutherlandBeta: 1.458e-6, //        [kg/(m*s*K^0.5)]
  sutherlandS: 110.4, //              [K]
});

// ---------------------------------------------------------------- Atmosphere (US76)
// U.S. Standard Atmosphere 1976, 0-86 km geometric (layers defined in geopotential altitude H).
// Base temperatures and pressures are DERIVED from these primaries in atmosphere-us76.js.

export const US76 = deepFreeze({
  effectiveRadius: 6356766, //        r0: radius used to convert geometric <-> geopotential [m]
  lowerGeometricAltitude: -5000, //   lowest tabulated altitude [m]; models clamp below it
  topGeometricAltitude: 86000, //     end of the table [m]; models extrapolate above it
  // Layer bases: geopotential altitude [m] and temperature gradient dT/dH [K/m].
  // Each layer extends to the next base; the last extends to the table top.
  layers: [
    { H: 0, lapse: -0.0065 },
    { H: 11000, lapse: 0 },
    { H: 20000, lapse: 0.001 },
    { H: 32000, lapse: 0.0028 },
    { H: 47000, lapse: 0 },
    { H: 51000, lapse: -0.0028 },
    { H: 71000, lapse: -0.002 },
  ],
});

// ---------------------------------------------------------------- Wind data

export const WIND = deepFreeze({
  // Representative mid-latitude westerly profile (illustrative, not a measured sounding).
  // `fromDeg` is the meteorological direction the wind blows FROM, clockwise from north [deg].
  defaultProfile: {
    altitudes: [0, 1000, 3000, 5000, 8000, 11000, 13000, 16000, 20000, 26000, 32000, 50000], // [m]
    speeds: [4, 7, 11, 15, 24, 35, 38, 26, 15, 10, 10, 8], //                                  [m/s]
    fromDeg: [200, 230, 250, 260, 270, 270, 270, 270, 270, 270, 270, 270],
  },
  // Gust model: sum of `components` sinusoids per horizontal axis (see wind.js).
  gust: {
    components: 8, //             sinusoids per axis [-]
    sigmaFloor: 0.5, //           rms gust at zero mean wind [m/s]
    sigmaFraction: 0.1, //        rms gust added per unit mean wind speed [-]
    periodMin: 4, //              shortest temporal period [s]
    periodMax: 120, //            longest temporal period [s]
    wavelengthMin: 150, //        shortest vertical wavelength [m]
    wavelengthMax: 3000, //       longest vertical wavelength [m]
  },
  // Seeded shear layers: smooth steps of the horizontal wind across a layer.
  shear: {
    layers: 3, //                 count [-]
    altitudeMin: 3000, //         centre range [m]
    altitudeMax: 20000,
    thicknessMin: 400, //         layer thickness range [m]
    thicknessMax: 2000,
    sigma: 2.5, //                rms step change per axis [m/s]
  },
});

// ---------------------------------------------------------------- Ephemeris data
// Low-precision Sun and Moon (Astronomical Almanac low-precision formulas, a few hundredths
// of a degree for the Sun, a few tenths for the Moon). Angles in degrees; rates per day (sun,
// gmst) or per Julian century (moon). d = days since J2000.0, T = Julian centuries.

export const EPHEMERIS = deepFreeze({
  jd2000: 2451545.0, //               Julian date of J2000.0 [days]
  daysPerCentury: 36525, //           [days]
  gmst: { deg0: 280.46061837, degPerDay: 360.98564736629 }, // Greenwich mean sidereal angle [deg]
  sun: {
    meanLongitude: { deg0: 280.46, degPerDay: 0.9856474 },
    meanAnomaly: { deg0: 357.528, degPerDay: 0.9856003 },
    longitudeTerms: [1.915, 0.02], //   coefficients of sin(g), sin(2g) [deg]
    obliquity: { deg0: 23.439, degPerDay: -0.0000004 },
    distanceAu: [1.00014, -0.01671, -0.00014], // c0 + c1 cos(g) + c2 cos(2g) [AU]
  },
  // Each term: amp * sin(phase + rate * T) for longitude/latitude, amp * cos(...) for parallax.
  moon: {
    meanLongitude: { deg0: 218.32, degPerCentury: 481267.881 },
    longitudeTerms: [
      { amp: 6.29, phase: 135.0, rate: 477198.87 },
      { amp: -1.27, phase: 259.3, rate: -413335.36 },
      { amp: 0.66, phase: 235.7, rate: 890534.22 },
      { amp: 0.21, phase: 269.9, rate: 954397.74 },
      { amp: -0.19, phase: 357.5, rate: 35999.05 },
      { amp: -0.11, phase: 186.5, rate: 966404.03 },
    ],
    latitudeTerms: [
      { amp: 5.13, phase: 93.3, rate: 483202.02 },
      { amp: 0.28, phase: 228.2, rate: 960400.89 },
      { amp: -0.28, phase: 318.3, rate: 6003.15 },
      { amp: -0.17, phase: 217.6, rate: -407332.21 },
    ],
    parallax: {
      deg0: 0.9508,
      terms: [
        { amp: 0.0518, phase: 135.0, rate: 477198.87 },
        { amp: 0.0095, phase: 259.3, rate: -413335.36 },
        { amp: 0.0078, phase: 235.7, rate: 890534.22 },
        { amp: 0.0028, phase: 269.9, rate: 954397.74 },
      ],
    },
    radius: 1737400, //                 mean lunar radius [m]
  },
});

// ---------------------------------------------------------------- Ground contact (S14)
// One spring-damper per contact point. The leg spring comes from the leg part's own rated load
// (landingLoad) compressed by legStrokeM, so a leg set is soft enough to absorb a landing and
// stiff enough to hold the booster up. The hull is treated as effectively rigid: any hull contact
// is a failed landing (the legs are the only intended ground interface).

export const CONTACT = deepFreeze({
  legStrokeM: 0.35,
  dampingRatio: 0.7,
  frictionCoefficient: 0.55,
  // Regularisation speed for Coulomb friction: below it the force is proportional to the
  // tangential speed instead of snapping to mu*N, so a body at rest is not pushed sideways by
  // round-off in its ground-relative velocity.
  frictionSpeedMps: 0.02,
  hullStiffnessNPerM: 2e7,
  hullDampingRatio: 1,
  maxTouchdownVerticalSpeedMps: 4,
  maxTouchdownHorizontalSpeedMps: 3,
  maxTiltDeg: 15,
  settleSpeedMps: 0.25,
  settleTiltDeg: 2,
  settleTimeS: 2,
});

// ---------------------------------------------------------------- Control hardware (S14b)
// Legs and grid fins use the S07 actuator model; the numbers below are the deployment/deflection
// envelopes (assumptions recorded in STATE). The grid-fin normal-force slope is the thin-aerofoil
// 2*pi per radian applied to the fin's normal reference area, a flat-plate analogue of a lattice
// fin (no lattice interference or transonic data).

export const CONTROL = deepFreeze({
  legs: { maxRatePerS: 0.35, maxAccelPerS2: 1 },
  gridFin: { maxAngleRad: 0.35, maxRateRadPerS: 1.5, maxAccelRadPerS2: 20, normalForceSlopePerRad: 2 * Math.PI },
});

// ---------------------------------------------------------------- Scenery (S21, visual only)
// Ground-complex dimensions used by the render layer. These are visual choices (metres), not
// physical parts or simulation data: a launch pad sits on a ground disc, a concrete apron and a
// 1.2 m pad plate, with the vehicle standing on an 8 m launch mount.

export const SCENERY = deepFreeze({
  groundRadiusM: 30000,
  groundThicknessM: 0.6,
  apronSizeM: [220, 220, 0.4],
  padSizeM: [90, 90, 1.2],
  mountSizeM: [24, 24, 8],
  trenchSizeM: [34, 10, 0.4],
  towerSizeM: [8, 8, 72],
  towerPostSizeM: [1.1, 1.1, 72],
  towerRingSizeM: [7.6, 0.7, 0.7],
  towerArmSizeM: [26, 2, 2],
  mastSizeM: [1.2, 1.2, 82],
  landingZoneRadiusM: 60,
});

// ---------------------------------------------------------------- Defaults
// Provisional engineering defaults. Rates are in Hz and lengths in seconds or counts,
// never in ticks, so that changing SIM_HZ does not change them.

export const DEFAULTS = deepFreeze({
  tolerance: {
    absolute: 1e-9,
    relative: 1e-9,
    quatNorm: 1e-9,
  },
  angles: {
  fullTurnDeg: 360,
  },
  recorder: {
    rateHz: 10,
  },
  ui: {
    refreshHz: 20,
    phoneBreakpointPx: 720,
    graphPoints: 240,
    timelineRows: 120,
  },
  trail: {
    maxPoints: 2000,
  },
  devServer: {
    host: '127.0.0.1',
    port: 8080,
  },
});
