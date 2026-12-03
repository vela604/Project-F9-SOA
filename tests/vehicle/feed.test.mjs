// S08b: tests for src/vehicle/feed.js (propellant feed and fueling).
// Uses the real parts catalogs (engines, propellants, tanks) and the real Assembly mass cache.
// No numeric value with physical meaning is hardcoded: flows, densities and capacities are
// read from the catalogs / tank states, and expectations are derived from them.
import { test, assert } from '../harness.mjs';
import { FeedSystem, FeedError, createFeedSystem, COMPONENTS, MIXTURE_STATUS } from '../../src/vehicle/feed.js';
import { createTank, createTankState, createTankStateFromMasses, tankMassProperties } from '../../src/parts/tanks.js';
import { resolveEngine, getEngine } from '../../src/parts/engines.js';
import { getPropellant } from '../../src/parts/propellants.js';
import { Assembly } from '../../src/vehicle/assembly.js';
import { DEFAULTS } from '../../src/config/constants.js';

/* ───────────────────────────── helpers */

const REL = DEFAULTS.tolerance.relative;

function close(actual, expected, rel = 1e-9, label = '') {
  const scale = Math.max(1, Math.abs(expected));
  assert.ok(Math.abs(actual - expected) <= rel * scale, `${label || 'value'}: expected ${expected}, got ${actual}`);
}

function throwsCode(fn, code) {
  assert.throws(fn, (e) => e instanceof FeedError && e.code === code, `expected FeedError ${code}`);
}

const ULLAGE = { gas: 'n2-cold-gas', pressure: 3e5, temperature: 90 };
const FUEL_ONLY = [{ component: 'fuel', volumeShare: 1 }];
const OX_ONLY = [{ component: 'oxidizer', volumeShare: 1 }];

function makeTank(id, contents, { propellant = 'rp1-lox', outerRadius = 1 } = {}) {
  return createTank({
    id,
    params: { outerRadius, barrelLength: 6, meop: 3e5 },
    material: 'al-li-2195',
    propellant,
    contents,
    ullage: ULLAGE,
  });
}

const fullOf = (tank) => {
  const s = createTankState(tank, { fillFraction: 1 });
  return { fuel: s.fuelMass, oxidizer: s.oxidizerMass };
};

const running = (f = 1) => ({ phase: 'running', massFlowFraction: f, ignitionsUsed: 1, phaseTimeS: 1 });
const RP1_REF = { propellantId: 'rp1-lox', mixtureRatio: { source: 'propellant-reference' } };
const referenceRatio = () => getPropellant('rp1-lox').mixtureRatio.value;
const merlinMdot = () => resolveEngine('merlin-1d').maxMassFlowKgS;

/**
 * Standard rig: one fuel tank, one LOX tank, one Merlin (reference O/F), all in domain "core".
 * opts: fuelKg / oxKg initial masses (default 0), feedOptions.
 */
function rig({ fuelKg = 0, oxKg = 0, feedOptions, engineExtra = {} } = {}) {
  const feed = createFeedSystem(feedOptions);
  const fuelTank = makeTank('test.fuel', FUEL_ONLY);
  const oxTank = makeTank('test.lox', OX_ONLY);
  feed.addTank({ id: 'tf', tank: fuelTank, domain: 'core', fuelMass: fuelKg });
  feed.addTank({ id: 'to', tank: oxTank, domain: 'core', oxidizerMass: oxKg });
  feed.addEngine({ id: 'e1', engine: 'merlin-1d', domain: 'core', ...RP1_REF, ...engineExtra });
  feed.addRoute({ tankId: 'tf', engineId: 'e1', component: 'fuel' });
  feed.addRoute({ tankId: 'to', engineId: 'e1', component: 'oxidizer' });
  return { feed, fuelTank, oxTank, ratio: feed.snapshot().engines[0].mixtureRatio, mdot: merlinMdot() };
}

/* ───────────────────────────── registration */

test('feed: exports and constants are stable', () => {
  assert.deepEqual([...COMPONENTS], ['fuel', 'oxidizer']);
  assert.ok(MIXTURE_STATUS.includes('matched') && MIXTURE_STATUS.includes('unknown'));
  assert.ok(createFeedSystem() instanceof FeedSystem);
  assert.equal(createFeedSystem().crossfeedEnabled, false, 'crossfeed is off by default');
  throwsCode(() => createFeedSystem({ crossfeed: 'yes' }), 'bad_option');
});

test('feed: tank registration validates ids, duplicates, masses and the tank object', () => {
  const feed = createFeedSystem();
  const tank = makeTank('test.fuel', FUEL_ONLY);
  throwsCode(() => feed.addTank(null), 'bad_spec');
  throwsCode(() => feed.addTank({ id: 'bad id', tank, domain: 'core' }), 'bad_id');
  throwsCode(() => feed.addTank({ id: 't', tank, domain: '' }), 'bad_id');
  throwsCode(() => feed.addTank({ id: 't', tank: {}, domain: 'core' }), 'bad_tank');
  throwsCode(() => feed.addTank({ id: 't', tank, domain: 'core', fuelMass: -1 }), 'bad_mass');
  throwsCode(() => feed.addTank({ id: 't', tank, domain: 'core', fuelMass: Number.NaN }), 'bad_mass');
  throwsCode(() => feed.addTank({ id: 't', tank, domain: 'core', fuelMass: 1e12 }), 'overfill');
  feed.addTank({ id: 't', tank, domain: 'core' });
  assert.equal(feed.getTankState('t').fuelMass, 0, 'empty by default');
  throwsCode(() => feed.addTank({ id: 't', tank, domain: 'core' }), 'duplicate_id');
  throwsCode(() => feed.getTankState('nope'), 'unknown_tank');
});

test('feed: engine registration validates kind, propellant and the O/F opt-in', () => {
  const feed = createFeedSystem();
  throwsCode(() => feed.addEngine({ id: 'e', engine: 'no-such-engine', domain: 'core', propellantId: 'rp1-lox' }), 'bad_engine');
  throwsCode(() => feed.addEngine({ id: 'e', engine: 'cold-gas-n2-reference', domain: 'core', propellantId: 'n2-cold-gas' }), 'not_liquid_bipropellant');
  throwsCode(() => feed.addEngine({ id: 'e', engine: 'merlin-1d', domain: 'core', propellantId: 'unobtainium' }), 'propellant_conflict'); // the engine record names its propellant: a contradiction is refused
  throwsCode(() => feed.addEngine({ id: 'e', engine: 'merlin-1d', domain: 'core', propellantId: 'n2-cold-gas' }), 'propellant_conflict');
  throwsCode(() => feed.addEngine({ id: 'e', engine: 'merlin-1d', domain: 'core', propellantId: 'rp1-lox', priority: Number.NaN }), 'bad_priority');
  for (const bad of [{}, { value: 0 }, { value: -1 }, { value: Number.NaN }, { source: 'guess' }, 5]) {
    throwsCode(() => feed.addEngine({ id: 'e', engine: 'merlin-1d', domain: 'core', propellantId: 'rp1-lox', mixtureRatio: bad }), 'bad_mixture_ratio');
  }
  feed.addEngine({ id: 'e', engine: 'merlin-1d', domain: 'core', ...RP1_REF });
  throwsCode(() => feed.addEngine({ id: 'e', engine: 'merlin-1d', domain: 'core', ...RP1_REF }), 'duplicate_id');
  // one engine TYPE, several instances
  feed.addEngine({ id: 'e2', engine: 'merlin-1d', domain: 'core', ...RP1_REF });
  assert.equal(feed.snapshot().engines.length, 2);
});

