// S06a audit regressions for src/math/geometry.js: exact dome offset, validated mass-property
// algebra, robust inversion. References are independent of the implementation under test.

import { test, assert } from '../harness.mjs';
import {
  cylinder,
  ellipsoidDome,
  ring,
  createBodyOfRevolution,
  combineMassProperties,
  subtractMassProperties,
  assertMassProperties,
  invertMonotone,
} from '../../src/math/geometry.js';

function close(actual, expected, tolerance, label) {
  const scale = Math.max(1, Math.abs(expected));
  assert.ok(Math.abs(actual - expected) <= tolerance * scale, `${label}: expected ${expected}, got ${actual}`);
}

/** Brute-force volume (and centroid moment) of the exact inward normal offset of an aft dome. */
function offsetDome(a, b, inset, from = 0, to = Math.PI / 2, steps = 200000) {
  const point = (theta) => {
    const q = Math.hypot(a * Math.cos(theta), b * Math.sin(theta));
    return [Math.sin(theta) * (a - (inset * b) / q), b * (1 - Math.cos(theta)) + (inset * a * Math.cos(theta)) / q];
  };
  let volume = 0;
  for (let i = 0; i < steps; i += 1) {
    const [r0, h0] = point(from + ((to - from) * i) / steps);
    const [r1, h1] = point(from + ((to - from) * (i + 1)) / steps);
    const rm = (r0 + r1) / 2;
    volume += Math.PI * rm * rm * (h1 - h0);
  }
  return volume;
}

test('ellipsoidDome inset: volume is the exact parallel-curve volume, oblate, prolate and sphere', () => {
  for (const [a, b, t] of [[1.83, 0.61, 0.004], [1, 0.5, 0.01], [1, 1, 0.02], [0.5, 2, 0.01], [1.83, 0.3, 0.02]]) {
    const dome = ellipsoidDome({ radius: a, height: b, direction: 'aft', inset: t });
    close(dome.volume(), offsetDome(a, b, t), 1e-9, `a=${a} b=${b} t=${t}`);
    close(dome.zMin, t, 1e-15, 'aft apex moves in by the inset');
    close(dome.zMax, b, 1e-15, 'equatorial plane is unchanged');
    const forward = ellipsoidDome({ radius: a, height: b, direction: 'forward', z: 3, inset: t });
    close(forward.volume(), dome.volume(), 1e-12, 'forward dome mirrors aft');
    close(forward.zMax, 3 + b - t, 1e-15, 'forward apex moves in');
  }
  close(ellipsoidDome({ radius: 1, height: 1, direction: 'aft', inset: 0.02 }).volume(), (2 / 3) * Math.PI * 0.98 ** 3, 1e-12, 'sphere');
});

test('ellipsoidDome inset: inset 0 is the plain dome and a folding offset is rejected', () => {
  const plain = ellipsoidDome({ radius: 1.2, height: 0.7, direction: 'aft' });
  close(plain.volume(), (2 / 3) * Math.PI * 1.2 * 1.2 * 0.7, 1e-12, 'half ellipsoid');
  assert.throws(() => ellipsoidDome({ radius: 1, height: 0.1, inset: 0.05 }), /radius of curvature/);
  assert.throws(() => ellipsoidDome({ radius: 1, height: 1, inset: -1 }), RangeError);
});

test('ellipsoidDome inset: partial regions and the z <-> t inverse agree with brute force', () => {
  const a = 1.83;
  const b = 0.61;
  const t = 0.01;
  const dome = ellipsoidDome({ radius: a, height: b, direction: 'aft', inset: t });
  const hOf = (theta) => b * (1 - Math.cos(theta)) + (t * a * Math.cos(theta)) / Math.hypot(a * Math.cos(theta), b * Math.sin(theta));
  const theta = 0.9;
  close(dome.volume(t, hOf(theta)), offsetDome(a, b, t, 0, theta), 1e-9, 'cap volume to theta');
  for (const z of [t, 0.05, 0.2, 0.4, b]) close(dome.at(dome.tAtZ(z)).z, z, 1e-12, 'tAtZ inverse');
});

test('body zAtVolume is accurate across the whole range, including near both ends', () => {
  const body = createBodyOfRevolution([
    ellipsoidDome({ radius: 1, height: 0.5, direction: 'aft', inset: 0.01 }),
    cylinder({ radius: 0.99, length: 3, z: 0.5 }),
    ellipsoidDome({ radius: 1, height: 0.5, direction: 'forward', z: 3.5, inset: 0.01 }),
  ]);
  const total = body.volume();
  for (const fraction of [1e-12, 1e-9, 1e-4, 0.05, 0.1, 0.5, 0.77, 0.95, 1 - 1e-9]) {
    const z = body.zAtVolume(fraction * total);
    close(body.volume(body.zMin, z), fraction * total, 1e-13, `residual at ${fraction}`);
  }
  assert.equal(body.zAtVolume(0), body.zMin);
  assert.equal(body.zAtVolume(total * 2), body.zMax);
  let previous = -Infinity;
  for (let i = 1; i < 200; i += 1) {
    const z = body.zAtVolume((i / 200) * total);
    assert.ok(z > previous, 'zAtVolume is strictly increasing');
    previous = z;
  }
});

test('body queries reject non-finite bounds instead of returning a silent zero', () => {
  const body = createBodyOfRevolution([cylinder({ radius: 1, length: 2 })]);
  assert.throws(() => body.volume(Number.NaN, 1), RangeError);
  assert.throws(() => body.surfaceArea(0, Number.POSITIVE_INFINITY), RangeError);
  assert.throws(() => body.solidProperties(1000, 'a', 1), RangeError);
  close(body.volume(), 2 * Math.PI, 1e-12, 'omitted bounds still mean the full body');
});

