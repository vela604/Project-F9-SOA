import { DT, EARTH, SECONDS, TICKS } from '../../src/config/constants.js';
import { DEG, REV } from '../../src/config/units.js';
import * as F from '../../src/frames/frames.js';
import { geocentricRadius } from '../../src/frames/ellipsoid.js';
import * as m3 from '../../src/math/mat3.js';
import * as v from '../../src/math/vec3.js';
import { assert, test } from '../harness.mjs';
import { near, vecNear } from '../math/approx.mjs';

const { a: A, b: B, omega: W } = EARTH;
const MM = 1e-3;
const V3 = (x, y, z) => Float64Array.of(x, y, z);

// Tiny deterministic generator so the tests need no Math.random.
function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

// ---------------------------------------------------------------- Earth rotation angle

test('rotation phase is zero at tick 0: ECI and ECEF coincide', () => {
  assert.equal(F.earthRotationAngle(0), 0);
  const r = V3(1234, -5678, 91011);
  vecNear(F.eciToEcef(v.create(), r, F.earthRotationAngle(0)), r, 0);
});

test('rotation angle follows omega * SECONDS(tick) and is wrapped to [0, 2 pi)', () => {
  for (const tick of [1, 80, 12345, 10_000_000]) {
    const expected = (W * SECONDS(tick)) % REV;
    near(F.earthRotationAngle(tick), expected, 1e-12, `tick ${tick}`);
  }
  for (const tick of [0, 1, 999_999, 50_000_000, -1, -123_456]) {
    const th = F.earthRotationAngle(tick);
    assert.ok(th >= 0 && th < REV, `${th} out of range`);
  }
  // one tick advances by omega * DT
  near(F.earthRotationAngle(1), W * DT, 1e-18);
  assert.throws(() => F.earthRotationAngle(1.5), RangeError);
  assert.throws(() => F.earthRotationAngle(NaN), RangeError);
});

test('theta0 offsets the phase; a sidereal day is one full turn', () => {
  near(F.earthRotationAngle(0, 0.5), 0.5, 1e-15);
  near(F.earthRotationAngle(80, 0.5), (0.5 + W * SECONDS(80)) % REV, 1e-15);
  assert.throws(() => F.earthRotationAngle(0, Infinity), RangeError);
  const turn = F.earthRotationAngle(TICKS(REV / W));
  const gap = Math.min(turn, REV - turn); // wrapped: just before or after 2 pi
  assert.ok(gap < W * DT, `one sidereal day should return to ~0, got ${turn}`);
});

test('angular velocity vector is +Z with magnitude omega', () => {
  assert.deepEqual([...F.earthAngularVelocity(v.create())], [0, 0, W]);
});

// ---------------------------------------------------------------- ECI <-> ECEF position

test('ECEF is ECI rotated: at theta = 90 deg, ECEF +X sits on ECI +Y', () => {
  const quarter = Math.PI / 2;
  // a point on the Greenwich meridian is at ECI +Y after a quarter turn (Earth turns eastward)
  vecNear(F.ecefToEci(v.create(), V3(1, 0, 0), quarter), V3(0, 1, 0), 1e-15);
  vecNear(F.eciToEcef(v.create(), V3(0, 1, 0), quarter), V3(1, 0, 0), 1e-15);
  vecNear(F.eciToEcef(v.create(), V3(1, 0, 0), quarter), V3(0, -1, 0), 1e-15);
  vecNear(F.eciToEcef(v.create(), V3(0, 0, 7), quarter), V3(0, 0, 7), 0); // Z untouched
});

test('position round trip and matrix agreement', () => {
  const rand = lcg(7);
  const m = m3.create();
  for (let i = 0; i < 200; i += 1) {
    const r = V3((rand() - 0.5) * 2e7, (rand() - 0.5) * 2e7, (rand() - 0.5) * 2e7);
    const th = rand() * REV;
    const ecef = F.eciToEcef(v.create(), r, th);
    vecNear(F.ecefToEci(v.create(), ecef, th), r, 1e-8);
    assert.ok(Math.abs(v.length(ecef) - v.length(r)) < 1e-8); // rotation keeps length
    vecNear(m3.mulVec(v.create(), F.ecefToEciMatrix(m, th), ecef), r, 1e-8);
  }
});

