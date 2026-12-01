import { test, assert } from '../harness.mjs';
import { createPartRegistry } from '../../src/parts/registry.js';
import { defineSchema, ValidationError } from '../../src/parts/schema.js';

const basicDefinition = (overrides = {}) => ({
  id: 'test-tank',
  name: 'Test tank',
  kind: 'tank',
  params: {
    radius: { unit: 'm', min: 0.1, max: 20, default: 1 },
    capacity: { unit: 'm3', display: 'L', min: 0.001, max: 100 },
  },
  ...overrides,
});

test('registry exposes isolated register, get, validate, has, and list operations', () => {
  const registry = createPartRegistry();
  assert.equal(typeof registry.register, 'function');
  assert.equal(typeof registry.get, 'function');
  assert.equal(typeof registry.validate, 'function');
  assert.equal(registry.has('test-tank'), false);
  assert.deepEqual(registry.list(), []);
});

test('register normalizes raw parameter specs and get returns the registered definition', () => {
  const registry = createPartRegistry();
  const registered = registry.register(basicDefinition());
  assert.equal(registry.get('test-tank'), registered);
  assert.equal(registry.has('test-tank'), true);
  assert.equal(registered.id, 'test-tank');
  assert.equal(registered.kind, 'tank');
  assert.equal(Object.isFrozen(registered), true);
  assert.equal(Object.isFrozen(registered.params), true);
});

test('register accepts a previously defined schema', () => {
  const registry = createPartRegistry();
  const params = defineSchema({ count: { type: 'integer', min: 1, max: 9, default: 2 } });
  const result = registry.register(basicDefinition({ id: 'counted-part', params }));
  assert.equal(result.params, params);
  assert.equal(registry.validate('counted-part', {}).values.count, 2);
});

test('register rejects non-object definitions and missing required fields with readable errors', () => {
  const registry = createPartRegistry();
  assert.throws(() => registry.register(null), ValidationError);
  assert.throws(() => registry.register({ id: 'only-id' }), (error) => {
    assert.ok(error instanceof ValidationError);
    assert.match(error.message, /part\.name/);
    assert.match(error.message, /part\.kind/);
    assert.match(error.message, /part\.params/);
    return true;
  });
});

test('register rejects blank or whitespace-padded identity fields', () => {
  const registry = createPartRegistry();
  for (const [field, value] of [['id', ''], ['id', ' bad'], ['name', ' '], ['kind', 'tank ']]) {
    assert.throws(() => registry.register(basicDefinition({ [field]: value })), ValidationError);
  }
});

test('register rejects invalid parameter schema definitions', () => {
  const registry = createPartRegistry();
  assert.throws(() => registry.register(basicDefinition({
    params: { radius: { unit: 'm', min: 5, max: 1 } },
  })), ValidationError);
});

test('duplicate IDs are rejected without replacing the original definition', () => {
  const registry = createPartRegistry();
  const original = registry.register(basicDefinition());
  assert.throws(() => registry.register(basicDefinition({ name: 'Replacement' })), /already registered/);
  assert.equal(registry.get('test-tank'), original);
  assert.equal(registry.get('test-tank').name, 'Test tank');
});

test('registered metadata is snapshotted and deeply frozen', () => {
  const registry = createPartRegistry();
  const geometry = [{ type: 'cylinder', dimensions: { radius: 1, height: 2 } }];
  const registered = registry.register(basicDefinition({ geometry, capabilities: { tank: true } }));
  geometry[0].dimensions.radius = 99;
  geometry.push({ type: 'box' });
  assert.equal(registered.geometry.length, 1);
  assert.equal(registered.geometry[0].dimensions.radius, 1);
  assert.equal(Object.isFrozen(registered.geometry), true);
  assert.equal(Object.isFrozen(registered.geometry[0].dimensions), true);
  assert.throws(() => { registered.capabilities.tank = false; }, TypeError);
});

