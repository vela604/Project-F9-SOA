// ZADS-5A Core Overhaul Batch 1 acceptance tests.
// Covers: droneship 6 m SSOT + pad guard + antimeridian wrap, coupled effective-mass friction &
// true 'landed' settle (incl. low-Izz stress), frame-rate-independent accumulator, O(1) event
// updates, atomic restoreSnapshot rollback, macrotask fast-forward yield, and single epoch->theta0.
import { test, assert } from '../harness.mjs';
import { DEG } from '../../src/config/units.js';
import { TICKS } from '../../src/config/constants.js';
import * as quat from '../../src/math/quat.js';
import * as mat3 from '../../src/math/mat3.js';
import {
  earthRotationAngle,
  siteToEci,
  siteToEciVelocity,
  siteToEciVector,
} from '../../src/frames/frames.js';
import { createSitesRegistry } from '../../src/world/sites.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';
import { CONTACT_DEFAULTS,
  querySurface,
} from '../../src/sim/contact.js';
import { createSceneryManager } from '../../src/render/scenery.js';
import { createScenario } from '../../src/sim/scenarios.js';
import { clearConstraint, stepSimulation } from '../../src/sim/core.js';
import {
  createSnapshot,
  restoreSnapshot,
  serializeSnapshot,
  deserializeSnapshot,
} from '../../src/sim/snapshot.js';
import { hashState } from '../../src/sim/state.js';
import { fastForward, fastForwardYielding } from '../../src/sim/fastforward.js';
import { createMissionController } from '../../src/ui/controller.js';
import { createRenderEngine } from '../../src/render/scene.js';
import { createEphemeris, julianDate } from '../../src/world/ephemeris.js';
import { loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { THREE, Scene } from '../render/three-stub.mjs';

const DATA = loadVehicleData();
const SITES = loadSitesFile();

const scenario = (id, extra = {}) => createScenario(id, { data: DATA, sites: SITES, ...extra });

function uprightQuat(frame, theta) {
  const e1 = siteToEciVector(new Float64Array(3), frame, Float64Array.of(1, 0, 0), theta);
  const e2 = siteToEciVector(new Float64Array(3), frame, Float64Array.of(0, 1, 0), theta);
  const e3 = siteToEciVector(new Float64Array(3), frame, Float64Array.of(0, 0, 1), theta);
  const m = mat3.fromColumns(mat3.create(), e1, e2, e3);
  return quat.normalize(new Float64Array(4), quat.fromMat3(new Float64Array(4), m));
}

function landingSession(siteId, { lowIzz = false } = {}) {
  // Landing legs carry the booster, not the full 561 t stack (full-stack leg load exceeds the
  // 980 kN leg limit introduced with ZADS-5B crash consequences). Use the booster-only rig.
  const sc = scenario('landing-approach', { siteId });
  const { sim, body, session } = sc;
  const ctrl = session.hardware.get(body.id);
  ctrl.applyLegDeploy(true);
  for (let i = 0; i < 400; i += 1) ctrl.step(body);
  assert.ok(ctrl.legsLocked(body), 'legs must lock before release');

  clearConstraint(body);
  body.w.fill(0);
  if (lowIzz) {
    body.inertia[8] /= 5;
    mat3.invert(body.inertiaInv, body.inertia);
  }

  const site = SITES.get(siteId);
  const frame = site.frame;
  const theta = earthRotationAngle(sim.state.tick, sim.state.theta0);
  const deckAlt = site.type === 'droneship' ? site.contactAltM : 0;
  // `altitudeM` is the structural root (aft skirt plane) altitude, so add the COM offset.
  // Start just clear of the deck so the gentle -1.5 m/s touchdown stays below the crash gates.
  const enu = Float64Array.of(0, 0, deckAlt + CONTACT_DEFAULTS.footClearance + 0.2 + body.comRoot[2]);
  body.r.set(siteToEci(new Float64Array(3), frame, enu, theta));
  body.v.set(siteToEciVelocity(new Float64Array(3), frame, Float64Array.of(0, 0, -1.5), enu, theta));
  body.q.set(uprightQuat(frame, theta));
  body.cache = null;
  return { sim, body, session };
}

function assertSettled({ sim, body, session }, label) {
  let settled = false;
  let lastSummary = null;
  for (let i = 0; i < TICKS(10); i += 1) {
    stepSimulation(sim);
    const summary = session.contactSummary(body.id);
    if (summary) lastSummary = summary;
    const status = session.contactStatus(body.id);
    if (status?.settled) { settled = true; break; }
    if (!Number.isFinite(body.r[0]) || !Number.isFinite(body.r[1]) || !Number.isFinite(body.r[2])) break;
  }
  assert.equal(settled, true, `${label}: must settle within 10 s`);
  assert.equal(session.events.log.has('landed'), true, `${label}: 'landed' event must be logged`);
  assert.ok(lastSummary, `${label}: contact summary must exist`);
  assert.ok(lastSummary.tilt < 2 * DEG, `${label}: final tilt must be < 2 deg, got ${lastSummary.tilt / DEG}`);
  assert.ok(lastSummary.motion.rateRadS < 0.02, `${label}: final rate must be < 0.02 rad/s, got ${lastSummary.motion.rateRadS}`);
}

// ---------------------------------------------------------------------------------------------
// 1. Droneship physics-vs-render SSOT + Strongback pad guard + antimeridian wrap.

test('ZADS-5A.1 droneship 6 m SSOT matches scenery, pads stay flush and antimeridian wraps', () => {
  const ds = SITES.get('droneship-atlantic');
  assert.equal(ds.deckLengthM, 91, 'default droneship deck length must be 91 m');
  assert.equal(ds.deckWidthM, 52, 'default droneship deck width must be 52 m');
  assert.equal(ds.contactAltM, 6, 'default droneship deck height must be 6 m');
  assert.ok(Object.isFrozen(ds), 'site objects must stay frozen');

  const surf = querySurface(SITES, ds.frame.lat, ds.frame.lon);
  assert.equal(surf.kind, 'droneship');
  assert.equal(surf.siteId, 'droneship-atlantic');
  assert.equal(surf.altitudeM, ds.frame.alt + ds.contactAltM, 'droneship surface uses the 6 m deck height');

  const scene = new Scene();
  const manager = createSceneryManager({ THREE, scene, sites: SITES });
  const ship = manager.getSiteGroup('droneship-atlantic');
  assert.ok(ship, 'scenery must build the droneship group');
  assert.equal(ship.userData.contactAltM, 6, 'render deck height matches physics 6 m');
  assert.equal(ship.userData.deckLengthM, 91, 'render deck length matches site 91 m');
  assert.equal(ship.userData.deckWidthM, 52, 'render deck width matches site 52 m');
  const shipBottom = ship.userData.parts.hull.geometry.parameters.depth;
  assert.equal(shipBottom, 91, 'barge long axis follows site deckLengthM');

  // Strongback launch pad & landing zone remain flush at frame.alt (never contactAltM).
  for (const id of ['launch-f9-fl', 'lz-fl-1']) {
    const site = SITES.get(id);
    const padSurf = querySurface(SITES, site.frame.lat, site.frame.lon);
    assert.equal(padSurf.kind, site.type);
    assert.equal(padSurf.altitudeM, site.frame.alt, `${id} must stay flush at frame.alt`);
    assert.notEqual(padSurf.altitudeM, site.frame.alt + site.contactAltM, `${id} must not inject contactAltM`);
  }
  manager.dispose();

  // Custom droneship: contactAltM 8, deckLengthM 100, deckWidthM 60 — query and renderer agree.
  const customData = {
    schema: 1,
    sites: [{
      id: 'custom-ship',
      name: 'Custom droneship',
      type: 'droneship',
      lat: 10,
      lon: 20,
      alt: 0,
      heading: 0,
      compatibleVehicles: ['f9b5'],
      parts: ['deck'],
      contactAltM: 8,
      deckLengthM: 100,
      deckWidthM: 60,
    }],
    oceanAreas: [{ id: 'custom-ocean', name: 'Custom ocean', lat: 10, lon: 20, radius: 500000 }],
  };
  const custom = createSitesRegistry(customData);
  const customShip = custom.get('custom-ship');
  const customSurf = querySurface(custom, customShip.frame.lat, customShip.frame.lon);
  assert.equal(customSurf.kind, 'droneship');
  assert.equal(customSurf.altitudeM, customShip.frame.alt + 8);
  const customManager = createSceneryManager({ THREE, scene: new Scene(), sites: custom });
  const customGroup = customManager.getSiteGroup('custom-ship').userData;
  assert.equal(customGroup.contactAltM, 8, 'custom render deck height matches 8 m');
  assert.equal(customGroup.deckLengthM, 100, 'custom render deck length matches 100 m');
  assert.equal(customGroup.deckWidthM, 60, 'custom render deck width matches 60 m');
  customManager.dispose();

  // Antimeridian: a shipsite just east of +180° must be hit from just west of -180°.
  const wrapData = {
    schema: 1,
    sites: [{
      id: 'antimeridian-ship',
      name: 'Antimeridian droneship',
      type: 'droneship',
      lat: 0,
      lon: 179.999,
      alt: 0,
      heading: 90,
      compatibleVehicles: ['f9b5'],
      parts: ['deck'],
      contactAltM: 8,
      deckLengthM: 1000,
      deckWidthM: 60,
    }],
    oceanAreas: [{ id: 'antimeridian-ocean', name: 'Dateline ocean', lat: 0, lon: 179.999, radius: 500000 }],
  };
  const wrapSites = createSitesRegistry(wrapData);
  const wrapShip = wrapSites.get('antimeridian-ship');
  const wrapSurf = querySurface(wrapSites, 0, -179.999 * DEG);
  assert.equal(wrapSurf.kind, 'droneship', 'antimeridian query must hit across the ±180° wrap');
  assert.equal(wrapSurf.siteId, 'antimeridian-ship');
  assert.equal(wrapSurf.altitudeM, wrapShip.frame.alt + wrapShip.contactAltM);
});

// ---------------------------------------------------------------------------------------------
// 2. Coupled effective-mass friction: true 'landed' settle on pad + droneship, and low-Izz.

test('ZADS-5A.2 coupled friction settles with landed event on pad, droneship and low-Izz', () => {
  assertSettled(landingSession('lz-fl-1'), 'pad lz-fl-1');
  assertSettled(landingSession('droneship-atlantic'), 'droneship-atlantic');
  assertSettled(landingSession('lz-fl-1', { lowIzz: true }), 'low-Izz pad lz-fl-1');
  assertSettled(landingSession('droneship-atlantic', { lowIzz: true }), 'low-Izz droneship-atlantic');
});

// ---------------------------------------------------------------------------------------------
// 3. Frame-rate-independent advanceFrame accumulator.

test('ZADS-5A.3 advanceFrame accumulator is frame-rate independent and resets on pause/quickload', () => {
  for (const hz of [30, 60, 90, 120]) {
    const sc = scenario('pad-ready');
    const controller = createMissionController({ scenario: sc, data: DATA, sites: SITES });
    controller.play();
    for (let i = 0; i < hz; i += 1) controller.advanceFrame(1 / hz);
    const ticks = controller.sim.state.tick;
    assert.ok(Math.abs(ticks - 80) <= 2, `${hz} Hz: expected 80 ± 2 ticks in 1 s, got ${ticks}`);
    const ui = controller.getUiState();
    assert.ok(Number.isFinite(ui.effectiveSimRate) && ui.effectiveSimRate > 0, `${hz} Hz: effectiveSimRate must be exposed`);
    controller.dispose();
  }

  {
    const sc = scenario('pad-ready');
    const controller = createMissionController({ scenario: sc, data: DATA, sites: SITES });
    controller.setTimeScale(0.5);
    controller.play();
    for (let i = 0; i < 60; i += 1) controller.advanceFrame(1 / 60);
    const ticks = controller.sim.state.tick;
    assert.ok(Math.abs(ticks - 40) <= 1, `60 Hz 0.5x: expected 40 ± 1 ticks, got ${ticks}`);
    controller.pause();
    assert.equal(controller.getUiState().effectiveSimRate, 0, 'pause clears effectiveSimRate');
    controller.dispose();
  }

  // pause() resets the fractional accumulator.
  {
    const sc = scenario('pad-ready');
    const controller = createMissionController({ scenario: sc, data: DATA, sites: SITES });
    controller.play();
    assert.equal(controller.advanceFrame(1 / 120), 0, 'sub-tick frame returns 0 ticks');
    controller.pause();
    controller.play();
    assert.equal(controller.advanceFrame(1 / 120), 0, 'pause must reset fractional accumulator');
    assert.equal(controller.sim.state.tick, 0);
    controller.dispose();
  }

  // quickload() resets the fractional accumulator.
  {
    const sc = scenario('pad-ready');
    const controller = createMissionController({ scenario: sc, data: DATA, sites: SITES });
    const saved = controller.quicksave();
    controller.play();
    assert.equal(controller.advanceFrame(1 / 120), 0);
    controller.quickload(saved);
    assert.equal(controller.advanceFrame(1 / 120), 0, 'quickload must reset fractional accumulator');
    assert.equal(controller.sim.state.tick, 0);
    controller.dispose();
  }
});

// ---------------------------------------------------------------------------------------------
// 4. O(1) EventSystem.update with 20,000 pre-existing events.

test('ZADS-5A.4 EventSystem.update is fast with 20,000 events and returns only new events', () => {
  const sc = scenario('pad-ready');
  const { sim, session } = sc;
  for (let i = 0; i < 10; i += 1) stepSimulation(sim);
  const log = session.events.log;
  for (let i = 0; i < 20000; i += 1) log.record('anomaly', { tick: 0, message: 'bulk', data: { i } });
  assert.equal(log.length >= 20000, true);

  const start = performance.now();
  for (let i = 0; i < 100; i += 1) {
    const before = log.length;
    const added = session.events.update(sim);
    assert.equal(added.length, log.length - before, 'update must return exactly the newly appended events');
  }
  const avgMs = (performance.now() - start) / 100;
  assert.ok(avgMs < 2, `EventSystem.update must average < 2 ms/tick with 20k events, got ${avgMs.toFixed(4)} ms`);

  // A fresh update that genuinely appends an event returns only that new event.
  const asc = scenario('mid-ascent');
  const alog = asc.session.events.log;
  for (let i = 0; i < 20000; i += 1) alog.record('anomaly', { tick: 0, message: 'bulk', data: { i } });
  asc.session.events.update(asc.sim); // prime previous measurement
  const n = Math.hypot(asc.body.r[0], asc.body.r[1], asc.body.r[2]);
  for (let i = 0; i < 3; i += 1) asc.body.v[i] = -(asc.body.r[i] / n) * 100;
  const beforeNew = alog.length;
  const fresh = asc.session.events.update(asc.sim);
  assert.ok(fresh.length > 0, 'downward transition at altitude must append apogee');
  assert.equal(fresh.length, alog.length - beforeNew, 'fresh slice length must equal appended count');
  assert.ok(fresh.some((event) => event.type === 'apogee'), 'new apogee event must be returned');
  for (const event of fresh) {
    assert.equal(event.tick, asc.sim.state.tick, 'returned events must be the newly recorded ones');
    assert.notEqual(event.message, 'bulk', 'pre-existing events must not be returned');
  }
});

// ---------------------------------------------------------------------------------------------
// 5. Atomic restoreSnapshot: topology mismatch and hash mismatch roll back cleanly.

test('ZADS-5A.5 restoreSnapshot rollback leaves live state untouched on failure', () => {
  {
    const sc = scenario('mid-ascent');
    const { sim, session } = sc;
    const preStaging = createSnapshot(session);
    const foreign = deserializeSnapshot(serializeSnapshot(preStaging));
    const foreignBody = foreign.sim.bodies[0];
    const foreignPartId = 'foreign-vehicle-part';
    if (foreignBody.rootPartId === foreignBody.partIds[0]) foreignBody.rootPartId = foreignPartId;
    foreignBody.partIds[0] = foreignPartId;
    const split = session.separateStage('s1');
    assert.equal(split.detached.length, 1);
    assert.equal(sim.state.bodies.size, 2, 'stage separation must produce two bodies');

    const hashBefore = hashState(sim.state);
    const tickBefore = sim.state.tick;
    let error = null;
    try {
      restoreSnapshot(session, foreign, { sites: SITES });
    } catch (err) {
      error = err;
    }
    assert.ok(error, 'restoring a snapshot with a foreign/unknown part id must throw');
    assert.equal(error.code, 'topology_mismatch');
    assert.equal(hashState(sim.state), hashBefore, 'failed restore must not mutate state hash');
    assert.equal(sim.state.tick, tickBefore, 'failed restore must not mutate tick');
    assert.equal(sim.state.bodies.size, 2, 'failed restore must not remove bodies');
  }

  {
    const sc = scenario('mid-ascent');
    const { sim, body, session } = sc;
    const snap = createSnapshot(session);
    const transfer = deserializeSnapshot(serializeSnapshot(snap));
    transfer.hash = (transfer.hash[0] === '0' ? '1' : '0') + transfer.hash.slice(1);
    for (let i = 0; i < 5; i += 1) stepSimulation(sim);
    const hashBefore = hashState(sim.state);
    const tickBefore = sim.state.tick;
    const rBefore = Array.from(body.r);
    const vBefore = Array.from(body.v);
    const logBefore = session.events.log.length;

    let error = null;
    try {
      restoreSnapshot(session, transfer, { sites: SITES });
    } catch (err) {
      error = err;
    }
    assert.ok(error, 'tampered hash must throw');
    assert.equal(error.code, 'hash_mismatch');
    assert.equal(hashState(sim.state), hashBefore, 'hash_mismatch must roll back the state hash');
    assert.equal(sim.state.tick, tickBefore, 'hash_mismatch must roll back the tick');
    assert.deepEqual(Array.from(body.r), rBefore, 'hash_mismatch must roll back position');
    assert.deepEqual(Array.from(body.v), vBefore, 'hash_mismatch must roll back velocity');
    assert.equal(session.events.log.length, logBefore, 'hash_mismatch must roll back session event log');
  }
});

// ---------------------------------------------------------------------------------------------
// 6. fastForwardYielding yields a macrotask while remaining bit-identical.

test('ZADS-5A.6 fastForwardYielding yields macrotasks and matches synchronous hash', async () => {
  const sync = fastForward(scenario('mid-ascent').session, { maxTicks: 80 });
  const asyncSc = scenario('mid-ascent');
  let timerFired = false;
  const timer = setTimeout(() => { timerFired = true; }, 0);
  const yielding = await fastForwardYielding(asyncSc.session, { maxTicks: 80, chunkTicks: 20 });
  clearTimeout(timer);
  assert.equal(timerFired, true, 'setTimeout(0) must run while fastForwardYielding is awaiting');
  assert.equal(yielding.ticksRun, sync.ticksRun);
  assert.equal(yielding.endTick, sync.endTick);
  assert.equal(yielding.hash, sync.hash, 'yielding fast-forward must be bit-identical to synchronous');
});

// ---------------------------------------------------------------------------------------------
// 7. Single epoch -> theta0 alignment across scenario, render engine, controller & loadScenario.

test('ZADS-5A.7 single epoch->theta0 alignment survives render engine and loadScenario', () => {
  const eph = createEphemeris({ jd0: julianDate(2026, 6, 21, 15, 0, 0) });
  const sc = scenario('pad-ready', { vehicleId: 'f9b5', ephemeris: eph });
  assert.equal(sc.sim.state.theta0, eph.theta0, 'scenario sim theta0 must equal ephemeris theta0');
  assert.equal(sc.ephemeris?.theta0, eph.theta0, 'scenario must expose the resolved ephemeris');

  // jd0-only path also resolves the same ephemeris theta0.
  const viaJd = scenario('pad-ready', { vehicleId: 'f9b5', jd0: julianDate(2026, 6, 21, 15, 0, 0) });
  assert.equal(viaJd.sim.state.theta0, eph.theta0, 'jd0 wiring must align theta0');

  const engine = createRenderEngine({
    THREE,
    canvas: {},
    quality: 'low',
    ephemeris: eph,
    sites: SITES,
  });
  assert.equal(engine.ephemeris.theta0, eph.theta0, 'render engine must expose the resolved ephemeris');

  const controller = createMissionController({
    scenario: sc,
    data: DATA,
    sites: SITES,
    renderEngine: engine,
  });
  assert.equal(controller.sim.state.theta0, eph.theta0);
  controller.loadScenario('mid-ascent');
  assert.equal(controller.sim.state.theta0, eph.theta0, 'loadScenario must preserve ephemeris theta0');
  assert.equal(controller.scenario.ephemeris?.theta0, eph.theta0, 'reloaded scenario must keep ephemeris');

  controller.dispose();
  engine.dispose();
});
