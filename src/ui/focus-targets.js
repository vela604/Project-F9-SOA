/**
 * Shared camera Focus target option helpers for the control-room panel, DOM shell and minimal
 * broadcast shell. Values are tagged (`body:<id>` / `site:<id>`) so a site can never collide with
 * a live body id, while raw body ids remain accepted for backwards compatibility.
 */

const SITE_EMOJI = Object.freeze({
  launchPad: '🏗',
  landingZone: '📍',
  droneship: '🚢',
  base: '🏠',
  tower: '🗼',
});

export function focusBodyValue(bodyId) {
  return bodyId === null || bodyId === undefined || bodyId === '' ? null : `body:${bodyId}`;
}

export function focusSiteValue(siteId) {
  return siteId === null || siteId === undefined || siteId === '' ? null : `site:${siteId}`;
}

function siteDisplayName(site) {
  const name = String(site?.name ?? site?.id ?? '');
  // Launch-pad names carry a trailing vehicle-flavour parenthetical in data/sites.json
  // ("Florida launch pad (Falcon 9 flavour)"); the option already ends with the site id.
  return site?.type === 'launchPad'
    ? name.replace(/\s*\([^()]*\)\s*$/, '').trim() || name
    : name;
}

export function focusSiteOption(site) {
  if (!site || !site.id) return null;
  const emoji = SITE_EMOJI[site.type] ?? '📍';
  return Object.freeze({
    value: focusSiteValue(site.id),
    label: `${emoji} ${siteDisplayName(site)} (${site.id})`,
  });
}

export function focusTargetOptions(bodyIds = [], siteTargets = []) {
  const options = [];
  for (const id of bodyIds) {
    if (id === null || id === undefined || id === '') continue;
    const value = focusBodyValue(id);
    options.push({ value, label: `🚀 ${id}` });
  }
  for (const site of siteTargets) {
    const option = focusSiteOption(site);
    if (option) options.push(option);
  }
  return options;
}

/** Parse `body:<id>` / `site:<id>`; bare values remain body ids for legacy callers. */
export function parseFocusTargetValue(value) {
  const raw = value === null || value === undefined ? '' : String(value);
  if (raw.startsWith('site:')) {
    const id = raw.slice(5);
    return id ? { kind: 'site', id } : { kind: null, id: null };
  }
  if (raw.startsWith('body:')) {
    const id = raw.slice(5);
    return id ? { kind: 'body', id } : { kind: null, id: null };
  }
  return raw ? { kind: 'body', id: raw } : { kind: null, id: null };
}

/** Current selector value for a UI state snapshot, preferring an active site focus. */
export function focusTargetValue(state) {
  if (!state) return null;
  if (state.focusSiteId) return focusSiteValue(state.focusSiteId);
  if (state.focusBodyId) return focusBodyValue(state.focusBodyId);
  if (state.activeBodyId) return focusBodyValue(state.activeBodyId);
  return null;
}