test('in-place aliasing is safe for positions and velocities', () => {
  const r = V3(7e6, 1e6, 2e6);
  const vel = V3(100, 7500, -50);
  const th = 1.1;
  const rRef = F.eciToEcef(v.create(), r, th);
  const vRef = F.eciToEcefVelocity(v.create(), vel, r, th);
  const r2 = v.clone(r);
  F.eciToEcef(r2, r2, th);
  vecNear(r2, rRef, 0);
  const v2 = v.clone(vel);
  F.eciToEcefVelocity(v2, v2, r, th);
  vecNear(v2, vRef, 0);
  const r3 = v.clone(r);
  const v3 = v.clone(vel);
  F.eciToEcefVelocity(v3, v3, r3, th);
  const r4 = v.clone(r);
  F.eciToEcefVelocity(r4, vel, r4, th); // out aliases the position argument
  vecNear(r4, vRef, 0);
});

// ---------------------------------------------------------------- velocity and w x r signs

test('a ground-fixed point moves EAST inertially: v_eci = w x r', () => {
  const th = 0;
  const rEcef = V3(A, 0, 0); // equator, lon 0
  const rEci = F.ecefToEci(v.create(), rEcef, th);
  const vEci = F.ecefToEciVelocity(v.create(), v.create(), rEcef, th); // v_ecef = 0
  vecNear(vEci, V3(0, W * A, 0), 1e-9); // +Y = east at lon 0
  const wCrossR = v.cross(v.create(), F.earthAngularVelocity(v.create()), rEci);
  vecNear(vEci, wCrossR, 1e-9);
  // and the inverse sees it as at rest
  vecNear(F.eciToEcefVelocity(v.create(), vEci, rEci, th), V3(0, 0, 0), 1e-9);
});

test('a body at rest in ECI drifts WEST in ECEF: v_ecef = -w x r_ecef', () => {
  const th = 0.7;
  const rEci = V3(7e6, 0, 0);
  const rEcef = F.eciToEcef(v.create(), rEci, th);
  const vEcef = F.eciToEcefVelocity(v.create(), v.create(), rEci, th);
  const w = F.earthAngularVelocity(v.create());
  vecNear(vEcef, v.negate(v.create(), v.cross(v.create(), w, rEcef)), 1e-9);
  // at theta = 0 and lon 0 on the equator, west is -Y
  vecNear(F.eciToEcefVelocity(v.create(), v.create(), V3(A, 0, 0), 0), V3(0, -W * A, 0), 1e-9);
});

test('velocity round trip, and it matches the numerical derivative of ECEF position', () => {
  const rand = lcg(11);
  for (let i = 0; i < 100; i += 1) {
    const r0 = V3((rand() - 0.5) * 2e7, (rand() - 0.5) * 2e7, (rand() - 0.5) * 2e7);
    const vel = V3((rand() - 0.5) * 1e4, (rand() - 0.5) * 1e4, (rand() - 0.5) * 1e4);
    const th0 = rand() * REV;
    const vEcef = F.eciToEcefVelocity(v.create(), vel, r0, th0);
    const back = F.ecefToEciVelocity(v.create(), vEcef, F.eciToEcef(v.create(), r0, th0), th0);
    vecNear(back, vel, 1e-8);

    // independent check: straight inertial path r(t) = r0 + vel t, theta(t) = th0 + W t
    const ecefAt = (t) =>
      F.eciToEcef(v.create(), v.madd(v.create(), r0, vel, t), th0 + W * t);
    const h = 0.05; // truncation ~ h^2 w^2 |v| / 6, round-off ~ eps |r| / h: both << 1e-5
    const fd = v.scale(v.create(), v.sub(v.create(), ecefAt(h), ecefAt(-h)), 1 / (2 * h));
    vecNear(fd, vEcef, 1e-5, 'finite difference'); // 2nd-order central difference
  }
});

test('free vectors rotate without the w x r term', () => {
  const vec = V3(1, 2, 3);
  const th = 0.4;
  const ecef = F.eciToEcefVector(v.create(), vec, th);
  vecNear(ecef, F.eciToEcef(v.create(), vec, th), 0);
  near(v.length(ecef), v.length(vec), 1e-15);
  vecNear(F.ecefToEciVector(v.create(), ecef, th), vec, 1e-14);
  // unlike a velocity, a free vector at the Earth's surface is not shifted by omega
  const asVelocity = F.eciToEcefVelocity(v.create(), vec, V3(A, 0, 0), th);
  assert.ok(v.distance(asVelocity, ecef) > 1);
});

// ---------------------------------------------------------------- geodetic <-> ECEF

