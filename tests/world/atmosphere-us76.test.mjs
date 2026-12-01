import { AIR, G0, US76 } from '../../src/config/constants.js';
import { KM } from '../../src/config/units.js';
import {
  TOP_TEMPERATURE,
  atmosphere,
  createAtmosphereState,
  densityAt,
  geometricAltitude,
  geopotentialAltitude,
  pressureAt,
  speedOfSoundAt,
  sutherlandViscosity,
  temperatureAt,
  viscosityAt,
} from '../../src/world/atmosphere-us76.js';
import { assert, test } from '../harness.mjs';

const rel = (a, b, tol, label = '') =>
  assert.ok(Math.abs(a - b) <= tol * Math.abs(b), `${label} ${a} not within ${tol} (relative) of ${b}`);

// Published US76 values at GEOMETRIC altitude z [km]: T [K], p [Pa], rho [kg/m^3], a [m/s], mu [Pa s].
// (US Standard Atmosphere 1976, Table I, SI.) Tolerance covers the rounding of the printed digits.
const PUBLISHED = [
  { z: 0, T: 288.15, p: 101325, rho: 1.225, a: 340.294, mu: 1.7894e-5 },
  { z: 11, T: 216.774, p: 2.27e4, rho: 0.3648, a: 295.154, mu: 1.4223e-5 },
  { z: 20, T: 216.65, p: 5529.3, rho: 0.08891, a: 295.07, mu: 1.4216e-5 },
  { z: 32, T: 228.49, p: 889.06, rho: 0.013555, a: 303.025, mu: 1.4859e-5 },
  { z: 86, T: 186.946, p: 0.3734, rho: 6.958e-6, a: 274.1, mu: 1.3e-5 },
];

test('matches published US76 values at 0, 11, 20, 32 and 86 km (geometric)', () => {
  const s = createAtmosphereState();
  for (const row of PUBLISHED) {
    atmosphere(s, row.z * KM);
    assert.ok(Math.abs(s.T - row.T) <= 1e-3, `T @${row.z} km: ${s.T} vs ${row.T}`); // 3 printed decimals
    rel(s.p, row.p, 3e-4, `p @${row.z} km`);
    rel(s.rho, row.rho, 3e-4, `rho @${row.z} km`);
    rel(s.a, row.a, 1e-4, `a @${row.z} km`);
    rel(s.mu, row.mu, 5e-2 * (row.z === 86 ? 1 : 0.01), `mu @${row.z} km`);
  }
});

// Published layer-base values in GEOPOTENTIAL altitude H [km]: temperature [K] and pressure [Pa].
const BASES = [
  { H: 0, T: 288.15, p: 101325, L: -6.5 },
  { H: 11, T: 216.65, p: 22632.06, L: 0 },
  { H: 20, T: 216.65, p: 5474.889, L: 1.0 },
  { H: 32, T: 228.65, p: 868.0187, L: 2.8 },
  { H: 47, T: 270.65, p: 110.9063, L: 0 },
  { H: 51, T: 270.65, p: 66.93887, L: -2.8 },
  { H: 71, T: 214.65, p: 3.95642, L: -2.0 },
];

/** Independent reference: closed-form layer formulas from the PUBLISHED base values typed above. */
function reference(zKm) {
  const H = geopotentialAltitude(zKm * KM) / KM;
  let b = BASES[0];
  for (const candidate of BASES) if (H >= candidate.H) b = candidate;
  const gmr = (G0 * AIR.molarMass) / AIR.gasConstantUS76; // K/m
  const T = b.T + b.L * (H - b.H);
  const p =
    b.L === 0
      ? b.p * Math.exp((-gmr * (H - b.H) * KM) / b.T)
      : b.p * Math.pow(T / b.T, -gmr / (b.L / KM));
  return { T, p, rho: p / ((AIR.gasConstantUS76 / AIR.molarMass) * T) };
}

test('layer-base pressures equal the published values (derived chain is correct)', () => {
  for (const b of BASES) {
    const z = geometricAltitude(b.H * KM);
    rel(temperatureAt(z), b.T, 1e-9, `T H=${b.H}`);
    rel(pressureAt(z), b.p, 2e-6, `p H=${b.H}`);
  }
});

test('47 km geometric (and 0..85 km every 500 m) agrees with the independent reference', () => {
  for (let zKm = 0; zKm <= 85; zKm += 0.5) {
    const ref = reference(zKm);
    rel(temperatureAt(zKm * KM), ref.T, 1e-9, `T @${zKm}`);
    rel(pressureAt(zKm * KM), ref.p, 3e-6, `p @${zKm}`);
    rel(densityAt(zKm * KM), ref.rho, 3e-6, `rho @${zKm}`);
  }
  const at47 = reference(47);
  assert.ok(Math.abs(temperatureAt(47 * KM) - 269.684) < 5e-3);
  rel(pressureAt(47 * KM), at47.p, 3e-6);
});

