import { test, assert } from '../harness.mjs';
import {
  gaussLegendre,
  cylinder,
  frustum,
  ellipsoidDome,
  ogive,
  ring,
  combineMassProperties,
  subtractMassProperties,
  createBodyOfRevolution,
} from '../../src/math/geometry.js';

/** Relative comparison with an absolute floor, so zero-valued results still compare. */
function close(actual, expected, tolerance = 1e-10, label = '') {
  const scale = Math.max(1, Math.abs(expected));
  assert.ok(
    Math.abs(actual - expected) <= tolerance * scale,
    `${label || 'value'}: expected ${expected}, got ${actual} (tolerance ${tolerance})`,
  );
}

const RHO = 2713;

test('gaussLegendre: weights sum to 2, nodes are symmetric and inside (-1, 1)', () => {
  for (const order of [1, 2, 3, 5, 8, 12]) {
    const { points, weights } = gaussLegendre(order);
    assert.equal(points.length, order);
    close(weights.reduce((sum, w) => sum + w, 0), 2, 1e-12, `order ${order} weight sum`);
    for (let i = 0; i < order; i += 1) {
      assert.ok(Math.abs(points[i]) < 1, `order ${order} node inside (-1, 1)`);
      close(points[i], -points[order - 1 - i], 1e-12, `order ${order} symmetry`);
      close(weights[i], weights[order - 1 - i], 1e-12, `order ${order} weight symmetry`);
    }
  }
  assert.throws(() => gaussLegendre(0), RangeError);
});

test('every shape reports meridian derivatives consistent with its own geometry', () => {
  // Regression guard: a shape whose dz/dr are per-angle rather than per-parameter silently
  // scales volume and area by a constant factor.
  const shapes = [
    cylinder({ radius: 1.5, length: 4, z: 0.3 }),
    frustum({ aftRadius: 1.2, forwardRadius: 0.4, length: 3 }),
    ellipsoidDome({ radius: 1, height: 0.6, direction: 'aft' }),
    ellipsoidDome({ radius: 1, height: 1.4, direction: 'forward' }),
    ogive({ radius: 0.9, length: 2.7 }),
    ring({ outerRadius: 1, innerRadius: 0.3, length: 0.05 }),
  ];
  const h = 1e-6;
  for (const shape of shapes) {
    for (const t of [0.05, 0.3, 0.5, 0.72, 0.95]) {
      const t0 = Math.max(0, t - h);
      const t1 = Math.min(1, t + h);
      const a = shape.at(t0);
      const b = shape.at(t1);
      const s = shape.at(t);
      close(s.dz, (b.z - a.z) / (t1 - t0), 1e-6, `${shape.kind} dz at t=${t}`);
      close(s.dr, (b.r - a.r) / (t1 - t0), 1e-6, `${shape.kind} dr at t=${t}`);
    }
  }
});

test('cylinder: volume, lateral area, centroid and solid inertia match the closed forms', () => {
  const radius = 1.5;
  const length = 10;
  const z = 2;
  const shape = cylinder({ radius, length, z });
  const volume = Math.PI * radius * radius * length;
  const mass = RHO * volume;
  close(shape.volume(), volume, 1e-12, 'volume');
  close(shape.surfaceArea(), 2 * Math.PI * radius * length, 1e-12, 'area');
  close(shape.radiusAt(4), radius, 1e-12, 'radius');

  const solid = shape.solidProperties(RHO);
  close(solid.mass, mass, 1e-12, 'mass');
  close(solid.centroidZ, z + length / 2, 1e-12, 'centroid');
  close(solid.inertia.Izz, 0.5 * mass * radius * radius, 1e-12, 'Izz');
  close(solid.inertia.Ixx, (mass * (3 * radius * radius + length * length)) / 12, 1e-12, 'Ixx');
  assert.equal(solid.inertia.Ixx, solid.inertia.Iyy);
});

