// Generic, data-driven registry for part definitions (Plan §4.3).
// The registry owns immutable snapshots; parameter values are validated by schema.js.
// It deliberately knows no specific part IDs, kinds, capabilities, or vehicle roles.

import {
  DEFAULT_UNITS,
  ValidationError,
  defineSchema,
  isPlainObject,
  isSchema,
  validateParams,
} from './schema.js';

function definitionError(subject, errors) {
  throw new ValidationError(subject, errors);
}

function cloneAndFreeze(value, path, seen = new WeakMap(), active = new WeakSet(), allowFunctions = false) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`${path}: numbers must be finite`);
    return value;
  }
  // Behaviour functions are permitted only inside the optional `module` extension.
  if (typeof value === 'function' && allowFunctions) return value;
  if (typeof value !== 'object' || value === undefined) {
    throw new TypeError(`${path}: must contain JSON-like data${typeof value === 'undefined' ? ' (undefined is not allowed)' : ''}`);
  }
  if (!Array.isArray(value) && !isPlainObject(value)) {
    throw new TypeError(`${path}: must be a plain object or array, got ${value.constructor?.name ?? 'object'}`);
  }
  if (active.has(value)) throw new TypeError(`${path}: circular references are not allowed`);
  if (seen.has(value)) return seen.get(value);

  const copy = Array.isArray(value)
    ? []
    : Object.create(Object.getPrototypeOf(value) === null ? null : Object.prototype);
  seen.set(value, copy);
  active.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (!Object.hasOwn(value, i)) throw new TypeError(`${path}[${i}]: sparse arrays are not allowed`);
      copy.push(cloneAndFreeze(value[i], `${path}[${i}]`, seen, active, allowFunctions));
    }
  } else {
    for (const [key, child] of Object.entries(value)) {
      Object.defineProperty(copy, key, {
        value: cloneAndFreeze(child, `${path}.${key}`, seen, active, allowFunctions),
        enumerable: true,
        configurable: false,
        writable: false,
      });
    }
  }

  active.delete(value);
  return Object.freeze(copy);
}

function normalizeDefinition(definition, units) {
  if (!isPlainObject(definition)) {
    definitionError('part definition', [{
      path: 'part',
      code: 'not_an_object',
      message: 'part: definition must be a plain object',
    }]);
  }

  const errors = [];
  const requiredText = ['id', 'name', 'kind'];
  for (const field of requiredText) {
    const value = definition[field];
    if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) {
      errors.push({
        path: `part.${field}`,
        code: 'bad_field',
        message: `part.${field}: must be a non-empty string without leading or trailing whitespace`,
      });
    }
  }
  if (!Object.hasOwn(definition, 'params')) {
    errors.push({
      path: 'part.params',
      code: 'missing',
      message: 'part.params: required parameter schema is missing',
    });
  } else if (!isSchema(definition.params) && !isPlainObject(definition.params)) {
    errors.push({
      path: 'part.params',
      code: 'bad_schema',
      message: 'part.params: must be a parameter schema object created by defineSchema() or a plain schema specification',
    });
  }
  if (errors.length > 0) definitionError('part definition', errors);

  const subject = `part definition "${definition.id}"`;
  const params = isSchema(definition.params)
    ? definition.params
    : defineSchema(definition.params, { units, subject: `${subject} parameter schema` });

  const normalized = {};
  for (const [key, value] of Object.entries(definition)) {
    if (key === 'params') continue;
    normalized[key] = cloneAndFreeze(value, `${subject}.${key}`, new WeakMap(), new WeakSet(), key === 'module');
  }
  normalized.params = params;
  return Object.freeze(normalized);
}

/**
 * Create an isolated registry for part definitions.
 *
 * A definition requires `id`, `name`, `kind`, and `params`. `params` may be a raw
 * parameter-spec object or a schema created by defineSchema(). Other definition fields
 * remain data-driven JSON-like metadata (for example geometry, mass, attach, and
 * capabilities) and are preserved without imposing future S06/S07 structures here.
 *
 * Methods:
 *   register(definition) -> immutable normalized definition; duplicate IDs throw.
 *   get(id) -> definition or undefined.
 *   validate(id, parameterValues, options?) -> schema validation result.
 */
export function createPartRegistry({ units = DEFAULT_UNITS, resolveRef } = {}) {
  if (!units || typeof units.unit !== 'function' || typeof units.siUnit !== 'function') {
    throw new TypeError('registry: units must be a unit table created by createUnitTable()');
  }
  if (resolveRef !== undefined && typeof resolveRef !== 'function') {
    throw new TypeError('registry: resolveRef must be a function when provided');
  }

  const definitions = new Map();

  function register(definition) {
    if (isPlainObject(definition) && typeof definition.id === 'string' && definitions.has(definition.id)) {
      throw new RangeError(`part id "${definition.id}" is already registered`);
    }
    const normalized = normalizeDefinition(definition, units);
    definitions.set(normalized.id, normalized);
    return normalized;
  }

  function get(id) {
    return definitions.get(id);
  }

  function validate(id, parameterValues, options = {}) {
    const definition = definitions.get(id);
    if (!definition) {
      return {
        ok: false,
        errors: [{
          path: 'partId',
          code: 'unknown_part',
          message: `partId: no part with id ${String(id)} is registered`,
        }],
        values: undefined,
      };
    }
    if (!isPlainObject(options)) throw new TypeError('registry.validate: options must be a plain object');
    return validateParams(definition.params, parameterValues, {
      ...options,
      resolveRef: options.resolveRef ?? resolveRef,
    });
  }

  return Object.freeze({
    register,
    get,
    validate,
    has: (id) => definitions.has(id),
    list: () => Object.freeze([...definitions.keys()]),
  });
}