test('feed: nothing is borrowed silently: no O/F in the engine record means "not established"', () => {
  const feed = createFeedSystem();
  feed.addEngine({ id: 'e', engine: 'merlin-1d', domain: 'core', propellantId: 'rp1-lox' });
  const [e] = feed.snapshot().engines;
  assert.equal(e.mixtureRatio, null);
  assert.equal(e.mixtureRatioSource, 'not-established');
  assert.equal(e.mixtureRatioProvenance, null);
  assert.equal(typeof e.mixtureRatioReason, 'string');
  assert.equal(e.supply.status, 'unknown');
  // idle demand is fine, real demand is refused
  assert.equal(feed.demand(1, { e: { phase: 'off', massFlowFraction: 0, ignitionsUsed: 0, phaseTimeS: 0 } })[0].totalKg, 0);
  throwsCode(() => feed.demand(1, { e: running(1) }), 'not_established');
  throwsCode(() => feed.tick(1, { e: running(1) }), 'not_established');
});

test('feed: O/F opt-ins carry provenance (propellant reference vs caller override)', () => {
  const feed = createFeedSystem();
  feed.addEngine({ id: 'ref', engine: 'merlin-1d', domain: 'core', ...RP1_REF });
  feed.addEngine({ id: 'own', engine: 'merlin-1d', domain: 'core', propellantId: 'rp1-lox', mixtureRatio: { value: 2.5 } });
  const byId = Object.fromEntries(feed.snapshot().engines.map((e) => [e.id, e]));
  assert.equal(byId.ref.mixtureRatio, referenceRatio());
  assert.equal(byId.ref.mixtureRatioSource, 'propellant-reference');
  assert.equal(byId.ref.mixtureRatioProvenance.kind, 'propellant-reference');
  assert.equal(byId.ref.mixtureRatioProvenance.basis, 'overall-engine');
  assert.equal(byId.own.mixtureRatio, 2.5);
  assert.equal(byId.own.mixtureRatioSource, 'caller-override');
  assert.equal(byId.own.mixtureRatioProvenance.kind, 'caller-override');
});

test('feed: an engine whose thrust data is not established cannot demand propellant (Raptor 3 V3)', () => {
  const feed = createFeedSystem();
  feed.addEngine({ id: 'r', engine: 'raptor-3', domain: 'core', propellantId: 'ch4-lox', mixtureRatio: { value: 3.6 } });
  throwsCode(() => feed.demand(1, { r: running(1) }), 'not_established');
});

/* ───────────────────────────── routes and crossfeed */

test('feed: route validation (unknown ids, component, duplicate, propellant, component held)', () => {
  const feed = createFeedSystem();
  feed.addTank({ id: 'tf', tank: makeTank('t.f', FUEL_ONLY), domain: 'core' });
  feed.addTank({ id: 'tm', tank: makeTank('t.m', FUEL_ONLY, { propellant: 'ch4-lox' }), domain: 'core' });
  feed.addEngine({ id: 'e', engine: 'merlin-1d', domain: 'core', ...RP1_REF });
  throwsCode(() => feed.addRoute(null), 'bad_spec');
  throwsCode(() => feed.addRoute({ tankId: 'x', engineId: 'e', component: 'fuel' }), 'unknown_tank');
  throwsCode(() => feed.addRoute({ tankId: 'tf', engineId: 'x', component: 'fuel' }), 'unknown_engine');
  throwsCode(() => feed.addRoute({ tankId: 'tf', engineId: 'e', component: 'pressurant' }), 'bad_component');
  throwsCode(() => feed.addRoute({ tankId: 'tf', engineId: 'e', component: 'oxidizer' }), 'component_not_in_tank');
  throwsCode(() => feed.addRoute({ tankId: 'tm', engineId: 'e', component: 'fuel' }), 'propellant_mismatch');
  throwsCode(() => feed.addRoute({ tankId: 'tf', engineId: 'e', component: 'fuel', priority: Number.NaN }), 'bad_priority');
  throwsCode(() => feed.addRoute({ tankId: 'tf', engineId: 'e', component: 'fuel', crossfeed: 'no' }), 'bad_option');
  feed.addRoute({ tankId: 'tf', engineId: 'e', component: 'fuel' });
  throwsCode(() => feed.addRoute({ tankId: 'tf', engineId: 'e', component: 'fuel' }), 'duplicate_route');
  assert.equal(feed.snapshot().routes[0].id, 'tf>e:fuel');
});

test('feed: crossfeed needs both the system option and the route flag, and is never inferred', () => {
  const feed = createFeedSystem();
  feed.addTank({ id: 'tf', tank: makeTank('t.f', FUEL_ONLY), domain: 'core' });
  feed.addEngine({ id: 'side', engine: 'merlin-1d', domain: 'sideA', ...RP1_REF });
  feed.addEngine({ id: 'loc', engine: 'merlin-1d', domain: 'core', ...RP1_REF });
  throwsCode(() => feed.addRoute({ tankId: 'tf', engineId: 'side', component: 'fuel' }), 'undeclared_crossfeed');
  throwsCode(() => feed.addRoute({ tankId: 'tf', engineId: 'side', component: 'fuel', crossfeed: true }), 'crossfeed_disabled');
  throwsCode(() => feed.addRoute({ tankId: 'tf', engineId: 'loc', component: 'fuel', crossfeed: true }), 'crossfeed_on_local_route');
  feed.setCrossfeedEnabled(true);
  feed.addRoute({ tankId: 'tf', engineId: 'side', component: 'fuel', crossfeed: true });
  assert.equal(feed.snapshot().routes[0].crossfeed, true);
  throwsCode(() => feed.setCrossfeedEnabled(false), 'crossfeed_routes_exist');
  throwsCode(() => feed.setCrossfeedEnabled('off'), 'bad_option');
  assert.equal(feed.crossfeedEnabled, true);
});

test('feed: validate() reports missing supply without throwing', () => {
  const feed = createFeedSystem();
  feed.addTank({ id: 'tf', tank: makeTank('t.f', FUEL_ONLY), domain: 'core' });
  feed.addEngine({ id: 'lonely', engine: 'merlin-1d', domain: 'core', ...RP1_REF });
  feed.addEngine({ id: 'half', engine: 'merlin-1d', domain: 'core', ...RP1_REF });
  feed.addRoute({ tankId: 'tf', engineId: 'half', component: 'fuel' });
  const v = feed.validate();
  assert.equal(v.ok, false);
  assert.deepEqual(v.errors.map((x) => x.code), ['incomplete_supply']);
  assert.deepEqual(v.warnings.map((x) => x.code), ['unrouted_engine']);
  assert.equal(Object.isFrozen(v), true);
  throwsCode(() => feed.tick(1, { half: running(1) }), 'incomplete_supply');
  assert.equal(rig().feed.validate().ok, true);
});