test('cylinder: thin shell mass and inertia match the hoop and beam formulas', () => {
  const radius = 1;
  const length = 2;
  const thickness = 0.01;
  const shape = cylinder({ radius, length });
  const shell = shape.shellProperties({ thickness, density: 7900 });
  const mass = 2 * Math.PI * radius * length * thickness * 7900;
  close(shell.mass, mass, 1e-12, 'mass');
  close(shell.centroidZ, 1, 1e-12, 'centroid');
  close(shell.inertia.Izz, mass * radius * radius, 1e-12, 'Izz = m r^2');
  close(shell.inertia.Ixx, 0.5 * mass * radius * radius + (mass * length * length) / 12, 1e-12, 'Ixx');
});

test('frustum: volume, centroid and inertia match the closed forms, cone included', () => {
  const aft = 1.2;
  const forward = 0.4;
  const length = 3;
  const shape = frustum({ aftRadius: aft, forwardRadius: forward, length });
  const volume = (Math.PI * length * (aft * aft + aft * forward + forward * forward)) / 3;
  close(shape.volume(), volume, 1e-11, 'volume');
  const material = shape.solidProperties(RHO);
  close(material.mass, RHO * volume, 1e-11, 'mass');
  const centroidFromAft = (length * (aft * aft + 2 * aft * forward + 3 * forward * forward))
    / (4 * (aft * aft + aft * forward + forward * forward));
  close(material.centroidZ, centroidFromAft, 1e-10, 'centroid');

  const cone = frustum({ aftRadius: 2, forwardRadius: 0, length: 5 });
  const coneVolume = (Math.PI * 2 * 2 * 5) / 3;
  const coneMaterial = cone.solidProperties(RHO);
  close(coneVolume, cone.volume(), 1e-11, 'cone volume');
  close(coneMaterial.inertia.Izz, (3 / 10) * coneMaterial.mass * 4, 1e-10, 'solid cone Izz');
  close(coneMaterial.centroidZ, 5 / 4, 1e-10, 'solid cone centroid');
});

test('ellipsoidDome: hemisphere volume, area, centroid and inertia match closed forms', () => {
  const radius = 2;
  const aft = ellipsoidDome({ radius, height: radius, direction: 'aft' });
  const volume = (2 / 3) * Math.PI * radius ** 3;
  const mass = RHO * volume;
  close(aft.volume(), volume, 1e-12, 'volume');
  close(aft.surfaceArea(), 2 * Math.PI * radius * radius, 1e-12, 'area');
  const properties = aft.solidProperties(RHO);
  close(properties.centroidZ, radius - (3 * radius) / 8, 1e-12, 'centroid below the base');
  close(properties.inertia.Izz, (2 / 5) * mass * radius * radius, 1e-12, 'Izz');
  close(properties.inertia.Ixx, (83 / 320) * mass * radius * radius, 1e-12, 'Ixx about the centroid');
});

test('ellipsoidDome: forward and aft domes mirror each other about their base plane', () => {
  const height = 1.4;
  const aft = ellipsoidDome({ radius: 1, height, direction: 'aft', z: 0 });
  const forward = ellipsoidDome({ radius: 1, height, direction: 'forward', z: 0 });
  close(aft.volume(), (2 / 3) * Math.PI * 1 * 1 * height, 1e-12, 'volume');
  close(aft.volume(), forward.volume(), 1e-12, 'equal volumes');
  close(aft.surfaceArea(), forward.surfaceArea(), 1e-12, 'equal areas');
  const a = aft.solidProperties(RHO);
  const b = forward.solidProperties(RHO);
  close(a.centroidZ + b.centroidZ, height, 1e-12, 'mirrored centroids');
  close(a.inertia.Ixx, b.inertia.Ixx, 1e-12, 'mirrored transverse inertia');
  close(a.inertia.Izz, b.inertia.Izz, 1e-12, 'equal polar inertia');
  assert.throws(() => ellipsoidDome({ radius: 1, height: 1, direction: 'sideways' }), RangeError);
});

