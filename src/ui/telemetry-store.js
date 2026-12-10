/**
 * S19 telemetry store: the single bridge between `session.recorder`, the event log, the live bodies
 * and the UI panels. Pure JavaScript (zero DOM) so every channel and summary is testable in Node.
 *
 * The recorder is the only telemetry source of truth. Panels read the recorder rows (or the
 * controller's latest-row helper); body cards are a read-only projection of `sim.state.bodies` +
 * `feed.snapshot()`.
 */

import { G0, SECONDS } from '../config/constants.js';
import { engineThrust } from '../parts/engines.js';
import { measureBody } from '../sim/events.js';
import { computeOsculatingOrbit } from '../render/orbit-math.js';
import { speedOfSoundAt } from '../world/atmosphere-us76.js';

export const STANDARD_TELEMETRY_IDS = Object.freeze([
  'altitudeM',
  'speedMps',
  'verticalSpeedMps',
  'dynamicPressurePa',
  'mach',
  'accelG',
  'thrustN',
  'throttleAvg',
  'massKg',
  'propellantKg',
  'apogeeM',
  'perigeeM',
]);

const finiteOrZero = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const clamp = (value, lo, hi) => (value < lo ? lo : (value > hi ? hi : value));
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function activeBodyOf(sim, session) {
  return session?.activeBody ?? sim.state.bodies.values().next().value ?? null;
}

function stagesOf(body) {
  const stages = new Set();
  if (!body?.assembly) return stages;
  for (const part of body.assembly.nodes.values()) {
    if (typeof part.capabilities?.stage === 'string') stages.add(part.capabilities.stage);
  }
  return stages;
}

function inferBodyRole(body) {
  const stages = stagesOf(body);
  const labels = [...stages];
  const hasCore = labels.some((stage) => stage === 's1' || stage === 'core');
  const hasUpper = labels.includes('s2');
  const hasBooster = labels.some((stage) => (
    stage === 'booster' || stage.endsWith('-b') || stage.startsWith('sl-') || stage.startsWith('sr-')
  ));
  if (hasCore && hasUpper) return 'VEHICLE';
  if (hasBooster) return 'BOOSTER';
  if (hasUpper) return 'STAGE 2';
  if (hasCore) return 'STAGE 1';
  if (labels.includes('fairing')) return 'FAIRING';
  return 'VEHICLE';
}

function ownedTanks(body, feedSnapshot) {
  if (!feedSnapshot?.tanks) return [];
  const stages = stagesOf(body);
  return feedSnapshot.tanks.filter((tank) => stages.has(tank.domain));
}

function tankTotals(tanks) {
  let propellantKg = 0;
  let weightedFill = 0;
  let weight = 0;
  let fillSum = 0;
  for (const tank of tanks) {
    propellantKg += finiteOrZero(tank.propellantMassKg);
    const mass = Math.max(0, finiteOrZero(tank.totalMassKg));
    const fill = clamp(finiteOrZero(tank.fillFraction), 0, 1);
    weightedFill += fill * mass;
    weight += mass;
    fillSum += fill;
  }
  const propellantFraction = tanks.length === 0
    ? 0
    : clamp(weight > 0 ? weightedFill / weight : fillSum / tanks.length, 0, 1);
  return Object.freeze({ propellantKg, propellantFraction });
}

function orbitFor(body) {
  if (!body?.r || !body?.v) return null;
  try {
    return computeOsculatingOrbit(body.r, body.v);
  } catch {
    return null;
  }
}

function contactStateOf(body, session) {
  const status = session?.contactStatus?.(body.id);
  if (status?.splashdownLogged) return 'splashdown';
  if (status?.crashLogged) return 'crash';
  if (status?.landedLogged) return 'landed';
  if (status?.touchdownLogged) return 'touchdown';
  if (body.constraint) return 'pad';
  return 'airborne';
}

