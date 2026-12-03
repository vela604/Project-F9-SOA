import { test, assert } from '../harness.mjs';
import { createAssembly } from '../../src/vehicle/assembly.js';
import {
  MassPropertiesError, checkInertia, principalMoments, normalizeLocalProperties, structureMassProperties,
} from '../../src/vehicle/massprops.js';
import {
  randomCloud, cloudProps, moveCloud, axisQuat, closeTo, closeArr,
} from './helpers.mjs';

const HALF_PI = Math.PI / 2;
const point = (id, kind, extra = {}) => ({ id, kind, ...extra });
const massErr = (fn, code) => assert.throws(fn, (e) => e instanceof MassPropertiesError && e.code === code, `expected ${code}`);

/** Ground truth: every cloud moved into the assembly frame with the assembly's own placements. */
function truth(asm, clouds) {
  let all = [];
  for (const id of asm.nodes.keys()) {
    const pose = asm.transformOf(id);
    all = all.concat(moveCloud(clouds[id], pose.orientation, pose.position));
  }
  return cloudProps(all);
}

function expectMatches(asm, clouds, label) {
  const got = asm.massProperties();
  const want = truth(asm, clouds);
  assert.equal(got.status, 'ok', label);
  closeTo(got.mass, want.mass, 1e-12, `${label} mass`);
  closeArr(got.centerOfMass, want.centroid, 1e-11, `${label} COM`);
  closeArr(got.inertia, want.inertiaMatrix, 1e-10, `${label} inertia`);
  return got;
}

/** Four asymmetric parts on rotated, offset attach points (grandchild included). */
function build() {
  const clouds = { a: randomCloud(30, 1), b: randomCloud(25, 2), c: randomCloud(20, 3), d: randomCloud(15, 4) };
  const spec = (id, kind, attach) => point(id, kind, { massProperties: cloudProps(clouds[id]), attach: { free: { position: [0.2, 0.1, 0.5] }, ...attach } });
  const asm = createAssembly({
    root: spec('a', 'stage', {
      p1: { position: [1.5, -0.5, 2], orientation: [...axisQuat([1, 2, 3], 0.9)] },
      p2: { position: [-1, 2, 4], orientation: [...axisQuat([0, 1, 0], -0.4)] },
    }),
  });
  asm.attach('a', 'p1', spec('b', 'booster', { m: { position: [0.3, 0.2, -0.1], orientation: [...axisQuat([1, 0, 1], 0.5)] }, q: { position: [0, 1, 3] } }), { childPoint: 'm', rotation: [...axisQuat([0, 0, 1], 1.1)], offset: [0.1, 0.2, 0.3] });
  asm.attach('a', 'p2', spec('c', 'booster'), { rotation: [...axisQuat([3, -1, 2], 2.2)] });
  asm.attach('b', 'q', spec('d', 'payload'), { rotation: [...axisQuat([1, 1, 0], -0.7)], offset: [0.5, 0, 0] });
  return { asm, clouds };
}

test('massprops: rotated parts + full 3D parallel axis match the point-mass ground truth (off-diagonals kept)', () => {
  const { asm, clouds } = build();
  const got = expectMatches(asm, clouds, 'tree');
  const I = got.inertia;
  const off = Math.max(Math.abs(I[1]), Math.abs(I[2]), Math.abs(I[5]));
  const diag = Math.max(I[0], I[4], I[8]);
  assert.ok(off > 0.05 * diag, `test is non-trivial: products of inertia ${off} vs ${diag}`);
  // about the assembly origin too
  const about = got.inertiaAboutOrigin;
  const d = got.centerOfMass;
  const dd = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
  closeTo(about[0], I[0] + got.mass * (dd - d[0] * d[0]), 1e-12);
  closeTo(about[5], I[5] - got.mass * d[1] * d[2], 1e-12);
});