test('ogive: endpoints, monotone radius and volume against an independent integral', () => {
  const radius = 1;
  const length = 4;
  const shape = ogive({ radius, length });
  close(shape.radiusAt(0), radius, 1e-12, 'base radius');
  close(shape.radiusAt(length), 0, 1e-9, 'tip radius');
  let previous = Infinity;
  for (let i = 0; i <= 20; i += 1) {
    const r = shape.radiusAt((i / 20) * length);
    assert.ok(r <= previous + 1e-12, 'radius decreases toward the tip');
    previous = r;
  }
  // Independent closed form: r(z) = (R - rho) + sqrt(rho^2 - z^2).
  const rho = (radius * radius + length * length) / (2 * radius);
  const a = radius - rho;
  const i1 = (length * Math.sqrt(rho * rho - length * length) + rho * rho * Math.asin(length / rho)) / 2;
  const i2 = rho * rho * length - (length ** 3) / 3;
  const expected = Math.PI * (a * a * length + 2 * a * i1 + i2);
  close(shape.volume(), expected, 1e-11, 'ogive volume');
  const material = shape.solidProperties(RHO);
  assert.ok(material.mass > 0 && Number.isFinite(material.inertia.Izz));
  assert.throws(() => ogive({ radius: 2, length: 1 }), RangeError);
});

test('ring: annulus volume, polar and transverse inertia match the closed forms', () => {
  const outer = 1;
  const inner = 0.5;
  const length = 0.1;
  const shape = ring({ outerRadius: outer, innerRadius: inner, length });
  const volume = Math.PI * (outer * outer - inner * inner) * length;
  const material = shape.solidProperties(RHO);
  const mass = RHO * volume;
  close(material.volume, volume, 1e-12, 'volume');
  close(material.mass, mass, 1e-12, 'mass');
  close(material.inertia.Izz, 0.5 * mass * (outer * outer + inner * inner), 1e-12, 'Izz');
  close(material.inertia.Ixx, 0.25 * mass * (outer * outer + inner * inner) + (mass * length * length) / 12, 1e-12, 'Ixx');
  close(shape.volume(), volume, 1e-12, 'shape volume');
  assert.throws(() => ring({ outerRadius: 1, innerRadius: 1, length: 0.1 }), RangeError);
});

test('combineMassProperties: parallel axis, additivity and empty input', () => {
  const first = cylinder({ radius: 1, length: 2, z: 0 }).solidProperties(RHO);
  const second = cylinder({ radius: 1, length: 2, z: 5 }).solidProperties(RHO);
  const combined = combineMassProperties([first, second]);
  const mass = first.mass + second.mass;
  close(combined.mass, mass, 1e-12, 'mass');
  close(combined.centroidZ, 3.5, 1e-12, 'centroid');
  close(combined.inertia.Izz, first.inertia.Izz + second.inertia.Izz, 1e-12, 'polar adds');
  const transverse = first.inertia.Ixx + second.inertia.Ixx + first.mass * (1 - 3.5) ** 2 + second.mass * (6 - 3.5) ** 2;
  close(combined.inertia.Ixx, transverse, 1e-12, 'transverse with parallel axis');

  const empty = combineMassProperties([]);
  assert.equal(empty.mass, 0);
  assert.equal(empty.centroidZ, 0);
  assert.equal(empty.inertia.Izz, 0);
  assert.throws(() => combineMassProperties([{ mass: 1, centroidZ: 0 }]), RangeError);
});

