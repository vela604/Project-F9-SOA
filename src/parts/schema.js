// Parameter schema and validation (Plan §4.3).
//
// A schema describes a set of named values: its unit, allowed range and default. It is plain
// data, so part types, materials and propellants all describe themselves the same way and are
// checked by the same code. Nothing here knows about any particular part.
//
// Conventions
//   - Stored values are SI. A parameter's `unit` must be the SI unit of its dimension
//     ("m", "kg", "Pa", "K", ...). `min`/`max`/`default` are SI too.
//   - `display` is an optional second unit of the same dimension for the edges (UI, data
//     files). `toDisplay` / `fromDisplay` convert; the core never sees display values.
//   - Input values may be a bare number (already SI) or a quantity { value, unit } in any
//     unit of the right dimension; validation converts quantities to SI.
//   - Number and integer parameters must declare finite `min` and `max` (inclusive unless
//     `minExclusive` / `maxExclusive` is set). Unbounded numbers are not allowed on purpose.
//   - Validation never throws on bad data: it returns { ok, errors, values }. Each error is
//     { path, code, message }; messages are written for people ("params.diameter: 0.2 m is
//     below the minimum of 0.5 m"). `resolveParams` / `defineSchema` are the throwing forms.
//
// Parameter spec fields
//   type          'number' (default) | 'integer' | 'boolean' | 'enum' | 'ref'
//   unit          number: required SI unit symbol ('-' = dimensionless). integer: always '-'.
//   display       number: optional edge unit of the same dimension
//   min, max      number/integer: required, finite
//   minExclusive, maxExclusive   booleans
//   default       optional; a parameter without one is required
//   values        enum: non-empty list of distinct strings
//   catalog       ref: name of the catalog the id must exist in (e.g. a materials catalog)
//   label, description   optional text for UIs

import { DEFAULTS, G0 } from '../config/constants.js';
import * as U from '../config/units.js';

// ---------------------------------------------------------------------------- small helpers

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Short, readable form of any value for error messages. */
export function show(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return 'an array';
  if (isPlainObject(value)) return 'an object';
  return String(value);
}

const SIGNIFICANT_DIGITS = 6;

function fmt(x) {
  return Number.isFinite(x) ? String(Number(x.toPrecision(SIGNIFICANT_DIGITS))) : String(x);
}

function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = row;
  }
  return prev[b.length];
}

/** The candidate that looks like a typo of `name`, or null. */
export function closestMatch(name, candidates) {
  const lower = String(name).toLowerCase();
  let best = null;
  let bestDistance = Infinity;
  for (const candidate of candidates) {
    const d = editDistance(lower, String(candidate).toLowerCase());
    if (d < bestDistance) {
      best = candidate;
      bestDistance = d;
    }
  }
  return best !== null && bestDistance <= Math.ceil(lower.length / 3) ? best : null;
}

export const didYouMean = (name, candidates) => {
  const near = closestMatch(name, candidates);
  return near === null ? '' : `; did you mean "${near}"?`;
};

// ---------------------------------------------------------------------------- errors

export function formatErrors(errors) {
  return errors.map((e) => `  - ${e.message}`).join('\n');
}

export class ValidationError extends Error {
  /** @param subject what was being checked, e.g. 'part definition "tank-a"'. */
  constructor(subject, errors) {
    super(`${subject} is invalid:\n${formatErrors(errors)}`);
    this.name = 'ValidationError';
    this.code = 'validation_failed';
    this.errors = Object.freeze(errors.map((e) => Object.freeze({ ...e })));
  }
}

// ---------------------------------------------------------------------------- units

const MILLI = 1e-3;
const CENTI = 1e-2;
const KILO = 1e3;
const MEGA = 1e6;
const GIGA = 1e9;

const lin = (symbol, dimension, factor, si = false) => ({ symbol, dimension, factor, si });