test('geodetic -> ECEF known values (WGS84)', () => {
  vecNear(F.geodeticToEcef(v.create(), 0, 0, 0), V3(A, 0, 0), 1e-9, 'equator, lon 0');
  vecNear(F.geodeticToEcef(v.create(), 0, Math.PI / 2, 0), V3(0, A, 0), 1e-9, 'lon 90E');
  vecNear(F.geodeticToEcef(v.create(), Math.PI / 2, 0, 0), V3(0, 0, B), 1e-6, 'north pole');
  vecNear(F.geodeticToEcef(v.create(), -Math.PI / 2, 1, 0), V3(0, 0, -B), 1e-6, 'south pole');
  vecNear(F.geodeticToEcef(v.create(), 0, 0, 1000), V3(A + 1000, 0, 0), 1e-9, 'altitude 1 km');
  // published table values at 45 deg geodetic latitude, sea level, lon 0
  const p45 = F.geodeticToEcef(v.create(), 45 * DEG, 0, 0);
  near(p45[0], 4517590.88, 0.01, 'x at 45 deg');
  near(p45[2], 4487348.41, 0.01, 'z at 45 deg');
  near(geocentricRadius(45 * DEG), 6367489.54, 0.01, 'geocentric radius at 45 deg');
});

test('altitude is measured along the ellipsoid normal', () => {
  for (const [lat, lon] of [[0.3, 1.0], [-1.2, -2.0], [0.9, 3.0]]) {
    const ground = F.geodeticToEcef(v.create(), lat, lon, 0);
    const high = F.geodeticToEcef(v.create(), lat, lon, 12345);
    const up = F.enuFromEcefMatrix(m3.create(), lat, lon).slice(6, 9); // row U
    vecNear(v.sub(v.create(), high, ground), v.scale(v.create(), up, 12345), 1e-7);
    // U is the gradient direction of x^2/a^2 + y^2/a^2 + z^2/b^2 at the surface point
    const grad = v.normalize(v.create(), V3(ground[0] / (A * A), ground[1] / (A * A), ground[2] / (B * B)));
    vecNear(grad, up, 1e-12);
  }
});

test('geodetic round trip is below 1 mm: grid including poles, 180 deg, deep and high', () => {
  const lats = [-90, -89.999999, -89, -60, -45.5, -1e-9, 0, 1e-9, 0.1, 30, 45, 60, 89, 89.999999, 90];
  const lons = [-180, -179.9, -90, -1, 0, 1, 90, 179.9, 180];
  const alts = [-6.3e6, -1e6, -1e4, -100, 0, 1, 100, 1e4, 1e5, 4e5, 2e7, 3.6e7, 4e8];
  const ecef = v.create();
  const geo = v.create();
  const back = v.create();
  let worst = 0;
  for (const la of lats) {
    for (const lo of lons) {
      for (const h of alts) {
        F.geodeticToEcef(ecef, la * DEG, lo * DEG, h);
        F.ecefToGeodetic(geo, ecef);
        F.geodeticToEcef(back, geo[0], geo[1], geo[2]);
        worst = Math.max(worst, v.distance(ecef, back));
        assert.ok(Math.abs(geo[2] - h) < MM, `alt ${geo[2]} vs ${h} at ${la},${lo}`);
      }
    }
  }
  assert.ok(worst < MM, `worst round-trip ${worst} m`);
});

test('geodetic round trip, random points both ways, below 1 mm', () => {
  const rand = lcg(2024);
  const ecef = v.create();
  const geo = v.create();
  const back = v.create();
  for (let i = 0; i < 20000; i += 1) {
    const lat = (rand() - 0.5) * Math.PI;
    const lon = (rand() - 0.5) * REV;
    const alt = -1e5 + rand() * 4e7;
    F.geodeticToEcef(ecef, lat, lon, alt);
    F.ecefToGeodetic(geo, ecef);
    assert.ok(Math.abs(geo[0] - lat) * A < MM, 'latitude');
    F.geodeticToEcef(back, geo[0], geo[1], geo[2]);
    assert.ok(v.distance(ecef, back) < MM);
  }
  for (let i = 0; i < 20000; i += 1) {
    const r = V3((rand() - 0.5) * 8e7, (rand() - 0.5) * 8e7, (rand() - 0.5) * 8e7);
    if (v.length(r) < 1e5) continue;
    F.ecefToGeodetic(geo, r);
    F.geodeticToEcef(back, geo[0], geo[1], geo[2]);
    assert.ok(v.distance(r, back) < MM);
  }
});