test('registry preserves extensible metadata without special-casing part IDs or kinds', () => {
  const registry = createPartRegistry();
  const first = registry.register(basicDefinition({ id: 'alpha-1', kind: 'custom-kind', extension: { revision: 1 } }));
  const second = registry.register(basicDefinition({ id: 'beta-2', kind: 'another-kind' }));
  assert.equal(first.extension.revision, 1);
  assert.equal(second.kind, 'another-kind');
  assert.deepEqual(registry.list(), ['alpha-1', 'beta-2']);
});

test('registry preserves callable module extensions but rejects functions in ordinary metadata', () => {
  const registry = createPartRegistry();
  const update = () => 'ok';
  const definition = registry.register(basicDefinition({ module: { update } }));
  assert.equal(definition.module.update, update);
  const invalidRegistry = createPartRegistry();
  assert.throws(() => invalidRegistry.register(basicDefinition({ extension: { update } })), /JSON-like data/);
});

test('register rejects non-JSON-like metadata and circular references', () => {
  const registry = createPartRegistry();
  assert.throws(() => registry.register(basicDefinition({ extension: { value: Infinity } })), /finite/);
  const circular = {};
  circular.self = circular;
  assert.throws(() => registry.register(basicDefinition({ extension: circular })), /circular/);
  assert.throws(() => registry.register(basicDefinition({ extension: new Map() })), /plain object or array/);
});

test('validate converts quantity input to SI and applies defaults', () => {
  const registry = createPartRegistry();
  registry.register(basicDefinition());
  const result = registry.validate('test-tank', { radius: { value: 100, unit: 'cm' }, capacity: { value: 2000, unit: 'L' } });
  assert.equal(result.ok, true);
  assert.equal(result.values.radius, 1);
  assert.equal(result.values.capacity, 2);
});

test('validate reports missing, out-of-range, and unknown parameters', () => {
  const registry = createPartRegistry();
  registry.register(basicDefinition());
  const result = registry.validate('test-tank', { radius: 100, extra: 1 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.code === 'above_max'));
  assert.ok(result.errors.some((error) => error.code === 'unknown_param'));
  assert.ok(result.errors.some((error) => error.code === 'missing'));
  assert.equal(result.values, undefined);
});

test('validate reports unknown part IDs as a structured result', () => {
  const registry = createPartRegistry();
  const result = registry.validate('missing-part', {});
  assert.equal(result.ok, false);
  assert.equal(result.values, undefined);
  assert.equal(result.errors[0].code, 'unknown_part');
});

test('reference parameters use the registry-level resolver', () => {
  const registry = createPartRegistry({ resolveRef: (catalog, id) => catalog === 'material' && id === 'steel-304l' });
  registry.register(basicDefinition({ params: { material: { type: 'ref', catalog: 'material' } } }));
  assert.equal(registry.validate('test-tank', { material: 'steel-304l' }).ok, true);
  const invalid = registry.validate('test-tank', { material: 'unknown' });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.errors[0].code, 'unknown_ref');
});

test('per-call reference resolver overrides the registry-level resolver', () => {
  const registry = createPartRegistry({ resolveRef: () => true });
  registry.register(basicDefinition({ params: { material: { type: 'ref', catalog: 'material' } } }));
  const result = registry.validate('test-tank', { material: 'local-material' }, {
    resolveRef: (catalog, id) => catalog === 'material' && id === 'local-material',
  });
  assert.equal(result.ok, true);
});

test('validate leaves the registry unchanged after invalid parameter input', () => {
  const registry = createPartRegistry();
  const registered = registry.register(basicDefinition());
  registry.validate('test-tank', { radius: -10 });
  assert.equal(registry.get('test-tank'), registered);
  assert.equal(registry.validate('test-tank', { radius: 1, capacity: 100 }).ok, true);
});

test('registry rejects an invalid unit table and invalid reference resolver option', () => {
  assert.throws(() => createPartRegistry({ units: {} }), /unit table/);
  assert.throws(() => createPartRegistry({ resolveRef: true }), /resolveRef/);
});
