// Schema-driven parts editor (S20a, Plan §4.3, §9.1).
//
// Forms are generated from a part definition's parameter schema: type, unit, range, default, enum
// values and references. The editor never invents fields, and it validates through the same
// `validateParams` the physics uses, so a value that saves is a value the part factory accepts.
//
// Values are SI. Display units declared by the schema (`display`) are converted at the edges with
// `toDisplay`/`fromDisplay`, never stored.

import { defineSchema, fromDisplay, isSchema, toDisplay, validateParams } from '../../parts/schema.js';
import { getMaterial } from '../../parts/materials.js';
import { getPropellant } from '../../parts/propellants.js';

const schemaCache = new WeakMap();

/** The parameter schema of a definition (a schema object or a plain spec object). */
export function schemaOf(definition) {
  if (!definition || typeof definition !== 'object') throw new TypeError('schemaOf: needs a part definition');
  if (isSchema(definition.params)) return definition.params;
  if (!schemaCache.has(definition)) {
    schemaCache.set(definition, defineSchema(definition.params ?? {}, { subject: `part "${definition.id}"` }));
  }
  return schemaCache.get(definition);
}

const humanize = (key) => key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());

/** Form descriptors for one definition, in schema key order. */
export function fieldsFor(definition) {
  const schema = schemaOf(definition);
  return Object.freeze(schema.keys.map((key) => {
    const spec = schema.params[key];
    return Object.freeze({
      key,
      label: spec.label ?? humanize(key),
      description: spec.description ?? '',
      type: spec.type,
      unit: spec.unit === '-' ? '' : (spec.unit ?? ''),
      display: spec.display ?? null,
      min: spec.min ?? null,
      max: spec.max ?? null,
      default: Object.hasOwn(spec, 'default') ? spec.default : null,
      required: !Object.hasOwn(spec, 'default'),
      values: spec.values ?? null,
      catalog: spec.catalog ?? null,
    });
  }));
}

const defaultResolveRef = (catalog, id) => {
  if (catalog === 'material') return Boolean(getMaterial(id));
  if (catalog === 'propellant') return Boolean(getPropellant(id));
  return undefined;
};

/**
 * @param {object} options
 * @param {object[]} options.definitions  part definitions (e.g. data/parts/f9b5-structures.json `parts`)
 * @param {Function|null} [options.resolveRef]
 */
export function createPartsEditor({ definitions, resolveRef = null } = {}) {
  if (!Array.isArray(definitions)) throw new TypeError('createPartsEditor: definitions must be an array');
  const byId = new Map(definitions.map((definition) => [definition.id, definition]));
  const resolve = resolveRef ?? defaultResolveRef;
  let current = null;
  let values = {};

  function select(id) {
    const definition = byId.get(id);
    if (!definition) throw new RangeError(`partsEditor: no part definition "${String(id)}"`);
    current = definition;
    const schema = schemaOf(definition);
    values = {};
    for (const key of schema.keys) {
      const spec = schema.params[key];
      if (Object.hasOwn(spec, 'default')) values[key] = spec.default;
    }
    return current;
  }

  const editor = {
    parts: () => Object.freeze([...byId.values()].map((definition) => Object.freeze({
      id: definition.id,
      name: definition.name,
      kind: definition.kind,
    }))),
    get partId() { return current?.id ?? null; },
    definition: () => current,
    fields: () => (current ? fieldsFor(current) : Object.freeze([])),
    values: () => Object.freeze({ ...values }),
    select,
    set(key, raw) {
      if (!current) throw new Error('partsEditor.set: select a part first');
      const schema = schemaOf(current);
      const result = validateParams(schema, { ...values, [key]: raw }, { partial: true, resolveRef: resolve });
      if (!result.ok) throw new RangeError(result.errors.map((error) => error.message).join('; '));
      values[key] = result.values[key];
      return values[key];
    },
    /** Value in its display unit (or SI when the schema declares no display unit). */
    display(key) {
      if (!current) throw new Error('partsEditor.display: select a part first');
      return toDisplay(schemaOf(current), key, values[key]);
    },
    setDisplay(key, shown) {
      if (!current) throw new Error('partsEditor.setDisplay: select a part first');
      return editor.set(key, fromDisplay(schemaOf(current), key, shown));
    },
    validate() {
      if (!current) return { ok: false, errors: [{ path: 'partId', code: 'missing', message: 'select a part first' }], values: undefined };
      return validateParams(schemaOf(current), values, { resolveRef: resolve });
    },
    reset() {
      if (current) select(current.id);
      return editor;
    },
    exportJSON() {
      if (!current) throw new Error('partsEditor.exportJSON: select a part first');
      return { partId: current.id, values: { ...values } };
    },
    applyJSON(data) {
      if (!data || typeof data.partId !== 'string') throw new TypeError('partsEditor.applyJSON: needs { partId, values }');
      select(data.partId);
      for (const [key, value] of Object.entries(data.values ?? {})) editor.set(key, value);
      return editor;
    },
  };
  return Object.freeze(editor);
}
