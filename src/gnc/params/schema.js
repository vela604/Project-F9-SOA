// Tier 3 plumbing: schema = { key: [default, min, max] | [booleanDefault] }.

export function defaultsOf(schema) {
  return Object.fromEntries(Object.entries(schema).map(([k, spec]) => [k, spec[0]]));
}

/** Validate overrides against schema without throwing: returns { ok, values, errors }. */
export function validateParams(schema, overrides = {}) {
  const values = defaultsOf(schema);
  const errors = [];
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (value === undefined) continue;
    if (!Object.hasOwn(schema, key)) {
      errors.push({ key, message: 'Unknown parameter "' + key + '"' });
      continue;
    }
    const [def, min, max] = schema[key];
    if (typeof def === 'boolean') {
      if (typeof value !== 'boolean') {
        errors.push({ key, message: key + ' must be true or false' });
        continue;
      }
    } else if (!(typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max)) {
      errors.push({ key, message: key + ' must be between ' + min + ' and ' + max });
      continue;
    }
    values[key] = value;
  }
  return { ok: errors.length === 0, values, errors };
}

/** Return only the schema keys whose values differ from defaults. */
export function diffParams(schema, values = {}) {
  const out = {};
  for (const [key, spec] of Object.entries(schema)) {
    if (Object.hasOwn(values, key) && values[key] !== spec[0]) out[key] = values[key];
  }
  return out;
}

/** Merge overrides onto schema defaults; unknown keys, wrong types and out-of-range values throw. */
export function resolveParams(schema, overrides = {}) {
  const out = defaultsOf(schema);
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (value === undefined) continue;
    if (!Object.hasOwn(schema, key)) throw new RangeError('unknown GNC parameter "' + key + '"');
    const [def, min, max] = schema[key];
    const ok = typeof def === 'boolean'
      ? typeof value === 'boolean'
      : typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
    if (!ok) throw new RangeError('GNC parameter "' + key + '" is invalid: ' + value);
    out[key] = value;
  }
  return out;
}