/**
 * Unit table: symbol -> { symbol, dimension, toSI(v), fromSI(v) } plus one SI symbol per
 * dimension. An entry is linear ({ factor }) or offset ({ toSI, fromSI }, e.g. Celsius).
 * `si: true` marks the SI unit of a dimension (factor must be 1).
 */
export function createUnitTable(entries) {
  if (!Array.isArray(entries)) throw new TypeError('unit entries must be an array');

  const bySymbol = new Map();
  const siByDimension = new Map();
  const dimensions = new Set();
  const frozenEntries = [];

  for (const raw of entries) {
    if (!isPlainObject(raw)) throw new TypeError('each unit entry must be a plain object');

    const { symbol, dimension } = raw;
    if (typeof symbol !== 'string' || symbol === '') throw new TypeError('unit symbol must be a non-empty string');
    if (typeof dimension !== 'string' || dimension === '') {
      throw new TypeError(`unit "${symbol}": dimension must be a non-empty string`);
    }
    if (bySymbol.has(symbol)) throw new RangeError(`unit "${symbol}" is defined twice`);
    if (raw.si !== undefined && typeof raw.si !== 'boolean') {
      throw new TypeError(`unit "${symbol}": si must be a boolean when provided`);
    }

    const hasFactor = Object.hasOwn(raw, 'factor');
    const linear = typeof raw.factor === 'number';
    if (hasFactor && !linear) {
      throw new TypeError(`unit "${symbol}": factor must be a number when provided`);
    }
    if (linear && (Object.hasOwn(raw, 'toSI') || Object.hasOwn(raw, 'fromSI'))) {
      throw new TypeError(`unit "${symbol}": use either factor or toSI/fromSI, not both`);
    }
    if (linear && !(Number.isFinite(raw.factor) && raw.factor > 0)) {
      throw new RangeError(`unit "${symbol}": factor must be a finite number > 0`);
    }
    if (!linear && (typeof raw.toSI !== 'function' || typeof raw.fromSI !== 'function')) {
      throw new TypeError(`unit "${symbol}": give a factor, or both toSI and fromSI`);
    }

    // Snapshot the descriptor and capture the factor. Neither later mutation of the caller's
    // object nor mutation through table.entries can change an already-created unit table.
    const descriptor = linear
      ? { symbol, dimension, factor: raw.factor, ...(raw.si === true ? { si: true } : {}) }
      : { symbol, dimension, toSI: raw.toSI, fromSI: raw.fromSI };
    const frozenDescriptor = Object.freeze(descriptor);
    frozenEntries.push(frozenDescriptor);

    if (raw.si === true) {
      if (!linear || raw.factor !== 1) throw new RangeError(`unit "${symbol}": an SI unit must have factor 1`);
      if (siByDimension.has(dimension)) throw new RangeError(`dimension "${dimension}" has two SI units`);
      siByDimension.set(dimension, symbol);
    }

    dimensions.add(dimension);
    const factor = raw.factor;
    bySymbol.set(
      symbol,
      Object.freeze({
        symbol,
        dimension,
        toSI: linear ? (value) => value * factor : raw.toSI,
        fromSI: linear ? (value) => value / factor : raw.fromSI,
      }),
    );
  }

  for (const dimension of dimensions) {
    if (!siByDimension.has(dimension)) throw new RangeError(`dimension "${dimension}" has no SI unit (si: true)`);
  }

  return Object.freeze({
    entries: Object.freeze(frozenEntries),
    unit: (symbol) => bySymbol.get(symbol),
    siUnit: (dimension) => siByDimension.get(dimension),
    symbols: () => [...bySymbol.keys()],
  });
}

/** New table = `table` plus `entries`. */
export function extendUnits(table, entries) {
  if (!table || !Array.isArray(table.entries)) {
    throw new TypeError('table must be a unit table created by createUnitTable()');
  }
  if (!Array.isArray(entries)) throw new TypeError('additional unit entries must be an array');
  return createUnitTable([...table.entries, ...entries]);
}

