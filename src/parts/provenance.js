/**
 * Provenance-carrying numbers for engine / actuator / layout data (S07).
 *
 * A `quantity` is a number that says where it came from. Nothing in S07 data is a bare
 * number when it matters physically.
 *
 *   value        number in the DECLARED unit, or null when kind === 'unknown'
 *   unit         symbol from PARTS_UNITS ('-' = dimensionless)
 *   kind         'published'  manufacturer / operator statement (needs source)
 *                'literature' technical paper, handbook, agency report, reputable secondary
 *                'derived'    computed from other quantities (needs derivation.formula + inputs)
 *                'estimate'   an analyst estimate with a stated basis (needs note)
 *                'legacy'     carried over from the old 2D repo, NOT re-verified
 *                'unknown'    not established (value null, `reason` required)
 *   confidence   'low' | 'medium' | 'high'
 *   condition    what the number holds at (version, pressure, throttle ...)
 *   source       URL or citation text (required except for 'unknown')
 *   uncertainty  null | { range: [lo, hi], meaning } | { relative, meaning }
 *   derivation   null | { formula, inputs: [string] }
 *   reason       why unknown / why this is only an estimate
 *   note         free text
 *
 * Consumers decide what they accept: `isUsable(q, { acceptLegacy })` is false for unknown
 * values and, by default, for 'legacy' values (they must be opted into explicitly).
 *
 * Units: PARTS_UNITS extends the schema unit table with tf, angular rate/acceleration and
 * per-second rate units. Conversion to SI is done through the table (no hand-typed factors).
 */

import { G0 } from '../config/constants.js';
import { DEFAULT_UNITS, extendUnits } from './schema.js';

const DEG_TO_RAD = DEFAULT_UNITS.unit('deg').toSI(1);
const TONNE_TO_KG = DEFAULT_UNITS.unit('t').toSI(1);

/** Schema unit table + units needed by S07 (tf, deg/s, deg/s2, 1/s, 1/s2). */
export const PARTS_UNITS = extendUnits(DEFAULT_UNITS, [
  { symbol: 'tf', dimension: 'force', factor: TONNE_TO_KG * G0 }, // metric tonne-force
  { symbol: 'rad/s', dimension: 'angularRate', factor: 1, si: true },
  { symbol: 'deg/s', dimension: 'angularRate', factor: DEG_TO_RAD },
  { symbol: 'rad/s2', dimension: 'angularAcceleration', factor: 1, si: true },
  { symbol: 'deg/s2', dimension: 'angularAcceleration', factor: DEG_TO_RAD },
  { symbol: '1/s', dimension: 'rate', factor: 1, si: true },
  { symbol: '1/s2', dimension: 'rate2', factor: 1, si: true },
]);

export const KINDS = Object.freeze(['published', 'literature', 'derived', 'estimate', 'legacy', 'unknown']);
export const CONFIDENCES = Object.freeze(['low', 'medium', 'high']);
export const DIMENSIONLESS_UNIT = '-';

export class ProvenanceError extends Error {
  constructor(path, message) {
    super(`${path}: ${message}`);
    this.name = 'ProvenanceError';
    this.code = 'bad_quantity';
    this.path = path;
  }
}

function deepFreeze(obj) {
  for (const value of Object.values(obj)) {
    if (value !== null && typeof value === 'object') deepFreeze(value);
  }
  return Object.freeze(obj);
}

const isText = (v) => typeof v === 'string' && v.trim().length > 0;

