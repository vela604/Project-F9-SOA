import { test, assert } from '../harness.mjs';
import { readFileSync } from 'node:fs';
import { CONTACT, TICKS } from '../../src/config/constants.js';
import { DEG } from '../../src/config/units.js';
import { earthRotationAngle, siteToEci, siteToEciVelocity, siteToEciVector } from '../../src/frames/frames.js';
import * as mat3 from '../../src/math/mat3.js';
import * as quat from '../../src/math/quat.js';
import { loadSitesRegistryNode } from '../../src/world/sites-node.js';
import { buildVehicle } from '../../src/vehicle/stack-builder.js';
import { wirePropellantFeed } from '../../src/vehicle/feed-binding.js';
import { attachContact, hullContactPoints, legContactPoints, legStiffness, landingReport, createContactModel } from '../../src/sim/contact.js';
import { createSimulation, stepSimulation } from '../../src/sim/core.js';
import { createEventLog } from '../../src/sim/events.js';
import { addBody, createBody, createSimState, refreshMassProperties } from '../../src/sim/state.js';
import { runBoosterDrop } from '../../src/sim/runner-node.js';

const VEHICLES = JSON.parse(readFileSync('data/vehicles/f9-vehicles.json', 'utf8'));
const STRUCTURES = JSON.parse(readFileSync('data/parts/f9b5-structures.json', 'utf8')).parts;
const SITE = loadSitesRegistryNode().get('lz-fl-1');
const assembly = () => buildVehicle(VEHICLES, 'f9b5', { structureDefinitions: STRUCTURES }).assembly;

test('contact: leg feet come from the leg part data and follow the deployment fraction', () => {
  const asm = assembly();
  const legs = asm.get('legs');
  const feet = legContactPoints(asm, 1);
  assert.equal(feet.length, legs.params.legCount);
  assert.ok(feet.every((foot) => foot.kind === 'leg' && foot.partId === 'legs'));
  const radius = Math.hypot(feet[0].position[0], feet[0].position[1]);
  assert.ok(radius > legs.params.attachRadius, 'deployed feet swing outboard of the hinge');
  assert.ok(feet[0].position[2] < 0, 'deployed feet reach below the aft plane');

  assert.deepEqual(legContactPoints(asm, 0), [], 'stowed legs are not a ground interface');
  const half = legContactPoints(asm, 0.5);
  assert.equal(half.length, 4);
  assert.ok(half[0].position[2] > feet[0].position[2], 'half-deployed feet are still above the fully deployed ones');
  assert.throws(() => legContactPoints(asm, 1.5), RangeError);
  assert.throws(() => legContactPoints(asm, Number.NaN), RangeError);

  const hull = hullContactPoints(asm);
  assert.equal(hull.length, 10, 'the hull interface is every engine exit plane (nine Merlins and the MVac)');
  assert.ok(hull.every((point) => point.kind === 'hull'));
  assert.equal(legStiffness(legs), legs.params.landingLoad / CONTACT.legStrokeM);
});

test('contact: the scripted booster drop with legs down settles upright and only loads the legs', () => {
  const summary = runBoosterDrop();
  assert.equal(summary.termination, 'landed', JSON.stringify(summary.landing));
  const report = summary.landing;
  assert.equal(report.landed, true);
  assert.equal(report.crashed, false);
  assert.deepEqual(report.reasons, []);
  assert.equal(report.hullContacts, 0);
  assert.equal(report.legContacts, 4);
  assert.ok(report.peakLegForceN < 700000 * 1.4, `peak leg force ${report.peakLegForceN}`);
  assert.ok(report.touchdownVerticalSpeedMps < 0 && report.touchdownVerticalSpeedMps > -CONTACT.maxTouchdownVerticalSpeedMps);
  assert.ok(report.touchdownTiltDeg < 0.1);
  assert.equal(summary.eventCounts.touchdown, 1);
  assert.equal(summary.eventCounts.landed, 1);
  assert.equal(summary.eventCounts.crash, undefined);

  // Deterministic: the same drop gives the same state hash.
  assert.equal(runBoosterDrop().hash, summary.hash);
});

test('contact: legs-up and too-fast impacts report a crash with the reason', () => {
  const legsUp = runBoosterDrop({ deploy: 0 });
  assert.equal(legsUp.termination, 'crashed');
  assert.equal(legsUp.landing.landed, false);
  assert.ok(legsUp.landing.reasons.includes('hull_contact'), JSON.stringify(legsUp.landing.reasons));
  assert.equal(legsUp.landing.hullContacts, 9);
  assert.equal(legsUp.landing.legContacts, 0);

  const fast = runBoosterDrop({ dropHeightM: 3 });
  assert.equal(fast.termination, 'crashed');
  assert.ok(fast.landing.reasons.includes('vertical_speed'), JSON.stringify(fast.landing));
  assert.ok(fast.landing.touchdownVerticalSpeedMps < -CONTACT.maxTouchdownVerticalSpeedMps);
  assert.equal(fast.eventCounts.crash, 1);
});