test('massprops: analytic rotation R I R^T of an axisymmetric part (90 and 45 degrees)', () => {
  const a = 3;
  const b = 1;
  const build2 = (angle) => {
    const asm = createAssembly({ root: point('r', 'stage', { massProperties: { mass: 1, centroidZ: 0, inertia: { Ixx: 1, Izz: 1 } }, attach: { s: { position: [0, 0, 0] } } }) });
    asm.attach('r', 's', point('c', 'x', { massProperties: { mass: 100, centroidZ: 0, inertia: { Ixx: a, Izz: b } } }), { rotation: [...axisQuat([1, 0, 0], angle)] });
    return asm;
  };
  // single heavy part dominates: subtract the 1 kg root by computing with a massless root instead
  const asm = createAssembly({ root: point('r', 'stage', { massProperties: { mass: 0, centroidZ: 0, inertia: { Ixx: 0, Izz: 0 } }, attach: { s: { position: [0, 0, 0] } } }) });
  asm.attach('r', 's', point('c', 'x', { massProperties: { mass: 100, centroidZ: 0, inertia: { Ixx: a, Izz: b } } }), { rotation: [...axisQuat([1, 0, 0], HALF_PI)] });
  closeArr(asm.massProperties().inertia, [a, 0, 0, 0, b, 0, 0, 0, a], 1e-12, '90 deg about X swaps Iyy and Izz');
  const asm45 = createAssembly({ root: point('r', 'stage', { massProperties: { mass: 0, centroidZ: 0, inertia: { Ixx: 0, Izz: 0 } }, attach: { s: { position: [0, 0, 0] } } }) });
  asm45.attach('r', 's', point('c', 'x', { massProperties: { mass: 100, centroidZ: 0, inertia: { Ixx: a, Izz: b } } }), { rotation: [...axisQuat([1, 0, 0], Math.PI / 4)] });
  const I = asm45.massProperties().inertia;
  closeArr([I[0], I[4], I[8], I[5]], [a, (a + b) / 2, (a + b) / 2, (a - b) / 2], 1e-12, '45 deg: Iyz = (a-b)/2');
  assert.ok(build2(0).massProperties().status === 'ok');
});

test('massprops: point masses give the exact 3D parallel-axis tensor m(|d|^2 E - d d^T)', () => {
  const asm = createAssembly({ root: point('r', 'stage', { massProperties: { mass: 0, centroidZ: 0, inertia: { Ixx: 0, Izz: 0 } }, attach: { s: { position: [1, 2, 3] } } }) });
  asm.attach('r', 's', point('c', 'x', { massProperties: { mass: 5, centroidZ: 0, inertia: { Ixx: 0, Izz: 0 } } }));
  const got = asm.massProperties();
  closeArr(got.centerOfMass, [1, 2, 3], 1e-14);
  closeArr(got.inertia, new Float64Array(9), 1e-14, 'about its own COM a point has no inertia');
  closeArr(got.inertiaAboutOrigin, [5 * 13, -5 * 2, -5 * 3, -5 * 2, 5 * 10, -5 * 6, -5 * 3, -5 * 6, 5 * 5], 1e-14, 'about the origin');
});

test('massprops: attachment adds mass; detached subtree leaves mass, COM and inertia of the original', () => {
  const { asm, clouds } = build();
  const full = asm.massProperties();
  const { assembly: sub } = asm.detach('b');
  const rest = expectMatches(asm, { a: clouds.a, c: clouds.c }, 'after detach');
  assert.ok(rest.mass < full.mass);
  closeTo(rest.mass, cloudProps(clouds.a).mass + cloudProps(clouds.c).mass, 1e-12);
  assert.ok(!asm.has('d'), 'grandchild left with its parent');
  const part = sub.massProperties();
  closeTo(part.mass, cloudProps(clouds.b).mass + cloudProps(clouds.d).mass, 1e-12, 'detached mass');
  expectMatches(sub, { b: clouds.b, d: clouds.d }, 'detached subtree');
  // re-attach restores the original total
  asm.attachAssembly('a', 'p1', sub, { childPoint: 'm', rotation: [...axisQuat([0, 0, 1], 1.1)], offset: [0.1, 0.2, 0.3] });
  const back = expectMatches(asm, clouds, 'after re-attach');
  closeTo(back.mass, full.mass, 1e-12);
  closeArr(back.inertia, full.inertia, 1e-10);
});