/* ───────────────────────────── demand */

test('feed: demand = fraction * maxMassFlow * dt, split at O/F, and is pure', () => {
  const { feed, ratio, mdot } = rig({ fuelKg: 1000, oxKg: 2000 });
  const before = JSON.stringify(feed.snapshot());
  const rows = feed.demand(0.5, { e1: running(0.8) });
  assert.equal(rows.length, 1);
  const total = 0.8 * mdot * 0.5;
  close(rows[0].totalKg, total, 1e-12, 'total');
  close(rows[0].fuelKg, total / (1 + ratio), 1e-12, 'fuel');
  close(rows[0].oxidizerKg, (total * ratio) / (1 + ratio), 1e-12, 'oxidizer');
  close(rows[0].fuelKg + rows[0].oxidizerKg, total, 1e-12, 'split sums to total');
  close(rows[0].oxidizerKg / rows[0].fuelKg, ratio, 1e-12, 'split follows O/F');
  assert.equal(JSON.stringify(feed.snapshot()), before, 'demand() changes nothing');
  throwsCode(() => feed.demand(0, { e1: running(1) }), 'bad_dt');
  throwsCode(() => feed.demand(Number.NaN, { e1: running(1) }), 'bad_dt');
  throwsCode(() => feed.demand(1, { nope: running(1) }), 'unknown_engine');
  throwsCode(() => feed.demand(1, { e1: { phase: 'running', massFlowFraction: 2, ignitionsUsed: 1, phaseTimeS: 0 } }), 'bad_engine_state');
  throwsCode(() => feed.demand(1, 7), 'bad_spec');
});

/* ───────────────────────────── tick */

test('feed: tick draws fuel and oxidizer at O/F and conserves propellant exactly', () => {
  const { feed, ratio, mdot } = rig({ fuelKg: 5000, oxKg: 12000 });
  const dt = 1;
  const result = feed.tick(dt, { e1: running(1) });
  const total = mdot * dt;
  const fuelDraw = total / (1 + ratio);
  const oxDraw = (total * ratio) / (1 + ratio);
  assert.equal(result.allocations[0].status, 'ok');
  assert.equal(result.allocations[0].deliveredFraction, 1);
  assert.equal(result.events.length, 0);
  assert.equal(result.shutdownRequests.length, 0);
  assert.deepEqual([...result.changedTankIds], ['tf', 'to']);
  close(feed.getTankState('tf').fuelMass, 5000 - fuelDraw, 1e-9, 'fuel left');
  close(feed.getTankState('to').oxidizerMass, 12000 - oxDraw, 1e-9, 'oxidizer left');
  const a = result.allocations[0];
  close(a.delivered.totalKg, total, 1e-12, 'delivered total');
  close(a.delivered.oxidizerKg / a.delivered.fuelKg, ratio, 1e-12, 'delivered O/F');
  assert.equal(Object.isFrozen(result), true);
});

test('feed: tick swaps immutable tank states; unlisted and idle engines draw nothing', () => {
  const { feed } = rig({ fuelKg: 100, oxKg: 200 });
  const s0 = feed.getTankState('tf');
  const s0FuelMass = s0.fuelMass; // captured before any tick
  close(s0FuelMass, 100, 1e-9, 'initial fuel mass');
  assert.equal(Object.isFrozen(s0), true);
  let r = feed.tick(1, {});
  assert.deepEqual([...r.changedTankIds], []);
  assert.equal(feed.getTankState('tf'), s0, 'no change: same state object');
  r = feed.tick(1, { e1: { phase: 'off', massFlowFraction: 0, ignitionsUsed: 0, phaseTimeS: 0 } });
  assert.equal(r.allocations[0].status, 'idle');
  assert.equal(feed.getTankState('tf'), s0);
  feed.tick(1, { e1: running(1) });
  assert.notEqual(feed.getTankState('tf'), s0, 'state replaced, never mutated');
  assert.equal(s0.fuelMass, s0FuelMass, 'old snapshot untouched');
});

test('feed: a Map and a plain object of engine states give identical results', () => {
  const a = rig({ fuelKg: 5000, oxKg: 12000 }).feed;
  const b = rig({ fuelKg: 5000, oxKg: 12000 }).feed;
  const ra = a.tick(0.25, { e1: running(0.7) });
  const rb = b.tick(0.25, new Map([['e1', running(0.7)]]));
  assert.equal(JSON.stringify(ra), JSON.stringify(rb));
  assert.equal(JSON.stringify(a.snapshot()), JSON.stringify(b.snapshot()));
  throwsCode(() => a.tick(0, { e1: running(1) }), 'bad_dt');
});

test('feed: starvation is a curtailed tick: both components drawn at the same fraction, O/F preserved', () => {
  const dt = 1;
  const probe = rig();
  const fuelNeed = (probe.mdot * dt) / (1 + probe.ratio);
  const oxNeed = (probe.mdot * dt * probe.ratio) / (1 + probe.ratio);
  const { feed } = rig({ fuelKg: 0.4 * fuelNeed, oxKg: 10 * oxNeed });
  const r = feed.tick(dt, { e1: running(1) });
  const a = r.allocations[0];
  assert.equal(a.status, 'starved');
  close(a.deliveredFraction, 0.4, 1e-9, 'delivered fraction');
  close(a.delivered.fuelKg, 0.4 * fuelNeed, 1e-9, 'fuel delivered');
  close(a.delivered.oxidizerKg, 0.4 * oxNeed, 1e-9, 'oxidizer delivered at the SAME fraction');
  close(a.delivered.oxidizerKg / a.delivered.fuelKg, probe.ratio, 1e-9, 'O/F preserved');
  assert.equal(feed.getTankState('tf').fuelMass, 0, 'limiting tank empty');
  close(feed.getTankState('to').oxidizerMass, 10 * oxNeed - 0.4 * oxNeed, 1e-9, 'oxidizer not over-drawn');
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0].type, 'starvation');
  assert.deepEqual([...r.events[0].limiting], ['fuel']);
  assert.equal(r.shutdownRequests.length, 1);
  assert.equal(r.shutdownRequests[0].engineId, 'e1');
  assert.equal(r.shutdownRequests[0].reason, 'propellant_starvation');
  // engine kept running: next tick delivers nothing and repeats the event
  const r2 = feed.tick(dt, { e1: running(1) });
  assert.equal(r2.allocations[0].deliveredFraction, 0);
  assert.equal(r2.allocations[0].delivered.totalKg, 0);
  assert.equal(r2.events.length, 1);
});

test('feed: oxidizer-limited starvation names the oxidizer and spares the fuel', () => {
  const dt = 1;
  const probe = rig();
  const fuelNeed = (probe.mdot * dt) / (1 + probe.ratio);
  const oxNeed = (probe.mdot * dt * probe.ratio) / (1 + probe.ratio);
  const { feed } = rig({ fuelKg: 10 * fuelNeed, oxKg: 0.25 * oxNeed });
  const r = feed.tick(dt, { e1: running(1) });
  assert.deepEqual([...r.events[0].limiting], ['oxidizer']);
  close(r.allocations[0].deliveredFraction, 0.25, 1e-9);
  close(feed.getTankState('tf').fuelMass, 10 * fuelNeed - 0.25 * fuelNeed, 1e-9, 'fuel only at the curtailed fraction');
});