export const DEFAULT_UNITS = createUnitTable([
  lin('-', 'dimensionless', 1, true),
  lin('%', 'dimensionless', CENTI),

  lin('m', 'length', U.M, true),
  lin('mm', 'length', MILLI * U.M),
  lin('cm', 'length', CENTI * U.M),
  lin('km', 'length', U.KM),
  lin('in', 'length', U.FT / 12),
  lin('ft', 'length', U.FT),
  lin('nmi', 'length', U.NMI),

  lin('kg', 'mass', U.KG, true),
  lin('g', 'mass', MILLI * U.KG),
  lin('t', 'mass', U.TONNE),
  lin('lb', 'mass', U.LB),

  lin('s', 'time', U.SEC, true),
  lin('ms', 'time', MILLI * U.SEC),
  lin('min', 'time', U.MINUTE),
  lin('h', 'time', U.HOUR),
  lin('d', 'time', U.DAY),

  lin('rad', 'angle', U.RAD, true),
  lin('deg', 'angle', U.DEG),
  lin('rev', 'angle', U.REV),

  lin('m/s', 'speed', 1, true),
  lin('km/s', 'speed', U.KM / U.SEC),
  lin('kn', 'speed', U.KNOT),
  lin('ft/s', 'speed', U.FT / U.SEC),

  lin('m/s2', 'acceleration', 1, true),
  lin('g0', 'acceleration', G0),

  lin('N', 'force', U.N, true),
  lin('kN', 'force', U.KN),
  lin('MN', 'force', U.MN),
  lin('lbf', 'force', U.LBF),

  lin('Pa', 'pressure', U.PA, true),
  lin('kPa', 'pressure', U.KPA),
  lin('MPa', 'pressure', U.MPA),
  lin('GPa', 'pressure', GIGA * U.PA),
  lin('bar', 'pressure', U.BAR),
  lin('atm', 'pressure', U.ATM),
  lin('psi', 'pressure', U.PSI),

  lin('K', 'temperature', 1, true),
  { symbol: 'degC', dimension: 'temperature', toSI: U.celsiusToKelvin, fromSI: U.kelvinToCelsius },

  lin('kg/m3', 'density', 1, true),
  lin('g/cm3', 'density', KILO),

  lin('m2', 'area', 1, true),
  lin('cm2', 'area', CENTI * CENTI),

  lin('m3', 'volume', 1, true),
  lin('L', 'volume', MILLI),

  lin('kg/s', 'massFlow', 1, true),

  lin('J/(kg*K)', 'specificHeat', 1, true),
  lin('kJ/(kg*K)', 'specificHeat', KILO),

  lin('W/(m*K)', 'thermalConductivity', 1, true),

  lin('W', 'power', 1, true),
  lin('kW', 'power', KILO),
  lin('MW', 'power', MEGA),

  lin('W/m2', 'heatFlux', 1, true),
  lin('kW/m2', 'heatFlux', KILO),
  lin('MW/m2', 'heatFlux', MEGA),

  lin('J', 'energy', 1, true),
  lin('kJ', 'energy', KILO),
  lin('MJ', 'energy', MEGA),
]);

// ---------------------------------------------------------------------------- schema definition

const KEY_PATTERN = /^[A-Za-z][A-Za-z0-9]*$/;
const CATALOG_PATTERN = /^[a-z][a-z0-9]*(?:[-_.][a-z0-9]+)*$/;
const COMMON_FIELDS = ['type', 'label', 'description'];
const APPLICABLE = Object.freeze({
  number: [...COMMON_FIELDS, 'unit', 'display', 'min', 'max', 'minExclusive', 'maxExclusive', 'default'],
  integer: [...COMMON_FIELDS, 'unit', 'min', 'max', 'minExclusive', 'maxExclusive', 'default'],
  boolean: [...COMMON_FIELDS, 'default'],
  enum: [...COMMON_FIELDS, 'values', 'default'],
  ref: [...COMMON_FIELDS, 'catalog', 'default'],
});
const ALL_FIELDS = [...new Set(Object.values(APPLICABLE).flat())];
const DIMENSIONLESS = 'dimensionless';

