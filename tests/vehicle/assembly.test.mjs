import { test, assert } from '../harness.mjs';
import { createAssembly, AssemblyError } from '../../src/vehicle/assembly.js';
import { axisQuat, closeArr } from './helpers.mjs';

const HALF_PI = Math.PI / 2;
const props = (mass = 10) => ({ mass, centroidZ: 0, inertia: { Ixx: 1, Izz: 1 } });
const part = (id, kind, extra = {}) => ({ id, kind, massProperties: props(), ...extra });
const rejects = (fn, code) => assert.throws(fn, (e) => e instanceof AssemblyError && e.code === code, `expected ${code}`);

function stack() {
  const a = createAssembly({
    root: part('core', 'stage', {
      attach: {
        top: { position: [0, 0, 10], accepts: ['payload', 'fairing'] },
        sideA: { position: [2, 0, 3], orientation: [...axisQuat([0, 1, 0], HALF_PI)] },
        sideB: { position: [-2, 0, 3] },
      },
    }),
  });
  a.attach('core', 'top', part('pl', 'payload', { attach: { aft: { position: [0, 0, 1], accepts: ['stage'] }, tip: { position: [0, 0, 4] } } }), { childPoint: 'aft' });
  return a;
}

test('assembly: tree of stable ids, children on named points, lookup by id', () => {
  const a = stack();
  assert.equal(a.size, 2);
  assert.equal(a.root.id, 'core');
  assert.equal(a.parentOf('pl'), 'core');
  assert.deepEqual(a.childrenOf('core'), [{ point: 'top', id: 'pl' }]);
  a.attach('core', 'sideA', part('b1', 'booster'));
  a.attach('core', 'sideB', part('b2', 'booster'));
  const second = a.detach('b1');
  // ids survive removal of an earlier sibling; nothing depends on position
  assert.equal(a.get('b2').id, 'b2');
  assert.deepEqual(a.childrenOf('core').map((c) => c.id), ['pl', 'b2']);
  assert.equal(second.assembly.root.id, 'b1');
  assert.ok(a.validate().ok);
});

test('assembly: invalid specs, duplicate ids, unknown/occupied/incompatible points are rejected', () => {
  const a = stack();
  rejects(() => a.attach('core', 'sideA', part('pl', 'booster')), 'duplicate_id');
  rejects(() => a.attach('core', 'nope', part('x', 'booster')), 'unknown_point');
  rejects(() => a.attach('core', 'top', part('x', 'payload')), 'point_occupied');
  rejects(() => a.attach('pl', 'tip', part('x', 'booster'), { childPoint: 'zzz' }), 'unknown_point');
  const b = createAssembly({ root: part('r', 'stage', { attach: { top: { position: [0, 0, 1], accepts: ['payload'] } } }) });
  rejects(() => b.attach('r', 'top', part('c', 'booster')), 'incompatible');
  // child side compatibility: the child's mount only accepts a 'stage' parent
  rejects(() => b.attach('r', 'top', part('c', 'payload', { attach: { m: { position: [0, 0, 0], accepts: ['fairing'] } } }), { childPoint: 'm' }), 'incompatible');
  rejects(() => a.get('missing'), 'unknown_part');
  rejects(() => a.attach('missing', 'top', part('y', 'payload')), 'unknown_part');
  rejects(() => createAssembly({ root: part(' bad', 'k') }), 'bad_id');
  rejects(() => createAssembly({ root: part('a/b', 'k') }), 'bad_id');
  rejects(() => createAssembly({ root: part('ok', '') }), 'bad_spec');
  rejects(() => createAssembly({ root: part('ok', 'k', { attach: { p: { position: [0, NaN, 0] } } }) }), 'bad_attach');
  rejects(() => createAssembly({ root: part('ok', 'k', { attach: { p: { position: [0, 0, 0], orientation: [2, 0, 0, 0] } } }) }), 'bad_orientation');
  rejects(() => a.attach('core', 'sideB', part('q', 'booster'), { rotation: [0, 0, 0, 0] }), 'bad_orientation');
  rejects(() => a.attach('core', 'sideB', part('q', 'booster'), { offset: [1, 2] }), 'bad_options');
  assert.equal(a.size, 2, 'failed attaches leave the tree unchanged');
  assert.ok(a.validate().ok);
  rejects(() => a.setRoot(part('again', 'k')), 'root_exists');
});

test('transform convention: mount frame of the child coincides with the parent point frame', () => {
  const a = stack();
  // child mount "aft" is at child z=1, parent point at z=10 -> child origin at z=9
  closeArr(a.transformOf('pl').position, [0, 0, 9], 1e-12);
  // the mount point of the child lands exactly on the parent point
  closeArr(a.pointPosition('pl', 'aft'), [0, 0, 10], 1e-12);
  closeArr(a.pointPosition('pl', 'tip'), [0, 0, 13], 1e-12);

  // point rotated +90 deg about Y: child +Z -> parent +X (R_y(90) z = x), origin on the point
  const c = a.attach('core', 'sideA', part('b1', 'booster', { attach: { top: { position: [0, 0, 5] } } }));
  const R = a.transformOf('b1').matrix;
  closeArr([R[2], R[5], R[8]], [1, 0, 0], 1e-12, 'child z axis in parent frame');
  closeArr(a.transformOf('b1').position, [2, 0, 3], 1e-12);
  // a grandchild at the child's point z=5 lies 5 m along parent +X from the child origin
  a.attach('b1', 'top', part('g', 'payload'));
  closeArr(a.transformOf('g').position, [7, 0, 3], 1e-12);
  assert.equal(c.parent.id, 'core');

  // extra rotation (about the point frame) and offset (in the point frame)
  a.attach('core', 'sideB', part('b2', 'booster', { attach: { top: { position: [1, 0, 0] } } }), { rotation: [...axisQuat([0, 0, 1], Math.PI)] });
  closeArr(a.pointPosition('b2', 'top'), [-3, 0, 3], 1e-12, 'child x=1 flips to -x');
  a.updatePlacement('b2', { offset: [0, 4, 0], rotation: [1, 0, 0, 0] });
  closeArr(a.transformOf('b2').position, [-2, 4, 3], 1e-12);
  closeArr(a.pointPosition('b2', 'top'), [-1, 4, 3], 1e-12);
  rejects(() => a.updatePlacement('core', {}), 'root_part');
});