test('feed: a shortfall within the relative tolerance counts as satisfied', () => {
  const dt = 1;
  const probe = rig();
  const fuelNeed = (probe.mdot * dt) / (1 + probe.ratio);
  const oxNeed = (probe.mdot * dt * probe.ratio) / (1 + probe.ratio);
  const { feed } = rig({ fuelKg: fuelNeed * (1 - REL / 10), oxKg: 2 * oxNeed });
  const r = feed.tick(dt, { e1: running(1) });
  assert.equal(r.allocations[0].status, 'ok');
  assert.equal(r.events.length, 0);
  assert.ok(feed.getTankState('tf').fuelMass >= 0, 'draw clamped to what is available, never negative');
});

test('feed: engines are served by priority DESC then id ASC, not by insertion order', () => {
  const dt = 1;
  const feed = createFeedSystem();
  feed.addTank({ id: 'tf', tank: makeTank('t.f', FUEL_ONLY), domain: 'core' });
  feed.addTank({ id: 'to', tank: makeTank('t.o', OX_ONLY), domain: 'core' });
  // registered in the "wrong" order on purpose
  feed.addEngine({ id: 'a-low', engine: 'merlin-1d', domain: 'core', priority: 0, ...RP1_REF });
  feed.addEngine({ id: 'z-high', engine: 'merlin-1d', domain: 'core', priority: 5, ...RP1_REF });
  for (const id of ['a-low', 'z-high']) {
    feed.addRoute({ tankId: 'tf', engineId: id, component: 'fuel' });
    feed.addRoute({ tankId: 'to', engineId: id, component: 'oxidizer' });
  }
  const ratio = feed.snapshot().engines[0].mixtureRatio;
  const mdot = merlinMdot();
  const fuelNeed = (mdot * dt) / (1 + ratio);
  feed.setTankMasses('tf', { fuelMass: 1.5 * fuelNeed });
  feed.setTankMasses('to', { oxidizerMass: 100 * fuelNeed * ratio });
  const r = feed.tick(dt, { 'a-low': running(1), 'z-high': running(1) });
  assert.deepEqual(r.allocations.map((x) => x.engineId), ['z-high', 'a-low']);
  assert.equal(r.allocations[0].status, 'ok');
  assert.equal(r.allocations[1].status, 'starved');
  close(r.allocations[1].deliveredFraction, 0.5, 1e-9, 'second engine gets what is left');
  // equal priority: id ASC
  const f2 = createFeedSystem();
  f2.addTank({ id: 'tf', tank: makeTank('t.f', FUEL_ONLY), domain: 'core', fuelMass: 1.5 * fuelNeed });
  f2.addTank({ id: 'to', tank: makeTank('t.o', OX_ONLY), domain: 'core', oxidizerMass: 100 * fuelNeed * ratio });
  for (const id of ['m', 'b']) {
    f2.addEngine({ id, engine: 'merlin-1d', domain: 'core', ...RP1_REF });
    f2.addRoute({ tankId: 'tf', engineId: id, component: 'fuel' });
    f2.addRoute({ tankId: 'to', engineId: id, component: 'oxidizer' });
  }
  const r2 = f2.tick(dt, { m: running(1), b: running(1) });
  assert.deepEqual(r2.allocations.map((x) => x.engineId), ['b', 'm']);
});

test('feed: tanks of one component drain in route priority then tank id order, one empty before the next', () => {
  const dt = 1;
  const build = (priorities, register) => {
    const feed = createFeedSystem();
    feed.addTank({ id: 'to', tank: makeTank('t.o', OX_ONLY), domain: 'core', oxidizerMass: 2e4 });
    for (const id of register) feed.addTank({ id, tank: makeTank(`t.${id}`, FUEL_ONLY), domain: 'core', fuelMass: 1e4 });
    feed.addEngine({ id: 'e', engine: 'merlin-1d', domain: 'core', ...RP1_REF });
    feed.addRoute({ tankId: 'to', engineId: 'e', component: 'oxidizer' });
    for (const id of register) feed.addRoute({ tankId: id, engineId: 'e', component: 'fuel', priority: priorities[id] ?? 0 });
    return feed;
  };
  // equal priority, registered b before a: a drains first
  const eq = build({}, ['tb', 'ta']);
  eq.tick(dt, { e: running(1) });
  assert.ok(eq.getTankState('ta').fuelMass < 1e4, 'ta drained');
  assert.equal(eq.getTankState('tb').fuelMass, 1e4, 'tb untouched');
  // route priority beats id order
  const pr = build({ tb: 3 }, ['ta', 'tb']);
  pr.tick(dt, { e: running(1) });
  assert.ok(pr.getTankState('tb').fuelMass < 1e4);
  assert.equal(pr.getTankState('ta').fuelMass, 1e4);
  // spill over: first tank holds less than the draw, second supplies the rest
  const spill = build({ tb: 3 }, ['ta', 'tb']);
  const ratio = spill.snapshot().engines[0].mixtureRatio;
  const need = merlinMdot() / (1 + ratio);
  spill.setTankMasses('tb', { fuelMass: 0.3 * need });
  const r = spill.tick(dt, { e: running(1) });
  assert.equal(spill.getTankState('tb').fuelMass, 0);
  close(spill.getTankState('ta').fuelMass, 1e4 - 0.7 * need, 1e-9, 'remainder from the next tank');
  assert.deepEqual(r.allocations[0].draws.filter((d) => d.component === 'fuel').map((d) => d.tankId), ['tb', 'ta']);
});

test('feed: the whole run is deterministic (bit-identical snapshots for identical inputs)', () => {
  const run = () => {
    const { feed } = rig({ fuelKg: 4000, oxKg: 10000 });
    const { throttleMin } = resolveEngine('merlin-1d');
    const levels = 5; // five distinct valid throttle levels from throttleMin to 1
    const log = [];
    for (let i = 0; i < 100; i += 1) log.push(feed.tick(0.1, { e1: running(throttleMin + ((1 - throttleMin) * (i % levels)) / (levels - 1)) }));
    return JSON.stringify([log, feed.snapshot()]);
  };
  assert.equal(run(), run());
});

/* ───────────────────────────── atomicity and the mass cache */

