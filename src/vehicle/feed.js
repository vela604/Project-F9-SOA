/**
 * Propellant feed system (S08b). Headless, deterministic, dependency-free.
 *
 * OWNERSHIP
 *   Propellant lives in individual tanks (tank state from createTankStateFromMasses). There is
 *   no global pool. The feed system only keeps, per registered tank INSTANCE, the current
 *   immutable tank state, and swaps it atomically. Tank physics (density, layering, ullage,
 *   inertia) is never re-implemented: it is delegated to parts/tanks.js.
 *
 * IDENTITY
 *   Tank instance id, engine instance id and domain id are caller-chosen stable strings.
 *   An engine TYPE (catalog id / record) is not an instance: several instances may share one.
 *   Routes are records { tankId, engineId, component: 'fuel'|'oxidizer', crossfeed, priority };
 *   the route id is `${tankId}>${engineId}:${component}` (so a duplicate is detectable).
 *
 * DOMAINS AND CROSSFEED
 *   Every tank and engine names a `domain` (e.g. a core). A route inside one domain needs no
 *   flag. A route between domains is crossfeed: it needs BOTH the system option
 *   `crossfeed: true` (default false) AND `crossfeed: true` on the route. Crossfeed is never
 *   inferred from proximity or from equal propellant ids.
 *
 * COMPATIBILITY
 *   Each engine instance names a `propellantId` (explicit catalog id: in the registration, or
 *   `propellantId` on the engine record; the human-readable `propellant` label is never
 *   parsed). A route is valid only if the tank's propellant id equals the engine's and the tank
 *   holds that component. Cold-gas / mono-propellant engines are rejected (liquid bipropellant
 *   feed only).
 *
 * MIXTURE RATIO (overall O/F by mass)
 *   Default: the resolved engine record. If the record has none the engine can be installed but
 *   any demand / master load is refused with FeedError 'not_established'. Nothing is borrowed
 *   silently. Explicit opt-ins in the registration:
 *     mixtureRatio: { value: n }                     caller override (provenance stamped);
 *       applied by the feed itself, so it also works for an already-resolved engine object
 *     mixtureRatio: { source: 'propellant-reference' } the propellant catalog's named
 *       overall-engine reference default (approximate; provenance + confidence reported).
 *
 * TICK POLICY (tick(dt, engineStates))
 *   engineStates: Map or plain object  engineId -> engine state (engines.js contract). Engines
 *   not listed are treated as off (zero demand). Demand = massFlowFraction * maxMassFlow * dt,
 *   split fuel = total/(1+O/F), oxidizer = total*O/F/(1+O/F).
 *   Engines are served in order: priority DESC, then engine id ASC (code-unit order). Each
 *   engine plans against the tank masses left by the engines before it. Tanks of one component
 *   are drained in route order: route priority DESC, then tank id ASC, one tank empty before
 *   the next (never Map insertion order).
 *   STARVATION = CURTAILED tick: delivered fraction = min(1, availFuel/needFuel,
 *   availOx/needOx); BOTH components are drawn at that same fraction so the engine O/F is
 *   preserved and a shortage in one component never draws the other unmatched. The engine
 *   receives `deliveredFraction` of the tick's propellant, a 'starvation' event and a
 *   shutdownRequests entry (the sim applies the engine shutdown state machine). If the engine
 *   keeps running, the next tick it gets whatever is left (possibly 0) and the event repeats.
 *   Shortfalls within DEFAULTS.tolerance.relative count as satisfied (draw clamped to what is
 *   available). Everything is planned on working copies first; tank states are then built; only
 *   if all succeed are they committed (atomic), and each changed tank's mass is invalidated.
 *
 * LOADING (fractions, not percent)
 *   Fractions are finite numbers in [0, 1]. "Full" of a component in a tank = the component
 *   mass at 100 % fluid-available fill with the tank's own contents volume shares
 *   (createTankState(tank, {fillFraction: 1})), so fraction 1 leaves no ullage.
 *   loadTank(id, f): component mass = f * full, for every component the tank holds (or the
 *   `components` option). Works on connected and unconnected tanks. Reports, per engine the
 *   tank feeds, whether the connected supply still matches the engine O/F
 *   ('matched' | 'fuel_limited' | 'oxidizer_limited' | 'empty' | 'unknown');
 *   `requireMatched: true` rejects (FeedError 'mixture_inconsistent') instead of only reporting.
 *   loadMaster(f): per connected feed group (tanks and engines linked by routes) the usable
 *   propellant is the O/F-consistent part of the routed capacity: fuelFull = min(capFuel,
 *   capOx / O/F). Each component is distributed over the group's tanks in proportion to their
 *   capacity, target = f * (fuelFull, O/F * fuelFull), so no tank is overfilled. Engines of one
 *   group must agree on O/F (else 'mixture_ambiguous'). Unconnected tanks, and components of a
 *   connected tank that have no route, are left unchanged and listed in the result.
 *
 * MASS CACHE (opt-in binding, transactional)
 *   massSource(tankId) is the dynamic provider for the tank's assembly part
 *   (() => tankMassProperties(tank, currentState)). Invalidation is NOT automatic: every tank
 *   that backs an Assembly part MUST also be bound with bindMassTarget(tankId, {assembly, partId}
 *   | {part}). validate() reports 'mass_target_unbound' for any tank whose massSource() was
 *   issued but never bound (unboundMassTankIds() lists them), so vehicle wiring cannot omit it
 *   silently. A committed change is TRANSACTIONAL: all new tank states are prepared first; then
 *   every changed tank's cache is invalidated in tank id order; only if ALL invalidations
 *   succeed are the new states published. If any invalidator throws, NO tank state is swapped,
 *   FeedError 'invalidate_failed' lists every failure, and a cache that was already dirtied
 *   simply recomputes the unchanged state (safe). The state is never changed behind a stale cache.
 *
 * Out of scope: staging, engine state machine, physics loop, UI.
 */

