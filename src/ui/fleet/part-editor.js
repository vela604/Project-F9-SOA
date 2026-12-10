/**
 * S20 Fleet — Parts Editor core (pure JS, zero DOM).
 *
 * Schema-driven form descriptors and live structure validation/preview for the Fleet Pages.
 * Every form field is generated from `structure definition.params` (a `defineSchema()` result or
 * a raw parameter-spec object); nothing here branches on part IDs.
 */

import {
  defineSchema,
  validateParams,
  toDisplay,
  fromDisplay,
  checkSchemaSpec,
} from '../../parts/schema.js';
import { listMaterials } from '../../parts/materials.js';
import { listPropellants } from '../../parts/propellants.js';
import { resolveMaterialRef } from '../../parts/materials.js';
import { resolvePropellantRef } from '../../parts/propellants.js';
import { buildStructure } from '../../parts/structures.js';
import { structureMassProperties } from '../../vehicle/massprops.js';

export class FleetError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = 'FleetError';
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new FleetError(code, message);
};

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Normalize a schema into a `defineSchema()`-style schema object. */
function normalizeParams(schema, subject) {
  if (!isObject(schema)) {
    fail('bad_schema', `${subject}: schema must be a parameter schema object`);
  }
  // Already a defineSchema() result: { params: {...}, keys: [...] }.
  if (Array.isArray(schema.keys)) return schema;
  // Raw plain spec object: { key: { type, unit, min, max, ... }, ... }.
  const { errors, schema: normed } = checkSchemaSpec(schema, { subject });
  if (!normed) fail('bad_schema', `${subject}: invalid parameter schema: ${errors.map((e) => e.message).join('; ')}`);
  return normed;
}

/** Default catalogs used when a `ref` param needs enumerated options. */
export function getDefaultCatalogs() {
  return Object.freeze({
    material: listMaterials().map((m) => m.id),
    propellant: listPropellants().map((p) => p.id),
  });
}

const humanizeKey = (key) =>
  String(key)
    .replace(/([A-Z])/g, ' $1')
    .replace(/^./, (c) => c.toUpperCase())
    .trim();

/**
 * Walk `schema.params` and emit UI-ready field descriptors, one per parameter.
 *
 * @param {object} schema  a `defineSchema()` result or a raw plain params object
 * @param {object} [options.catalogs]  `{ material: string[], propellant: string[] }`
 * @returns {Array<{key,label,description,type,unit,displayUnit,min,max,displayMin,displayMax,defaultValue,options,catalog}>}
 */
export function buildSchemaFields(schema, { catalogs = {} } = {}) {
  const normSchema = normalizeParams(schema, 'buildSchemaFields');
  const resolvedCatalogs = Object.freeze({ ...getDefaultCatalogs(), ...catalogs });
  const fields = [];
  for (const key of normSchema.keys) {
    const spec = normSchema.params[key];
    const isNumeric = spec.type === 'number' || spec.type === 'integer';
    const siDefault = spec.default !== undefined ? spec.default : null;
    const displayDefault =
      siDefault !== null && isNumeric && spec.display ? toDisplay(normSchema, key, siDefault) : siDefault;
    const displayMin =
      isNumeric && spec.min !== null && spec.min !== undefined && spec.display
        ? toDisplay(normSchema, key, spec.min)
        : spec.min ?? null;
    const displayMax =
      isNumeric && spec.max !== null && spec.max !== undefined && spec.display
        ? toDisplay(normSchema, key, spec.max)
        : spec.max ?? null;
    const options =
      spec.type === 'enum'
        ? Object.freeze([...spec.values])
        : spec.type === 'ref'
          ? Object.freeze([...(resolvedCatalogs[spec.catalog] ?? [])])
          : null;
    fields.push(Object.freeze({
      key,
      label: spec.label ?? humanizeKey(key),
      description: spec.description ?? '',
      type: spec.type ?? 'number',
      unit: spec.unit ?? '-',
      displayUnit: spec.display ?? spec.unit ?? '-',
      min: spec.min ?? null,
      max: spec.max ?? null,
      displayMin,
      displayMax,
      defaultValue: displayDefault,
      options,
      catalog: spec.catalog ?? null,
    }));
  }
  return Object.freeze(fields);
}

/**
 * Validate raw (possibly display-unit) parameter values against a structure definition's schema.
 *
 * @param {object} definition  part structure definition (with `.params`)
 * @param {object} rawValues  raw input values (numbers or {value,unit} quantities)
 * @param {object} [options.useDisplayUnits=false]  convert display units to SI via fromDisplay
 * @returns {{ ok, values, errors }}
 */