test('feed: a failure while building tank states leaves every tank unchanged and invalidates nothing', () => {
  const real = { createTankState, createTankStateFromMasses, tankMassProperties };
  let armed = false;
  const api = {
    ...real,
    createTankStateFromMasses(tank, masses) {
      if (armed && tank.id === 'test.lox') throw new Error('boom');
      return real.createTankStateFromMasses(tank, masses);
    },
  };
  const feed = createFeedSystem({ tankApi: api });
  feed.addTank({ id: 'tf', tank: makeTank('test.fuel', FUEL_ONLY), domain: 'core', fuelMass: 5000 });
  feed.addTank({ id: 'to', tank: makeTank('test.lox', OX_ONLY), domain: 'core', oxidizerMass: 12000 });
  feed.addEngine({ id: 'e1', engine: 'merlin-1d', domain: 'core', ...RP1_REF });
  feed.addRoute({ tankId: 'tf', engineId: 'e1', component: 'fuel' });
  feed.addRoute({ tankId: 'to', engineId: 'e1', component: 'oxidizer' });
  let invalidations = 0;
  feed.bindMassTarget('tf', { part: { invalidateMass: () => { invalidations += 1; } } });
  feed.bindMassTarget('to', { part: { invalidateMass: () => { invalidations += 1; } } });
  const fuel0 = feed.getTankState('tf');
  const ox0 = feed.getTankState('to');
  armed = true;
  throwsCode(() => feed.tick(1, { e1: running(1) }), 'invalid_tank_state');
  assert.equal(feed.getTankState('tf'), fuel0, 'fuel tank state not swapped');
  assert.equal(feed.getTankState('to'), ox0);
  assert.equal(invalidations, 0);
  armed = false;
  feed.tick(1, { e1: running(1) });
  assert.equal(invalidations, 2, 'each changed tank invalidated once after a committed tick');
});

test('feed: massSource + bindMassTarget keep the Assembly mass cache correct', () => {
  const { feed, fuelTank, oxTank } = rig({ fuelKg: 5000, oxKg: 12000 });
  const asm = new Assembly();
  asm.setRoot({
    id: 'core',
    kind: 'stage',
    massProperties: { mass: 50, centroidZ: 3, inertia: { Ixx: 80, Izz: 5 } },
    attach: { bayF: { position: [0, 0, 1] }, bayO: { position: [0, 0, 2] } },
  });
  const pf = asm.attach('core', 'bayF', { id: 'ftank', kind: 'tank', massProperties: feed.massSource('tf') });
  const po = asm.attach('core', 'bayO', { id: 'otank', kind: 'tank', massProperties: feed.massSource('to') });
  assert.equal(pf.dynamic, true);
  assert.equal(po.dynamic, true);
  feed.bindMassTarget('tf', { assembly: asm, partId: 'ftank' });
  feed.bindMassTarget('to', { assembly: asm, partId: 'otank' });

  const expectedMass = () => 50
    + tankMassProperties(fuelTank, feed.getTankState('tf')).mass
    + tankMassProperties(oxTank, feed.getTankState('to')).mass;
  const m0 = asm.massProperties();
  close(m0.mass, expectedMass(), 1e-9, 'initial assembly mass');
  assert.equal(asm.massProperties(), m0, 'cached while nothing changed');

  feed.tick(1, { e1: running(1) });
  const m1 = asm.massProperties();
  assert.notEqual(m1, m0, 'tick invalidated the cache');
  assert.ok(m1.mass < m0.mass, 'burning propellant lightens the vehicle');
  close(m1.mass, expectedMass(), 1e-9, 'assembly mass follows the tank state');

  // a failed operation changes and invalidates nothing
  const revision = asm.revision;
  throwsCode(() => feed.loadTank('tf', 50), 'bad_fraction');
  assert.equal(asm.revision, revision);
  assert.equal(asm.massProperties(), m1);

  // fueling invalidates too, and COM moves with the load
  feed.loadMaster(1);
  const m2 = asm.massProperties();
  assert.ok(m2.mass > m1.mass);
  close(m2.mass, expectedMass(), 1e-9, 'mass after fueling');
});

test('feed: bindMassTarget validates its target', () => {
  const { feed } = rig({ fuelKg: 5000, oxKg: 12000 });
  throwsCode(() => feed.bindMassTarget('nope', { part: { invalidateMass() {} } }), 'unknown_tank');
  throwsCode(() => feed.bindMassTarget('tf', null), 'bad_spec');
  throwsCode(() => feed.bindMassTarget('tf', { part: {} }), 'bad_spec');
  throwsCode(() => feed.bindMassTarget('tf', { assembly: {}, partId: 'x' }), 'bad_spec');
  throwsCode(() => feed.massSource('nope'), 'unknown_tank');
});

test('feed: invalidation failure is transactional: no tank state is published, every failure is reported', () => {
  const { feed } = rig({ fuelKg: 5000, oxKg: 12000 });
  const calls = [];
  feed.bindMassTarget('tf', { part: { invalidateMass() { calls.push('tf'); throw new Error('cache broken F'); } } });
  feed.bindMassTarget('to', { part: { invalidateMass() { calls.push('to'); throw new Error('cache broken O'); } } });
  const fuel0 = feed.getTankState('tf');
  const ox0 = feed.getTankState('to');
  let error = null;
  try { feed.tick(1, { e1: running(1) }); } catch (e) { error = e; }
  assert.ok(error instanceof FeedError && error.code === 'invalidate_failed');
  assert.deepEqual(error.details.failures.map((f) => f.tankId), ['tf', 'to'], 'all failures, deterministic order');
  assert.deepEqual(calls, ['tf', 'to'], 'every invalidator was attempted in tank id order');
  assert.equal(feed.getTankState('tf'), fuel0, 'fuel state NOT swapped');
  assert.equal(feed.getTankState('to'), ox0, 'oxidizer state NOT swapped');
  throwsCode(() => feed.loadTank('tf', 0.5), 'invalidate_failed');
  throwsCode(() => feed.loadMaster(1), 'invalidate_failed');
  throwsCode(() => feed.setTankMasses('tf', { fuelMass: 1 }), 'invalidate_failed');
  assert.equal(feed.getTankState('tf'), fuel0);
  // a partial failure (only one invalidator throws) still publishes nothing
  const { feed: f2 } = rig({ fuelKg: 5000, oxKg: 12000 });
  f2.bindMassTarget('tf', { part: { invalidateMass() {} } });
  f2.bindMassTarget('to', { part: { invalidateMass() { throw new Error('x'); } } });
  const s2 = f2.getTankState('tf');
  throwsCode(() => f2.tick(1, { e1: running(1) }), 'invalidate_failed');
  assert.equal(f2.getTankState('tf'), s2, 'the tank whose invalidation succeeded is not published either');
});

test('feed: with an Assembly, a failed invalidation never leaves a changed state behind a stale cache', () => {
  const { feed, fuelTank, oxTank } = rig({ fuelKg: 5000, oxKg: 12000 });
  const asm = new Assembly();
  asm.setRoot({ id: 'core', kind: 'stage', massProperties: { mass: 50, centroidZ: 3, inertia: { Ixx: 80, Izz: 5 } }, attach: { bayF: { position: [0, 0, 1] }, bayO: { position: [0, 0, 2] } } });
  asm.attach('core', 'bayF', { id: 'ftank', kind: 'tank', massProperties: feed.massSource('tf') });
  asm.attach('core', 'bayO', { id: 'otank', kind: 'tank', massProperties: feed.massSource('to') });
  feed.bindMassTarget('tf', { assembly: asm, partId: 'ftank' });
  feed.bindMassTarget('to', { assembly: { invalidateMass() { throw new Error('broken'); } }, partId: 'otank' });
  const m0 = asm.massProperties();
  throwsCode(() => feed.tick(1, { e1: running(1) }), 'invalidate_failed');
  const m1 = asm.massProperties();
  const expected = 50 + tankMassProperties(fuelTank, feed.getTankState('tf')).mass + tankMassProperties(oxTank, feed.getTankState('to')).mass;
  close(m1.mass, expected, 1e-9, 'cache agrees with the (unchanged) tank states');
  close(m1.mass, m0.mass, 1e-12, 'nothing was consumed');
});