import { DEFAULTS } from '../config/constants.js';
import { createTankState, createTankStateFromMasses, tankMassProperties } from '../parts/tanks.js';
import { getEngine, resolveEngine, validateEngineState } from '../parts/engines.js';
import { getPropellant, propellantFamily } from '../parts/propellants.js';

export const COMPONENTS = Object.freeze(['fuel', 'oxidizer']);
export const MIXTURE_STATUS = Object.freeze(['matched', 'fuel_limited', 'oxidizer_limited', 'empty', 'unknown']);

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const massKey = (component) => `${component}Mass`;

/** Typed feed error: code (machine), path (what), message, optional details. */
export class FeedError extends Error {
  constructor(code, path, message, details = null, cause = undefined) {
    super(`${path}: ${message}`, cause === undefined ? undefined : { cause });
    this.name = 'FeedError';
    this.code = code;
    this.path = path;
    this.details = details === null ? null : deepFreeze(JSON.parse(JSON.stringify(details)));
  }
}

const fail = (code, path, message, details = null, cause = undefined) => {
  throw new FeedError(code, path, message, details, cause);
};

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function validId(value, path) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    fail('bad_id', path, `must be a stable id string matching ${ID_PATTERN}, got ${String(value)}`);
  }
  return value;
}

function validFraction(value, path) {
  if (!isFiniteNumber(value) || value < 0 || value > 1) {
    fail('bad_fraction', path, `must be a finite number in [0, 1] (a fraction, not a percent), got ${String(value)}`);
  }
  return value;
}