function thrustOf(sim, session, body) {
  if (!body?.assembly) return { thrustN: 0, throttleAvg: 0, engines: 0 };
  let thrustN = 0;
  let throttleSum = 0;
  let engines = 0;
  for (const part of body.assembly.nodes.values()) {
    const engine = part.capabilities?.resolvedEngine;
    if (!engine) continue;
    engines += 1;
    const state = session.engineState(part.id);
    if (!state) continue;
    const flow = clamp(finiteOrZero(state.massFlowFraction), 0, 1);
    throttleSum += flow;
    if (!(flow > 0)) continue;
    const delivered = clamp(finiteOrZero(sim.engineDelivery?.get?.(part.id) ?? 1), 0, 1);
    const massFlowFraction = clamp(flow * delivered, 0, 1);
    if (!(massFlowFraction > 0)) continue;
    try {
      const ambient = session.ambientPressureFor(part.id);
      thrustN += finiteOrZero(engineThrust(engine, { massFlowFraction, ambientPressurePa: ambient }).thrustN);
    } catch {
      // A transient bad state must never break the telemetry row.
    }
  }
  return Object.freeze({ thrustN, throttleAvg: engines > 0 ? throttleSum / engines : 0, engines });
}

const ENSURED = new WeakSet();
const LIVE_READERS = new WeakMap();

/**
 * Read the live channel values without writing a recorder row. Used by the HUD before the first
 * scheduled sample and while the recorder grid is between samples.
 */
export function readLiveTelemetry(session) {
  const read = session?.recorder ? LIVE_READERS.get(session.recorder) : null;
  if (!read) return null;
  const measured = read();
  const tick = session.sim?.state?.tick ?? 0;
  return Object.freeze({ tick, timeS: SECONDS(tick), ...measured.values });
}


/**
 * Idempotently register the 12 standard mission-control channels on one recorder.
 * Existing auto-registered body channels are replaced with active-body-aware getters (a separated
 * upper stage becomes the active body), while later calls are a no-op.
 *
 * @param {object} session  flight session with `recorder`, `sim`, `activeBody`
 * @param {object|null} feed vehicle feed (tank mass telemetry)
 */
