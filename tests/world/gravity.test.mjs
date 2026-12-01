import { EARTH } from '../../src/config/constants.js';
import { DEG } from '../../src/config/units.js';
import * as G from '../../src/world/gravity.js';
import { circularPeriod, circularSpeed } from '../../src/world/earth.js';
import * as integ from '../../src/math/integrators.js';
import * as v from '../../src/math/vec3.js';
import { assert, test } from '../harness.mjs';
import { near, vecNear } from '../math/approx.mjs';

const { a: A, b: B, GM, J2, omega: W } = EARTH;
const V3 = (x, y, z) => Float64Array.of(x, y, z);
const acc = (r, opts) => G.gravityAcceleration(v.create(), r, opts);

test('central gravity: magnitude GM/r^2, directed at the centre', () => {
  for (const r of [V3(A, 0, 0), V3(0, A + 4e5, 0), V3(3e6, -4e6, 5e6), V3(0, 0, -B)]) {
    const g = G.gravityCentral(v.create(), r);
    const rm = v.length(r);
    near(v.length(g), GM / (rm * rm), 1e-12 * (GM / (rm * rm)));
    near(v.dot(g, r) / (v.length(g) * rm), -1, 1e-14); // exactly anti-parallel
  }
  near(G.gravityCentral(v.create(), V3(A, 0, 0))[0], -9.798, 1e-3); // ~ 9.798 m/s^2 at a
});

test('J2 perturbation: closed forms on the equator, the pole and a 45 deg ray', () => {
  const r = 7e6;
  const k = 1.5 * J2 * (A / r) ** 2;
  const eq = acc(V3(r, 0, 0));
  near(eq[0], (-GM / (r * r)) * (1 + k), 1e-12); // extra pull toward the centre
  near(eq[1], 0, 0);
  near(eq[2], 0, 0);
  const pole = acc(V3(0, 0, r));
  near(pole[2], (-GM / (r * r)) * (1 - 2 * k), 1e-12); // 1 + k(3 - 5) = 1 - 2k: weaker at the poles
  const d = Math.SQRT1_2 * r; // z^2/r^2 = 1/2
  const mid = acc(V3(d, 0, d));
  near(mid[0], (-GM * d) / (r * r * r) * (1 + k * (1 - 2.5)), 1e-12);
  near(mid[2], (-GM * d) / (r * r * r) * (1 + k * (3 - 2.5)), 1e-12);
});

test('total = central + J2, and { j2: false } is the point mass', () => {
  const r = V3(2e6, -5e6, 4.5e6);
  const sum = v.add(v.create(), G.gravityCentral(v.create(), r), G.gravityJ2(v.create(), r));
  vecNear(acc(r), sum, 1e-14);
  vecNear(acc(r, { j2: false }), G.gravityCentral(v.create(), r), 0);
  assert.ok(v.length(G.gravityJ2(v.create(), r)) < 2e-3 * v.length(G.gravityCentral(v.create(), r)));
});

test('J2 changes the equatorial pull by about 0.2 percent at LEO and falls off as r^-4', () => {
  const lo = v.length(G.gravityJ2(v.create(), V3(A + 4e5, 0, 0)));
  const hi = v.length(G.gravityJ2(v.create(), V3(2 * (A + 4e5), 0, 0)));
  near(lo / v.length(G.gravityCentral(v.create(), V3(A + 4e5, 0, 0))), 1.5 * J2 * (A / (A + 4e5)) ** 2, 1e-12);
  near(lo / hi, 16, 1e-9); // J2 acceleration ~ 1/r^4
});

test('acceleration is the gradient of the potential (finite differences)', () => {
  const pts = [V3(7e6, 0, 0), V3(0, 0, 7e6), V3(4e6, 3e6, 5e6), V3(-6e6, 2e6, -3e6), V3(4.2e7, 1e6, 2e7)];
  for (const j2 of [true, false]) {
    for (const p of pts) {
      const g = acc(p, { j2 });
      for (let i = 0; i < 3; i += 1) {
        const h = 1;
        const hi = v.clone(p), lo = v.clone(p);
        hi[i] += h;
        lo[i] -= h;
        const fd = -(G.gravityPotential(hi, { j2 }) - G.gravityPotential(lo, { j2 })) / (2 * h);
        near(g[i], fd, 1e-7, `component ${i}`);
      }
    }
  }
});

test('symmetries: spin about Z and north-south mirror', () => {
  const r = V3(5e6, 2e6, 4e6);
  const g = acc(r);
  for (const ang of [0.3, 1.7, -2.2]) {
    const c = Math.cos(ang), s = Math.sin(ang);
    const rr = V3(c * r[0] - s * r[1], s * r[0] + c * r[1], r[2]);
    const gg = acc(rr);
    vecNear(gg, V3(c * g[0] - s * g[1], s * g[0] + c * g[1], g[2]), 1e-12);
    near(G.gravityPotential(rr), G.gravityPotential(r), 1e-6);
  }
  const m = acc(V3(r[0], r[1], -r[2]));
  vecNear(m, V3(g[0], g[1], -g[2]), 1e-14);
});