test('massprops: inertia of valid assemblies is positive definite with a valid triangle inequality', () => {
  const { asm } = build();
  const got = asm.massProperties();
  const [l0, l1, l2] = principalMoments(got.inertia);
  assert.ok(l0 > 0, `smallest principal moment ${l0}`);
  assert.ok(l2 <= l0 + l1);
  assert.deepEqual(got.principalMoments.map((x) => x.toFixed(9)), [l0, l1, l2].map((x) => x.toFixed(9)));
  closeArr(principalMoments([2, 0, 0, 0, 5, 0, 0, 0, 3]), [2, 3, 5], 1e-12);
  closeArr(principalMoments([2, 1, 0, 1, 2, 0, 0, 0, 7]), [1, 3, 7], 1e-12);
  for (const part of ['a', 'b', 'c', 'd']) assert.ok(checkInertia(cloudProps(randomCloud(10, part.charCodeAt(0))).inertiaMatrix, 1).ok);
});

test('massprops: invalid mass or inertia is rejected explicitly', () => {
  const mk = (p) => () => createAssembly({ root: point('x', 'k', { massProperties: p }) });
  const ok = { mass: 1, centroidZ: 0, inertia: { Ixx: 1, Izz: 1 } };
  mk(ok)();
  massErr(mk({ ...ok, mass: -1 }), 'invalid_mass');
  massErr(mk({ ...ok, mass: NaN }), 'invalid_mass');
  massErr(mk({ ...ok, centroidZ: Infinity }), 'invalid_centroid');
  massErr(mk({ ...ok, inertia: { Ixx: 1, Izz: 3 } }), 'triangle_violation');
  massErr(mk({ ...ok, inertia: { Ixx: -1, Izz: 1 } }), 'negative_inertia');
  massErr(mk({ ...ok, inertia: { Ixx: 1, Izz: NaN } }), 'non_finite_inertia');
  massErr(mk({ mass: 0, centroidZ: 0, inertia: { Ixx: 1, Izz: 1 } }), 'inertia_without_mass');
  massErr(mk({ mass: 1, centroid: [0, 0, 0], inertiaMatrix: [1, 0.5, 0, 0, 1, 0, 0, 0, 1] }), 'asymmetric_inertia');
  massErr(mk({ mass: 1, centroid: [0, 0, 0], inertiaMatrix: [1, 2, 0, 2, 1, 0, 0, 0, 1] }), 'negative_inertia');
  massErr(mk({ mass: 1, centroid: [0, 0, 0], inertiaMatrix: [1, 0.9, 0, 0.9, 1, 0, 0, 0, 1] }), 'triangle_violation');
  massErr(mk({ mass: 1, centroid: [0, 0], inertia: { Ixx: 1, Iyy: 1, Izz: 1 } }), 'invalid_centroid');
  massErr(mk({ mass: 1 }), 'bad_properties');
  assert.throws(mk(null), (e) => e.code === 'bad_spec');
  // dynamic provider: error appears at evaluation, names the part, and the assembly recovers
  let bad = true;
  const asm = createAssembly({ root: point('d', 'k', { massProperties: () => (bad ? { mass: 1, centroidZ: 0, inertia: { Ixx: 1, Izz: 5 } } : ok) }) });
  assert.throws(() => asm.massProperties(), (e) => e.code === 'triangle_violation' && e.partId === 'd');
  bad = false;
  asm.invalidateMass('d');
  assert.equal(asm.massProperties().status, 'ok');
});

