import { test, assert } from '../harness.mjs';
import { createAssembly } from '../../src/vehicle/assembly.js';
import {
  SimStateError,
  addBody,
  createBody,
  createSimState,
  getBody,
  hashState,
  refreshMassProperties,
  removeBody,
  rootPositionEci,
  validateBody,
} from '../../src/sim/state.js';
import { sphereProps, v3 } from './helpers.mjs';

const rejects = (fn, code) => assert.throws(fn, (e) => e instanceof SimStateError && e.code === code, `expected ${code}`);

const make = (overrides = {}) =>
  createBody({
    id: 'b',
    massProperties: sphereProps(1000, 2),
    r: [7e6, 0, 0],
    v: [0, 100, 0],
    ...overrides,
  });

test('state: bodies carry COM position, unit attitude and full inverse inertia', () => {
  const state = createSimState({ theta0: 0.25 });
  assert.equal(state.tick, 0);
  assert.ok(Math.abs(state.theta0 - 0.25) < 1e-15);
  const body = make({ q: [2, 0, 0, 0], w: [0.1, -0.2, 0.3] });
  // createBody normalises a non-unit quaternion instead of storing it raw
  assert.ok(Math.abs(Math.hypot(...body.q) - 1) < 1e-15);
  assert.deepEqual([...body.q], [1, 0, 0, 0]);
  assert.deepEqual([...body.v], [0, 100, 0]);
  assert.equal(body.mass, 1000);
  // inverse inertia really is the inverse (I I^-1 = 1 for the isotropic case)
  const i = body.inertia[0];
  assert.ok(Math.abs(body.inertiaInv[0] * i - 1) < 1e-12);
  addBody(state, body);
  assert.equal(getBody(state, 'b'), body);
  assert.ok(validateBody(body));
  removeBody(state, 'b');
  assert.equal(state.bodies.size, 0);
});

test('state: invalid ids, states, mass properties and duplicates are rejected', () => {
  rejects(() => make({ id: '' }), 'bad_id');
  rejects(() => make({ id: 'a/b' }), 'bad_id');
  rejects(() => make({ id: ' b' }), 'bad_id');
  rejects(() => make({ r: [1, 2] }), 'bad_state');
  rejects(() => make({ v: [0, NaN, 0] }), 'bad_state');
  rejects(() => make({ q: [1, 0, 0] }), 'bad_state');
  rejects(() => make({ massProperties: undefined }), 'bad_spec');
  rejects(() => make({ massProperties: sphereProps(0) }), 'bad_mass');
  rejects(() => make({ massProperties: { mass: 1, centerOfMass: [0, 0, 0], inertia: [1, 0, 0, 0, 1, 0, 0, 0, 1, 1] } }), 'bad_mass');
  // a diagonal tensor with a zero moment is singular: mat3.invert rejects it
  assert.throws(
    () => make({ massProperties: { mass: 1, centerOfMass: [0, 0, 0], inertia: [1, 0, 0, 0, 1, 0, 0, 0, 0] } }),
    RangeError,
  );
  const state = createSimState();
  addBody(state, make());
  rejects(() => addBody(state, make()), 'duplicate_id');
  rejects(() => getBody(state, 'nope'), 'unknown_body');
  rejects(() => removeBody(state, 'nope'), 'unknown_body');
  rejects(() => createSimState({ tick: 1.5 }), 'bad_tick');
  rejects(() => createSimState({ theta0: Infinity }), 'bad_theta0');
});

test('state: root origin is the COM position pulled back by R(q) comRoot', () => {
  const body = make({ massProperties: { mass: 10, centerOfMass: [0, 0, 2], inertia: sphereProps(10).inertia }, r: [10, 0, 0] });
  const out = rootPositionEci(v3(), body);
  assert.deepEqual([...out], [10, 0, -2]);
  // a 180 deg rotation about +X sends the COM offset to -Z
  body.q.set([0, 1, 0, 0]);
  const flipped = rootPositionEci(v3(), body);
  assert.ok(Math.abs(flipped[2] - 2) < 1e-12);
});