test('transform convention: child mount orientation: R_child R_mount = R_point', () => {
  const qm = axisQuat([1, 0, 0], HALF_PI);
  const qp = axisQuat([0, 1, 0], 0.7);
  const a = createAssembly({ root: part('p', 'stage', { attach: { s: { position: [1, 2, 3], orientation: [...qp] } } }) });
  a.attach('p', 's', part('c', 'booster', { attach: { m: { position: [0.5, 0, 1], orientation: [...qm] } } }), { childPoint: 'm' });
  const Rc = a.transformOf('c').matrix;
  const mount = a.pointPosition('c', 'm');
  closeArr(mount, [1, 2, 3], 1e-12, 'mount lands on the parent point');
  // Rc * Rm should equal Rp: check on the three axes
  const rot = (q, v) => {
    const w = q[0], x = q[1], y = q[2], z = q[3];
    const t = [2 * (y * v[2] - z * v[1]), 2 * (z * v[0] - x * v[2]), 2 * (x * v[1] - y * v[0])];
    return [v[0] + w * t[0] + (y * t[2] - z * t[1]), v[1] + w * t[1] + (z * t[0] - x * t[2]), v[2] + w * t[2] + (x * t[1] - y * t[0])];
  };
  for (const e of [[1, 0, 0], [0, 1, 0], [0, 0, 1]]) {
    const viaMount = rot(qm, e);
    const lhs = [Rc[0] * viaMount[0] + Rc[1] * viaMount[1] + Rc[2] * viaMount[2], Rc[3] * viaMount[0] + Rc[4] * viaMount[1] + Rc[5] * viaMount[2], Rc[6] * viaMount[0] + Rc[7] * viaMount[1] + Rc[8] * viaMount[2]];
    closeArr(lhs, rot(qp, e), 1e-12);
  }
});

test('detach: subtree leaves the original, keeps internal hierarchy and ids', () => {
  const a = stack();
  a.attach('core', 'sideA', part('b1', 'booster', { attach: { top: { position: [0, 0, 5] }, leg: { position: [1, 0, 0] } } }));
  a.attach('b1', 'top', part('g', 'payload'));
  a.attach('b1', 'leg', part('l', 'leg'));
  const poseBefore = a.transformOf('b1');
  const { assembly: d, placement } = a.detach('b1');
  assert.deepEqual([...d.nodes.keys()].sort(), ['b1', 'g', 'l']);
  assert.equal(d.root.id, 'b1');
  assert.deepEqual(d.childrenOf('b1').map((c) => `${c.point}:${c.id}`), ['top:g', 'leg:l']);
  assert.equal(d.parentOf('g'), 'b1');
  assert.equal(d.parentOf('b1'), null);
  closeArr(placement.position, poseBefore.position, 1e-12);
  closeArr(placement.orientation, poseBefore.orientation, 1e-12);
  assert.ok(!a.has('b1') && !a.has('g') && !a.has('l'));
  assert.equal(a.size, 2);
  assert.ok(a.validate().ok && d.validate().ok);
  closeArr(d.transformOf('g').position, [0, 0, 5], 1e-12, 'subtree frame is now its own root frame');
  rejects(() => a.detach('core'), 'root_part');
  rejects(() => a.detach('b1'), 'unknown_part');
});

test('attachAssembly: a detached subtree can be re-attached; id clashes and empty input are rejected', () => {
  const a = stack();
  a.attach('core', 'sideA', part('b1', 'booster'));
  const { assembly: d } = a.detach('b1');
  const clash = createAssembly({ root: part('pl', 'payload') });
  rejects(() => a.attachAssembly('core', 'sideB', clash), 'duplicate_id');
  rejects(() => a.attachAssembly('core', 'sideB', createAssembly()), 'empty_assembly');
  rejects(() => a.attachAssembly('core', 'sideB', a), 'bad_assembly');
  a.attachAssembly('core', 'sideB', d);
  assert.equal(a.parentOf('b1'), 'core');
  assert.equal(d.size, 0, 'the consumed assembly is empty');
  assert.ok(a.validate().ok);
});

test('validate reports a corrupted placement', () => {
  const a = stack();
  a.get('pl').placement.position[0] = NaN;
  const v = a.validate();
  assert.ok(!v.ok && v.errors.some((e) => e.code === 'bad_placement'));
});

test('assembly: attach-point vectors are defensive Float64Array snapshots', () => {
  const a = stack();
  const point = a.get('core').attachPoints.top;
  const position = point.position;
  const orientation = point.orientation;
  assert.ok(position instanceof Float64Array);
  assert.ok(orientation instanceof Float64Array);
  position[0] = 999;
  orientation[0] = 0;
  closeArr(point.position, [0, 0, 10], 1e-12);
  closeArr(point.orientation, [1, 0, 0, 0], 1e-12);
});