const SCHEMA_UNITS = new WeakMap(); // schema -> unit table it was defined with
const NOT_OK = Object.freeze({ ok: false });
const okValue = (value) => ({ ok: true, value });

export function isSchema(value) {
  return value !== null && typeof value === 'object' && SCHEMA_UNITS.has(value);
}

function unitsOfSchema(schema) {
  const units = SCHEMA_UNITS.get(schema);
  if (!units) throw new TypeError('not a schema: build it with defineSchema() or checkSchemaSpec()');
  return units;
}

/** "12 m (39.3701 ft)": SI value with its unit, plus the display unit when one is declared. */
function describe(spec, si, units) {
  const unit = spec.unit === '-' ? '' : ` ${spec.unit}`;
  const base = `${fmt(si)}${unit}`;
  if (!spec.display) return base;
  return `${base} (${fmt(units.unit(spec.display).fromSI(si))} ${spec.display})`;
}

function checkNumber(spec, raw, path, ctx, fail) {
  const { units } = ctx;
  let value = raw;
  let converted = false;

  if (isPlainObject(raw)) {
    const shape = `{ "value": <number>, "unit": "${spec.display ?? spec.unit}" }`;
    if (Object.keys(raw).length !== 2 || !Object.hasOwn(raw, 'value') || typeof raw.unit !== 'string') {
      fail(path, 'bad_quantity', `${path}: a quantity must be written ${shape}`);
      return NOT_OK;
    }
    const entry = units.unit(raw.unit);
    if (!entry) {
      fail(path, 'unknown_unit', `${path}: unknown unit "${raw.unit}"${didYouMean(raw.unit, units.symbols())}`);
      return NOT_OK;
    }
    if (entry.dimension !== spec.dimension) {
      fail(
        path,
        'unit_mismatch',
        `${path}: unit "${raw.unit}" measures ${entry.dimension}, but this parameter is ${spec.dimension} (${spec.unit})`,
      );
      return NOT_OK;
    }
    if (typeof raw.value !== 'number') {
      fail(path, 'not_a_number', `${path}: quantity value must be a number, got ${show(raw.value)}`);
      return NOT_OK;
    }
    value = entry.toSI(raw.value);
    converted = true;
  }

  if (typeof value !== 'number' || Number.isNaN(value)) {
    fail(path, 'not_a_number', `${path}: expected a number but got ${show(raw)}`);
    return NOT_OK;
  }
  if (!Number.isFinite(value)) {
    fail(path, 'not_finite', `${path}: must be a finite number, got ${value}`);
    return NOT_OK;
  }
  if (spec.type === 'integer' && !Number.isSafeInteger(value)) {
    fail(path, 'not_integer', `${path}: must be a whole number, got ${fmt(value)}`);
    return NOT_OK;
  }

  // A converted quantity sitting on a bound within rounding error counts as on the bound.
  if (converted) {
    const near = (a, b) => Math.abs(a - b) <= DEFAULTS.tolerance.relative * Math.max(Math.abs(a), Math.abs(b));
    if (near(value, spec.min)) value = spec.min;
    else if (near(value, spec.max)) value = spec.max;
  }

  const lowBad = spec.minExclusive ? value <= spec.min : value < spec.min;
  const highBad = spec.maxExclusive ? value >= spec.max : value > spec.max;
  if (lowBad) {
    const bound = describe(spec, spec.min, units);
    fail(
      path,
      'below_min',
      `${path}: ${describe(spec, value, units)} ${spec.minExclusive ? 'must be greater than' : 'is below the minimum of'} ${bound}`,
    );
    return NOT_OK;
  }
  if (highBad) {
    const bound = describe(spec, spec.max, units);
    fail(
      path,
      'above_max',
      `${path}: ${describe(spec, value, units)} ${spec.maxExclusive ? 'must be less than' : 'is above the maximum of'} ${bound}`,
    );
    return NOT_OK;
  }
  return okValue(value);
}

