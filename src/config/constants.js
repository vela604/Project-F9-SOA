// Single source of truth for values (Plan §4.2). SI units unless a name says otherwise.
// This module imports nothing. Everything derivable is derived from the primaries.

function deepFreeze(obj) {
  for (const value of Object.values(obj)) {
    if (value !== null && typeof value === 'object') deepFreeze(value);
  }
  return Object.freeze(obj);
}

// ---------------------------------------------------------------- Time

/** Simulation tick rate [Hz]. Must be a whole multiple of GUIDANCE_HZ. */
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

// ---------------------------------------------------------------- Defaults
// Provisional engineering defaults. Rates are in Hz and lengths in seconds or counts,
// never in ticks, so that changing SIM_HZ does not change them.

export const DEFAULTS = deepFreeze({
  tolerance: {
    absolute: 1e-9,
    relative: 1e-9,
    quatNorm: 1e-9,
  },
  recorder: {
    rateHz: 10,
  },
  ui: {
    refreshHz: 20,
  },
  trail: {
    maxPoints: 2000,
  },
  devServer: {
    host: '127.0.0.1',
    port: 8080,
  },
});