test('geodetic inverse: longitude range, pole convention, errors', () => {
  const geo = v.create();
  F.ecefToGeodetic(geo, V3(-A, -1e-3, 0));
  assert.ok(geo[1] > -Math.PI && geo[1] <= Math.PI);
  near(Math.abs(geo[1]), Math.PI, 1e-6);
  F.ecefToGeodetic(geo, V3(0, 0, B + 500));
  assert.deepEqual([...geo].map((x, i) => (i === 2 ? Math.round(x * 1e6) / 1e6 : x)), [Math.PI / 2, 0, 500]);
  F.ecefToGeodetic(geo, V3(0, 0, -(B + 500)));
  near(geo[0], -Math.PI / 2, 0);
  near(geo[2], 500, 1e-6);
  F.ecefToGeodetic(geo, V3(A, 0, 0));
  near(geo[0], 0, 1e-15);
  near(geo[2], 0, 1e-9);
  assert.throws(() => F.ecefToGeodetic(geo, V3(NaN, 0, 0)), RangeError);
  assert.throws(() => F.ecefToGeodetic(geo, V3(Infinity, 0, 0)), RangeError);
  assert.throws(() => F.ecefToGeodetic(geo, V3(0, 0, 0)), RangeError);
  assert.throws(() => F.ecefToGeodetic(geo, V3(1, 1, 1)), RangeError); // inside the core
});

// ---------------------------------------------------------------- ENU

test('ENU basis is orthonormal, right-handed, with E x N = U', () => {
  const m = m3.create();
  const rows = (mm) => [mm.slice(0, 3), mm.slice(3, 6), mm.slice(6, 9)];
  for (const lat of [-90, -60, -28.5, 0, 28.5, 60, 90]) {
    for (const lon of [-180, -80.6, 0, 45, 179]) {
      F.enuFromEcefMatrix(m, lat * DEG, lon * DEG);
      const [e, n, u] = rows(m);
      near(v.length(e), 1, 1e-15);
      near(v.length(n), 1, 1e-15);
      near(v.length(u), 1, 1e-15);
      near(v.dot(e, n), 0, 1e-15);
      near(v.dot(e, u), 0, 1e-15);
      near(v.dot(n, u), 0, 1e-15);
      near(m3.determinant(m), 1, 1e-15);
      vecNear(v.cross(v.create(), e, n), u, 1e-15, 'E x N = U');
      const mt = m3.transpose(m3.create(), m);
      assert.ok(m3.equalsApprox(m3.multiply(m3.create(), m, mt), m3.identity(m3.create()), 1e-15));
    }
  }
});

test('ENU axis directions at reference points', () => {
  const m = m3.create();
  const check = (lat, lon, e, n, u, label) => {
    F.enuFromEcefMatrix(m, lat, lon);
    vecNear(m.slice(0, 3), e, 1e-15, `${label} E`);
    vecNear(m.slice(3, 6), n, 1e-15, `${label} N`);
    vecNear(m.slice(6, 9), u, 1e-15, `${label} U`);
  };
  check(0, 0, [0, 1, 0], [0, 0, 1], [1, 0, 0], 'equator, Greenwich');
  check(0, Math.PI / 2, [-1, 0, 0], [0, 0, 1], [0, 1, 0], 'equator, 90E');
  check(Math.PI / 2, 0, [0, 1, 0], [-1, 0, 0], [0, 0, 1], 'north pole, lon 0');
  check(-Math.PI / 2, 0, [0, 1, 0], [1, 0, 0], [0, 0, -1], 'south pole, lon 0');
});

test('moving north raises latitude and moving east raises longitude', () => {
  const lat = 0.5, lon = 0.3, step = 1000;
  const m = F.enuFromEcefMatrix(m3.create(), lat, lon);
  const base = F.geodeticToEcef(v.create(), lat, lon, 0);
  const geo = v.create();
  const north = v.madd(v.create(), base, m.slice(3, 6), step);
  F.ecefToGeodetic(geo, north);
  assert.ok(geo[0] > lat);
  near(geo[1], lon, 1e-6);
  const east = v.madd(v.create(), base, m.slice(0, 3), step);
  F.ecefToGeodetic(geo, east);
  assert.ok(geo[1] > lon);
  near(geo[0], lat, 1e-6);
});

// ---------------------------------------------------------------- site frames

const CAPE = { lat: 28.5 * DEG, lon: -80.6 * DEG, alt: 3 };