test('feed: validate() flags a tank whose massSource was issued but never bound', () => {
  const { feed } = rig({ fuelKg: 100, oxKg: 100 });
  assert.deepEqual(feed.unboundMassTankIds(), [], 'no massSource issued: nothing to bind');
  assert.equal(feed.validate().ok, true);
  feed.massSource('tf');
  feed.massSource('to');
  assert.deepEqual(feed.unboundMassTankIds(), ['tf', 'to']);
  const v = feed.validate();
  assert.equal(v.ok, false);
  assert.deepEqual(v.errors.map((e) => e.code), ['mass_target_unbound', 'mass_target_unbound']);
  feed.bindMassTarget('tf', { part: { invalidateMass() {} } });
  assert.deepEqual(feed.unboundMassTankIds(), ['to']);
  feed.bindMassTarget('to', { part: { invalidateMass() {} } });
  assert.equal(feed.validate().ok, true);
});

/* ───────────────────────────── loading */

test('feed: loadTank validates fractions (a percent is rejected, not clamped)', () => {
  const { feed } = rig();
  for (const bad of [50, -0.1, 1.0000001, Number.NaN, Infinity, '0.5', null, undefined]) {
    throwsCode(() => feed.loadTank('tf', bad), 'bad_fraction');
  }
  throwsCode(() => feed.loadTank('nope', 0.5), 'unknown_tank');
  throwsCode(() => feed.loadTank('tf', 0.5, { components: ['oxidizer'] }), 'component_not_in_tank');
  throwsCode(() => feed.loadTank('tf', 0.5, { components: [] }), 'bad_component');
  throwsCode(() => feed.loadTank('tf', 0.5, { components: ['pressurant'] }), 'bad_component');
  assert.equal(feed.getTankState('tf').fuelMass, 0, 'rejections change nothing');
});

test('feed: loadTank scales the full component mass; fraction 1 = no ullage, 0 = empty', () => {
  const { feed, fuelTank } = rig();
  const full = fullOf(fuelTank).fuel;
  const r = feed.loadTank('tf', 0.25);
  close(feed.getTankState('tf').fuelMass, 0.25 * full, 1e-9, 'quarter load');
  assert.deepEqual(r.fractions, { fuel: 0.25 });
  feed.loadTank('tf', 1);
  close(feed.getTankState('tf').fuelMass, full, 1e-9, 'full load');
  close(feed.getTankState('tf').fillFraction, 1, 1e-9, 'no ullage at 100 %');
  feed.loadTank('tf', 0);
  assert.equal(feed.getTankState('tf').fuelMass, 0);
  // loading works on an unconnected tank as well
  const lone = createFeedSystem();
  lone.addTank({ id: 'solo', tank: makeTank('t.s', OX_ONLY), domain: 'core' });
  const rr = lone.loadTank('solo', 0.5);
  assert.deepEqual([...rr.mixture], []);
  assert.ok(lone.getTankState('solo').oxidizerMass > 0);
});

test('feed: loadTank on a two-component tank loads each component from its own full mass', () => {
  const feed = createFeedSystem();
  const tank = makeTank('t.both', [{ component: 'oxidizer', volumeShare: 0.7 }, { component: 'fuel', volumeShare: 0.3 }], { propellant: 'ch4-lox' });
  feed.addTank({ id: 'both', tank, domain: 'core' });
  const full = fullOf(tank);
  feed.loadTank('both', 0.5);
  close(feed.getTankState('both').fuelMass, 0.5 * full.fuel, 1e-9);
  close(feed.getTankState('both').oxidizerMass, 0.5 * full.oxidizer, 1e-9);
  feed.loadTank('both', 1, { components: ['fuel'] });
  close(feed.getTankState('both').fuelMass, full.fuel, 1e-9);
  close(feed.getTankState('both').oxidizerMass, 0.5 * full.oxidizer, 1e-9, 'other component untouched');
});

test('feed: loadTank reports whether the connected supply matches the engine O/F', () => {
  const { feed, fuelTank, oxTank, ratio } = rig();
  const full = { f: fullOf(fuelTank).fuel, o: fullOf(oxTank).oxidizer };
  feed.loadTank('to', 1);
  // fuel exactly matched to the oxidizer that is on board
  const x = full.o / (ratio * full.f);
  assert.ok(x < 1, 'precondition: oxidizer-limited geometry (full LOX needs less than a full RP-1 tank)');
  let r = feed.loadTank('tf', x);
  assert.equal(r.mixture[0].engineId, 'e1');
  assert.equal(r.mixture[0].status, 'matched');
  r = feed.loadTank('tf', x / 2);
  assert.equal(r.mixture[0].status, 'fuel_limited');
  r = feed.loadTank('tf', 1);
  assert.equal(r.mixture[0].status, 'oxidizer_limited');
  close(r.mixture[0].requiredRatio, ratio, 0);
  r = feed.loadTank('to', 0);
  assert.equal(feed.snapshot().engines[0].supply.status, 'oxidizer_limited');
  r = feed.loadTank('tf', 0);
  assert.equal(feed.snapshot().engines[0].supply.status, 'empty');
});

test('feed: loadTank requireMatched rejects an inconsistent load and changes nothing', () => {
  const { feed, fuelTank } = rig();
  feed.loadTank('to', 1);
  const before = feed.getTankState('tf');
  throwsCode(() => feed.loadTank('tf', 1, { requireMatched: true }), 'mixture_inconsistent');
  assert.equal(feed.getTankState('tf'), before);
  feed.loadTank('tf', 0, { requireMatched: false });
  assert.equal(feed.getTankState('tf').fuelMass, 0);
  assert.ok(fullOf(fuelTank).fuel > 0);
});

test('feed: loadMaster loads the O/F-consistent part of the routed capacity', () => {
  const { feed, fuelTank, oxTank, ratio } = rig();
  const capF = fullOf(fuelTank).fuel;
  const capO = fullOf(oxTank).oxidizer;
  const fuelFull = Math.min(capF, capO / ratio);
  const r = feed.loadMaster(0.5);
  const f = feed.getTankState('tf').fuelMass;
  const o = feed.getTankState('to').oxidizerMass;
  close(f, 0.5 * fuelFull, 1e-9, 'fuel');
  close(o, 0.5 * ratio * fuelFull, 1e-9, 'oxidizer');
  close(o / f, ratio, 1e-9, 'loaded propellant is O/F-consistent');
  assert.ok(f <= capF && o <= capO, 'no tank overfilled');
  assert.equal(feed.snapshot().engines[0].supply.status, 'matched');
  assert.equal(r.groups.length, 1);
  assert.equal(r.groups[0].limitingComponent, capF * ratio === capO ? 'balanced' : capF * ratio < capO ? 'fuel' : 'oxidizer');
  assert.deepEqual([...r.changedTankIds], ['tf', 'to']);
  feed.loadMaster(1);
  assert.ok(feed.getTankState('tf').fuelMass <= capF && feed.getTankState('to').oxidizerMass <= capO);
  feed.loadMaster(0);
  assert.equal(feed.getTankState('tf').fuelMass, 0);
  assert.equal(feed.getTankState('to').oxidizerMass, 0);
  for (const bad of [50, -1, Number.NaN, '1']) throwsCode(() => feed.loadMaster(bad), 'bad_fraction');
});