export function ensureTelemetryChannels(session, feed = null) {
  if (!session?.recorder || typeof session.recorder.addChannel !== 'function') {
    throw new TypeError('ensureTelemetryChannels: session.recorder is required');
  }
  const recorder = session.recorder;
  if (ENSURED.has(recorder)) return recorder;

  const sim = session.sim;
  const scratch = {
    rEcef: new Float64Array(3),
    lla: new Float64Array(3),
    windEnu: new Float64Array(3),
    windEcef: new Float64Array(3),
    vAir: new Float64Array(3),
    atm: { T: 0, p: 0, rho: 0, a: 0, mu: 0 },
  };
  let cacheTick = -1;
  let cache = null;
  let accelBodyId = null;
  let accelTick = null;
  let accelSpeed = 0;

  function measure(simNow) {
    const tick = simNow.state.tick;
    if (cacheTick === tick) return cache;
    const body = activeBodyOf(simNow, session);
    let measured = null;
    let orbit = null;
    let thrust = Object.freeze({ thrustN: 0, throttleAvg: 0 });
    let tanks = [];
    if (body?.r && body?.v) {
      measured = measureBody(simNow, body, scratch);
      orbit = orbitFor(body);
      thrust = thrustOf(simNow, session, body);
      if (feed && typeof feed.snapshot === 'function') tanks = ownedTanks(body, feed.snapshot());
    }

    let accelG = 0;
    if (body) {
      const speed = measured ? measured.speedMps : 0;
      if (accelBodyId === body.id && accelTick !== null && tick > accelTick) {
        const dt = SECONDS(tick - accelTick);
        if (dt > 0) accelG = Math.abs(speed - accelSpeed) / dt / G0;
      }
      accelBodyId = body.id;
      accelTick = tick;
      accelSpeed = speed;
    }

    const totals = tankTotals(tanks);
    const altitudeM = measured ? measured.altitudeM : 0;
    const speedMps = measured ? measured.speedMps : 0;
    let soundSpeed = 0;
    if (Number.isFinite(altitudeM)) {
      try {
        soundSpeed = speedOfSoundAt(altitudeM, simNow.config?.deltaT ?? 0);
      } catch {
        soundSpeed = 0;
      }
    }

    cache = Object.freeze({
      body,
      measured,
      orbit,
      thrust,
      totals,
      values: Object.freeze({
        altitudeM: finiteOrZero(altitudeM),
        speedMps: finiteOrZero(speedMps),
        verticalSpeedMps: finiteOrZero(measured?.verticalSpeedMps),
        dynamicPressurePa: finiteOrZero(measured?.dynamicPressurePa),
        mach: soundSpeed > 0 ? finiteOrZero(speedMps / soundSpeed) : 0,
        accelG: finiteOrZero(accelG),
        thrustN: finiteOrZero(thrust.thrustN),
        throttleAvg: clamp(finiteOrZero(thrust.throttleAvg), 0, 1),
        massKg: finiteOrZero(body?.mass),
        propellantKg: finiteOrZero(totals.propellantKg),
        apogeeM: finiteOrZero(orbit?.markers?.apoapsis?.altitudeM),
        perigeeM: finiteOrZero(orbit?.markers?.periapsis?.altitudeM),
      }),
    });
    cacheTick = tick;
    return cache;
  }

  const channel = (id, unit, label, read) => {
    if (recorder.hasChannel(id)) recorder.removeChannel(id);
    recorder.addChannel({ id, unit, label, getter: (ctx) => finiteOrZero(read(measure(ctx.sim))) });
  };

  channel('altitudeM', 'm', 'Altitude', (m) => m.values.altitudeM);
  channel('speedMps', 'm/s', 'Speed', (m) => m.values.speedMps);
  channel('verticalSpeedMps', 'm/s', 'Vertical Speed', (m) => m.values.verticalSpeedMps);
  channel('dynamicPressurePa', 'Pa', 'Dynamic Pressure (q)', (m) => m.values.dynamicPressurePa);
  channel('mach', '-', 'Mach', (m) => m.values.mach);
  channel('accelG', 'g', 'Acceleration', (m) => m.values.accelG);
  channel('thrustN', 'N', 'Thrust', (m) => m.values.thrustN);
  channel('throttleAvg', '-', 'Throttle', (m) => m.values.throttleAvg);
  channel('massKg', 'kg', 'Total Mass', (m) => m.values.massKg);
  channel('propellantKg', 'kg', 'Propellant', (m) => m.values.propellantKg);
  channel('apogeeM', 'm', 'Apogee', (m) => m.values.apogeeM);
  channel('perigeeM', 'm', 'Perigee', (m) => m.values.perigeeM);

  ENSURED.add(recorder);
  LIVE_READERS.set(recorder, () => measure(session.sim));
  return recorder;
}

/** Human-readable telemetry formatting. Non-finite input renders as an em dash. */
export function formatMetric(value, unit = '-') {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  switch (unit) {
    case 'm':
      return abs >= 10000 ? `${(value / 1000).toFixed(2)} km` : `${value.toFixed(1)} m`;
    case 'Pa':
      return abs >= 1000 ? `${(value / 1000).toFixed(2)} kPa` : `${value.toFixed(0)} Pa`;
    case 'N':
      return abs >= 1000 ? `${(value / 1000).toFixed(1)} kN` : `${value.toFixed(0)} N`;
    case 'kg':
      return `${Math.round(value).toLocaleString('en-US')} kg`;
    case 'm/s':
      return `${value.toFixed(1)} m/s`;
    case 'g':
      return `${value.toFixed(2)} g`;
    case '-':
    default:
      return `${value.toFixed(2)}`;
  }
}

/**
 * Frozen per-body cards for every live body. Reads only; never mutates `sim.state` or the feed.
 */