test('massprops: empty and massless assemblies are explicit, never NaN', () => {
  const empty = createAssembly().massProperties();
  assert.equal(empty.status, 'empty');
  assert.equal(empty.mass, 0);
  assert.equal(empty.centerOfMass, null);
  assert.equal(empty.inertia, null);
  const zero = { mass: 0, centroidZ: 0, inertia: { Ixx: 0, Izz: 0 } };
  const asm = createAssembly({ root: point('r', 'k', { massProperties: zero, attach: { s: { position: [0, 0, 1] } } }) });
  assert.equal(asm.massProperties().status, 'massless');
  asm.attach('r', 's', point('c', 'k', { massProperties: { mass: 2, centroidZ: 0, inertia: { Ixx: 1, Izz: 1 } } }));
  assert.equal(asm.massProperties().status, 'ok');
  asm.detach('c');
  assert.equal(asm.massProperties().status, 'massless', 'a detached subtree no longer contributes');
});

test('cache: results are reused when clean and only the affected path is recomputed', () => {
  const { asm, clouds } = build();
  const r0 = asm.massProperties();
  assert.equal(asm.massProperties(), r0, 'clean tree returns the cached result object');
  const counts = () => asm.massCache.aggregations;
  const n0 = counts();
  asm.massProperties();
  assert.equal(counts(), n0, 'no recomputation while clean');
  const untouched = asm.get('c').aggregate;
  assert.ok(untouched, 'sibling subtree is cached');
  // a change deep in the b/d branch must not recompute the c branch
  asm.setMassProperties('d', cloudProps(randomCloud(8, 77)));
  const r1 = asm.massProperties();
  assert.notEqual(r1, r0);
  assert.equal(asm.get('c').aggregate, untouched, 'unrelated subtree cache survives');
  assert.equal(counts() - n0, 3, 'only d, b and the root were re-aggregated');
});

test('cache: refreshed after attach, detach, attachAssembly, updatePlacement, setMassProperties and invalidateMass', () => {
  const { asm, clouds } = build();
  expectMatches(asm, clouds, 'initial');
  const seen = new Set([asm.massProperties()]);
  const step = (label, mutate) => {
    mutate();
    const r = asm.massProperties();
    assert.ok(!seen.has(r), `${label}: result object refreshed`);
    seen.add(r);
    expectMatches(asm, clouds, label);
  };
  step('attach', () => {
    clouds.e = randomCloud(12, 9);
    asm.attach('d', 'free', point('e', 'x', { massProperties: cloudProps(clouds.e) }));
  });
  step('updatePlacement', () => asm.updatePlacement('c', { rotation: [...axisQuat([0, 1, 1], 0.3)], offset: [0.2, 0, 0] }));
  step('setMassProperties', () => {
    clouds.c = randomCloud(18, 31);
    asm.setMassProperties('c', cloudProps(clouds.c));
  });
  let detached;
  step('detach', () => {
    detached = asm.detach('b').assembly;
    delete clouds.b;
    delete clouds.d;
    delete clouds.e;
  });
  assert.equal(detached.size, 3);
  step('attachAssembly', () => {
    asm.attachAssembly('c', 'free', detached, { rotation: [...axisQuat([1, 0, 0], 0.4)] });
    clouds.b = randomCloud(25, 2);
    clouds.d = randomCloud(15, 4);
    clouds.e = randomCloud(12, 9);
  });
});