/** Build and validate one frozen quantity. `path` only improves error messages. */
export function quantity(fields, path = 'quantity') {
  if (fields === null || typeof fields !== 'object') throw new ProvenanceError(path, 'fields must be an object');
  const {
    value = null,
    unit = DIMENSIONLESS_UNIT,
    kind,
    confidence = 'low',
    condition = 'not stated',
    source = null,
    uncertainty = null,
    derivation = null,
    reason = null,
    note = null,
  } = fields;

  if (!KINDS.includes(kind)) throw new ProvenanceError(path, `kind must be one of ${KINDS.join(', ')}, got ${String(kind)}`);
  if (!CONFIDENCES.includes(confidence)) throw new ProvenanceError(path, `confidence must be one of ${CONFIDENCES.join(', ')}`);
  if (unit !== DIMENSIONLESS_UNIT && !PARTS_UNITS.unit(unit)) throw new ProvenanceError(path, `unknown unit "${unit}"`);
  if (!isText(condition)) throw new ProvenanceError(path, 'condition must be a non-empty string');

  if (kind === 'unknown') {
    if (value !== null) throw new ProvenanceError(path, 'an unknown quantity must have value null');
    if (!isText(reason)) throw new ProvenanceError(path, 'an unknown quantity needs a reason');
  } else {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new ProvenanceError(path, `value must be a finite number for kind "${kind}"`);
    if (!isText(source)) throw new ProvenanceError(path, `kind "${kind}" needs a source (URL or citation)`);
    if (kind === 'derived') {
      const ok = derivation && isText(derivation.formula)
        && Array.isArray(derivation.inputs) && derivation.inputs.length > 0 && derivation.inputs.every(isText);
      if (!ok) throw new ProvenanceError(path, 'a derived quantity needs derivation { formula, inputs: [string, ...] }');
    }
    if (kind === 'estimate' && !isText(note) && !isText(reason)) {
      throw new ProvenanceError(path, 'an estimate needs a note (or reason) stating its basis');
    }
  }

  if (uncertainty !== null) {
    const rangeOk = Array.isArray(uncertainty.range) && uncertainty.range.length === 2 && uncertainty.range.every(Number.isFinite);
    const relOk = Number.isFinite(uncertainty.relative) && uncertainty.relative >= 0;
    if (!(rangeOk || relOk) || !isText(uncertainty.meaning)) {
      throw new ProvenanceError(path, 'uncertainty must be { range:[lo,hi] | relative, meaning }');
    }
  }

  return deepFreeze({
    value,
    unit,
    kind,
    confidence,
    condition,
    source: isText(source) ? source : null,
    uncertainty: uncertainty === null ? null : { ...uncertainty },
    derivation: derivation === null ? null : { formula: derivation.formula, inputs: [...derivation.inputs] },
    reason: isText(reason) ? reason : null,
    note: isText(note) ? note : null,
  });
}

const make = (kind) => (value, unit, fields = {}) => quantity({ ...fields, kind, value, unit }, fields.path ?? kind);

export const published = make('published');
export const literature = make('literature');
export const derived = make('derived');
export const estimate = make('estimate');
export const legacy = make('legacy');

/** A quantity that is honestly not established. */
export function unknown(unit, reason, fields = {}) {
  return quantity({ ...fields, kind: 'unknown', value: null, unit, reason }, fields.path ?? 'unknown');
}

export function isQuantity(v) {
  return v !== null && typeof v === 'object' && KINDS.includes(v.kind) && 'value' in v && 'unit' in v;
}

/** True when the quantity carries a number we are allowed to use under this policy. */
export function isUsable(q, { acceptLegacy = false } = {}) {
  if (!isQuantity(q) || q.value === null) return false;
  if (q.kind === 'legacy' && !acceptLegacy) return false;
  return true;
}

/** Value converted to SI, or null when the quantity has no value. */
export function toSI(q) {
  if (!isQuantity(q)) throw new TypeError('toSI: not a quantity');
  if (q.value === null) return null;
  if (q.unit === DIMENSIONLESS_UNIT) return q.value;
  return PARTS_UNITS.unit(q.unit).toSI(q.value);
}

/** SI dimension name of a quantity ('dimensionless' for '-'). */
export function dimensionOf(q) {
  if (q.unit === DIMENSIONLESS_UNIT) return 'dimensionless';
  return PARTS_UNITS.unit(q.unit).dimension;
}

/** Compact, JSON-safe provenance stamp for reports (no value). */
export function provenanceOf(q) {
  return {
    kind: q.kind,
    confidence: q.confidence,
    condition: q.condition,
    source: q.source,
    reason: q.reason,
    derivation: q.derivation,
  };
}

/**
 * Walk a nested data object and list every quantity with its path:
 * [{ path, quantity }]. Used by tests to enforce "every important value has provenance".
 */
export function collectQuantities(data, prefix = '') {
  const out = [];
  const visit = (node, path) => {
    if (isQuantity(node)) {
      out.push({ path, quantity: node });
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((child, i) => visit(child, `${path}[${i}]`));
    } else if (node !== null && typeof node === 'object') {
      for (const [key, child] of Object.entries(node)) visit(child, path ? `${path}.${key}` : key);
    }
  };
  visit(data, prefix);
  return out;
}
