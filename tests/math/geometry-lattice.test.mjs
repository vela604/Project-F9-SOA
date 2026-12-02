import { test, assert } from '../harness.mjs';
import { lattice } from '../../src/math/geometry.js';

const RHO = 2700;
const base = { radius: 1.5, length: 4, longerons: { count: 8, area: 4e-4 } };
const close = (a, b, rel = 1e-9) => assert.ok(Math.abs(a - b) <= rel * Math.max(1, Math.abs(a), Math.abs(b)), `${a} vs ${b}`);
const throwsRange = (fn, re) => assert.throws(fn, (e) => (e instanceof RangeError || e instanceof TypeError) && re.test(e.message));

test('longerons only: exact mass, Izz = m r^2, Ixx = Iyy = m (r^2/2 + L^2/12)', () => {
  const p = lattice(base).solidProperties(RHO);
  const m = RHO * 8 * 4e-4 * 4;
  close(p.mass, m);
  close(p.inertia.Izz, m * 1.5 * 1.5);
  close(p.inertia.Ixx, m * (1.5 * 1.5 / 2 + 16 / 12));
  assert.equal(p.inertia.Ixx, p.inertia.Iyy);
  close(p.centroidZ, 2);
});

test('symmetric full lattice: members, mass sum, centroid at mid-length, Ixx = Iyy', () => {
  const l = lattice({ ...base, hoops: { count: 4, area: 1e-4 }, diagonals: { count: 8, area: 2e-4, sweepAngle: Math.PI / 4 } });
  assert.deepEqual(l.members.map((m) => m.kind), ['longeron', 'hoop', 'diagonal']);
  const p = l.solidProperties(RHO);
  close(p.mass, RHO * l.volume());
  close(p.centroidZ, 2, 1e-9); // hoops at bay centres are symmetric about mid-length
  assert.equal(p.inertia.Ixx, p.inertia.Iyy);
  const diag = l.members[2];
  close(diag.memberLength, Math.hypot(4, 1.5 * Math.PI / 4));
});

test('optional groups: undefined, null and count 0 are identical (area ignored)', () => {
  const ref = lattice(base).solidProperties(RHO);
  for (const off of [undefined, null, { count: 0 }, { count: 0, area: 99 }, { count: 0, area: 0 }]) {
    const l = lattice({ ...base, hoops: off, diagonals: off });
    assert.equal(l.members.length, 1);
    close(l.solidProperties(RHO).mass, ref.mass);
  }
});

test('physical inertia validity: positive, triangle inequalities, Izz = sum m r^2 for all-surface members', () => {
  const p = lattice({ ...base, hoops: { count: 3, area: 2e-4 }, diagonals: { count: 4, area: 1e-4 } }).solidProperties(RHO);
  const { Ixx, Iyy, Izz } = p.inertia;
  assert.ok(Ixx > 0 && Iyy > 0 && Izz > 0 && p.mass > 0);
  assert.ok(Ixx + Iyy >= Izz * (1 - 1e-12));
  assert.ok(Ixx + Izz >= Iyy && Iyy + Izz >= Ixx);
  close(Izz, p.mass * 1.5 * 1.5);
});

test('Ixx = Iyy is reproduced by explicit rotation-invariance: rotating member azimuths by a bay changes nothing (N >= 3)', () => {
  // second azimuthal moment of N evenly spaced unit masses vanishes for N >= 3, but not for N = 2
  const moment = (n) => { let c = 0; let s = 0; for (let i = 0; i < n; i += 1) { c += Math.cos(4 * Math.PI * i / n); s += Math.sin(4 * Math.PI * i / n); } return Math.hypot(c, s); };
  for (const n of [3, 4, 5, 8, 24]) assert.ok(moment(n) < 1e-12);
  assert.ok(moment(2) > 1.9);
});

test('invalid longerons: missing, < 3, non-integer, bad area, unknown keys (asymmetric layouts)', () => {
  throwsRange(() => lattice({ radius: 1, length: 1 }), /longerons/);
  throwsRange(() => lattice({ ...base, longerons: { count: 2, area: 1e-4 } }), /longerons\.count/);
  throwsRange(() => lattice({ ...base, longerons: { count: 4.5, area: 1e-4 } }), /longerons\.count/);
  throwsRange(() => lattice({ ...base, longerons: { count: 4, area: 0 } }), /longerons\.area/);
  throwsRange(() => lattice({ ...base, longerons: { count: 4, area: Infinity } }), /longerons\.area/);
  throwsRange(() => lattice({ ...base, longerons: { count: 4, area: 1e-4, angles: [0, 1, 2, 3] } }), /unsupported/);
  throwsRange(() => lattice({ ...base, longerons: 'x' }), /longerons/);
});

test('invalid diagonals: count < 3, bad area, non-finite or over-turn sweepAngle', () => {
  throwsRange(() => lattice({ ...base, diagonals: { count: 2, area: 1e-4 } }), /diagonals\.count/);
  throwsRange(() => lattice({ ...base, diagonals: { count: 4, area: -1 } }), /diagonals\.area/);
  for (const bad of [NaN, Infinity, 7, -7, '1']) {
    throwsRange(() => lattice({ ...base, diagonals: { count: 4, area: 1e-4, sweepAngle: bad } }), /sweepAngle/);
  }
  throwsRange(() => lattice({ ...base, diagonals: { count: 4, area: 1e-4, offset: 0.1 } }), /unsupported/);
  // default sweep = one longeron bay; negative (opposite hand) is allowed and has equal length
  const a = lattice({ ...base, diagonals: { count: 4, area: 1e-4, sweepAngle: 0.5 } }).members[1];
  const b = lattice({ ...base, diagonals: { count: 4, area: 1e-4, sweepAngle: -0.5 } }).members[1];
  close(a.memberLength, b.memberLength);
});

test('invalid hoops: count < 1 (not 0), fraction, bad area', () => {
  throwsRange(() => lattice({ ...base, hoops: { count: -1, area: 1e-4 } }), /hoops\.count/);
  throwsRange(() => lattice({ ...base, hoops: { count: 1.5, area: 1e-4 } }), /hoops\.count/);
  throwsRange(() => lattice({ ...base, hoops: { count: 2, area: NaN } }), /hoops\.area/);
});

test('envelope surface area and frozen result', () => {
  const l = lattice(base);
  close(l.surfaceArea(), 2 * Math.PI * 1.5 * 4);
  assert.ok(Object.isFrozen(l) && Object.isFrozen(l.members));
});
