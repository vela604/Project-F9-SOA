// S14 Frontier: landing hardware — legs, grid fins, RCS, ground/contact physics.
// Blueprint reference: GEMINI_TO_OPENCODE.md §2 (Steps A–D) + §3 (7 acceptance tests).
import { test, assert } from '../harness.mjs';
import { DEG } from '../../src/config/units.js';
import { createSiteFrame, siteToEci, siteToEciVelocity } from '../../src/frames/frames.js';
import { createAssembly } from '../../src/vehicle/assembly.js';
import { collectAeroSurfaces } from '../../src/vehicle/aero.js';
import { buildOne, loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { createSimulation, setPadHold, stepSimulation } from '../../src/sim/core.js';
import { addBody, createBody, createSimState } from '../../src/sim/state.js';
import { createCommandBus } from '../../src/sim/bus.js';
import { createFlightSession } from '../../src/sim/session.js';
import { createContactTracker, contactWrench } from '../../src/sim/contact.js';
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