function wrapTank(path, fn) {
  try {
    return fn();
  } catch (error) {
    if (error instanceof FeedError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    fail(/exceeds/.test(message) ? 'overfill' : 'invalid_tank_state', path, message, null, error);
  }
  return undefined;
}

const routeId = (tankId, engineId, component) => `${tankId}>${engineId}:${component}`;
const compareRoutes = (a, b) => (b.priority - a.priority) || cmp(a.tankId, b.tankId);

export class FeedSystem {
  #crossfeed;
  #api;
  #tanks = new Map();
  #engines = new Map();
  #routes = new Map();
  #removedRoutes = new Map();

  /**
   * @param {{crossfeed?: boolean, tankApi?: object}} options  `tankApi` is a test seam; the
   *   default is the real parts/tanks.js API.
   */
  constructor({ crossfeed = false, tankApi = null } = {}) {
    if (typeof crossfeed !== 'boolean') fail('bad_option', 'crossfeed', `must be a boolean, got ${String(crossfeed)}`);
    this.#crossfeed = crossfeed;
    this.#api = tankApi ?? { createTankState, createTankStateFromMasses, tankMassProperties };
  }

  get crossfeedEnabled() { return this.#crossfeed; }

  /** Enable/disable the system-level crossfeed capability. Disabling while crossfeed routes exist is rejected. */
  setCrossfeedEnabled(enabled) {
    if (typeof enabled !== 'boolean') fail('bad_option', 'crossfeed', `must be a boolean, got ${String(enabled)}`);
    if (!enabled) {
      const open = [...this.#routes.values()].filter((r) => r.crossfeed).map((r) => r.id);
      if (open.length > 0) fail('crossfeed_routes_exist', 'crossfeed', 'crossfeed routes exist; remove them first', { routes: open });
    }
    this.#crossfeed = enabled;
  }

  /* ───────────────────────────────────────────── registration */

  /**
   * Register a tank instance. spec: { id, tank (createTank result), domain, fuelMass?, oxidizerMass? }.
   * Initial masses default to 0 (empty tank).
   */
  addTank(spec) {
    if (!isObject(spec)) fail('bad_spec', 'addTank', 'spec must be an object');
    const id = validId(spec.id, 'addTank.id');
    const domain = validId(spec.domain, `tank "${id}".domain`);
    if (this.#tanks.has(id)) fail('duplicate_id', `tank "${id}"`, 'a tank with this id is already registered');
    const { tank } = spec;
    if (!isObject(tank) || !Array.isArray(tank.contents) || tank.contents.length === 0) {
      fail('bad_tank', `tank "${id}"`, 'tank must be a tank built by createTank()');
    }
    const propellant = tank.propellant;
    if (!isObject(propellant) || typeof propellant.id !== 'string') fail('bad_tank', `tank "${id}"`, 'tank.propellant must be a propellant record with an id');
    if (propellant.fuel?.phase !== 'liquid') fail('not_liquid_tank', `tank "${id}"`, 'only liquid propellant tanks can feed engines (cold gas is outside liquid feed)');
    const held = [];
    for (const entry of tank.contents) {
      if (!COMPONENTS.includes(entry.component)) fail('bad_tank', `tank "${id}"`, `unknown component "${String(entry.component)}"`);
      held.push(entry.component);
    }
    const masses = {};
    for (const component of COMPONENTS) {
      const supplied = spec[massKey(component)];
      if (supplied !== undefined) masses[massKey(component)] = supplied;
    }
    for (const key of Object.keys(masses)) {
      if (!isFiniteNumber(masses[key]) || masses[key] < 0) fail('bad_mass', `tank "${id}".${key}`, `must be a finite number >= 0, got ${String(masses[key])}`);
    }
    const state = wrapTank(`tank "${id}"`, () => this.#api.createTankStateFromMasses(tank, masses));
    this.#tanks.set(id, { id, tank, domain, state, propellantId: propellant.id, held: Object.freeze(held), full: null, invalidate: null, sourceIssued: false });
  }

  /**
   * Register an engine instance.
   * spec: { id, engine (catalog id | record | resolved), domain, propellantId?, priority = 0,
   *         mixtureRatio?: {value} | {source: 'propellant-reference'} }
   */
  addEngine(spec) {
    if (!isObject(spec)) fail('bad_spec', 'addEngine', 'spec must be an object');
    const id = validId(spec.id, 'addEngine.id');
    const domain = validId(spec.domain, `engine "${id}".domain`);
    if (this.#engines.has(id)) fail('duplicate_id', `engine "${id}"`, 'an engine with this id is already registered');
    const priority = spec.priority === undefined ? 0 : spec.priority;
    if (!isFiniteNumber(priority)) fail('bad_priority', `engine "${id}".priority`, `must be a finite number, got ${String(priority)}`);

    const request = spec.mixtureRatio;
    let callerValue = null;
    let source = 'engine-record';
    if (request !== undefined) {
      if (!isObject(request)) fail('bad_mixture_ratio', `engine "${id}".mixtureRatio`, 'must be { value } or { source: "propellant-reference" }');
      if (request.value !== undefined) {
        if (!isFiniteNumber(request.value) || !(request.value > 0)) fail('bad_mixture_ratio', `engine "${id}".mixtureRatio.value`, `must be a finite number > 0, got ${String(request.value)}`);
        callerValue = request.value;
        source = 'caller-override';
      } else if (request.source === 'propellant-reference') {
        source = 'propellant-reference';
      } else {
        fail('bad_mixture_ratio', `engine "${id}".mixtureRatio`, 'must be { value } or { source: "propellant-reference" }');
      }
    }

    // A resolved engine object is used as given (its own legacy/override choices are kept); a
    // catalog id or record is resolved here. The O/F override is applied below by the feed, never
    // through resolveEngine(), so it behaves the same for every kind of engine input.
    let resolved;
    try {
      resolved = resolveEngine(spec.engine);
    } catch (error) {
      fail('bad_engine', `engine "${id}"`, error instanceof Error ? error.message : String(error), null, error);
    }
    if (resolved.kind !== 'liquid-bipropellant') {
      fail('not_liquid_bipropellant', `engine "${id}"`, `engine kind "${String(resolved.kind)}" is outside liquid feed (cold gas / mono-propellant are not tank-fed here)`);
    }

    const record = getEngine(resolved.id);
    const fromRecord = record?.propellantId;
    if (spec.propellantId !== undefined && fromRecord !== undefined && spec.propellantId !== fromRecord) {
      fail('propellant_conflict', `engine "${id}"`, `registration propellantId "${spec.propellantId}" contradicts the engine record's "${fromRecord}"`);
    }
    const propellantId = spec.propellantId ?? fromRecord;
    if (typeof propellantId !== 'string') {
      fail('propellant_unspecified', `engine "${id}"`, 'give an explicit machine-readable propellantId (the display label is never parsed)');
    }
    const propellant = getPropellant(propellantId);
    if (!propellant) fail('unknown_propellant', `engine "${id}".propellantId`, `"${propellantId}" is not a catalog propellant`);
    if (!propellant.oxidizer || propellant.fuel?.phase !== 'liquid' || propellant.oxidizer.phase !== 'liquid') {
      fail('not_liquid_bipropellant', `engine "${id}".propellantId`, `propellant "${propellantId}" is not a liquid fuel + liquid oxidizer pair`);
    }

    let ratio = resolved.mixtureRatio;
    let provenance = resolved.sources['performance.mixtureRatio'] ?? null;
    if (source === 'caller-override') {
      ratio = callerValue;
      provenance = { kind: 'caller-override', confidence: 'low', condition: 'supplied by the caller', source: null, reason: null, derivation: null };
    } else if (source === 'propellant-reference') {
      const reference = propellant.mixtureRatio;
      if (!isFiniteNumber(reference?.value) || !(reference.value > 0) || reference.basis !== 'overall-engine') {
        fail('not_established', `engine "${id}".mixtureRatio`, `propellant "${propellantId}" has no overall-engine reference O/F to opt in to`);
      }
      ratio = reference.value;
      provenance = { kind: 'propellant-reference', referenceEngine: reference.referenceEngine, basis: reference.basis, evidence: reference.evidence, confidence: reference.confidence, condition: reference.condition };
    }
    if (ratio !== null && !(isFiniteNumber(ratio) && ratio > 0)) {
      fail('bad_mixture_ratio', `engine "${id}"`, `resolved O/F must be a finite number > 0 for a bipropellant, got ${String(ratio)}`);
    }
    this.#engines.set(id, {
      id, domain, priority, propellantId, resolved, ratio, ratioSource: ratio === null ? 'not-established' : source,
      provenance: ratio === null ? null : provenance,
      ratioReason: ratio === null ? (resolved.unavailable['performance.mixtureRatio'] ?? 'not established') : null,
    });
  }

  /** Register one explicit route. spec: { tankId, engineId, component, crossfeed = false, priority = 0 }. */
  addRoute(spec) {
    if (!isObject(spec)) fail('bad_spec', 'addRoute', 'spec must be an object');
    const { tankId, engineId, component } = spec;
    const tankRec = this.#tanks.get(tankId);
    const engineRec = this.#engines.get(engineId);
    if (!tankRec) fail('unknown_tank', 'route.tankId', `no tank "${String(tankId)}"`);
    if (!engineRec) fail('unknown_engine', 'route.engineId', `no engine "${String(engineId)}"`);
    if (!COMPONENTS.includes(component)) fail('bad_component', 'route.component', `must be one of ${COMPONENTS.join(', ')}, got ${String(component)}`);
    const crossfeed = spec.crossfeed === undefined ? false : spec.crossfeed;
    if (typeof crossfeed !== 'boolean') fail('bad_option', 'route.crossfeed', `must be a boolean, got ${String(crossfeed)}`);
    const priority = spec.priority === undefined ? 0 : spec.priority;
    if (!isFiniteNumber(priority)) fail('bad_priority', 'route.priority', `must be a finite number, got ${String(priority)}`);
    const id = routeId(tankId, engineId, component);
    if (this.#routes.has(id)) fail('duplicate_route', `route "${id}"`, 'this route already exists');
    if (!tankRec.held.includes(component)) fail('component_not_in_tank', `route "${id}"`, `tank "${tankId}" holds no ${component}`);
    if (propellantFamily(tankRec.propellantId) !== propellantFamily(engineRec.propellantId)) {
      fail('propellant_mismatch', `route "${id}"`, `tank propellant "${tankRec.propellantId}" is incompatible with engine propellant "${engineRec.propellantId}"`);
    }
    const crosses = tankRec.domain !== engineRec.domain;
    if (crosses && !crossfeed) fail('undeclared_crossfeed', `route "${id}"`, `tank domain "${tankRec.domain}" and engine domain "${engineRec.domain}" differ; a cross-domain route must declare crossfeed: true`);
    if (crosses && !this.#crossfeed) fail('crossfeed_disabled', `route "${id}"`, 'crossfeed is disabled for this system (default); enable it explicitly');
    if (!crosses && crossfeed) fail('crossfeed_on_local_route', `route "${id}"`, 'crossfeed: true on a route inside one domain');
    this.#routes.set(id, Object.freeze({ id, tankId, engineId, component, crossfeed, priority }));
  }

  /** Remove one route by id. Returns true when a route was removed. */
  removeRoute(id) {
    if (typeof id !== 'string') fail('bad_id', 'route.id', `must be a string, got ${String(id)}`);
    const route = this.#routes.get(id);
    if (!route) return false;
    this.#removedRoutes.set(id, route);
    return this.#routes.delete(id);
  }

  /**
   * ZADS-5D: remove every route whose tank and engine now live on different bodies.
   * @param {Set<string>[]} partSets  one Set of part ids per body assembly
   * @returns {string[]} sorted ids of the removed routes
   */
  severCrossBodyRoutes(partSets) {
    if (!Array.isArray(partSets)) fail('bad_spec', 'severCrossBodyRoutes', 'partSets must be an array of Set<string>');
    const owner = new Map();
    partSets.forEach((set, index) => {
      if (!(set instanceof Set)) fail('bad_spec', 'severCrossBodyRoutes', `partSets[${index}] must be a Set`);
      for (const partId of set) if (typeof partId === 'string' && !owner.has(partId)) owner.set(partId, index);
    });
    const severed = [];
    for (const route of [...this.#routes.values()]) {
      const tankOwner = owner.get(route.tankId);
      const engineOwner = owner.get(route.engineId);
      if (tankOwner === undefined || engineOwner === undefined || tankOwner !== engineOwner) {
        this.#removedRoutes.set(route.id, route);
        this.#routes.delete(route.id);
        severed.push(route.id);
      }
    }
    return severed.sort(cmp);
  }

  /** How to invalidate the tank's mass: { assembly, partId } or { part }. */
  bindMassTarget(tankId, target) {
    const rec = this.#tanks.get(tankId);
    if (!rec) fail('unknown_tank', 'bindMassTarget', `no tank "${String(tankId)}"`);
    if (!isObject(target)) fail('bad_spec', 'bindMassTarget', 'target must be { assembly, partId } or { part }');
    if (target.part !== undefined) {
      if (typeof target.part.invalidateMass !== 'function') fail('bad_spec', 'bindMassTarget.part', 'part.invalidateMass must be a function');
      rec.invalidate = () => target.part.invalidateMass();
    } else {
      if (typeof target.assembly?.invalidateMass !== 'function' || typeof target.partId !== 'string') fail('bad_spec', 'bindMassTarget', 'needs { assembly (with invalidateMass), partId }');
      rec.invalidate = () => target.assembly.invalidateMass(target.partId);
    }
  }

  /** Dynamic mass provider for the tank's assembly part (current state at call time). */
  massSource(tankId) {
    const rec = this.#tanks.get(tankId);
    if (!rec) fail('unknown_tank', 'massSource', `no tank "${String(tankId)}"`);
    rec.sourceIssued = true;
    return () => this.#api.tankMassProperties(rec.tank, rec.state);
  }

  /** Tanks whose massSource() was issued (they back an assembly part) but that have no invalidation target bound. */
  unboundMassTankIds() {
    return [...this.#tanks.values()].filter((t) => t.sourceIssued && t.invalidate === null).map((t) => t.id).sort(cmp);
  }

  /* ───────────────────────────────────────────── queries */

  getTankState(tankId) {
    const rec = this.#tanks.get(tankId);
    if (!rec) fail('unknown_tank', 'getTankState', `no tank "${String(tankId)}"`);
    return rec.state; // immutable (frozen by the tank module)
  }

  #routesFor(engineId, component) {
    return [...this.#routes.values()].filter((r) => r.engineId === engineId && r.component === component).sort(compareRoutes);
  }

  #sortedEngines() {
    return [...this.#engines.values()].sort((a, b) => (b.priority - a.priority) || cmp(a.id, b.id));
  }

  /** Structural check without throwing: { ok, errors, warnings }. */
  validate() {
    const errors = [];
    const warnings = [];
    for (const eng of this.#sortedEngines()) {
      const nFuel = this.#routesFor(eng.id, 'fuel').length;
      const nOx = this.#routesFor(eng.id, 'oxidizer').length;
      if (nFuel === 0 && nOx === 0) warnings.push({ code: 'unrouted_engine', path: `engine "${eng.id}"`, message: 'engine has no routes' });
      else if (nFuel === 0 || nOx === 0) errors.push({ code: 'incomplete_supply', path: `engine "${eng.id}"`, message: `needs both a fuel and an oxidizer route (fuel ${nFuel}, oxidizer ${nOx})` });
    }
    for (const id of this.unboundMassTankIds()) {
      errors.push({ code: 'mass_target_unbound', path: `tank "${id}"`, message: 'massSource() was issued but bindMassTarget() was never called: the assembly mass cache would go stale' });
    }
    return deepFreeze({ ok: errors.length === 0, errors, warnings });
  }

  /** Mixture status of an engine's connected supply for tank masses `view(tankId) -> {fuel, oxidizer}`. */
  #supply(eng, view) {
    let fuelKg = 0;
    let oxidizerKg = 0;
    for (const r of this.#routesFor(eng.id, 'fuel')) fuelKg += view(r.tankId).fuel;
    for (const r of this.#routesFor(eng.id, 'oxidizer')) oxidizerKg += view(r.tankId).oxidizer;
    let status = 'unknown';
    if (eng.ratio !== null) {
      const tol = DEFAULTS.tolerance.relative;
      const needOx = eng.ratio * fuelKg;
      if (fuelKg === 0 && oxidizerKg === 0) status = 'empty';
      else if (Math.abs(oxidizerKg - needOx) <= tol * Math.max(oxidizerKg, needOx)) status = 'matched';
      else status = oxidizerKg < needOx ? 'oxidizer_limited' : 'fuel_limited';
    }
    return { fuelKg, oxidizerKg, requiredRatio: eng.ratio, status };
  }

  #currentView() {
    return (tankId) => {
      const s = this.#tanks.get(tankId).state;
      return { fuel: s.fuelMass, oxidizer: s.oxidizerMass };
    };
  }

  /** Read-only snapshot (deeply frozen plain data, no live references). */
  snapshot() {
    const view = this.#currentView();
    const tanks = [...this.#tanks.values()].sort((a, b) => cmp(a.id, b.id)).map((t) => ({
      id: t.id, domain: t.domain, tankTypeId: t.tank.id, propellantId: t.propellantId,
      fuelMassKg: t.state.fuelMass, oxidizerMassKg: t.state.oxidizerMass, propellantMassKg: t.state.propellantMass,
      ullageMassKg: t.state.ullageMass, totalMassKg: t.state.mass,
      fillFraction: t.state.fillFraction, ullageFraction: t.state.ullageFraction,
      availableVolumeM3: t.state.availableVolume,
    }));
    const engines = this.#sortedEngines().map((e) => ({
      id: e.id, engineTypeId: e.resolved.id, domain: e.domain, priority: e.priority, propellantId: e.propellantId,
      mixtureRatio: e.ratio, mixtureRatioSource: e.ratioSource, mixtureRatioProvenance: e.provenance ? JSON.parse(JSON.stringify(e.provenance)) : null,
      mixtureRatioReason: e.ratioReason,
      supply: this.#supply(e, view),
      fuelRouteIds: this.#routesFor(e.id, 'fuel').map((r) => r.id),
      oxidizerRouteIds: this.#routesFor(e.id, 'oxidizer').map((r) => r.id),
    }));
    const routes = [...this.#routes.values()].sort((a, b) => cmp(a.id, b.id)).map((r) => ({ ...r }));
    return deepFreeze({ crossfeedEnabled: this.#crossfeed, tanks, engines, routes });
  }

  /* ───────────────────────────────────────────── demand and tick */

  #requireEngineData(eng, f) {
    if (eng.resolved.maxMassFlowKgS === null) {
      fail('not_established', `engine "${eng.id}".performance.maxMassFlow`, `max mass flow is not available: ${eng.resolved.unavailable['performance.maxMassFlow'] ?? 'not established'}`);
    }
    if (eng.ratio === null) {
      fail('not_established', `engine "${eng.id}".performance.mixtureRatio`, `overall O/F is not available (flow fraction ${f}): ${eng.ratioReason}`);
    }
  }

  #normalizeStates(engineStates) {
    let entries;
    if (engineStates instanceof Map) entries = [...engineStates.entries()];
    else if (isObject(engineStates)) entries = Object.entries(engineStates);
    else fail('bad_spec', 'tick.engineStates', 'must be a Map or a plain object engineId -> engine state');
    const out = [];
    for (const [id, state] of entries) {
      const eng = this.#engines.get(id);
      if (!eng) fail('unknown_engine', 'tick.engineStates', `no engine "${String(id)}"`);
      const verdict = validateEngineState(state, eng.resolved);
      if (!verdict.ok) fail('bad_engine_state', `engine "${id}".state`, verdict.errors.join('; '));
      out.push([eng, state.massFlowFraction]);
    }
    return out.sort((a, b) => (b[0].priority - a[0].priority) || cmp(a[0].id, b[0].id));
  }

  /** Per-engine propellant demand for `dt` at the given states. Pure: no state change. */
  demand(dt, engineStates = {}) {
    if (!isFiniteNumber(dt) || !(dt > 0)) fail('bad_dt', 'dt', `must be a finite number > 0, got ${String(dt)}`);
    const rows = [];
    for (const [eng, f] of this.#normalizeStates(engineStates)) {
      if (!(f > 0)) { rows.push({ engineId: eng.id, massFlowFraction: f, totalKg: 0, fuelKg: 0, oxidizerKg: 0, mixtureRatio: eng.ratio }); continue; }
      this.#requireEngineData(eng, f);
      const totalKg = f * eng.resolved.maxMassFlowKgS * dt;
      rows.push({ engineId: eng.id, massFlowFraction: f, totalKg, fuelKg: totalKg / (1 + eng.ratio), oxidizerKg: (totalKg * eng.ratio) / (1 + eng.ratio), mixtureRatio: eng.ratio });
    }
    return deepFreeze(rows);
  }

  /**
   * Consume propellant for one fixed step. Atomic. See the header for the allocation and
   * starvation policy. Returns { dt, allocations, events, shutdownRequests, changedTankIds }.
   */
  tick(dt, engineStates = {}) {
    if (!isFiniteNumber(dt) || !(dt > 0)) fail('bad_dt', 'dt', `must be a finite number > 0, got ${String(dt)}`);
    const ordered = this.#normalizeStates(engineStates);
    const tol = DEFAULTS.tolerance.relative;
    const working = new Map([...this.#tanks.values()].map((t) => [t.id, { fuel: t.state.fuelMass, oxidizer: t.state.oxidizerMass }]));
    const touched = new Set();
    const allocations = [];
    const events = [];
    const shutdownRequests = [];

    for (const [eng, f] of ordered) {
      if (!(f > 0)) { allocations.push({ engineId: eng.id, status: 'idle', massFlowFraction: f, deliveredFraction: 0, requested: { totalKg: 0, fuelKg: 0, oxidizerKg: 0 }, delivered: { totalKg: 0, fuelKg: 0, oxidizerKg: 0 }, draws: [] }); continue; }
      this.#requireEngineData(eng, f);
      const routes = { fuel: this.#routesFor(eng.id, 'fuel'), oxidizer: this.#routesFor(eng.id, 'oxidizer') };
      for (const component of COMPONENTS) {
        if (routes[component].length === 0) fail('incomplete_supply', `engine "${eng.id}"`, `has demand but no ${component} route`);
      }
      const totalKg = f * eng.resolved.maxMassFlowKgS * dt;
      const need = { fuel: totalKg / (1 + eng.ratio), oxidizer: (totalKg * eng.ratio) / (1 + eng.ratio) };
      const avail = {};
      for (const component of COMPONENTS) avail[component] = routes[component].reduce((sum, r) => sum + working.get(r.tankId)[component], 0);

      let fraction = 1;
      const limiting = [];
      for (const component of COMPONENTS) {
        const ratio = avail[component] / need[component];
        if (ratio < 1 - tol) limiting.push(component);
        if (ratio < fraction) fraction = ratio;
      }
      const starved = limiting.length > 0;
      const draws = [];
      const delivered = {};
      for (const component of COMPONENTS) {
        let remaining = Math.min(starved ? fraction * need[component] : need[component], avail[component]);
        delivered[component] = remaining;
        for (const r of routes[component]) {
          if (!(remaining > 0)) break;
          const w = working.get(r.tankId);
          const take = Math.min(w[component], remaining);
          if (take > 0) {
            w[component] -= take;
            remaining -= take;
            touched.add(r.tankId);
            draws.push({ tankId: r.tankId, component, massKg: take });
          }
        }
      }
      const deliveredFraction = starved ? fraction : 1;
      allocations.push({
        engineId: eng.id, status: starved ? 'starved' : 'ok', massFlowFraction: f, deliveredFraction,
        requested: { totalKg, fuelKg: need.fuel, oxidizerKg: need.oxidizer },
        delivered: { totalKg: delivered.fuel + delivered.oxidizer, fuelKg: delivered.fuel, oxidizerKg: delivered.oxidizer },
        draws,
      });
      if (starved) {
        events.push({ type: 'starvation', engineId: eng.id, limiting: [...limiting], deliveredFraction, shutdownRequested: true });
        shutdownRequests.push({ engineId: eng.id, reason: 'propellant_starvation', limiting: [...limiting] });
      }
    }

    const pending = new Map();
    for (const tankId of [...touched].sort(cmp)) {
      const rec = this.#tanks.get(tankId);
      const w = working.get(tankId);
      pending.set(tankId, wrapTank(`tank "${tankId}"`, () => this.#api.createTankStateFromMasses(rec.tank, { fuelMass: w.fuel, oxidizerMass: w.oxidizer })));
    }
    const changedTankIds = this.#commit(pending);
    return deepFreeze({ dt, allocations, events, shutdownRequests, changedTankIds });
  }

  /**
   * Transactional commit of prepared states. Invalidate every changed tank's mass cache first
   * (tank id order, all attempted, all failures reported); publish the new states only if every
   * invalidation succeeded. On failure nothing is swapped.
   */
  #commit(pending) {
    const ids = [...pending.keys()].sort(cmp);
    const failures = [];
    for (const id of ids) {
      try {
        this.#tanks.get(id).invalidate?.();
      } catch (error) {
        failures.push({ tankId: id, message: error instanceof Error ? error.message : String(error) });
      }
    }
    if (failures.length > 0) fail('invalidate_failed', 'massCache', 'mass invalidation failed; no tank state was changed', { failures });
    for (const id of ids) this.#tanks.get(id).state = pending.get(id);
    return ids;
  }

  /* ───────────────────────────────────────────── loading */

  #fullMasses(rec) {
    if (!rec.full) {
      const s = this.#api.createTankState(rec.tank, { fillFraction: 1 });
      rec.full = Object.freeze({ fuel: s.fuelMass, oxidizer: s.oxidizerMass });
    }
    return rec.full;
  }

  /**
   * S15 snapshot support: export every tank's full state. Component masses alone do not round-trip
   * bit-exactly (mass -> volume -> mass loses a few ULP), so a quickload restores the complete
   * state object instead.
   */
  exportState() {
    const clone = (value) => {
      if (value === null || typeof value !== 'object') return value;
      if (Array.isArray(value)) return value.map(clone);
      const out = {};
      for (const [key, child] of Object.entries(value)) out[key] = clone(child);
      return out;
    };
    return {
      tanks: [...this.#tanks.values()].sort((a, b) => cmp(a.id, b.id)).map((tank) => ({ id: tank.id, state: clone(tank.state) })),
      activeRouteIds: [...this.#routes.keys()].sort(cmp),
    };
  }

  /** S15 snapshot support: restore full tank states from exportState() (transactional). */
  importState(snap) {
    if (!isObject(snap) || !Array.isArray(snap.tanks)) fail('bad_snapshot', 'feed', 'must be { tanks: [...] }');
    const pending = new Map();
    for (const item of snap.tanks) {
      if (!isObject(item) || typeof item.id !== 'string' || !isObject(item.state)) fail('bad_snapshot', 'feed.tanks[]', 'each tank needs { id, state }');
      const rec = this.#tanks.get(item.id);
      if (!rec) fail('unknown_tank', 'feed.importState', `no tank "${item.id}"`);
      try {
        this.#api.tankMassProperties(rec.tank, item.state);
      } catch (error) {
        fail('bad_snapshot', `tank "${item.id}".state`, error.message);
      }
      pending.set(item.id, deepFreeze(JSON.parse(JSON.stringify(item.state))));
    }
    let activeIds = null;
    if (snap.activeRouteIds !== undefined) {
      if (!Array.isArray(snap.activeRouteIds) || !snap.activeRouteIds.every((id) => typeof id === 'string')) {
        fail('bad_snapshot', 'feed.activeRouteIds', 'must be an array of route id strings');
      }
      for (const id of snap.activeRouteIds) {
        if (!this.#routes.has(id) && !this.#removedRoutes.has(id)) {
          fail('bad_snapshot', 'feed.activeRouteIds', `no route "${id}"`);
        }
      }
      activeIds = new Set(snap.activeRouteIds);
    }
    this.#commit(pending);
    if (activeIds !== null) {
      // Bidirectional route reconciliation: restore archived routes needed by the snapshot and
      // archive currently-active routes that the snapshot did not have (post-staging rewind).
      for (const id of [...this.#routes.keys()]) {
        if (!activeIds.has(id)) {
          this.#removedRoutes.set(id, this.#routes.get(id));
          this.#routes.delete(id);
        }
      }
      for (const id of activeIds) {
        if (this.#routes.has(id)) continue;
        const route = this.#removedRoutes.get(id);
        if (!route) fail('bad_snapshot', 'feed.activeRouteIds', `no route "${id}"`);
        this.#removedRoutes.delete(id);
        this.#routes.set(id, route);
      }
    }
    return this;
  }

  /** Set exact component masses of one tank (validated by the tank API: no overfill, no negative). */
  setTankMasses(tankId, masses) {
    const rec = this.#tanks.get(tankId);
    if (!rec) fail('unknown_tank', 'setTankMasses', `no tank "${String(tankId)}"`);
    if (!isObject(masses)) fail('bad_spec', 'setTankMasses', 'masses must be { fuelMass?, oxidizerMass? }');
    const next = { fuelMass: rec.state.fuelMass, oxidizerMass: rec.state.oxidizerMass };
    for (const component of COMPONENTS) {
      const v = masses[massKey(component)];
      if (v === undefined) continue;
      if (!isFiniteNumber(v) || v < 0) fail('bad_mass', `tank "${tankId}".${massKey(component)}`, `must be a finite number >= 0, got ${String(v)}`);
      if (!rec.held.includes(component) && v > 0) fail('component_not_in_tank', `tank "${tankId}"`, `holds no ${component}`);
      next[massKey(component)] = v;
    }
    const state = wrapTank(`tank "${tankId}"`, () => this.#api.createTankStateFromMasses(rec.tank, next));
    return this.#commit(new Map([[tankId, state]]));
  }

  /**
   * Per-tank load: component mass = fraction * full mass of that component. See header.
   * options: { components?: ['fuel'|'oxidizer'], requireMatched?: boolean }
   * @returns {{tankId, fractions, mixture: {engineId, status, ...}[], changed: boolean}}
   */
  loadTank(tankId, fraction, { components = null, requireMatched = false } = {}) {
    const rec = this.#tanks.get(tankId);
    if (!rec) fail('unknown_tank', 'loadTank', `no tank "${String(tankId)}"`);
    validFraction(fraction, `loadTank("${tankId}").fraction`);
    const chosen = components === null ? [...rec.held] : components;
    if (!Array.isArray(chosen) || chosen.length === 0) fail('bad_component', 'loadTank.components', 'must be a non-empty array of components');
    for (const c of chosen) {
      if (!COMPONENTS.includes(c)) fail('bad_component', 'loadTank.components', `unknown component "${String(c)}"`);
      if (!rec.held.includes(c)) fail('component_not_in_tank', `tank "${tankId}"`, `holds no ${c}`);
    }
    const full = this.#fullMasses(rec);
    const next = { fuelMass: rec.state.fuelMass, oxidizerMass: rec.state.oxidizerMass };
    for (const c of chosen) next[massKey(c)] = fraction * full[c];
    const state = wrapTank(`tank "${tankId}"`, () => this.#api.createTankStateFromMasses(rec.tank, next));

    const view = (id) => (id === tankId ? { fuel: state.fuelMass, oxidizer: state.oxidizerMass } : this.#currentView()(id));
    const affected = new Set([...this.#routes.values()].filter((r) => r.tankId === tankId).map((r) => r.engineId));
    const mixture = [...affected].sort(cmp).map((id) => ({ engineId: id, ...this.#supply(this.#engines.get(id), view) }));
    if (requireMatched) {
      const bad = mixture.filter((m) => m.status !== 'matched' && m.status !== 'empty');
      if (bad.length > 0) fail('mixture_inconsistent', `loadTank("${tankId}")`, 'the load would leave a connected engine without its required O/F', { engines: bad });
    }
    const changed = this.#commit(new Map([[tankId, state]])).length > 0;
    return deepFreeze({ tankId, fractions: Object.fromEntries(chosen.map((c) => [c, fraction])), mixture, changed });
  }

  /** Connected feed groups: tanks and engines linked by routes. Sorted, deterministic. */
  #groups() {
    const byTank = new Map();
    const byEngine = new Map();
    for (const r of this.#routes.values()) {
      if (!byTank.has(r.tankId)) byTank.set(r.tankId, []);
      if (!byEngine.has(r.engineId)) byEngine.set(r.engineId, []);
      byTank.get(r.tankId).push(r);
      byEngine.get(r.engineId).push(r);
    }
    const seenTank = new Set();
    const groups = [];
    for (const start of [...byTank.keys()].sort(cmp)) {
      if (seenTank.has(start)) continue;
      const tanks = new Set([start]);
      const engines = new Set();
      const queue = [start];
      seenTank.add(start);
      while (queue.length > 0) {
        const t = queue.shift();
        for (const r of byTank.get(t)) {
          if (engines.has(r.engineId)) continue;
          engines.add(r.engineId);
          for (const rr of byEngine.get(r.engineId)) {
            if (!tanks.has(rr.tankId)) { tanks.add(rr.tankId); seenTank.add(rr.tankId); queue.push(rr.tankId); }
          }
        }
      }
      groups.push({ tankIds: [...tanks].sort(cmp), engineIds: [...engines].sort(cmp) });
    }
    return groups;
  }

  /**
   * Master load: fraction of the O/F-consistent routed capacity of every connected feed group.
   * Atomic across all tanks. See header.
   */
  loadMaster(fraction) {
    validFraction(fraction, 'loadMaster.fraction');
    const tol = DEFAULTS.tolerance.relative;
    const next = new Map();
    const report = [];
    const connected = new Set();
    for (const group of this.#groups()) {
      const engines = group.engineIds.map((id) => this.#engines.get(id));
      const unknown = engines.filter((e) => e.ratio === null).map((e) => e.id);
      if (unknown.length > 0) fail('not_established', 'loadMaster', 'a connected engine has no established overall O/F; master load cannot split the propellant', { engines: unknown });
      const ratio = engines[0].ratio;
      if (engines.some((e) => Math.abs(e.ratio - ratio) > tol * ratio)) fail('mixture_ambiguous', 'loadMaster', 'engines of one feed group disagree on O/F', { engines: engines.map((e) => ({ id: e.id, ratio: e.ratio })) });

      const caps = { fuel: [], oxidizer: [] };
      for (const component of COMPONENTS) {
        const routed = new Set([...this.#routes.values()].filter((r) => group.engineIds.includes(r.engineId) && r.component === component).map((r) => r.tankId));
        for (const tankId of group.tankIds) {
          if (routed.has(tankId)) caps[component].push({ tankId, cap: this.#fullMasses(this.#tanks.get(tankId))[component] });
        }
      }
      const capFuel = caps.fuel.reduce((s, x) => s + x.cap, 0);
      const capOx = caps.oxidizer.reduce((s, x) => s + x.cap, 0);
      if (!(capFuel > 0) || !(capOx > 0)) fail('no_capacity', 'loadMaster', 'feed group has no fuel or no oxidizer capacity', { tanks: group.tankIds });
      const fuelFull = Math.min(capFuel, capOx / ratio);
      const target = { fuel: fraction * fuelFull, oxidizer: fraction * ratio * fuelFull };
      for (const component of COMPONENTS) {
        const capTotal = component === 'fuel' ? capFuel : capOx;
        for (const { tankId, cap } of caps[component]) {
          const cur = next.get(tankId) ?? { fuelMass: this.#tanks.get(tankId).state.fuelMass, oxidizerMass: this.#tanks.get(tankId).state.oxidizerMass };
          cur[massKey(component)] = target[component] * (cap / capTotal);
          next.set(tankId, cur);
        }
      }
      group.tankIds.forEach((id) => connected.add(id));
      report.push({ tankIds: group.tankIds, engineIds: group.engineIds, requiredRatio: ratio, limitingComponent: capFuel * ratio === capOx ? 'balanced' : capFuel * ratio < capOx ? 'fuel' : 'oxidizer', fuelMassKg: target.fuel, oxidizerMassKg: target.oxidizer });
    }
    const pending = new Map();
    for (const tankId of [...next.keys()].sort(cmp)) {
      const rec = this.#tanks.get(tankId);
      pending.set(tankId, wrapTank(`tank "${tankId}"`, () => this.#api.createTankStateFromMasses(rec.tank, next.get(tankId))));
    }
    const changedTankIds = this.#commit(pending);
    const skippedTankIds = [...this.#tanks.keys()].filter((id) => !connected.has(id)).sort(cmp);
    return deepFreeze({ fraction, groups: report, changedTankIds, skippedTankIds });
  }
}

/** Convenience factory. */
export function createFeedSystem(options) {
  return new FeedSystem(options);
}
