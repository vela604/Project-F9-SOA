import { test, assert } from '../harness.mjs';
import { EARTH } from '../../src/config/constants.js';
import { near, vecNear } from '../math/approx.mjs';
import {
  orbitElements,
  orbitPointAtTrueAnomaly,
  radiusAtTrueAnomaly,
  sampleOrbitPath,
  sphereIntersections,
  trueAnomalyAtRadius,
} from '../../src/render/orbit.js';

const MU = EARTH.GM;
const R = EARTH.meanRadius;
const TAU = Math.PI * 2;

test('orbit: a circular equatorial orbit has analytic radius, period and zero eccentricity', () => {
  const radius = R + 400e3;
  const speed = Math.sqrt(MU / radius);
  const elements = orbitElements([radius, 0, 0], [0, speed, 0]);
  assert.equal(elements.type, 'circular');
  assert.equal(elements.closed, true);
  assert.ok(elements.eccentricity < 1e-9, `e = ${elements.eccentricity}`);
  near(elements.semiMajorAxisM, radius, 1e-6, 'a');
  near(elements.periapsisRadiusM, radius, 1e-6, 'periapsis');
  near(elements.apoapsisRadiusM, radius, 1e-6, 'apoapsis');
  near(elements.periodS, TAU * Math.sqrt((radius * radius * radius) / MU), 1e-9, 'period');
  near(elements.inclinationRad, 0, 1e-12, 'inclination');
  near(elements.speedMps, speed, 1e-12, 'speed');

  const point = orbitPointAtTrueAnomaly(new Float64Array(3), elements, Math.PI);
  vecNear(Array.from(point), [-radius, 0, 0], 1e-6, 'point at pi');

  const path = sampleOrbitPath(elements, { samples: 64 });
  assert.equal(path.count, 65);
  assert.equal(path.closed, true);
  vecNear(Array.from(path.points.subarray(0, 3)), Array.from(path.points.subarray(64 * 3, 65 * 3)), 1e-6, 'closed path');
});

test('orbit: an ellipse recovers its semi-major axis, periapsis, apoapsis and period', () => {
  const a = 1e7;
  const e = 0.3;
  const rp = a * (1 - e);
  const vp = Math.sqrt(MU * (2 / rp - 1 / a));
  const elements = orbitElements([rp, 0, 0], [0, vp, 0]);
  assert.equal(elements.type, 'ellipse');
  near(elements.eccentricity, e, 1e-12, 'e');
  near(elements.semiMajorAxisM, a, 1e-6, 'a');
  near(elements.periapsisRadiusM, rp, 1e-6, 'periapsis');
  near(elements.apoapsisRadiusM, a * (1 + e), 1e-6, 'apoapsis');
  near(elements.periodS, TAU * Math.sqrt((a * a * a) / MU), 1e-9, 'period');
  near(elements.trueAnomalyRad, 0, 1e-9, 'true anomaly at periapsis');
  near(radiusAtTrueAnomaly(elements, Math.PI), a * (1 + e), 1e-6, 'apoapsis radius');

  // Rotating the state vector out of the equatorial plane only changes the orientation.
  const inc = Math.PI / 6;
  const inclined = orbitElements([rp, 0, 0], [0, vp * Math.cos(inc), vp * Math.sin(inc)]);
  near(inclined.inclinationRad, inc, 1e-9, 'inclination');
  near(inclined.eccentricity, e, 1e-12, 'e after rotation');
  near(inclined.semiMajorAxisM, a, 1e-6, 'a after rotation');
  assert.ok(Math.abs(inclined.raanRad) < 1e-9, 'rotation about x keeps the node at x');
});

test('orbit: a hyperbolic state is open and the sampler stops at maxRadius', () => {
  const r0 = 7000e3;
  const escape = Math.sqrt((2 * MU) / r0);
  const elements = orbitElements([r0, 0, 0], [0, 1.4 * escape, 0]);
  assert.equal(elements.type, 'hyperbola');
  assert.equal(elements.closed, false);
  assert.ok(elements.eccentricity > 1, `e = ${elements.eccentricity}`);
  assert.equal(elements.periodS, null);
  assert.equal(elements.apoapsisRadiusM, Infinity);

  const maxRadius = 1e8;
  const path = sampleOrbitPath(elements, { samples: 64, maxRadius });
  assert.equal(path.closed, false);
  assert.equal(path.count, 65);
  let maxSeen = 0;
  for (let i = 0; i < path.count; i += 1) {
    maxSeen = Math.max(maxSeen, Math.hypot(path.points[i * 3], path.points[i * 3 + 1], path.points[i * 3 + 2]));
  }
  assert.ok(maxSeen <= maxRadius * (1 + 1e-9), `max sampled radius ${maxSeen} > ${maxRadius}`);
  assert.throws(
    () => orbitPointAtTrueAnomaly(new Float64Array(3), elements, Math.PI * 0.99),
    /outside the orbit branch/,
  );
});

test('orbit: a suborbital ellipse intersects the ground and atmosphere twice', () => {
  const r0 = R + 200e3;
  const vCirc = Math.sqrt(MU / r0);
  const elements = orbitElements([r0, 0, 0], [0, 0.55 * vCirc, 0]);
  assert.equal(elements.type, 'ellipse');
  assert.ok(elements.periapsisRadiusM < R, 'periapsis is below the ground');

  const ground = sphereIntersections(elements, R);
  assert.equal(ground.length, 2);
  for (const hit of ground) near(Math.hypot(...hit.position), R, 1e-3, 'ground crossing radius');
  assert.ok(ground.some((hit) => hit.outbound), 'one outbound crossing');
  assert.ok(ground.some((hit) => !hit.outbound), 'one inbound crossing');

  const atmosphere = sphereIntersections(elements, R + 86e3);
  assert.equal(atmosphere.length, 2);
  for (const hit of atmosphere) near(Math.hypot(...hit.position), R + 86e3, 1e-3, 'atmosphere crossing radius');

  const high = orbitElements([R + 400e3, 0, 0], [0, Math.sqrt(MU / (R + 400e3)), 0]);
  assert.equal(sphereIntersections(high, R).length, 0, 'a circular orbit above the ground does not cross it');
  assert.deepEqual(trueAnomalyAtRadius(high, R + 400e3), [], 'a circular orbit at the same radius has no crossing');
});

test('orbit: invalid states and arguments fail with orbit errors', () => {
  assert.throws(() => orbitElements([0, 0, 0], [0, 1, 0]), /zero radius/);
  assert.throws(() => orbitElements([R, 0, 0], [1e3, 0, 0]), /no orbital plane/);
  assert.throws(() => orbitElements([R, 0, 0], [0, 1, 0], { mu: -1 }), /mu/);
  assert.throws(() => orbitElements([R, 0, 0], [0, Number.NaN, 0]), /finite/);
  const elements = orbitElements([R + 400e3, 0, 0], [0, Math.sqrt(MU / (R + 400e3)), 0]);
  assert.throws(() => sampleOrbitPath(elements, { samples: 4 }), /samples/);
  assert.throws(() => sampleOrbitPath(elements, { maxRadius: 0 }), /maxRadius/);
  assert.throws(() => trueAnomalyAtRadius(elements, 0), /radius/);
});