test('body minRadiusBetween sees a radial step from both sides; crossSectionAt is pi r^2', () => {
  const body = createBodyOfRevolution([
    ellipsoidDome({ radius: 1, height: 1, direction: 'aft', inset: 0.1 }), // equator radius 0.9 at z = 1
    cylinder({ radius: 0.95, length: 2, z: 1 }),
  ]);
  close(body.minRadiusBetween(1, 1), 0.9, 1e-12, 'at the joint the smaller radius wins');
  close(body.minRadiusBetween(1.5, 2), 0.95, 1e-12, 'inside the barrel');
  close(body.crossSectionAt(2), Math.PI * 0.95 ** 2, 1e-12, 'cross-section');
  assert.throws(() => body.minRadiusBetween(2, 1), RangeError);
});

test('subtractMassProperties rejects parts that are not physically contained or are malformed', () => {
  const total = { mass: 100, centroidZ: 0, inertia: { Ixx: 10, Iyy: 10, Izz: 20 } };
  assert.throws(
    () => subtractMassProperties(total, { mass: 50, centroidZ: 5, inertia: { Ixx: 1, Iyy: 1, Izz: 100 } }),
    /negative inertia|not a physical|inertia/,
  );
  assert.throws(() => subtractMassProperties({ ...total, inertia: { Ixx: Number.NaN, Iyy: 1, Izz: 2 } }, { mass: 1, centroidZ: 0, inertia: { Ixx: 0, Iyy: 0, Izz: 0 } }), RangeError);
  assert.throws(() => subtractMassProperties(total, { mass: -5, centroidZ: 0, inertia: { Ixx: 0, Iyy: 0, Izz: 0 } }), RangeError);
  assert.throws(() => subtractMassProperties(total, { mass: 100, centroidZ: 0, inertia: total.inertia }), /leaves no mass/);
  assert.throws(
    () => subtractMassProperties(
      { mass: 10, volume: 1, centroidZ: 0, inertia: { Ixx: 5, Iyy: 5, Izz: 5 } },
      { mass: 1, volume: 2, centroidZ: 0, inertia: { Ixx: 0, Iyy: 0, Izz: 0 } },
    ),
    /volume/,
  );
});

test('subtractMassProperties stays exact when almost everything is removed (cancellation)', () => {
  const density = 1141;
  const slab = cylinder({ radius: 1, length: 0.004, z: 2 }).solidProperties(density);
  const holes = ring({ outerRadius: 1, innerRadius: 0.999, length: 0.004, z: 2 }).solidProperties(density);
  const rest = subtractMassProperties(slab, holes);
  const expected = cylinder({ radius: 0.999, length: 0.004, z: 2 }).solidProperties(density);
  close(rest.mass, expected.mass, 1e-9, 'mass');
  close(rest.inertia.Izz, expected.inertia.Izz, 1e-6, 'Izz');
  close(rest.inertia.Ixx, expected.inertia.Ixx, 1e-6, 'Ixx');
});

test('combine/assertMassProperties enforce the rigid-body inertia constraints', () => {
  assert.throws(() => assertMassProperties({ mass: 1, centroidZ: 0, inertia: { Ixx: 1, Iyy: 1, Izz: 5 } }), /no rigid body/);
  assert.throws(() => assertMassProperties({ mass: 1, centroidZ: 0, inertia: { Ixx: -1, Iyy: -1, Izz: 0 } }), /moments/);
  assert.throws(() => assertMassProperties({ mass: 1, centroidZ: 0, inertia: { Ixx: 1, Iyy: 2, Izz: 1 } }), /Iyy/);
  assert.throws(() => combineMassProperties([{ mass: 1, centroidZ: 0, inertia: { Ixx: 1, Izz: 5 } }]), RangeError);
  const ok = combineMassProperties([cylinder({ radius: 1, length: 2 }).solidProperties(10), cylinder({ radius: 0.5, length: 1, z: 2 }).solidProperties(10)]);
  assert.ok(ok.inertia.Izz <= 2 * ok.inertia.Ixx);
});

test('invertMonotone converges on kinks, flats and out-of-range targets', () => {
  const kinked = (x) => (x < 1 ? x : 1 + 5 * (x - 1));
  close(invertMonotone(kinked, 3, 0, 2, { derivative: () => 1, tolerance: 1e-14 }), 1.4, 1e-12, 'misleading derivative is safeguarded');
  const flat = (x) => Math.max(0, x - 1) + Math.max(0, x - 2);
  const x = invertMonotone(flat, 0.5, 0, 3, { tolerance: 1e-14 });
  close(flat(x), 0.5, 1e-12, 'flat region');
  assert.equal(invertMonotone((v) => v, -1, 0, 1), 0);
  assert.equal(invertMonotone((v) => v, 9, 0, 1), 1);
  assert.throws(() => invertMonotone((v) => v, 0.5, 1, 1), RangeError);
});

test('shellProperties is a thin-wall shortcut: it overstates the exact wall by ~ t / (2R)', () => {
  const radius = 1.83;
  const t = 0.004;
  const shell = cylinder({ radius, length: 10 }).shellProperties({ thickness: t, density: 1 });
  const exact = ring({ outerRadius: radius, innerRadius: radius - t, length: 10 }).solidProperties(1);
  close(shell.mass / exact.mass - 1, t / (2 * radius - t), 1e-9, 'documented overestimate');
});