export function getBodiesSummary(sim, session, feed = null) {
  const feedSnapshot = feed && typeof feed.snapshot === 'function' ? feed.snapshot() : null;
  const activeId = session?.activeBody?.id ?? null;
  const cards = [];
  for (const body of sim.state.bodies.values()) {
    const measured = measureBody(sim, body);
    const elements = orbitFor(body);
    const totals = tankTotals(ownedTanks(body, feedSnapshot));
    cards.push(Object.freeze({
      id: body.id,
      role: inferBodyRole(body),
      isActive: body.id === activeId,
      altitudeM: finiteOrZero(measured.altitudeM),
      speedMps: finiteOrZero(measured.speedMps),
      verticalSpeedMps: finiteOrZero(measured.verticalSpeedMps),
      massKg: finiteOrZero(body.mass),
      propellantKg: finiteOrZero(totals.propellantKg),
      propellantFraction: totals.propellantFraction,
      contactState: contactStateOf(body, session),
      orbitKind: elements?.valid ? elements.kind : (elements?.kind ?? 'unknown'),
      apogeeM: finiteOrZero(elements?.markers?.apoapsis?.altitudeM),
      perigeeM: finiteOrZero(elements?.markers?.periapsis?.altitudeM),
    }));
  }
  return Object.freeze(cards);
}

/**
 * Watches the live body set. The first sync seeds silently; any later new body (stage separation,
 * fairing split) auto-opens the `bodies` panel if it is registered.
 */
export function createBodyWatcher(layoutManager) {
  let seenIds = new Set();

  function sync(sim) {
    const ids = [...sim.state.bodies.keys()];
    if (seenIds.size === 0) {
      seenIds = new Set(ids);
      return Object.freeze({ spawned: Object.freeze([]), total: ids.length });
    }
    const spawned = ids.filter((id) => !seenIds.has(id));
    for (const id of spawned) seenIds.add(id);
    if (spawned.length > 0 && layoutManager?.get?.('bodies')) {
      layoutManager.setVisible('bodies', true);
      layoutManager.setCollapsed('bodies', false);
    }
    return Object.freeze({ spawned: Object.freeze([...spawned]), total: ids.length });
  }

  function reset(sim = null) {
    seenIds = new Set();
    return sim ? sync(sim) : null;
  }

  return Object.freeze({ sync, reset, get seenIds() { return Object.freeze([...seenIds]); } });
}

export const TIMELINE_CATEGORIES = Object.freeze(['all', 'flight', 'separation', 'landing', 'cheat']);

const EVENT_CATEGORY = Object.freeze({
  flight: new Set(['ignition', 'shutdown', 'liftoff', 'max-q', 'meco', 'apogee', 'entry', 'entry-interface', 'staging-conditions']),
  separation: new Set(['separation', 'stage-separate', 'fairing-split', 'clamp-release']),
  landing: new Set(['legs-deploy', 'touchdown', 'landed', 'crash', 'tip-over', 'splashdown']),
  cheat: new Set(['cheat', 'anomaly']),
});

function matchesCategory(event, category) {
  if (category === 'all') return true;
  return EVENT_CATEGORY[category]?.has(event.type) === true;
}

/**
 * Category + case-insensitive text filter for the timeline panel.
 * @param {ReadonlyArray<object>} events  `session.events.log.list()` result
 * @param {{category?:string,search?:string}} [filter]
 */
export function filterTimelineEvents(events, { category = 'all', search = '' } = {}) {
  if (!Array.isArray(events) && !ArrayBuffer.isView(events)) {
    // EventLog.list() returns a frozen Array.
    if (!isObject(events) || typeof events.length !== 'number') return Object.freeze([]);
  }
  if (!TIMELINE_CATEGORIES.includes(category)) {
    throw new RangeError(`filterTimelineEvents: category must be one of ${TIMELINE_CATEGORIES.join(', ')}`);
  }
  const needle = String(search ?? '').trim().toLowerCase();
  const out = [];
  for (const event of events) {
    if (!matchesCategory(event, category)) continue;
    if (needle.length > 0) {
      const haystack = `${event.type} ${event.message} ${event.severity}`.toLowerCase();
      if (!haystack.includes(needle)) continue;
    }
    out.push(event);
  }
  return Object.freeze(out);
}