test('surface values match WGS84 normal gravity (gravitation less centrifugal)', () => {
  // WGS84: gamma_e = 9.7803253359, gamma_p = 9.8321849378 m/s^2. J2-only truncates J3, J4...
  const eq = acc(V3(A, 0, 0));
  near(-eq[0] - W * W * A, 9.7803253359, 1e-4, 'equator');
  const pole = acc(V3(0, 0, B));
  near(-pole[2], 9.8321849378, 3e-4, 'pole'); // no centrifugal term on the axis
  assert.ok(-pole[2] > -eq[0], 'gravitation is stronger at the poles');
});

test('potential: zero at infinity limit, central value, J2 sign', () => {
  near(G.gravityPotential(V3(A, 0, 0), { j2: false }), -GM / A, 1e-3);
  // Phi -> 0 and Phi * r -> -GM far away (J2 term vanishes as r^-3)
  for (const far of [1e9, 1e12]) {
    near((G.gravityPotential(V3(far, 0, 0)) * far) / -GM, 1, 1e-9 * (1e12 / far));
  }
  const r = 7e6;
  // J2 deepens the potential on the equator and makes it shallower over the pole
  assert.ok(G.gravityPotential(V3(r, 0, 0)) < G.gravityPotential(V3(r, 0, 0), { j2: false }));
  assert.ok(G.gravityPotential(V3(0, 0, r)) > G.gravityPotential(V3(0, 0, r), { j2: false }));
});

test('inputs: aliasing allowed; zero and non-finite positions throw', () => {
  const r = V3(7e6, 1e6, 2e6);
  const ref = acc(r);
  const x = v.clone(r);
  G.gravityAcceleration(x, x);
  vecNear(x, ref, 0);
  for (const bad of [V3(0, 0, 0), V3(NaN, 0, 1), V3(Infinity, 0, 0)]) {
    assert.throws(() => G.gravityAcceleration(v.create(), bad), RangeError);
    assert.throws(() => G.gravityCentral(v.create(), bad), RangeError);
    assert.throws(() => G.gravityJ2(v.create(), bad), RangeError);
    assert.throws(() => G.gravityPotential(bad), RangeError);
  }
});

// ---------------------------------------------------------------- orbit sanity (integrated)

function propagate(r0, v0, seconds, steps, opts) {
  const y = Float64Array.of(...r0, ...v0);
  const f = (t, s, d) => {
    d[0] = s[3]; d[1] = s[4]; d[2] = s[5];
    G.gravityAcceleration(d.subarray(3), s.subarray(0, 3), opts);
  };
  const ws = integ.createWorkspace(6);
  const h = seconds / steps;
  for (let i = 0; i < steps; i += 1) integ.rk4(f, i * h, y, h, ws);
  return y;
}

test('equatorial circular orbit under central gravity closes after one period', () => {
  const r = A + 400e3;
  const T = circularPeriod(r);
  const y = propagate(V3(r, 0, 0), V3(0, circularSpeed(r), 0), T, 5554, { j2: false });
  vecNear(y.slice(0, 3), V3(r, 0, 0), 0.1, 'back at start');
  near(Math.hypot(y[0], y[1], y[2]), r, 0.1, 'radius constant');
  near(Math.hypot(y[3], y[4], y[5]), circularSpeed(r), 1e-4, 'speed constant');
  // a quarter period later it is on +Y
  const q = propagate(V3(r, 0, 0), V3(0, circularSpeed(r), 0), T / 4, 1500, { j2: false });
  vecNear(q.slice(0, 3), V3(0, r, 0), 0.1);
});

test('with J2 an equatorial circular orbit stays circular and equatorial; period shortens', () => {
  const r = A + 400e3;
  const aRad = -acc(V3(r, 0, 0))[0];
  const speed = Math.sqrt(aRad * r); // exact circular speed for this force law
  const T = (2 * Math.PI * r) / speed;
  assert.ok(T < circularPeriod(r), 'J2 pulls harder on the equator, so it is faster');
  const y = propagate(V3(r, 0, 0), V3(0, speed, 0), T, 5554);
  vecNear(y.slice(0, 3), V3(r, 0, 0), 0.1);
  near(y[2], 0, 1e-9);
  near(Math.hypot(y[0], y[1]), r, 0.1);
});

test('energy and angular-momentum-z are conserved on an inclined orbit with J2', () => {
  const r = A + 500e3;
  const inc = 51.6 * DEG;
  const s0 = circularSpeed(r);
  const r0 = V3(r, 0, 0);
  const v0 = V3(0, s0 * Math.cos(inc), s0 * Math.sin(inc));
  const energy = (y) => 0.5 * (y[3] ** 2 + y[4] ** 2 + y[5] ** 2) + G.gravityPotential(y.subarray(0, 3));
  const e0 = energy(Float64Array.of(...r0, ...v0));
  const T = circularPeriod(r);
  const y = propagate(r0, v0, 3 * T, 3 * 5700);
  near(energy(y) / e0, 1, 1e-9);
  // J2 is axisymmetric about Z, so Lz = x vy - y vx is conserved
  const lz0 = r0[0] * v0[1] - r0[1] * v0[0];
  near((y[0] * y[4] - y[1] * y[3]) / lz0, 1, 1e-9);
});
