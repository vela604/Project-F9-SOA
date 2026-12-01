import { test, assert } from '../harness.mjs';
import {
  DEFAULT_UNITS,
  ValidationError,
  checkDefaults,
  checkSchemaSpec,
  createUnitTable,
  defineSchema,
  extendUnits,
  fromDisplay,
  isPlainObject,
  isSchema,
  resolveParams,
  toDisplay,
  validateParams,
} from '../../src/parts/schema.js';

const lengthSchema = () => defineSchema({
  height: { unit: 'm', display: 'ft', min: 0, max: 100, default: 1 },
  count: { type: 'integer', min: 1, max: 10, default: 2 },
});

test('plain-object check accepts ordinary and null-prototype objects only', () => {
  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject(Object.create(null)), true);
  assert.equal(isPlainObject([]), false);
  assert.equal(isPlainObject(null), false);
  assert.equal(isPlainObject(new Date()), false);
});

test('unit table snapshots descriptors and captures the original conversion factor', () => {
  const source = { symbol: 'u', dimension: 'length', factor: 2 };
  const table = createUnitTable([
    { symbol: 'm', dimension: 'length', factor: 1, si: true },
    source,
  ]);
  source.factor = 100;
  source.symbol = 'changed';
  source.dimension = 'mass';
  assert.equal(table.unit('u').toSI(3), 6);
  assert.equal(table.siUnit('length'), 'm');
  assert.equal(table.entries[1].factor, 2);
  assert.equal(Object.isFrozen(table.entries[1]), true);
  assert.equal(table.entries[1] === source, false);
});

test('unit table entries cannot be mutated through the returned table', () => {
  const table = createUnitTable([{ symbol: 'u', dimension: 'length', factor: 1, si: true }]);
  assert.throws(() => { table.entries[0].factor = 99; }, TypeError);
  assert.equal(table.unit('u').toSI(4), 4);
});

test('extended unit tables retain original entries and add new descriptors', () => {
  const table = createUnitTable([
    { symbol: 'm', dimension: 'length', factor: 1, si: true },
  ]);
  const extended = extendUnits(table, [
    { symbol: 'cm', dimension: 'length', factor: 0.01 },
  ]);
  assert.equal(extended.unit('cm').toSI(120), 1.2);
  assert.equal(extended.siUnit('length'), 'm');
  assert.equal(table.unit('cm'), undefined);
});

test('unit table rejects malformed entry containers and duplicate symbols', () => {
  assert.throws(() => createUnitTable({}), /array/);
  assert.throws(() => createUnitTable([null]), /plain object/);
  assert.throws(() => createUnitTable([
    { symbol: 'u', dimension: 'length', factor: 1, si: true },
    { symbol: 'u', dimension: 'length', factor: 2 },
  ]), /defined twice/);
});

test('unit table rejects invalid factors, mixed conversion definitions and invalid SI declarations', () => {
  assert.throws(() => createUnitTable([
    { symbol: 'u', dimension: 'length', factor: Infinity, si: true },
  ]), /finite number/);
  assert.throws(() => createUnitTable([
    { symbol: 'u', dimension: 'length', factor: 1, toSI: (x) => x, fromSI: (x) => x, si: true },
  ]), /either factor or toSI\/fromSI/);
  assert.throws(() => createUnitTable([
    { symbol: 'u', dimension: 'length', factor: 2, si: true },
  ]), /SI unit must have factor 1/);
  assert.throws(() => createUnitTable([
    { symbol: 'u', dimension: 'length', factor: 1, si: 1 },
  ]), /si must be a boolean/);
  assert.throws(() => createUnitTable([
    { symbol: 'u', dimension: 'length', factor: 1 },
  ]), /has no SI unit/);
});

test('default unit table exposes standard SI and display units', () => {
  assert.equal(DEFAULT_UNITS.unit('m').dimension, 'length');
  assert.equal(DEFAULT_UNITS.unit('ft').toSI(1), 0.3048);
  assert.equal(DEFAULT_UNITS.unit('degC').toSI(0), 273.15);
});

test('schema definition freezes a normalized schema and applies defaults', () => {
  const schema = lengthSchema();
  assert.equal(isSchema(schema), true);
  assert.equal(Object.isFrozen(schema), true);
  assert.equal(Object.isFrozen(schema.params), true);
  assert.equal(Object.isFrozen(schema.params.height), true);
  const result = validateParams(schema, {});
  assert.equal(result.ok, true);
  assert.deepEqual(result.values, { height: 1, count: 2 });
});

test('quantity values convert to SI and display conversion round-trips', () => {
  const schema = lengthSchema();
  const result = validateParams(schema, { height: { value: 10, unit: 'ft' } });
  assert.equal(result.ok, true);
  assert.ok(Math.abs(result.values.height - 3.048) < 1e-12);
  assert.ok(Math.abs(toDisplay(schema, 'height', result.values.height) - 10) < 1e-12);
  assert.ok(Math.abs(fromDisplay(schema, 'height', 10) - 3.048) < 1e-12);
});

test('quantity validation rejects unknown and dimension-mismatched units', () => {
  const schema = lengthSchema();
  assert.equal(validateParams(schema, { height: { value: 1, unit: 'furlong' } }).errors[0].code, 'unknown_unit');
  assert.equal(validateParams(schema, { height: { value: 1, unit: 'kg' } }).errors[0].code, 'unit_mismatch');
  assert.equal(validateParams(schema, { height: { value: 1, unit: 'ft', extra: true } }).errors[0].code, 'bad_quantity');
});