/** Check one raw value against one normalized spec. Returns { ok, value } (value is SI). */
function checkValue(spec, raw, path, ctx, fail) {
  switch (spec.type) {
    case 'number':
    case 'integer':
      return checkNumber(spec, raw, path, ctx, fail);
    case 'boolean':
      if (typeof raw === 'boolean') return okValue(raw);
      fail(path, 'not_boolean', `${path}: must be true or false, got ${show(raw)}`);
      return NOT_OK;
    case 'enum':
      if (typeof raw === 'string' && spec.values.includes(raw)) return okValue(raw);
      fail(path, 'not_in_enum', `${path}: ${show(raw)} is not allowed; choose one of ${spec.values.join(', ')}`);
      return NOT_OK;
    default: {
      // 'ref'
      if (typeof raw !== 'string' || raw === '') {
        fail(path, 'not_a_string', `${path}: must be an id string, got ${show(raw)}`);
        return NOT_OK;
      }
      if (ctx.skipRefs) return okValue(raw);
      const found = typeof ctx.resolveRef === 'function' ? ctx.resolveRef(spec.catalog, raw) : undefined;
      if (found === undefined) {
        fail(path, 'no_catalog', `${path}: cannot check "${raw}": no "${spec.catalog}" catalog is available`);
        return NOT_OK;
      }
      if (!found) {
        fail(path, 'unknown_ref', `${path}: there is no ${spec.catalog} with id "${raw}"`);
        return NOT_OK;
      }
      return okValue(raw);
    }
  }
}

function normalizeSpec(key, raw, p, units, fail) {
  if (!isPlainObject(raw)) {
    fail(p, 'bad_spec', `${p}: must be an object such as { unit: "m", min: 0.5, max: 10 }`);
    return null;
  }
  let ok = true;
  const bad = (field, code, message) => {
    ok = false;
    fail(`${p}.${field}`, code, `${p}.${field}: ${message}`);
  };

  const type = raw.type === undefined ? 'number' : raw.type;
  if (!Object.hasOwn(APPLICABLE, type)) {
    bad('type', 'bad_type', `must be one of ${Object.keys(APPLICABLE).join(', ')}, got ${show(raw.type)}`);
    return null;
  }
  for (const field of Object.keys(raw)) {
    if (!ALL_FIELDS.includes(field)) {
      bad(field, 'unknown_field', `unknown field${didYouMean(field, ALL_FIELDS)}`);
    } else if (!APPLICABLE[type].includes(field)) {
      bad(field, 'not_applicable', `does not apply to ${type} parameters`);
    }
  }
  for (const field of ['label', 'description']) {
    if (raw[field] !== undefined && typeof raw[field] !== 'string') bad(field, 'bad_text', 'must be a string');
  }

  const out = { key, type };
  if (typeof raw.label === 'string') out.label = raw.label;
  if (typeof raw.description === 'string') out.description = raw.description;

  if (type === 'number' || type === 'integer') {
    const unit = type === 'integer' && raw.unit === undefined ? '-' : raw.unit;
    let entry;
    if (typeof unit !== 'string' || unit === '') {
      bad('unit', 'missing_unit', 'required; write "-" for a dimensionless value');
    } else if (!(entry = units.unit(unit))) {
      bad('unit', 'unknown_unit', `unknown unit "${unit}"${didYouMean(unit, units.symbols())}`);
    } else {
      const si = units.siUnit(entry.dimension);
      if (unit !== si) {
        bad('unit', 'not_si', `"${unit}" is not the SI unit for ${entry.dimension}; declare "${si}" and set display: "${unit}"`);
      } else if (type === 'integer' && entry.dimension !== DIMENSIONLESS) {
        bad('unit', 'bad_unit', 'integer parameters are counts and must be dimensionless ("-")');
      } else {
        out.unit = unit;
        out.dimension = entry.dimension;
      }
    }
    if (raw.display !== undefined) {
      const shown = typeof raw.display === 'string' ? units.unit(raw.display) : undefined;
      if (!shown) bad('display', 'unknown_unit', `unknown unit ${show(raw.display)}${didYouMean(String(raw.display), units.symbols())}`);
      else if (out.dimension && shown.dimension !== out.dimension) {
        bad('display', 'unit_mismatch', `"${raw.display}" measures ${shown.dimension}, not ${out.dimension}`);
      } else out.display = raw.display;
    }
    for (const bound of ['min', 'max']) {
      if (typeof raw[bound] !== 'number' || !Number.isFinite(raw[bound])) {
        bad(bound, 'bad_bound', `required finite number, got ${show(raw[bound])}`);
      } else out[bound] = raw[bound];
    }
    for (const flag of ['minExclusive', 'maxExclusive']) {
      if (raw[flag] !== undefined && typeof raw[flag] !== 'boolean') bad(flag, 'bad_flag', 'must be true or false');
      else if (raw[flag] === true) out[flag] = true;
    }
    if (out.min !== undefined && out.max !== undefined) {
      if (out.min > out.max) bad('min', 'bad_range', `min (${fmt(out.min)}) is greater than max (${fmt(out.max)})`);
      else if (out.min === out.max && (out.minExclusive || out.maxExclusive)) {
        bad('min', 'bad_range', 'min equals max, so neither bound can be exclusive');
      }
    }
  } else if (type === 'enum') {
    const { values } = raw;
    const valid =
      Array.isArray(values) &&
      values.length > 0 &&
      values.every((v) => typeof v === 'string' && v !== '') &&
      new Set(values).size === values.length;
    if (!valid) bad('values', 'bad_values', 'required: a non-empty list of distinct, non-empty strings');
    else out.values = Object.freeze([...values]);
  } else if (type === 'ref') {
    if (typeof raw.catalog !== 'string' || !CATALOG_PATTERN.test(raw.catalog)) {
      bad('catalog', 'bad_catalog', `required catalog name such as "material", got ${show(raw.catalog)}`);
    } else out.catalog = raw.catalog;
  }

  if (!ok) return null;

  if (raw.default !== undefined) {
    let defaultOk = true;
    const result = checkValue(out, raw.default, `${p}.default`, { units, skipRefs: true }, (...args) => {
      defaultOk = false;
      fail(...args);
    });
    if (!defaultOk) return null;
    out.default = result.value;
  }
  return Object.freeze(out);
}

