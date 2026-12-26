/**
 * ZADS-6B pure headless UI state store (zero DOM, zero src/sim/ dependency).
 *
 * Keeps the pilot's lens (what the camera looks at) decoupled from the stick
 * (the body currently under control), plus density and telemetry freshness.
 */

export const DENSITIES = Object.freeze(['cinema', 'fly', 'engineer']);

export function normalizeDensity(value) {
  return DENSITIES.includes(value) ? value : 'fly';
}

function normalizeLens(target, fallbackId = null) {
  if (!target || typeof target !== 'object') {
    return { kind: 'body', id: fallbackId ?? null };
  }
  const kind = target.kind === 'site' ? 'site' : 'body';
  return { kind, id: target.id ?? null };
}

export function createFlightStore({ density = 'fly', lens = null, stickId = null } = {}) {
  const listeners = new Set();
  const initialLens = lens === null ? { kind: 'body', id: stickId ?? null } : normalizeLens(lens, stickId);

  const state = {
    density: normalizeDensity(density),
    lens: initialLens,
    stickId: stickId ?? null,
    telemetry: null,
    topology: null,
    sites: Object.freeze([]),
    lastTelemetryWallMs: null,
    stale: false,
    sitesMenuOpen: false,
  };

  function getState() {
    return {
      ...state,
      lens: { ...state.lens },
      sites: state.sites,
    };
  }

  function notify() {
    const snapshot = getState();
    for (const fn of [...listeners]) {
      try { fn(snapshot); } catch { /* ignore subscriber errors */ }
    }
  }

  function setDensity(next) {
    const normalized = normalizeDensity(next);
    if (state.density === normalized) return state.density;
    state.density = normalized;
    notify();
    return state.density;
  }

  function cycleDensity() {
    const index = DENSITIES.indexOf(state.density);
    const next = DENSITIES[(index + 1) % DENSITIES.length];
    return setDensity(next);
  }

  function setLens(target) {
    if (!target || typeof target !== 'object') {
      throw new TypeError('flightStore.setLens: target must be { kind, id }');
    }
    if (target.kind !== 'body' && target.kind !== 'site') {
      throw new RangeError(`flightStore.setLens: kind must be "body" or "site", got ${String(target.kind)}`);
    }
    const next = { kind: target.kind, id: target.id ?? null };
    if (state.lens.kind === next.kind && state.lens.id === next.id) return { ...state.lens };
    state.lens = next;
    notify();
    return { ...state.lens };
  }

  function setStick(bodyId) {
    const next = bodyId ?? null;
    if (state.stickId === next) return state.stickId;
    state.stickId = next;
    notify();
    return state.stickId;
  }

  function setSites(list) {
    const next = Array.isArray(list)
      ? Object.freeze(list.map((site) => Object.freeze({
        id: site.id,
        label: site.label ?? site.name ?? String(site.id),
        kind: site.kind ?? site.type ?? 'site',
      })))
      : Object.freeze([]);
    const same = next.length === state.sites.length
      && next.every((site, index) => site.id === state.sites[index].id
        && site.label === state.sites[index].label
        && site.kind === state.sites[index].kind);
    if (same) return state.sites;
    state.sites = next;
    notify();
    return state.sites;
  }

  function setSitesMenuOpen(open) {
    const next = Boolean(open);
    if (state.sitesMenuOpen === next) return state.sitesMenuOpen;
    state.sitesMenuOpen = next;
    notify();
    return state.sitesMenuOpen;
  }

  function ingestTelemetry(snapshot, wallNowMs = Date.now()) {
    state.telemetry = snapshot ?? null;
    const controlled = snapshot?.time?.controlledBodyId;
    if (typeof controlled === 'string') state.stickId = controlled;
    else if (snapshot?.time && 'controlledBodyId' in snapshot.time) state.stickId = controlled ?? null;
    state.lastTelemetryWallMs = Number.isFinite(wallNowMs) ? wallNowMs : null;
    state.stale = false;
    notify();
    return getState();
  }

  function ingestTopology(topo) {
    state.topology = topo ?? null;
    notify();
    return state.topology;
  }

  function checkStale(wallNowMs = Date.now(), thresholdMs = 500) {
    let next;
    if (!state.telemetry || state.telemetry.time?.paused === true) {
      next = false;
    } else {
      next = state.lastTelemetryWallMs !== null && ((wallNowMs - state.lastTelemetryWallMs) > thresholdMs);
    }
    if (state.stale !== next) {
      state.stale = next;
      notify();
    }
    return state.stale;
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') throw new TypeError('flightStore.subscribe: listener must be a function');
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return {
    getState,
    setDensity,
    cycleDensity,
    setLens,
    setStick,
    setSites,
    setSitesMenuOpen,
    ingestTelemetry,
    ingestTopology,
    checkStale,
    subscribe,
  };
}
