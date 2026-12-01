import { assert, test } from '../harness.mjs';
import { createPartRegistry } from '../../src/parts/registry.js';
import { listMaterials, resolveMaterialRef } from '../../src/parts/materials.js';
import { listPropellants, resolvePropellantRef } from '../../src/parts/propellants.js';

/** One resolver for the registry: each adapter answers only its own catalog. */
const resolveRef = (catalog, id) => resolveMaterialRef(catalog, id) ?? resolvePropellantRef(catalog, id);

const TANK_PARAMS = {
  propellant: { type: 'ref', catalog: 'propellant' },
  wallMaterial: { type: 'ref', catalog: 'material' },
};

function makeRegistry() {
  const registry = createPartRegistry({ resolveRef });
  registry.register({ id: 'test-tank', name: 'Test tank', kind: 'tank', params: TANK_PARAMS });
  return registry;
}

test('a part parameter can reference a propellant and a material through one resolver', () => {
  const registry = makeRegistry();
  const material = listMaterials()[0].id;
  for (const p of listPropellants()) {
    const result = registry.validate('test-tank', { propellant: p.id, wallMaterial: material });
    assert.equal(result.ok, true, p.id);
    assert.equal(result.values.propellant, p.id);
  }
});

test('an unknown propellant id is rejected with a readable message', () => {
  const registry = makeRegistry();
  const result = registry.validate('test-tank', {
    propellant: 'h2-lox',
    wallMaterial: listMaterials()[0].id,
  });
  assert.equal(result.ok, false);
  const error = result.errors.find((e) => e.code === 'unknown_ref');
  assert.ok(error);
  assert.match(error.message, /propellant/);
  assert.match(error.message, /h2-lox/);
});

test('a propellant id in a material slot (and the reverse) is rejected', () => {
  const registry = makeRegistry();
  const material = listMaterials()[0].id;
  const swapped = registry.validate('test-tank', { propellant: material, wallMaterial: 'rp1-lox' });
  assert.equal(swapped.ok, false);
  assert.equal(swapped.errors.filter((e) => e.code === 'unknown_ref').length, 2);
});

test('without a propellant resolver the reference cannot be checked', () => {
  const registry = createPartRegistry({ resolveRef: resolveMaterialRef });
  registry.register({ id: 'test-tank', name: 'Test tank', kind: 'tank', params: TANK_PARAMS });
  const result = registry.validate('test-tank', {
    propellant: 'rp1-lox',
    wallMaterial: listMaterials()[0].id,
  });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === 'no_catalog'));
});