test('contact: a tilted body on the pad gets a righting moment, and a flat one only a normal force', () => {
  const asm = assembly();
  const wiring = wirePropellantFeed(asm);
  for (const tankId of wiring.tankIds) wiring.feed.loadTank(tankId, 0);
  const site = Object.freeze({ ...SITE.frame, id: SITE.id });
  const feet = legContactPoints(asm, 1);
  const lowest = Math.min(...feet.map((foot) => foot.position[2]));
  const comZ = asm.massProperties().centerOfMass[2] - lowest;
  const theta = earthRotationAngle(0, 0);
  const c1 = siteToEciVector(new Float64Array(3), site, Float64Array.of(1, 0, 0), theta);
  const c2 = siteToEciVector(new Float64Array(3), site, Float64Array.of(0, 1, 0), theta);
  const c3 = siteToEciVector(new Float64Array(3), site, Float64Array.of(0, 0, 1), theta);
  const qEnu = quat.fromMat3(new Float64Array(4), mat3.fromColumns(new Float64Array(9), c1, c2, c3));

  const tilts = [0, 3 * DEG];
  const moments = [];
  for (const tilt of tilts) {
    for (const penetration of [0.02]) {
      const state = createSimState();
      const enu = Float64Array.of(0, 0, comZ - penetration);
      const r = siteToEci(new Float64Array(3), site, enu, theta);
      const v = siteToEciVelocity(new Float64Array(3), site, new Float64Array(3), enu, theta);
      const qLocal = quat.fromAxisAngle(new Float64Array(4), [1, 0, 0], tilt);
      const q = quat.multiply(new Float64Array(4), qEnu, qLocal);
      const body = createBody({ id: 'booster', assembly: asm, r, v, q });
      addBody(state, body);
      refreshMassProperties(body);
      attachContact(body, { site, siteId: SITE.id, surface: SITE.type, deploy: 1 });
      const sim = createSimulation({ state });
      const result = body.contact.forces(sim, body);
      moments.push({ tilt, force: Array.from(result.forceBody), moment: Array.from(result.momentBody) });
      void stepSimulation;
    }
  }
  const flat = moments[0];
  assert.ok(flat.force[2] > 0, 'flat contact pushes up along body +Z');
  assert.ok(Math.abs(flat.moment[0]) < 1, `flat contact has no meaningful rolling moment, got ${flat.moment[0]}`);
  const tilted = moments[1];
  assert.ok(tilted.force[2] > 0);
  assert.ok(tilted.moment[0] < 0, `positive tilt about body X must give a negative (restoring) X moment, got ${tilted.moment[0]}`);
  const bare = createBody({ id: 'no-contact', massProperties: { mass: 1, centerOfMass: [0, 0, 0], inertia: [1, 0, 0, 0, 1, 0, 0, 0, 1] }, r: [7e6, 0, 0], v: [0, 0, 0] });
  assert.equal(landingReport(bare), null);
  assert.throws(() => createContactModel({ site: {} }), TypeError);
});

test('contact: the events log timestamps touchdown and the crash on the tick they happen', () => {
  const asm = assembly();
  const wiring = wirePropellantFeed(asm);
  for (const tankId of wiring.tankIds) wiring.feed.loadTank(tankId, 0);
  const site = Object.freeze({ ...SITE.frame, id: SITE.id });
  const feet = legContactPoints(asm, 1);
  const comZ = asm.massProperties().centerOfMass[2] - Math.min(...feet.map((foot) => foot.position[2])) + 0.3;
  const theta = earthRotationAngle(0, 0);
  const c1 = siteToEciVector(new Float64Array(3), site, Float64Array.of(1, 0, 0), theta);
  const c2 = siteToEciVector(new Float64Array(3), site, Float64Array.of(0, 1, 0), theta);
  const c3 = siteToEciVector(new Float64Array(3), site, Float64Array.of(0, 0, 1), theta);
  const q = quat.fromMat3(new Float64Array(4), mat3.fromColumns(new Float64Array(9), c1, c2, c3));
  const state = createSimState();
  const enu = Float64Array.of(0, 0, comZ);
  const body = createBody({
    id: 'booster', assembly: asm,
    r: siteToEci(new Float64Array(3), site, enu, theta),
    v: siteToEciVelocity(new Float64Array(3), site, new Float64Array(3), enu, theta),
    q,
  });
  addBody(state, body);
  attachContact(body, { site, siteId: SITE.id, surface: SITE.type, deploy: 0 });
  const events = createEventLog();
  const sim = createSimulation({ state, events });
  for (let i = 0; i < TICKS(2); i += 1) stepSimulation(sim);
  const crash = events.first('crash');
  assert.ok(crash, 'a legs-up drop crashes');
  assert.equal(crash.data.reason, 'hull_contact');
  assert.ok(crash.tick > 0 && crash.tick <= state.tick);
  assert.equal(events.list({ type: 'touchdown' }).length, 1);
  assert.equal(events.list({ type: 'landed' }).length, 0);
});