test('cache: dynamic (function) parts are evaluated lazily and re-evaluated only after invalidateMass', () => {
  let fuel = 100;
  let calls = 0;
  const tank = () => {
    calls += 1;
    // tank-shaped axisymmetric properties: z = 0 at the aft extreme, centroid rises with fill
    return { mass: 20 + fuel, volume: 1, centroidZ: 1 + fuel / 100, inertia: { Ixx: 10 + fuel, Iyy: 10 + fuel, Izz: 4 + fuel / 10 } };
  };
  const asm = createAssembly({ root: point('core', 'stage', { massProperties: { mass: 50, centroidZ: 3, inertia: { Ixx: 80, Izz: 5 } }, attach: { bay: { position: [0, 0, 1] } } }) });
  const t = asm.attach('core', 'bay', point('tank', 'tank', { massProperties: tank }));
  assert.equal(t.dynamic, true);
  assert.equal(calls, 0, 'not evaluated before use');
  const m0 = asm.massProperties();
  assert.equal(calls, 1);
  asm.massProperties();
  assert.equal(calls, 1);
  closeTo(m0.mass, 50 + 120, 1e-14);
  fuel = 40;
  assert.equal(asm.massProperties(), m0, 'state change without invalidation is not seen (documented contract)');
  t.invalidateMass();
  const m1 = asm.massProperties();
  assert.equal(calls, 2);
  closeTo(m1.mass, 50 + 60, 1e-14);
  assert.ok(m1.centerOfMass[2] < m0.centerOfMass[2] || m1.centerOfMass[2] !== m0.centerOfMass[2], 'COM moved with the propellant');
  // matches an assembly of the same two parts built with static properties
  const ref = createAssembly({ root: point('core', 'stage', { massProperties: { mass: 50, centroidZ: 3, inertia: { Ixx: 80, Izz: 5 } }, attach: { bay: { position: [0, 0, 1] } } }) });
  ref.attach('core', 'bay', point('tank', 'tank', { massProperties: tank() }));
  closeArr(m1.inertia, ref.massProperties().inertia, 1e-14);
});

// ---------------------------------------------------------------------------- ring sectors

/** Thin shell of revolution as point masses: radius r(z), mass per ring ~ r, azimuth in [-pi f, pi f]. */
function shellCloud(radiusAt, length, fraction, nz = 300, na = 3000) {
  const cloud = [];
  for (let i = 0; i < nz; i += 1) {
    const z = ((i + 0.5) / nz) * length;
    const r = radiusAt(z);
    for (let k = 0; k < na; k += 1) {
      const th = -Math.PI * fraction + ((k + 0.5) / na) * 2 * Math.PI * fraction;
      cloud.push({ m: (r * 2 * Math.PI * fraction) / na, p: [r * Math.cos(th), r * Math.sin(th), z] });
    }
  }
  return cloud;
}

/** The axisymmetric "full ring x fraction" numbers structures.js reports, plus exact radial moments. */
function reported(fullCloud, fraction) {
  const full = cloudProps(fullCloud);
  const zc = full.centroid[2];
  let rMoment = 0;
  let rzMoment = 0;
  for (const { m, p } of fullCloud) {
    const r = Math.hypot(p[0], p[1]);
    rMoment += m * r;
    rzMoment += m * r * (p[2] - zc);
  }
  const I = full.inertiaMatrix;
  return {
    props: { mass: full.mass * fraction, centroidZ: zc, inertia: { Ixx: I[0] * fraction, Iyy: I[4] * fraction, Izz: I[8] * fraction } },
    meanRadius: rMoment / full.mass,
    radialZMoment: rzMoment / full.mass,
  };
}

test('sector: half cylinder has its COM off the axis at 2R/pi and the exact tensor', () => {
  const R = 2.6;
  const L = 6;
  for (const f of [0.5, 0.3, 0.8]) {
    const want = cloudProps(shellCloud(() => R, L, f));
    const rep = reported(shellCloud(() => R, L, 1, 300, 600), f);
    const got = normalizeLocalProperties({ ...rep.props, sector: { fraction: f } }); // defaults are exact for a cylinder
    closeTo(got.mass, want.mass / want.mass * rep.props.mass, 1e-12);
    closeArr(got.centroid, want.centroid, 2e-6, `centroid f=${f}`);
    closeArr(got.inertia, want.inertiaMatrix, 2e-5, `tensor f=${f}`);
    if (f === 0.5) closeTo(got.centroid[0], (2 * R) / Math.PI, 1e-6, 'half-ring centroid 2R/pi');
  }
  // contrast: reading the same numbers as axisymmetric puts the COM on the axis (the bug being fixed)
  const rep = reported(shellCloud(() => R, L, 1, 300, 600), 0.5);
  assert.equal(normalizeLocalProperties(rep.props).centroid[0], 0);
});