test('state: mass properties refresh from a mutated assembly', () => {
  const moduleProps = { mass: 100, centroidZ: 0, inertia: { Ixx: 10, Izz: 10 } };
  const assembly = createAssembly({ root: { id: 'core', kind: 'stage', massProperties: moduleProps } });
  const body = createBody({ id: 'stack', assembly, r: [7e6, 0, 0], v: [0, 0, 0] });
  assert.equal(body.mass, 100);
  const before = body.mass;
  assembly.setMassProperties('core', { mass: 150, centroidZ: 1, inertia: { Ixx: 20, Izz: 20 } });
  refreshMassProperties(body);
  assert.equal(body.mass, 150);
  assert.notEqual(body.mass, before);
  assert.equal(body.massRevision, assembly.revision);
});

test('state: hash is order independent, content sensitive and folds -0 into +0', () => {  const a = createBody({ id: 'a', massProperties: sphereProps(1), r: [1, 0, 0], v: [0, 1, 0] });
  const b = createBody({ id: 'b', massProperties: sphereProps(2), r: [0, 2, 0], v: [0, 0, 2] });

  const s1 = createSimState({ theta0: 0.5 });
  addBody(s1, a);
  addBody(s1, b);
  const s2 = createSimState({ theta0: 0.5 });
  addBody(s2, b);
  addBody(s2, a);
  assert.equal(hashState(s1), hashState(s2));
  assert.match(hashState(s1), /^[0-9a-f]{16}$/);

  const s3 = createSimState({ theta0: 0.5 });
  addBody(s3, a);
  const bChanged = createBody({ id: 'b', massProperties: sphereProps(2), r: [0, 2, 0], v: [0, 0, 2.0000001] });
  addBody(s3, bChanged);
  assert.notEqual(hashState(s1), hashState(s3));

  const s4 = createSimState({ tick: 1, theta0: 0.5 });
  addBody(s4, a);
  addBody(s4, b);
  assert.notEqual(hashState(s1), hashState(s4));

  const s5h = createSimState({ theta0: 0.5 });
  addBody(s5h, createBody({ id: 'a', massProperties: sphereProps(1), r: [-0, 0, 0], v: [0, 1, 0] }));
  addBody(s5h, b);
  const s6h = createSimState({ theta0: 0.5 });
  addBody(s6h, createBody({ id: 'a', massProperties: sphereProps(1), r: [0, 0, 0], v: [0, 1, 0] }));
  addBody(s6h, b);
  assert.equal(hashState(s5h), hashState(s6h));
});

test('state: inertia symmetry is scale-aware and the stored tensor is bit-symmetric', () => {
  // Full-scale inertia: off-diagonals differ by 1e-8, which is above the 1e-12 absolute default but
  // far inside 1e-9 * scale (~0.5 for 5e8 terms).
  const tensor = [5e8, 0, 0, 0, 5e8, 1e-8, 0, 0, 5e8];
  const body = createBody({
    id: 'heavy',
    massProperties: { mass: 1.42e6, centerOfMass: [0, 0, 0], inertia: tensor },
    r: [7e6, 0, 0],
    v: [0, 0, 0],
  });
  assert.equal(body.inertia[1], body.inertia[3]);
  assert.equal(body.inertia[2], body.inertia[6]);
  assert.equal(body.inertia[5], body.inertia[7]);

  // A genuinely asymmetric tensor still fails, at any scale.
  const bad = [5e8, 0, 0, 0, 5e8, 1e5, 0, 0, 5e8];
  rejects(() => createBody({ id: 'bad', massProperties: { mass: 1, centerOfMass: [0, 0, 0], inertia: bad }, r: [7e6, 0, 0], v: [0, 0, 0] }), 'bad_mass');
});