/**
 * Check a schema definition without throwing.
 * @returns {{ errors: object[], schema: object|null }} schema is null when errors is not empty
 */
export function checkSchemaSpec(spec, { units = DEFAULT_UNITS, path = 'params' } = {}) {
  const errors = [];
  const fail = (p, code, message) => errors.push({ path: p, code, message });
  if (isSchema(spec)) return { errors, schema: spec };
  if (!isPlainObject(spec)) {
    fail(path, 'bad_schema', `${path}: must be an object mapping parameter names to specs`);
    return { errors, schema: null };
  }
  const params = {};
  for (const [key, raw] of Object.entries(spec)) {
    const p = `${path}.${key}`;
    if (!KEY_PATTERN.test(key)) {
      fail(p, 'bad_key', `${p}: parameter names are letters and digits and start with a letter`);
      continue;
    }
    const normalized = normalizeSpec(key, raw, p, units, fail);
    if (normalized) params[key] = normalized;
  }
  if (errors.length > 0) return { errors, schema: null };
  const schema = Object.freeze({ params: Object.freeze(params), keys: Object.freeze(Object.keys(params)) });
  SCHEMA_UNITS.set(schema, units);
  return { errors, schema };
}

/** Like checkSchemaSpec but throws ValidationError and returns the schema. */
export function defineSchema(spec, options = {}) {
  const { errors, schema } = checkSchemaSpec(spec, options);
  if (!schema) throw new ValidationError(options.subject ?? 'schema', errors);
  return schema;
}

// ---------------------------------------------------------------------------- validation