test('sector: exact radial moments reproduce a tapered shell; defaults are a documented approximation', () => {
  const radiusAt = (z) => 2.6 - 1.4 * (z / 6);
  const f = 0.5;
  const want = cloudProps(shellCloud(radiusAt, 6, f));
  const rep = reported(shellCloud(radiusAt, 6, 1, 300, 600), f);
  assert.ok(Math.abs(rep.radialZMoment) > 0.01, 'taper gives a non-zero radial-z moment');
  const exact = normalizeLocalProperties({ ...rep.props, sector: { fraction: f, meanRadius: rep.meanRadius, radialZMoment: rep.radialZMoment } });
  closeArr(exact.centroid, want.centroid, 2e-6, 'centroid');
  closeArr(exact.inertia, want.inertiaMatrix, 2e-5, 'tensor incl. Ixz');
  assert.ok(Math.abs(exact.inertia[2]) > 1e-3 * exact.inertia[0], 'product of inertia Ixz is present');
  const approx = normalizeLocalProperties({ ...rep.props, sector: { fraction: f } });
  assert.ok(Math.abs(approx.centroid[0] - want.centroid[0]) > 1e-4, 'default constant-radius assumption is not exact for a taper');
  assert.ok(Math.abs(approx.centroid[0] - want.centroid[0]) < 0.1 * want.centroid[0], 'but stays within 10 percent');
});

test('sector: fraction 1 reduces to the axisymmetric form; bad sector data is rejected', () => {
  const props = { mass: 10, centroidZ: 2, inertia: { Ixx: 30, Izz: 40 } };
  const a = normalizeLocalProperties(props);
  const b = normalizeLocalProperties({ ...props, sector: { fraction: 1 } });
  assert.deepEqual(Array.from(b.centroid), Array.from(a.centroid));
  assert.deepEqual(Array.from(b.inertia), Array.from(a.inertia));
  massErr(() => normalizeLocalProperties({ ...props, sector: { fraction: 0 } }), 'bad_sector');
  massErr(() => normalizeLocalProperties({ ...props, sector: { fraction: 1.2 } }), 'bad_sector');
  massErr(() => normalizeLocalProperties({ ...props, sector: { fraction: 0.5, meanRadius: 99 } }), 'bad_sector');
  massErr(() => normalizeLocalProperties({ ...props, sector: { fraction: 0.5, radialZMoment: 99 } }), 'bad_sector');
  massErr(() => normalizeLocalProperties({ ...props, inertia: { Ixx: 30, Iyy: 20, Izz: 40 }, sector: { fraction: 0.5 } }), 'bad_sector');
  massErr(() => normalizeLocalProperties({ mass: 1, centroid: [0, 0, 0], inertia: { Ixx: 1, Iyy: 1, Izz: 1 }, sector: { fraction: 0.5 } }), 'bad_sector');
});