test('createSiteFrame validates input and wraps longitude', () => {
  const s = F.createSiteFrame(CAPE);
  assert.ok(Object.isFrozen(s));
  assert.equal(s.ecef.length, 3);
  assert.equal(s.enuFromEcef.length, 9);
  near(F.createSiteFrame({ lat: 0, lon: 3 * Math.PI }).lon, Math.PI, 1e-12);
  assert.equal(F.createSiteFrame({ lat: 0, lon: 0 }).alt, 0);
  for (const bad of [
    { lat: 2, lon: 0 },
    { lat: NaN, lon: 0 },
    { lat: 0, lon: Infinity },
    { lat: 0, lon: 0, alt: NaN },
    { lat: 0, lon: 0, alt: -B },
  ]) {
    assert.throws(() => F.createSiteFrame(bad), RangeError);
  }
  // a pole is a valid site
  const pole = F.createSiteFrame({ lat: Math.PI / 2, lon: 0 });
  vecNear(pole.ecef, V3(0, 0, B), 1e-6);
});

test('site origin is zero in ENU and local offsets map to geodetic altitude', () => {
  const s = F.createSiteFrame(CAPE);
  vecNear(F.ecefToSite(v.create(), s, s.ecef), V3(0, 0, 0), 1e-9);
  const above = F.siteToEcef(v.create(), s, V3(0, 0, 1000));
  const geo = F.ecefToGeodetic(v.create(), above);
  near(geo[2], CAPE.alt + 1000, 1e-3);
  near(geo[0], CAPE.lat, 1e-9);
  near(geo[1], CAPE.lon, 1e-9);
});

test('site <-> ECEF <-> ECI round trips, including velocity', () => {
  const s = F.createSiteFrame(CAPE);
  const rand = lcg(5);
  for (let i = 0; i < 100; i += 1) {
    const enu = V3((rand() - 0.5) * 2e5, (rand() - 0.5) * 2e5, rand() * 1e5);
    const venu = V3((rand() - 0.5) * 3e3, (rand() - 0.5) * 3e3, (rand() - 0.5) * 3e3);
    const th = rand() * REV;
    vecNear(F.ecefToSite(v.create(), s, F.siteToEcef(v.create(), s, enu)), enu, 1e-8);
    vecNear(F.eciToSite(v.create(), s, F.siteToEci(v.create(), s, enu, th), th), enu, 1e-7);
    vecNear(F.ecefToSiteVector(v.create(), s, F.siteToEcefVector(v.create(), s, venu)), venu, 1e-10);
    vecNear(F.eciToSiteVector(v.create(), s, F.siteToEciVector(v.create(), s, venu, th), th), venu, 1e-10);
    const rEci = F.siteToEci(v.create(), s, enu, th);
    const vEci = F.siteToEciVelocity(v.create(), s, venu, enu, th);
    vecNear(F.eciToSiteVelocity(v.create(), s, vEci, rEci, th), venu, 1e-7);
  }
});

test('a pad moves east at omega * p, and is at rest in its own site frame', () => {
  const s = F.createSiteFrame(CAPE);
  const rand = lcg(3);
  for (let i = 0; i < 20; i += 1) {
    const th = rand() * REV;
    const vPad = F.siteEciVelocity(v.create(), s, th);
    const rPad = F.siteEciPosition(v.create(), s, th);
    vecNear(vPad, v.cross(v.create(), F.earthAngularVelocity(v.create()), rPad), 1e-9);
    // no relative motion: pad velocity seen from the pad is zero
    vecNear(F.eciToSiteVelocity(v.create(), s, vPad, rPad, th), V3(0, 0, 0), 1e-9);
    // ...and it is purely east in ENU, of magnitude omega * distance from the axis
    const enuV = F.eciToSiteVector(v.create(), s, vPad, th);
    const p = Math.hypot(s.ecef[0], s.ecef[1]);
    near(enuV[0], W * p, 1e-9);
    near(enuV[1], 0, 1e-9);
    near(enuV[2], 0, 1e-9);
    // the site's own ECI position is the ECEF->ECI rotation of its ECEF position
    vecNear(F.eciToSite(v.create(), s, rPad, th), V3(0, 0, 0), 1e-8);
  }
  // a rocket moving with the ground = at rest relative to the pad even though inertially fast
  assert.ok(W * Math.hypot(...F.createSiteFrame(CAPE).ecef.slice(0, 2)) > 400);
});

test('site transforms tolerate output aliasing', () => {
  const s = F.createSiteFrame(CAPE);
  const enu = V3(100, 200, 300);
  const ref = F.siteToEcef(v.create(), s, enu);
  const x = v.clone(enu);
  F.siteToEcef(x, s, x);
  vecNear(x, ref, 0);
  const y = v.clone(ref);
  F.ecefToSite(y, s, y);
  vecNear(y, enu, 1e-8);
});