test('createBodyOfRevolution: volume, cumulative volume, inversion and region additivity', () => {
  const body = createBodyOfRevolution([
    ellipsoidDome({ radius: 1, height: 1, direction: 'aft' }),
    cylinder({ radius: 1, length: 4, z: 1 }),
    ellipsoidDome({ radius: 1, height: 1, direction: 'forward', z: 5 }),
  ]);
  const domeVolume = (2 / 3) * Math.PI;
  close(body.volume(), 2 * domeVolume + 4 * Math.PI, 1e-11, 'total volume');
  close(body.volumeUpTo(body.zMax), body.volume(), 1e-12, 'volumeUpTo the far end');
  close(body.volumeUpTo(body.zMin), 0, 1e-12, 'volumeUpTo the near end');

  let previous = -1;
  for (let i = 0; i <= 40; i += 1) {
    const z = body.zMin + ((body.zMax - body.zMin) * i) / 40;
    const cumulative = body.volumeUpTo(z);
    assert.ok(cumulative >= previous - 1e-12, 'cumulative volume is monotone');
    previous = cumulative;
  }

  const half = body.volume() / 2;
  close(body.volumeUpTo(body.zAtVolume(half)), half, 1e-10, 'volume inversion');
  assert.equal(body.zAtVolume(-1), body.zMin);
  assert.equal(body.zAtVolume(body.volume() * 2), body.zMax);

  const whole = body.solidProperties(RHO);
  const pieces = combineMassProperties(body.shapes.map((shape) => shape.solidProperties(RHO)));
  close(whole.mass, pieces.mass, 1e-11, 'mass is additive');
  close(whole.centroidZ, pieces.centroidZ, 1e-11, 'centroid is additive');

  const split = 2;
  const lower = body.solidProperties(RHO, body.zMin, split);
  const upper = body.solidProperties(RHO, split, body.zMax);
  close(lower.mass + upper.mass, whole.mass, 1e-11, 'split masses add up');
  close((lower.mass * lower.centroidZ + upper.mass * upper.centroidZ) / (lower.mass + upper.mass), whole.centroidZ, 1e-11, 'split moment');
});

test('shapes and bodies reject invalid geometry with readable errors', () => {
  assert.throws(() => cylinder({ radius: 0, length: 1 }), /radius/);
  assert.throws(() => cylinder({ radius: 1, length: -1 }), RangeError);
  assert.throws(() => frustum({ aftRadius: 0, forwardRadius: 0, length: 1 }), RangeError);
  assert.throws(() => createBodyOfRevolution([]), TypeError);
  assert.throws(
    () => createBodyOfRevolution([cylinder({ radius: 1, length: 1 }), cylinder({ radius: 1, length: 1, z: 2 })]),
    /contiguous/,
  );
  const shape = cylinder({ radius: 1, length: 1 });
  assert.throws(() => shape.volume(0.5, 0.5), /empty axial region/);
});

test('gaussLegendre hands out a defensive copy, so callers cannot corrupt the cache', () => {
  const first = gaussLegendre(12);
  const node = first.points[0];
  const weight = first.weights[0];
  first.points[0] = 42;
  first.weights[0] = 42;
  const second = gaussLegendre(12);
  close(second.points[0], node, 0, 'node unchanged after caller mutation');
  close(second.weights[0], weight, 0, 'weight unchanged after caller mutation');
  assert.notEqual(second.points, first.points, 'each call returns fresh arrays');

  // Integrations must keep using the uncorrupted rule.
  close(ring({ outerRadius: 1, innerRadius: 0, length: 1 }).volume(), Math.PI, 1e-12, 'disc volume');
  second.points.fill(0);
  second.weights.fill(0);
  close(cylinder({ radius: 1, length: 2 }).volume(), 2 * Math.PI, 1e-12, 'later integration');
  close(gaussLegendre(12).weights.reduce((sum, w) => sum + w, 0), 2, 1e-12, 'later rule');
});

test('subtractMassProperties removes a part and recombines exactly with the parallel-axis theorem', () => {
  const total = cylinder({ radius: 1, length: 2, z: 0 }).solidProperties(RHO);
  const part = ring({ outerRadius: 1, innerRadius: 0.4, length: 0.1, z: 1.6 }).solidProperties(RHO);
  const remainder = subtractMassProperties(total, part);
  close(remainder.mass, total.mass - part.mass, 1e-12, 'remaining mass');
  close(remainder.volume, total.volume - part.volume, 1e-12, 'remaining volume');
  assert.ok(remainder.centroidZ < total.centroidZ, 'removing forward mass lowers the centroid');
  const recombined = combineMassProperties([remainder, part]);
  close(recombined.mass, total.mass, 1e-12, 'mass recombines');
  close(recombined.centroidZ, total.centroidZ, 1e-12, 'centroid recombines');
  close(recombined.inertia.Ixx, total.inertia.Ixx, 1e-12, 'transverse inertia recombines');
  close(recombined.inertia.Izz, total.inertia.Izz, 1e-12, 'polar inertia recombines');
  assert.throws(
    () => subtractMassProperties(part, total),
    /leaves no mass/,
  );
});