test('fairing halves: one half is asymmetric; two opposite halves recover the axisymmetric ring', () => {
  const radiusAt = (z) => 2.6 - 1.4 * (z / 6);
  const rep = reported(shellCloud(radiusAt, 6, 1, 200, 400), 0.5);
  const half = (id, extra) => point(id, 'fairing', { massProperties: { ...rep.props, sector: { fraction: 0.5 } }, ...extra });
  const asm = createAssembly({ root: point('stack', 'stage', {
    massProperties: { mass: 0, centroidZ: 0, inertia: { Ixx: 0, Izz: 0 } },
    attach: { fairA: { position: [0, 0, 0] }, fairB: { position: [0, 0, 0] } },
  }) });
  asm.attach('stack', 'fairA', half('half-a'));
  const one = asm.massProperties();
  assert.ok(one.centerOfMass[0] > 0.5, `one half: COM x = ${one.centerOfMass[0]}`);
  assert.ok(Math.abs(one.centerOfMass[1]) < 1e-12);
  closeTo(one.mass, rep.props.mass, 1e-12);
  // second half rotated 180 degrees about the stack axis through the attach point
  asm.attach('stack', 'fairB', half('half-b'), { rotation: [...axisQuat([0, 0, 1], Math.PI)] });
  const both = asm.massProperties();
  closeTo(both.mass, 2 * rep.props.mass, 1e-12);
  closeArr(both.centerOfMass, [0, 0, rep.props.centroidZ], 1e-12, 'COM back on the axis');
  const { Ixx, Izz } = rep.props.inertia;
  closeArr(both.inertia, [2 * Ixx, 0, 0, 0, 2 * Ixx, 0, 0, 0, 2 * Izz], 1e-12, 'axisymmetric ring tensor, no off-diagonals');
  // jettisoning one half moves the COM off-axis again
  const { assembly: gone } = asm.detach('half-b');
  assert.ok(asm.massProperties().centerOfMass[0] > 0.5);
  assert.ok(gone.massProperties().centerOfMass[0] > 0.5, 'a half has its own off-axis COM in its own frame');
});

test('structureMassProperties adds the sector descriptor from params.ringFraction', () => {
  const properties = { mass: 5, centroidZ: 1, inertia: { Ixx: 3, Iyy: 3, Izz: 4 } };
  assert.equal(structureMassProperties({ properties, params: { ringFraction: 1 } }), properties);
  assert.equal(structureMassProperties({ properties, params: {} }), properties);
  const half = structureMassProperties({ properties, params: { ringFraction: 0.5 } }, { meanRadius: 0.8 });
  assert.deepEqual(half.sector, { fraction: 0.5, meanRadius: 0.8 });
  assert.equal(half.mass, 5);
  assert.throws(() => structureMassProperties({}), TypeError);
});

// ---------------------------------------------------------------------------- cache mutation safety

test('cache: public result vectors and tensors are defensive Float64Array copies', () => {
  const { asm } = build();
  const result = asm.massProperties();
  const expected = {
    centerOfMass: Array.from(result.centerOfMass),
    inertia: Array.from(result.inertia),
    inertiaAboutOrigin: Array.from(result.inertiaAboutOrigin),
    principalMoments: Array.from(result.principalMoments),
  };
  assert.equal(asm.massProperties(), result, 'cached wrapper identity is preserved');
  for (const field of ['centerOfMass', 'inertia', 'inertiaAboutOrigin']) {
    const first = result[field];
    const second = result[field];
    assert.ok(first instanceof Float64Array, `${field} keeps the typed-array API`);
    assert.notEqual(first, second, `${field} access returns a new copy`);
    first.fill(12345);
    assert.deepEqual(Array.from(asm.massProperties()[field]), expected[field]);
  }
  const moments = result.principalMoments;
  moments.fill(12345);
  assert.deepEqual(asm.massProperties().principalMoments, expected.principalMoments);
  assert.throws(() => { result.mass = 0; }, TypeError);
  assert.throws(() => { result.inertia = null; }, TypeError);
  assert.equal(asm.massProperties(), result, 'clean assembly keeps the same result object');
});

test('cache: node-local and subtree aggregates exposed by Assembly.get are immutable', () => {
  const { asm } = build();
  asm.massProperties();
  const root = asm.get('a');
  for (const record of [root.local, root.aggregate]) {
    assert.ok(Object.isFrozen(record));
    for (const field of ['centroid', 'inertia']) {
      assert.ok(Array.isArray(record[field]));
      assert.ok(Object.isFrozen(record[field]));
      assert.ok(!ArrayBuffer.isView(record[field]));
      assert.throws(() => { record[field][0] = 12345; }, TypeError);
    }
    assert.throws(() => { record.mass = 0; }, TypeError);
  }
  assert.throws(() => { root.local = null; }, TypeError);
  assert.throws(() => { root.aggregate = null; }, TypeError);
});
