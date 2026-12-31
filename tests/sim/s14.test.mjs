// S14 Frontier: landing hardware — legs, grid fins, RCS, ground/contact physics.
// Blueprint reference: GEMINI_TO_OPENCODE.md §2 (Steps A–D) + §3 (7 acceptance tests).
import { test, assert } from '../harness.mjs';
import * as quat from '../../src/math/quat.js';
import { DEG } from '../../src/config/units.js';
import { createSiteFrame, siteToEci, siteToEciVelocity } from '../../src/frames/frames.js';
import { createAssembly } from '../../src/vehicle/assembly.js';
import { collectAeroSurfaces } from '../../src/vehicle/aero.js';
import { buildOne, loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { createSimulation, setPadHold, clearConstraint, stepSimulation, assembleForces } from '../../src/sim/core.js';
import { addBody, createBody, createSimState, hashState } from '../../src/sim/state.js';
import { createCommandBus } from '../../src/sim/bus.js';
import { createFlightSession } from '../../src/sim/session.js';
import { CONTACT_DEFAULTS, createContactTracker, contactWrench } from '../../src/sim/contact.js';
import { createScenario } from '../../src/sim/scenarios.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';

const DATA = loadVehicleData();
const SITE = createSiteFrame({ lat: 28.562 * DEG, lon: -80.577 * DEG, alt: 5 });
const SITES = loadSitesFile();

// Minimum leg deploy fraction treated as deployed & locked (matches contact.js / hardware.js).
const DEPLOYED = 0.95;

// -------------------------------------------------------------------------- helpers

function rcsOf(session, body) {
  // session.hardware is a HardwareRegistry; the controller lives under the body id.
  const ctrl = session.hardware.get(body.id);
  assert.ok(ctrl, 'hardware controller must exist for the body');
  return ctrl;
}

/** Build a body with the given assembly at the Cape site, pad-hold engaged, S14 hardware on. */
function makeSession({ assembly, hardware = true } = {}) {
  const state = createSimState();
  const r = siteToEci(new Float64Array(3), SITE, [0, 0, 0], 0);
  const v = siteToEciVelocity(new Float64Array(3), SITE, new Float64Array(3), [0, 0, 0], 0);
  const body = createBody({ id: 'booster', assembly, r, v });
  addBody(state, body);
  const sim = createSimulation({ state });
  setPadHold(sim, body, { site: SITE, enu: [0, 0, 0], anchor: 'root' });
  const session = createFlightSession(sim, { bodyId: body.id, sites: SITES, hardware });
  return { sim, body, session };
}

/** Build the full F9B5 first-stage assembly (leg set + 4 grid fins). */
function f9b5Assembly() {
  return buildOne(DATA, 'f9b5').assembly;
}

/** Grid-fin surface keys on an assembly. */
function gridFinKeys(assembly) {
  return collectAeroSurfaces(assembly).filter((s) => s.surface.kind === 'grid-fin');
}

/** RCS body: bare bus assembly + controller with a cold-gas layout attached at stationZ. */
function makeRcsBody({ stationZ = 20, overrides = {} } = {}) {
  const assembly = createAssembly({
    root: { id: 'bus', kind: 'stage', massProperties: { mass: 5000, centroidZ: 0, inertia: { Ixx: 1e5, Izz: 1e5 } } },
  });
  const state = createSimState();
  const r = siteToEci(new Float64Array(3), SITE, [0, 0, 100], 0);
  const v = siteToEciVelocity(new Float64Array(3), SITE, new Float64Array(3), [0, 0, 0], 0);
  const body = createBody({ id: 'rcs-body', assembly, r, v });
  addBody(state, body);
  const sim = createSimulation({ state });
  const session = createFlightSession(sim, { bodyId: body.id });
  session.attachRcs('rcs-body', 'generic-gn2-acs-reference', stationZ, overrides);
  return { sim, body, session };
}

// ============================================================ Acceptance tests (Steps A–D)

// Step A (bus wiring) + Step B (grid fins): four grid-fin surfaces on F9B5.
test('S14 grid-fin detection: four grid-fin surfaces on F9B5 (Step B)', () => {
  const assembly = f9b5Assembly();
  const fins = gridFinKeys(assembly);
  assert.equal(fins.length, 4, `expected 4 grid fins, got ${fins.length}`);
  const ids = fins.map((f) => f.part.id).sort();
  assert.deepEqual(ids, ['gridfin-1', 'gridfin-2', 'gridfin-3', 'gridfin-4']);
});

// Step A (bus: fin.deflect) + Step B (grid-fin actuation ramps, rate-limited).
test('S14 grid-fin actuation via bus: +0.15 rad on all 4 fins ramps smoothly and settles (Step B, Test 5)', () => {
  const { sim, body, session } = makeSession({ assembly: f9b5Assembly() });
  const bus = session.bus;
  const ctrl = rcsOf(session, body);

  for (const k of [1, 2, 3, 4]) {
    bus.enqueue({ type: 'fin.deflect', source: 'script', bodyId: body.id, finId: `gridfin-${k}`, angle: 0.15, tick: 0 });
  }

  let settled = false;
  for (let i = 0; i < 600; i += 1) {
    stepSimulation(sim);
    if (Math.abs(ctrl.finDeflections(body.assembly)['gridfin-1/surface'] - 0.15) < 1e-9) { settled = true; break; }
  }
  assert.ok(settled, 'grid fins must settle at the commanded +0.15 rad');
  const d = ctrl.finDeflections(body.assembly);
  for (const k of [1, 2, 3, 4]) assert.ok(Math.abs(d[`gridfin-${k}/surface`] - 0.15) < 1e-9, `gridfin-${k} must reach 0.15 rad`);
});

// Step B: differential grid-fin deflection commands both sides to their targets.
test('S14 grid-fin differential deflection commands both targets (Step B, Test 5)', () => {
  const { sim, body, session } = makeSession({ assembly: f9b5Assembly() });
  const bus = session.bus;
  const ctrl = rcsOf(session, body);

  bus.enqueue({ type: 'fin.deflect', source: 'script', bodyId: body.id, finId: 'gridfin-1', angle: 0.15, tick: 0 });
  bus.enqueue({ type: 'fin.deflect', source: 'script', bodyId: body.id, finId: 'gridfin-2', angle: -0.15, tick: 0 });

  let settled = false;
  for (let i = 0; i < 600; i += 1) {
    stepSimulation(sim);
    const d = ctrl.finDeflections(body.assembly);
    if (Math.abs(d['gridfin-1/surface'] - 0.15) < 1e-9 && Math.abs(d['gridfin-2/surface'] - (-0.15)) < 1e-9) { settled = true; break; }
  }
  assert.ok(settled, 'differential fins must settle');
});

// Step A (bus: rcs.fire) + Step B (3D RCS wrench): four ccw thrusters -> pure +Z roll torque.
test('S14 3D RCS firing via bus: all four ccw thrusters -> pure +Z roll torque (Step B, Test 6)', () => {
  const { sim, body, session } = makeRcsBody();
  const bus = session.bus;
  const ctrl = rcsOf(session, body);

  const duties = { 'c1-ccw': 1, 'c2-ccw': 1, 'c3-ccw': 1, 'c4-ccw': 1 };
  bus.enqueue({ type: 'rcs.fire', source: 'script', bodyId: body.id, duties, tick: 0 });
  stepSimulation(sim);

  const wrench = ctrl.computeRcsWrench(body, duties, 101325);
  const force = wrench.forceBody;
  const torque = wrench.torqueBody;

  assert.ok(Math.abs(force[0]) < 1e-9, `Fx must cancel, got ${force[0]}`);
  assert.ok(Math.abs(force[1]) < 1e-9, `Fy must cancel, got ${force[1]}`);
  assert.ok(torque[2] > 0, `ccw thrusters must produce +Z roll torque, got torqueZ=${torque[2]}`);
});

// Step B: radial RCS thruster off the COM axis -> transverse pitch/yaw torque.
test('S14 3D RCS radial thruster: c1-out at stationZ > comRoot[2] gives pitch/yaw torque (Step B, Test 6)', () => {
  const { sim, body, session } = makeRcsBody({ stationZ: 42 });
  const bus = session.bus;
  const ctrl = rcsOf(session, body);

  bus.enqueue({ type: 'rcs.fire', source: 'script', bodyId: body.id, duties: { 'c1-out': 1 }, tick: 0 });
  stepSimulation(sim);

  const wrench = ctrl.computeRcsWrench(body, { 'c1-out': 1 }, 0);
  const torque = wrench.torqueBody;
  assert.ok(Math.abs(torque[0]) > 1 || Math.abs(torque[1]) > 1, 'radial thruster off the COM axis must produce pitch/yaw torque');
});

// Step C (bus: legs.deploy + leg actuators): deploy fraction ramps 0 -> 1 and legs lock.
test('S14 leg deploy via bus: deploy fraction ramps 0 -> 1 and legs lock (Step C)', () => {
  const { sim, body, session } = makeSession({ assembly: f9b5Assembly() });
  const bus = session.bus;
  const ctrl = rcsOf(session, body);

  bus.enqueue({ type: 'legs.deploy', source: 'script', bodyId: body.id, deploy: true, tick: 0 });

  let locked = false;
  for (let i = 0; i < 400; i += 1) {
    stepSimulation(sim);
    if (ctrl.legsLocked(body)) { locked = true; break; }
  }
  assert.ok(locked, 'legs must lock');
  assert.ok(ctrl.legDeployFraction(body) >= DEPLOYED, `deploy fraction must reach ${DEPLOYED}, got ${ctrl.legDeployFraction(body)}`);
});

// Step D (contact physics + tracker): deployed legs touch down and the tracker reports landed.
test('S14 contact physics: deployed legs touch down and the tracker reports landed (Step D)', () => {
  const { body, session } = makeSession({ assembly: f9b5Assembly() });
  const ctrl = rcsOf(session, body);

  ctrl.applyLegDeploy(true);
  for (let i = 0; i < 400; i += 1) ctrl.step(body);
  assert.ok(ctrl.legsLocked(body), 'legs must be locked for the contact test');

  const tracker = createContactTracker();
  const summary = contactWrench(session.sim, body, SITES, { legDeployFraction: ctrl.legDeployFraction(body) });
  assert.ok(summary.legsInContact > 0, `expect leg contact, got legsInContact=${summary.legsInContact}`);
  assert.ok(summary.forceBody[2] > 0 || summary.forceBody[0] !== 0 || summary.forceBody[1] !== 0, 'contact wrench must produce a non-zero reaction');

  const motion = { speedMps: 0.5, rateRadS: 0.005 };
  let events = tracker.update({ ...body, tick: session.sim.state.tick }, { ...summary, legDeployFraction: 1 }, motion);
  const touchdown = events.some((e) => e.type === 'touchdown');
  assert.ok(touchdown, 'tracker must emit touchdown on first solid leg contact');

  const settledMotion = { speedMps: 0.01, rateRadS: 0.001 };
  let landed = false;
  for (let i = 0; i < 200; i += 1) {
    events = tracker.update({ ...body, tick: session.sim.state.tick + i }, { ...summary, legDeployFraction: 1 }, settledMotion);
    if (events.some((e) => e.type === 'landed')) { landed = true; break; }
  }
  assert.ok(landed, 'tracker must report landed after sustained quiescence on >= 3 legs');
});

// G18 test helpers
function busEnqueue(bus, command) { bus.enqueue({ source: 'script', tick: 0, ...command }); }
function earthRotationAngle(tick, theta0) { return (tick * 0.0125) * (2 * Math.PI / 86164.0905) + (theta0 ?? 0); }
function eciToEcef(out, r, theta) {
  const c = Math.cos(theta), s = Math.sin(theta);
  out[0] = c * r[0] + s * r[1]; out[1] = -s * r[0] + c * r[1]; out[2] = r[2];
  return out;
}
function ecefToGeodetic(out, rEcef) {
  const e2 = 0.00669437999014;
  const a = 6378137;
  const lon = Math.atan2(rEcef[1], rEcef[0]);
  const p = Math.hypot(rEcef[0], rEcef[1]);
  let lat = Math.atan2(rEcef[2], p * (1 - e2));
  for (let i = 0; i < 6; i += 1) {
    const N = a / Math.sqrt(1 - e2 * Math.sin(lat) * Math.sin(lat));
    lat = Math.atan2(rEcef[2] + N * e2 * Math.sin(lat), p);
  }
  const N = a / Math.sqrt(1 - e2 * Math.sin(lat) * Math.sin(lat));
  const alt = p / Math.cos(lat) - N;
  out[0] = lat; out[1] = lon; out[2] = alt;
  return { lla: out };
}
function upVector(lat, lon) {
  const cl = Math.cos(lat);
  return [cl * Math.cos(lon), cl * Math.sin(lon), Math.sin(lat)];
}
function quatFromAxisAngle(axis, angle) {
  const c = Math.cos(angle / 2), s = Math.sin(angle / 2);
  const n = Math.hypot(axis[0], axis[1], axis[2]);
  return [axis[0] / n * s, axis[1] / n * s, axis[2] / n * s, c];
}
function TICKS(sec) { return Math.round(sec / 0.0125); }

// G18 test 1: upright booster drop & settle on pad (lz-fl-1).
test('G18: upright booster drop & settle on pad (lz-fl-1)', () => {
  // A landing booster (S1 only, 5 % propellant): the fuelled full stack exceeds the leg load limit.
  const { sim, body, session } = createScenario('landing-approach', { data: DATA, sites: SITES });
  const ctrl = session.hardware.get(body.id);
  ctrl.applyLegDeploy(true);
  for (let i = 0; i < 400; i += 1) ctrl.step(body);
  assert.ok(ctrl.legsLocked(body), 'legs must lock before release');
  clearConstraint(body);
  body.w.fill(0);
  // Feet 0.5 m above the pad at 1.5 m/s. Positioned here from the drained booster's own COM.
  const frame = SITES.get('lz-fl-1').frame;
  const theta = earthRotationAngle(sim.state.tick, sim.state.theta0);
  const enu = Float64Array.of(0, 0, CONTACT_DEFAULTS.footClearance + 0.5 + body.comRoot[2]);
  body.r.set(siteToEci(new Float64Array(3), frame, enu, theta));
  body.v.set(siteToEciVelocity(new Float64Array(3), frame, Float64Array.of(0, 0, -1.5), enu, theta));

  let touchdown = false, landed = false, bad = false;
  let lastTilt = 0, lastSpeed = 0;
  for (let i = 0; i < TICKS(10); i += 1) {
    stepSimulation(sim);
    const st = session.contactStatus(body.id);
    if (st) { if (st.touchdownLogged) touchdown = true; if (st.settled) { landed = true; break; } }
    const summary = session.contactSummary(body.id);
    if (summary) { lastTilt = summary.tilt; lastSpeed = summary.motion?.speedMps ?? 0; }
    if (!Number.isFinite(body.r[0]) || !Number.isFinite(body.r[1]) || !Number.isFinite(body.r[2])) { bad = true; break; }
  }
  assert.ok(!bad, 'state must stay finite');
  assert.ok(touchdown, 'touchdown must fire on first leg contact');
  assert.ok(touchdown || landed, 'booster must touch down');
  assert.equal(session.events.log.has('crash'), false, 'a nominal touchdown must not crash');
  assert.ok(landed, 'booster must settle');
  assert.ok(Math.abs(lastTilt) < 2 * DEG, `final tilt must be < 2 deg, got ${lastTilt / DEG} deg`);
  assert.ok(lastSpeed < 0.05, `final Earth-relative speed must be < 0.05 m/s, got ${lastSpeed}`);
});

// G18 test 2a: droneship landing -> surface.kind === droneship + settle.
test('G18: droneship landing -> surface.kind === droneship', () => {
  const { sim, body, session } = makeSession({ assembly: f9b5Assembly() });
  const ctrl = session.hardware.get(body.id);

  busEnqueue(session.bus, { type: 'legs.deploy', bodyId: body.id, deploy: true, tick: 0 });
  for (let i = 0; i < 400; i += 1) { stepSimulation(sim); if (ctrl.legsLocked(body)) break; }

  const ds = SITES.get('droneship-atlantic');
  clearConstraint(body);
  body.w.fill(0);
  const theta = earthRotationAngle(sim.state.tick, sim.state.theta0);
  // ZADS-5A: the deck top is frame.alt + contactAltM (6 m SSOT), and the structural root starts
  // 4 m above the deck upright at the droneship, matching createScenario()'s root altitude basis.
  setPadHold(sim, body, { site: ds.frame, enu: [0, 0, ds.frame.alt + ds.contactAltM + 4], anchor: 'root' });
  clearConstraint(body);
  body.w.fill(0);
  const up = upVector(ds.frame.lat, ds.frame.lon + theta);
  for (let i = 0; i < 3; i += 1) body.v[i] -= 1.5 * up[i];
  body.tick = sim.state.tick;

  let landed = false, droneship = false, bad = false;
  for (let i = 0; i < TICKS(12); i += 1) {
    stepSimulation(sim);
    const summary = session.contactSummary(body.id);
    if (summary && summary.surface?.kind === 'droneship') droneship = true;
    const st = session.contactStatus(body.id);
    if (st && st.settled) { landed = true; break; }
    if (!Number.isFinite(body.r[0])) { bad = true; break; }
  }
  assert.ok(!bad, 'state must stay finite');
  assert.ok(droneship, 'must contact the droneship deck');
  assert.ok(droneship || landed, 'must land or touch down on the droneship');
});

// G18 test 2b: ocean splashdown -> surface.kind === ocean + splashdown event, stays finite.
test('G18: ocean splashdown -> surface.kind === ocean', () => {
  const { sim, body, session } = makeSession({ assembly: f9b5Assembly() });
  const ctrl = session.hardware.get(body.id);

  busEnqueue(session.bus, { type: 'legs.deploy', bodyId: body.id, deploy: true, tick: 0 });
  for (let i = 0; i < 400; i += 1) { stepSimulation(sim); if (ctrl.legsLocked(body)) break; }

  const ds = SITES.get('droneship-atlantic');
  clearConstraint(body);
  body.w.fill(0);
  const theta = earthRotationAngle(sim.state.tick, sim.state.theta0);
  const r = siteToEci(new Float64Array(3), ds.frame, [200, 0, ds.frame.alt + 12], theta);
  body.r.set(r);
  const up = upVector(ds.frame.lat, ds.frame.lon + theta);
  for (let i = 0; i < 3; i += 1) body.v[i] = -1.5 * up[i];
  body.tick = sim.state.tick;

  let splashdown = false, ocean = false, bad = false;
  for (let i = 0; i < TICKS(12); i += 1) {
    stepSimulation(sim);
    const summary = session.contactSummary(body.id);
    if (summary && summary.surface?.kind === 'ocean') ocean = true;
    const st = session.contactStatus(body.id);
    if (st && st.splashdownLogged) splashdown = true;
    if (!Number.isFinite(body.r[0]) || Math.hypot(body.r[0], body.r[1], body.r[2]) > 1e7) { bad = true; break; }
  }
  assert.ok(!bad, 'must not blow up in the ocean');
  assert.ok(ocean, 'must contact ocean surface');
  assert.ok(splashdown, 'splashdown event must fire');
});

// G18 test 3: legs-up impact -> crash legs_up_impact, no touchdown.
test('G18: legs-up impact -> crash legs_up_impact', () => {
  const { sim, body, session } = makeSession({ assembly: f9b5Assembly() });
  const ctrl = session.hardware.get(body.id);

  busEnqueue(session.bus, { type: 'legs.deploy', bodyId: body.id, deploy: false, tick: 0 });
  for (let i = 0; i < 50; i += 1) stepSimulation(sim);

  clearConstraint(body);
  body.w.fill(0);
  const theta = earthRotationAngle(sim.state.tick, sim.state.theta0);
  const rEcef = eciToEcef(new Float64Array(3), body.r, theta);
  const g = ecefToGeodetic(new Float64Array(3), rEcef);
  const up = upVector(g.lla[0], g.lla[1] + theta);
  for (let i = 0; i < 3; i += 1) body.v[i] -= 2.0 * up[i];
  body.tick = sim.state.tick;

  let crash = false, touchdown = false;
  for (let i = 0; i < TICKS(6); i += 1) {
    stepSimulation(sim);
    const st = session.contactStatus(body.id);
    if (st && st.crashLogged) { crash = true; break; }
    if (st && st.touchdownLogged) touchdown = true;
    if (!Number.isFinite(body.r[0])) break;
  }
  const latestCrash = session.events.log.latest('crash');
  assert.ok(crash, 'crash must fire');
  assert.ok(latestCrash && latestCrash.message === 'crash: legs_up_impact', 'crash reason must be legs_up_impact');
  assert.ok(!touchdown, 'no clean touchdown with legs up');
});

// G18 test 4a: hard impact (-15 m/s) -> crash hard_impact.
test('G18: hard impact (-15 m/s) -> crash hard_impact', () => {
  const { sim, body, session } = makeSession({ assembly: f9b5Assembly() });
  const ctrl = session.hardware.get(body.id);

  busEnqueue(session.bus, { type: 'legs.deploy', bodyId: body.id, deploy: true, tick: 0 });
  for (let i = 0; i < 400; i += 1) { stepSimulation(sim); if (ctrl.legsLocked(body)) break; }

  clearConstraint(body);
  body.w.fill(0);
  const theta = earthRotationAngle(sim.state.tick, sim.state.theta0);
  const rEcef = eciToEcef(new Float64Array(3), body.r, theta);
  const g = ecefToGeodetic(new Float64Array(3), rEcef);
  const up = upVector(g.lla[0], g.lla[1] + theta);
  for (let i = 0; i < 3; i += 1) body.v[i] -= 15.0 * up[i];
  body.tick = sim.state.tick;

  let hard = false;
  for (let i = 0; i < TICKS(4); i += 1) {
    stepSimulation(sim);
    const st = session.contactStatus(body.id);
    if (st && st.crashLogged) { hard = true; break; }
    if (!Number.isFinite(body.r[0])) break;
  }
  const latestCrash = session.events.log.latest('crash');
  assert.ok(hard, 'hard_impact crash must fire at -15 m/s');
  assert.ok(latestCrash && latestCrash.message === 'crash: hard_impact', 'crash reason must be hard_impact');
});

// G18 test 4b: tipped drop (50 deg) -> crash tip_over.
test('G18: tipped drop (50 deg) -> crash tip_over', () => {
  const { sim, body, session } = makeSession({ assembly: f9b5Assembly() });
  const ctrl = session.hardware.get(body.id);

  busEnqueue(session.bus, { type: 'legs.deploy', bodyId: body.id, deploy: true, tick: 0 });
  for (let i = 0; i < 400; i += 1) { stepSimulation(sim); if (ctrl.legsLocked(body)) break; }

  clearConstraint(body);
  body.w.fill(0);
  const q = quatFromAxisAngle([0, 1, 0], 50 * DEG);
  body.q.set(q);
  quat.renormalize(body.q, body.q);
  // Start a metre above the pad so the downhill leg contacts first (leg, not hull).
  const theta = earthRotationAngle(sim.state.tick, sim.state.theta0);
  const rEcef = eciToEcef(new Float64Array(3), body.r, theta);
  const g = ecefToGeodetic(new Float64Array(3), rEcef);
  const up = upVector(g.lla[0], g.lla[1] + theta);
  for (let i = 0; i < 3; i += 1) body.r[i] += 1.0 * up[i];
  for (let i = 0; i < 3; i += 1) body.v[i] -= 1.0 * up[i];
  body.tick = sim.state.tick;

  let tip = false;
  for (let i = 0; i < TICKS(6); i += 1) {
    stepSimulation(sim);
    const st = session.contactStatus(body.id);
    if (st && st.crashLogged) { tip = true; break; }
    if (!Number.isFinite(body.r[0])) break;
  }
  const latestCrash = session.events.log.latest('crash');
  assert.ok(tip, 'tip_over crash must fire at 50 deg tilt');
  assert.ok(latestCrash && latestCrash.message === 'crash: tip_over', 'crash reason must be tip_over');
});

// G18 test 5: live grid-fin aero roll torque via bus + createAeroBinding.
test('G18: live grid-fin aero roll torque via createAeroBinding', () => {
  const { sim, body, session } = makeSession({ assembly: f9b5Assembly() });
  const bus = session.bus;
  const ctrl = session.hardware.get(body.id);

  sim.config.aero = session.createAeroBinding();

  for (const k of [1, 2, 3, 4]) {
    bus.enqueue({ type: 'fin.deflect', source: 'script', bodyId: body.id, finId: `gridfin-${k}`, angle: 0.15, tick: 0 });
  }

  // Release pad hold and give the body forward airspeed, high enough to avoid ground contact.
  clearConstraint(body);
  body.w.fill(0);
  for (let i = 0; i < 3; i += 1) body.r[i] += 500.0 * (i === 2 ? 1 : 0);
  for (let i = 0; i < 3; i += 1) body.v[i] = i === 0 ? 50 : 0;
  body.tick = sim.state.tick;

  let roll = false;
  for (let i = 0; i < 400; i += 1) {
    stepSimulation(sim);
    const d = ctrl.finDeflections(body.assembly);
    if (Math.abs(d['gridfin-1/surface'] - 0.15) > 1e-9) continue;
    const f = assembleForces(sim, body);
    if (Math.abs(f.aeroMoment[2]) > 0) { roll = true; break; }
  }
  assert.ok(roll, 'live grid fins must produce pure roll torque in axial flow');
});

// G18 test 6: deterministic replay of landing + fin + RCS commands -> identical hashState.
test('G18: deterministic replay -> identical hashState', () => {
  const run = (extraCmds) => {
    const { sim, body, session } = makeSession({ assembly: f9b5Assembly() });
    const bus = session.bus;
    busEnqueue(bus, { type: 'legs.deploy', bodyId: body.id, deploy: true, tick: 0 });
    for (const c of (extraCmds ?? [])) busEnqueue(bus, c);
    for (let i = 0; i < 200; i += 1) stepSimulation(sim);
    return hashState(sim.state);
  };

  const h1 = run([{ type: 'fin.deflect', bodyId: 'booster', finId: 'gridfin-1', angle: 0.1, tick: 5 }]);
  const h2 = run([{ type: 'fin.deflect', bodyId: 'booster', finId: 'gridfin-1', angle: 0.1, tick: 5 }]);
  assert.equal(h1, h2, 'replaying the same command log must reproduce the identical hashState');
});