/**
 * Validate `input` (an object of raw values) against `schema`.
 * Options: units (table, default DEFAULT_UNITS), resolveRef(catalog, id) -> true | false |
 * undefined (undefined = no such catalog), partial (check only the keys present: no defaults
 * applied, no required-key errors), path (prefix for error paths, default 'params').
 * @returns {{ ok: boolean, errors: object[], values: object|undefined }} values: frozen, SI,
 *   defaults applied; undefined when not ok.
 */
export function validateParams(schema, input, options = {}) {
  const units = options.units ?? unitsOfSchema(schema);
  const path = options.path ?? 'params';
  const errors = [];
  const fail = (p, code, message) => errors.push({ path: p, code, message });
  const ctx = { units, resolveRef: options.resolveRef };

  if (!isPlainObject(input)) {
    fail(path, 'not_an_object', `${path}: must be an object of parameter values, got ${show(input)}`);
    return { ok: false, errors, values: undefined };
  }

  const values = {};
  for (const key of schema.keys) {
    const spec = schema.params[key];
    const p = `${path}.${key}`;
    if (input[key] !== undefined && Object.hasOwn(input, key)) {
      const result = checkValue(spec, input[key], p, ctx, fail);
      if (result.ok) values[key] = result.value;
    } else if (options.partial) {
      continue;
    } else if (Object.hasOwn(spec, 'default')) {
      values[key] = spec.default;
    } else {
      fail(p, 'missing', `${p}: required${requirementHint(spec, units)}`);
    }
  }
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(schema.params, key)) {
      fail(`${path}.${key}`, 'unknown_param', `${path}.${key}: unknown parameter${didYouMean(key, schema.keys)}`);
    }
  }
  const ok = errors.length === 0;
  return { ok, errors, values: ok ? Object.freeze(values) : undefined };
}

function requirementHint(spec, units) {
  if (spec.type === 'number' || spec.type === 'integer') {
    return ` (${describe(spec, spec.min, units)} to ${describe(spec, spec.max, units)})`;
  }
  if (spec.type === 'enum') return ` (one of ${spec.values.join(', ')})`;
  if (spec.type === 'ref') return ` (a ${spec.catalog} id)`;
  return '';
}

/** Throwing form of validateParams. Returns the SI values. */
export function resolveParams(schema, input, options = {}) {
  const result = validateParams(schema, input, options);
  if (!result.ok) throw new ValidationError(options.subject ?? 'parameters', result.errors);
  return result.values;
}

/** Check that every default of a schema satisfies its references (needs a resolver). */
export function checkDefaults(schema, options = {}) {
  const units = options.units ?? unitsOfSchema(schema);
  const path = options.path ?? 'params';
  const errors = [];
  const fail = (p, code, message) => errors.push({ path: p, code, message });
  for (const key of schema.keys) {
    const spec = schema.params[key];
    if (spec.type === 'ref' && Object.hasOwn(spec, 'default')) {
      checkValue(spec, spec.default, `${path}.${key}.default`, { units, resolveRef: options.resolveRef }, fail);
    }
  }
  return errors;
}

// ---------------------------------------------------------------------------- edge conversion

function numericSpec(schema, key) {
  const spec = Object.hasOwn(schema.params, key) ? schema.params[key] : undefined;
  if (!spec) throw new RangeError(`unknown parameter "${key}"${didYouMean(key, schema.keys)}`);
  if (spec.type !== 'number' && spec.type !== 'integer') throw new TypeError(`parameter "${key}" is not numeric`);
  return spec;
}

/** SI value of parameter `key` -> its display unit (SI itself when none is declared). */
export function toDisplay(schema, key, si) {
  const spec = numericSpec(schema, key);
  return spec.display ? unitsOfSchema(schema).unit(spec.display).fromSI(si) : si;
}

/** Display-unit value of parameter `key` -> SI. */
export function fromDisplay(schema, key, shown) {
  const spec = numericSpec(schema, key);
  return spec.display ? unitsOfSchema(schema).unit(spec.display).toSI(shown) : shown;
}