test('feed: loadMaster splits a component over several tanks in proportion to capacity', () => {
  const feed = createFeedSystem();
  const big = makeTank('t.big', FUEL_ONLY);
  const small = makeTank('t.small', FUEL_ONLY, { outerRadius: 0.5 });
  feed.addTank({ id: 'big', tank: big, domain: 'core' });
  feed.addTank({ id: 'small', tank: small, domain: 'core' });
  feed.addTank({ id: 'lox', tank: makeTank('t.lox', OX_ONLY), domain: 'core' });
  feed.addTank({ id: 'spare', tank: makeTank('t.spare', FUEL_ONLY), domain: 'core', fuelMass: 123 });
  feed.addEngine({ id: 'e', engine: 'merlin-1d', domain: 'core', ...RP1_REF });
  for (const id of ['big', 'small']) feed.addRoute({ tankId: id, engineId: 'e', component: 'fuel' });
  feed.addRoute({ tankId: 'lox', engineId: 'e', component: 'oxidizer' });
  const r = feed.loadMaster(0.6);
  const fb = feed.getTankState('big').fuelMass / fullOf(big).fuel;
  const fs = feed.getTankState('small').fuelMass / fullOf(small).fuel;
  close(fb, fs, 1e-9, 'same fill share in both fuel tanks');
  assert.ok(fb <= 1 && fs <= 1);
  assert.deepEqual([...r.skippedTankIds], ['spare']);
  assert.equal(feed.getTankState('spare').fuelMass, 123, 'unconnected tank left unchanged');
});

test('feed: loadMaster refuses an unknown or ambiguous O/F instead of guessing', () => {
  const noRatio = createFeedSystem();
  noRatio.addTank({ id: 'tf', tank: makeTank('t.f', FUEL_ONLY), domain: 'core' });
  noRatio.addTank({ id: 'to', tank: makeTank('t.o', OX_ONLY), domain: 'core' });
  noRatio.addEngine({ id: 'e', engine: 'merlin-1d', domain: 'core', propellantId: 'rp1-lox' });
  noRatio.addRoute({ tankId: 'tf', engineId: 'e', component: 'fuel' });
  noRatio.addRoute({ tankId: 'to', engineId: 'e', component: 'oxidizer' });
  throwsCode(() => noRatio.loadMaster(1), 'not_established');
  assert.equal(noRatio.getTankState('tf').fuelMass, 0);

  const mixed = createFeedSystem();
  mixed.addTank({ id: 'tf', tank: makeTank('t.f', FUEL_ONLY), domain: 'core' });
  mixed.addTank({ id: 'to', tank: makeTank('t.o', OX_ONLY), domain: 'core' });
  mixed.addEngine({ id: 'e1', engine: 'merlin-1d', domain: 'core', propellantId: 'rp1-lox', mixtureRatio: { value: 2.3 } });
  mixed.addEngine({ id: 'e2', engine: 'merlin-1d', domain: 'core', propellantId: 'rp1-lox', mixtureRatio: { value: 2.6 } });
  for (const id of ['e1', 'e2']) {
    mixed.addRoute({ tankId: 'tf', engineId: id, component: 'fuel' });
    mixed.addRoute({ tankId: 'to', engineId: id, component: 'oxidizer' });
  }
  throwsCode(() => mixed.loadMaster(1), 'mixture_ambiguous');
});

test('feed: loadMaster treats separate feed groups independently (no accidental crossfeed)', () => {
  const feed = createFeedSystem();
  const tanks = {};
  for (const g of ['a', 'b']) {
    tanks[g] = { f: makeTank(`t.${g}f`, FUEL_ONLY), o: makeTank(`t.${g}o`, OX_ONLY, { outerRadius: g === 'a' ? 1 : 0.8 }) };
    feed.addTank({ id: `${g}f`, tank: tanks[g].f, domain: g });
    feed.addTank({ id: `${g}o`, tank: tanks[g].o, domain: g });
    feed.addEngine({ id: `${g}e`, engine: 'merlin-1d', domain: g, ...RP1_REF });
    feed.addRoute({ tankId: `${g}f`, engineId: `${g}e`, component: 'fuel' });
    feed.addRoute({ tankId: `${g}o`, engineId: `${g}e`, component: 'oxidizer' });
  }
  const r = feed.loadMaster(1);
  assert.equal(r.groups.length, 2);
  const ratio = feed.snapshot().engines[0].mixtureRatio;
  for (const g of ['a', 'b']) {
    close(feed.getTankState(`${g}o`).oxidizerMass / feed.getTankState(`${g}f`).fuelMass, ratio, 1e-9, `group ${g} O/F`);
  }
  assert.ok(feed.getTankState('af').fuelMass !== feed.getTankState('bf').fuelMass || feed.getTankState('ao').oxidizerMass !== feed.getTankState('bo').oxidizerMass);
});

test('feed: setTankMasses is atomic and validated by the tank module', () => {
  const { feed } = rig({ fuelKg: 100 });
  const before = feed.getTankState('tf');
  throwsCode(() => feed.setTankMasses('tf', { fuelMass: 1e12 }), 'overfill');
  throwsCode(() => feed.setTankMasses('tf', { fuelMass: -1 }), 'bad_mass');
  throwsCode(() => feed.setTankMasses('tf', { oxidizerMass: 5 }), 'component_not_in_tank');
  throwsCode(() => feed.setTankMasses('tf', 5), 'bad_spec');
  throwsCode(() => feed.setTankMasses('nope', {}), 'unknown_tank');
  assert.equal(feed.getTankState('tf'), before);
  assert.deepEqual([...feed.setTankMasses('tf', { fuelMass: 250 })], ['tf']);
  close(feed.getTankState('tf').fuelMass, 250, 1e-9);
  assert.ok(createTankStateFromMasses);
});

/* ───────────────────────────── snapshot */

test('feed: snapshot is deeply frozen plain data with no live references', () => {
  const { feed } = rig({ fuelKg: 1000, oxKg: 2000 });
  const snap = feed.snapshot();
  assert.equal(Object.isFrozen(snap), true);
  assert.equal(Object.isFrozen(snap.tanks[0]), true);
  assert.equal(Object.isFrozen(snap.engines[0].supply), true);
  assert.equal(Object.isFrozen(snap.routes), true);
  assert.deepEqual(JSON.parse(JSON.stringify(snap)), JSON.parse(JSON.stringify(snap)));
  assert.deepEqual(snap.tanks.map((t) => t.id), ['tf', 'to'], 'sorted by id');
  assert.equal(snap.engines[0].engineTypeId, 'merlin-1d');
  assert.equal(snap.crossfeedEnabled, false);
  feed.tick(1, { e1: running(1) });
  assert.equal(snap.tanks[0].fuelMassKg, 1000, 'an old snapshot never changes');
});

