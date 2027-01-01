// Tier 3 plumbing: schema = { key: [default, min, max] | [booleanDefault] }.

export function defaultsOf(schema) {
  return Object.fromEntries(Object.entries(schema).map(([k, spec]) => [k, spec[0]]));
}

/** Merge overrides onto schema defaults; unknown keys, wrong types and out-of-range values throw. */
export function resolveParams(schema, overrides = {}) {
  const out = defaultsOf(schema);
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (value === undefined) continue;
    if (!Object.hasOwn(schema, key)) throw new RangeError(`unknown GNC parameter "${key}"`);
    const [def, min, max] = schema[key];
    const ok = typeof def === 'boolean'
      ? typeof value === 'boolean'
      : Number.isFinite(value) && value >= min && value <= max;
    if (!ok) throw new RangeError(`GNC parameter "${key}" is invalid: ${value}`);
    out[key] = value;
  }
  return out;
}