test('numeric validation rejects non-finite values and enforces inclusive bounds', () => {
  const schema = defineSchema({ x: { unit: 'm', min: 0, max: 1 } });
  assert.equal(validateParams(schema, { x: NaN }).errors[0].code, 'not_a_number');
  assert.equal(validateParams(schema, { x: Infinity }).errors[0].code, 'not_finite');
  assert.equal(validateParams(schema, { x: 0 }).ok, true);
  assert.equal(validateParams(schema, { x: 1 }).ok, true);
  assert.equal(validateParams(schema, { x: -0.01 }).errors[0].code, 'below_min');
  assert.equal(validateParams(schema, { x: 1.01 }).errors[0].code, 'above_max');
});

test('exclusive bounds and malformed ranges are checked', () => {
  const schema = defineSchema({ x: { unit: '-', min: 0, max: 1, minExclusive: true, maxExclusive: true } });
  assert.equal(validateParams(schema, { x: 0 }).errors[0].code, 'below_min');
  assert.equal(validateParams(schema, { x: 1 }).errors[0].code, 'above_max');
  assert.equal(validateParams(schema, { x: 0.5 }).ok, true);
  assert.equal(checkSchemaSpec({ x: { unit: '-', min: 2, max: 1 } }).schema, null);
  assert.equal(checkSchemaSpec({ x: { unit: '-', min: 1, max: 1, minExclusive: true } }).schema, null);
});

test('integer parameters must be safe whole dimensionless numbers', () => {
  const schema = defineSchema({ count: { type: 'integer', min: 0, max: 5 } });
  assert.equal(validateParams(schema, { count: 3 }).ok, true);
  assert.equal(validateParams(schema, { count: 1.5 }).errors[0].code, 'not_integer');
  assert.equal(validateParams(schema, { count: Number.MAX_SAFE_INTEGER + 1 }).errors[0].code, 'not_integer');
  assert.equal(checkSchemaSpec({ count: { type: 'integer', unit: 'm', min: 0, max: 5 } }).schema, null);
  assert.equal(checkSchemaSpec({ count: { type: 'integer', unit: null, min: 0, max: 5 } }).schema, null);
});

test('explicit null type is rejected instead of silently defaulting to number', () => {
  const result = checkSchemaSpec({ x: { type: null, unit: '-', min: 0, max: 1 } });
  assert.equal(result.schema, null);
  assert.ok(result.errors.some((e) => e.code === 'bad_type'));
});

test('boolean and enum parameters validate and preserve defaults', () => {
  const schema = defineSchema({
    enabled: { type: 'boolean', default: true },
    mode: { type: 'enum', values: ['auto', 'manual'], default: 'auto' },
  });
  assert.deepEqual(validateParams(schema, {}).values, { enabled: true, mode: 'auto' });
  assert.equal(validateParams(schema, { enabled: 'yes' }).errors[0].code, 'not_boolean');
  assert.equal(validateParams(schema, { mode: 'other' }).errors[0].code, 'not_in_enum');
  assert.equal(checkSchemaSpec({ mode: { type: 'enum', values: ['x', 'x'] } }).schema, null);
});

test('ref parameters require a catalog resolver and check the resolved identifier', () => {
  const schema = defineSchema({ material: { type: 'ref', catalog: 'material' } });
  assert.equal(validateParams(schema, { material: 'al-li' }).errors[0].code, 'no_catalog');
  assert.equal(validateParams(schema, { material: 'al-li' }, { resolveRef: () => false }).errors[0].code, 'unknown_ref');
  assert.equal(validateParams(schema, { material: 'al-li' }, { resolveRef: () => true }).ok, true);
});

test('checkDefaults validates reference defaults against a catalog', () => {
  const schema = defineSchema({ material: { type: 'ref', catalog: 'material', default: 'al-li' } });
  assert.equal(checkDefaults(schema, { resolveRef: () => true }).length, 0);
  assert.equal(checkDefaults(schema, { resolveRef: () => false })[0].code, 'unknown_ref');
});

test('partial validation omits absent required values and defaults', () => {
  const schema = defineSchema({
    required: { unit: '-', min: 0, max: 10 },
    optional: { unit: 'm', min: 0, max: 5, default: 2 },
  });
  const result = validateParams(schema, {}, { partial: true });
  assert.equal(result.ok, true);
  assert.deepEqual(result.values, {});
});

test('unknown parameter names produce useful errors and do not return partial values', () => {
  const schema = defineSchema({ diameter: { unit: 'm', min: 0, max: 10 } });
  const result = validateParams(schema, { diamter: 2, diameter: 3 });
  assert.equal(result.ok, false);
  assert.equal(result.values, undefined);
  assert.ok(result.errors.some((e) => e.code === 'unknown_param'));
});

test('resolveParams throws a typed ValidationError for invalid input', () => {
  const schema = defineSchema({ count: { type: 'integer', min: 1, max: 3 } });
  assert.throws(() => resolveParams(schema, { count: 0 }), (error) => {
    assert.ok(error instanceof ValidationError);
    assert.equal(error.code, 'validation_failed');
    return true;
  });
});

test('schema rejects unknown fields and unsupported parameter names', () => {
  assert.equal(checkSchemaSpec({ bad_key: { unit: '-', min: 0, max: 1 } }).schema, null);
  assert.equal(checkSchemaSpec({ x: { unit: '-', min: 0, max: 1, surprise: true } }).schema, null);
  assert.equal(checkSchemaSpec({ x: { type: 'boolean', unit: '-', min: 0, max: 1 } }).schema, null);
});

test('display-unit conversion does not leak display values into core results', () => {
  const schema = defineSchema({ diameter: { unit: 'm', display: 'cm', min: 0, max: 10 } });
  const result = resolveParams(schema, { diameter: { value: 25, unit: 'cm' } });
  assert.equal(result.diameter, 0.25);
});