export function validatePartParams(definition, rawValues, { useDisplayUnits = false } = {}) {
  if (!isObject(definition) || !isObject(definition.params)) {
    return { ok: false, values: undefined, errors: [{ path: 'definition', code: 'bad_schema', message: 'definition.params must be a parameter schema object' }] };
  }
  const normSchema = normalizeParams(definition.params, `validatePartParams("${definition.id}")`);
  const input = { ...rawValues };
  if (useDisplayUnits) {
    for (const key of normSchema.keys) {
      const spec = normSchema.params[key];
      const isNumeric = spec.type === 'number' || spec.type === 'integer';
      if (isNumeric && input[key] !== undefined && spec.display) {
        try {
          input[key] = fromDisplay(normSchema, key, input[key]);
        } catch {
          // Leave as-is; validateParams will report the error.
        }
      }
    }
  }
  const resolveRef = (catalogName, id) => {
    const materialOK = resolveMaterialRef(catalogName, id);
    if (materialOK !== undefined) return materialOK;
    const propellantOK = resolvePropellantRef(catalogName, id);
    if (propellantOK !== undefined) return propellantOK;
    return undefined;
  };
  const result = validateParams(normSchema, input, { resolveRef, path: `params` });
  if (!result.ok) {
    return { ok: false, values: undefined, errors: result.errors.map((e) => ({ path: e.path, code: e.code, message: e.message })) };
  }
  return { ok: true, values: Object.freeze({ ...result.values }), errors: [] };
}

/**
 * Preview a structure's mass properties from parameter values without throwing on invalid input.
 *
 * @param {object} definition  part structure definition (with `.params`)
 * @param {object} paramValues  validated SI parameter values
 * @returns {{ ok, massKg, centerOfMass, dimensions, layers, errors }}
 */
export function previewPartMass(definition, paramValues) {
  if (!isObject(definition) || !isObject(definition.params)) {
    return { ok: false, massKg: 0, centerOfMass: [0, 0, 0], dimensions: {}, layers: [], errors: [{ path: 'definition', code: 'bad_schema', message: 'definition.params must be a parameter schema object' }] };
  }
  const normSchema = normalizeParams(definition.params, `previewPartMass("${definition.id}")`);
  const input = {};
  for (const key of normSchema.keys) {
    const spec = normSchema.params[key];
    if (Object.hasOwn(paramValues, key)) input[key] = paramValues[key];
    else if (Object.hasOwn(spec, 'default')) input[key] = spec.default;
  }
  let built;
  try {
    built = buildStructure(definition, input, {});
  } catch (error) {
    return { ok: false, massKg: 0, centerOfMass: [0, 0, 0], dimensions: {}, layers: [], errors: [{ path: 'preview', code: 'validation_failed', message: String(error?.message ?? error) }] };
  }
  const props = built.properties;
  const massKg = Number.isFinite(props?.mass) ? props.mass : 0;
  const centroidZ = Number.isFinite(props?.centroidZ) ? props.centroidZ : 0;
  const dimensions = {};
  if (Number.isFinite(props?.mass)) dimensions.massKg = massKg;
  if (Number.isFinite(built?.params?.length)) dimensions.lengthM = built.params.length;
  if (Number.isFinite(built?.params?.radius)) dimensions.radiusM = built.params.radius;
  if (Number.isFinite(built?.params?.cylinderLength)) dimensions.cylinderLengthM = built.params.cylinderLength;
  if (Number.isFinite(built?.params?.ogiveLength)) dimensions.ogiveLengthM = built.params.ogiveLength;
  if (Number.isFinite(built?.params?.legLength)) dimensions.legLengthM = built.params.legLength;
  if (Number.isFinite(built?.params?.outerDiameter)) dimensions.outerDiameterM = built.params.outerDiameter;
  if (Number.isFinite(built?.params?.aftRadius)) dimensions.aftRadiusM = built.params.aftRadius;
  if (Number.isFinite(built?.params?.forwardRadius)) dimensions.forwardRadiusM = built.params.forwardRadius;
  const layers = [];
  try {
    const report = built.massReport ? built.massReport() : null;
    if (report && report.layers && Array.isArray(report.layers.items)) {
      for (const item of report.layers.items) {
        if (!isObject(item)) continue;
        layers.push(Object.freeze({
          name: item.name ?? '',
          massKg: Number.isFinite(item.massKg) ? item.massKg : 0,
          centroidZ: Number.isFinite(item.centroidZ) ? item.centroidZ : 0,
        }));
      }
    }
  } catch {
    // Layer introspection is best-effort only.
  }
  return Object.freeze({
    ok: true,
    massKg,
    centerOfMass: Object.freeze([0, 0, centroidZ]),
    dimensions: Object.freeze(dimensions),
    layers: Object.freeze(layers),
    errors: [],
  });
}