test('feed: FeedError carries code, path, frozen details and a readable message', () => {
  try {
    createFeedSystem().addTank({ id: 'bad id' });
    assert.fail('should have thrown');
  } catch (e) {
    assert.ok(e instanceof FeedError && e instanceof Error);
    assert.equal(e.name, 'FeedError');
    assert.equal(e.code, 'bad_id');
    assert.ok(e.message.startsWith(`${e.path}:`));
  }
  try {
    createFeedSystem().setCrossfeedEnabled(1);
  } catch (e) {
    assert.equal(e.details, null);
  }
});

/* ───────────────────────────── S08b corrections: engine input, catalog ids, ordering, safety */

test('feed: caller O/F override works for an already-resolved engine object (and is what demand uses)', () => {
  const feed = createFeedSystem();
  const pre = resolveEngine('merlin-1d');
  assert.equal(resolveEngine(pre), pre, 'precondition: resolveEngine returns resolved input unchanged');
  feed.addEngine({ id: 'r', engine: pre, domain: 'core', propellantId: 'rp1-lox', mixtureRatio: { value: 2.5 } });
  const [e] = feed.snapshot().engines;
  assert.equal(e.mixtureRatio, 2.5);
  assert.equal(e.mixtureRatioSource, 'caller-override');
  assert.equal(e.mixtureRatioProvenance.kind, 'caller-override');
  const row = feed.demand(1, { r: running(1) })[0];
  close(row.oxidizerKg / row.fuelKg, 2.5, 1e-12, 'demand split uses the override');
  close(row.fuelKg, merlinMdot() / 3.5, 1e-12);
  // without an opt-in a resolved engine is still "not established"
  const f2 = createFeedSystem();
  f2.addEngine({ id: 'r', engine: pre, domain: 'core', propellantId: 'rp1-lox' });
  assert.equal(f2.snapshot().engines[0].mixtureRatio, null);
  // the reference opt-in also works for resolved input
  const f3 = createFeedSystem();
  f3.addEngine({ id: 'r', engine: pre, domain: 'core', ...RP1_REF });
  assert.equal(f3.snapshot().engines[0].mixtureRatio, referenceRatio());
});

test('feed: catalogue engines carry a machine-readable propellantId (no label parsing)', () => {
  const expected = { 'merlin-1d': 'rp1-lox', 'merlin-vacuum': 'rp1-lox', 'raptor-3': 'ch4-lox', 'raptor-3-vacuum': 'ch4-lox' };
  for (const [engineId, propellantId] of Object.entries(expected)) {
    if (!getEngine(engineId)) continue; // catalogue ids are owned by engine-data.js
    assert.equal(getEngine(engineId).propellantId, propellantId, `${engineId} record names its propellant`);
  }
  assert.equal(getEngine('merlin-1d').propellantId, 'rp1-lox');
  assert.equal(getEngine('cold-gas-n2-reference').propellantId, undefined, 'cold gas is not a liquid bipropellant');
  const feed = createFeedSystem();
  feed.addEngine({ id: 'auto', engine: 'merlin-1d', domain: 'core', mixtureRatio: { source: 'propellant-reference' } });
  assert.equal(feed.snapshot().engines[0].propellantId, 'rp1-lox', 'resolved from the record, not from the label');
  throwsCode(() => feed.addEngine({ id: 'bad', engine: 'merlin-1d', domain: 'core', propellantId: 'ch4-lox' }), 'propellant_conflict');
  // explicit registration is accepted when it agrees
  feed.addEngine({ id: 'same', engine: 'merlin-1d', domain: 'core', propellantId: 'rp1-lox' });
});

test('feed: loadMaster is independent of registration order (bit-identical states and report)', () => {
  const build = (reverse) => {
    const feed = createFeedSystem();
    const tanks = [
      ['f1', makeTank('t.f1', FUEL_ONLY), 'fuel'], ['f2', makeTank('t.f2', FUEL_ONLY, { outerRadius: 0.7 }), 'fuel'],
      ['o1', makeTank('t.o1', OX_ONLY), 'oxidizer'], ['o2', makeTank('t.o2', OX_ONLY, { outerRadius: 0.6 }), 'oxidizer'],
    ];
    const engines = ['ea', 'eb'];
    for (const [id, tank] of reverse ? [...tanks].reverse() : tanks) feed.addTank({ id, tank, domain: 'core' });
    for (const id of reverse ? [...engines].reverse() : engines) feed.addEngine({ id, engine: 'merlin-1d', domain: 'core', ...RP1_REF });
    const routes = [];
    for (const e of engines) for (const [t, , component] of tanks) routes.push({ tankId: t, engineId: e, component });
    for (const r of reverse ? routes.reverse() : routes) feed.addRoute(r);
    const report = feed.loadMaster(0.37);
    return JSON.stringify([report, feed.snapshot()]);
  };
  assert.equal(build(false), build(true));
});

test('feed: loadMaster on an incomplete route graph fails clearly and changes nothing', () => {
  const feed = createFeedSystem();
  feed.addTank({ id: 'tf', tank: makeTank('t.f', FUEL_ONLY), domain: 'core', fuelMass: 77 });
  feed.addTank({ id: 'to', tank: makeTank('t.o', OX_ONLY), domain: 'core', oxidizerMass: 88 });
  feed.addEngine({ id: 'e', engine: 'merlin-1d', domain: 'core', ...RP1_REF });
  feed.addRoute({ tankId: 'tf', engineId: 'e', component: 'fuel' }); // no oxidizer route
  const f0 = feed.getTankState('tf');
  const o0 = feed.getTankState('to');
  throwsCode(() => feed.loadMaster(1), 'no_capacity');
  assert.equal(feed.getTankState('tf'), f0);
  assert.equal(feed.getTankState('to'), o0);
  assert.equal(feed.validate().ok, false);
});

test('feed: a burn to depletion never produces a negative or non-finite mass', () => {
  const { feed, ratio, mdot } = rig({ fuelKg: 2000, oxKg: 5000 });
  const steps = Math.ceil((2 * 2000 * (1 + ratio)) / (mdot * 0.1));
  let starved = 0;
  for (let i = 0; i < steps; i += 1) {
    const r = feed.tick(0.1, { e1: running(1) });
    starved += r.events.length;
    for (const id of ['tf', 'to']) {
      const s = feed.getTankState(id);
      for (const v of [s.fuelMass, s.oxidizerMass]) assert.ok(Number.isFinite(v) && v >= 0, `${id}: mass ${v}`);
    }
    for (const a of r.allocations) assert.ok(a.deliveredFraction >= 0 && a.deliveredFraction <= 1);
  }
  assert.ok(starved > 0, 'the tanks did run dry');
  assert.equal(feed.getTankState('tf').fuelMass < 1e-6 || feed.getTankState('to').oxidizerMass < 1e-6, true);
});