test('fields are mutually consistent: ideal gas, speed of sound, Sutherland', () => {
  const s = createAtmosphereState();
  for (const zKm of [0, 5, 11, 25, 47, 70, 86, 100]) {
    atmosphere(s, zKm * KM);
    rel(s.rho, s.p / (AIR.R * s.T), 1e-12);
    rel(s.a, Math.sqrt(AIR.gamma * AIR.R * s.T), 1e-12);
    rel(s.mu, sutherlandViscosity(s.T), 1e-12);
  }
  rel(sutherlandViscosity(AIR.seaLevelTemperature), 1.7894e-5, 2e-4);
  rel(speedOfSoundAt(0), 340.294, 1e-5);
  rel(viscosityAt(0), 1.7894e-5, 2e-4);
});

test('hydrostatic balance dp/dz = -rho g(z) holds across the table', () => {
  const h = 1; // m
  for (const zKm of [0.5, 5, 15, 25, 40, 60, 80]) {
    const z = zKm * KM;
    const dpdz = (pressureAt(z + h) - pressureAt(z - h)) / (2 * h);
    const g = G0 * (US76.effectiveRadius / (US76.effectiveRadius + z)) ** 2;
    rel(dpdz, -densityAt(z) * g, 1e-5, `z=${zKm}`);
  }
});

test('profile is continuous at every layer boundary and p, rho decrease with altitude', () => {
  for (const layer of US76.layers.slice(1)) {
    const z = geometricAltitude(layer.H);
    for (const f of [temperatureAt, pressureAt, densityAt]) {
      rel(f(z - 1e-6), f(z + 1e-6), 1e-8, f.name);
    }
  }
  let p = Infinity;
  let rho = Infinity;
  for (let z = -5000; z <= 200 * KM; z += 250) {
    const next = [pressureAt(z), densityAt(z)];
    assert.ok(next[0] < p && next[1] < rho, `not decreasing at ${z}`);
    [p, rho] = next;
  }
});

test('above 86 km: documented isothermal extrapolation, continuous, with hydrostatic decay', () => {
  const zTop = US76.topGeometricAltitude;
  rel(TOP_TEMPERATURE, 186.946, 1e-6);
  for (const z of [zTop, 90 * KM, 120 * KM, 400 * KM]) assert.equal(temperatureAt(z), TOP_TEMPERATURE);
  rel(pressureAt(zTop - 1e-6), pressureAt(zTop + 1e-6), 1e-9);
  // density at 100 km is within a few percent of the published 5.604e-7 kg/m^3
  rel(densityAt(100 * KM), 5.604e-7, 0.05);
  // scale height R T / (M g) ~ 5.6 km at the top of the table
  const H = (AIR.gasConstantUS76 * TOP_TEMPERATURE) / (AIR.molarMass * G0);
  const ratio = densityAt(zTop + 1000) / densityAt(zTop);
  assert.ok(Math.abs(Math.log(ratio) + 1000 / H) < 0.1);
  assert.ok(densityAt(1000 * KM) > 0);
});

test('below the lowest tabulated altitude values are clamped', () => {
  const lo = US76.lowerGeometricAltitude;
  assert.equal(pressureAt(lo - 1e4), pressureAt(lo));
  assert.equal(temperatureAt(-1e6), temperatureAt(lo));
  assert.ok(pressureAt(-100) > AIR.seaLevelPressure);
});

test('temperature offset: T shifts, p stays standard, rho and a follow T', () => {
  const s = createAtmosphereState();
  const std = { ...atmosphere(s, 5 * KM) };
  const hot = { ...atmosphere(s, 5 * KM, 15) };
  assert.equal(hot.T, std.T + 15);
  assert.equal(hot.p, std.p);
  rel(hot.rho, std.rho * (std.T / hot.T), 1e-12);
  rel(hot.a, std.a * Math.sqrt(hot.T / std.T), 1e-12);
  assert.throws(() => atmosphere(s, 90 * KM, -TOP_TEMPERATURE), RangeError);
});

test('invalid input: NaN propagates, infinities throw, state object is reused', () => {
  const s = createAtmosphereState();
  assert.strictEqual(atmosphere(s, NaN), s);
  for (const k of ['T', 'p', 'rho', 'a', 'mu']) assert.ok(Number.isNaN(s[k]));
  assert.throws(() => atmosphere(s, Infinity), RangeError);
  assert.throws(() => atmosphere(s, 0, Infinity), RangeError);
  assert.ok(Number.isNaN(pressureAt(NaN)));
});

test('geometric <-> geopotential altitude round-trips', () => {
  for (const z of [-4000, 0, 11019, 86000, 250000]) {
    rel(geometricAltitude(geopotentialAltitude(z)) + 1, z + 1, 1e-12);
  }
  rel(geopotentialAltitude(86000), 84852.05, 1e-7);
});
