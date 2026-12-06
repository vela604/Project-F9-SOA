// S22 reference suite: landing hardware sanity.
//
// Source note: frozen on 2026-12-06 from `runBoosterDrop()` (empty tanks, legs deployed, 0.5 m drop
// over the LZ deck). The physical touchstone is the leg set's rated load in the part data: a landed
// booster must rest on its leg pads (no hull contact), stay upright, and not exceed the leg-load
// sanity bound. The exact tick and contact force are regression values, not measurements.
//
// Tolerances: contact forces may move with any contact-model change; the structural checks
// (landed, leg-only contact, upright, no crash/bounce) are the acceptance criteria.

import { test, assert } from '../harness.mjs';
import { runBoosterDrop } from '../../src/sim/runner-node.js';

export const REFERENCE = Object.freeze({
  vehicleId: 'f9b5',
  siteId: 'lz-fl-1',
  surface: 'landingZone',
  deploy: 1,
  dropHeightM: 0.5,
  ticks: 206,
  seconds: 2.575,
  termination: 'landed',
  landing: Object.freeze({
    touching: true,
    contacts: 4,
    legContacts: 4,
    hullContacts: 0,
    normalForceN: 346938.8756005664,
    peakForceN: 627682.3165068913,
    peakLegForceN: 627682.3165068913,
    touchdownTick: 27,
    touchdownVerticalSpeedMps: -3.1823892058405265,
    touchdownHorizontalSpeedMps: 0.0028417981409236976,
    touchdownTiltDeg: 0.0011934805881794915,
    settleTicks: 160,
    landed: true,
    crashed: false,
    reasons: Object.freeze([]),
    bounced: false,
  }),
});

test('reference: F9B5 booster lands on legs within the hardware sanity bounds', () => {
  const result = runBoosterDrop({ vehicleId: 'f9b5' });
  const ref = REFERENCE;
  assert.equal(result.vehicleId, ref.vehicleId);
  assert.equal(result.siteId, ref.siteId);
  assert.equal(result.surface, ref.surface);
  assert.equal(result.deploy, ref.deploy);
  assert.equal(result.dropHeightM, ref.dropHeightM);
  assert.equal(result.termination, 'landed');
  assert.equal(result.landing.landed, true);
  assert.equal(result.landing.crashed, false);
  assert.equal(result.landing.bounced, false);
  assert.deepEqual(result.landing.reasons, []);
  assert.equal(result.landing.touching, true);

  // Hardware sanity: all four legs carry it, nothing else touches, it stays upright, and no leg
  // sees more than twice the settled load.
  assert.equal(result.landing.legContacts, 4);
  assert.equal(result.landing.hullContacts, 0);
  assert.equal(result.landing.contacts, 4);
  assert.ok(Math.abs(result.landing.touchdownTiltDeg) < 0.01, `touchdown tilt ${result.landing.touchdownTiltDeg} deg`);
  assert.ok(Math.abs(result.landing.touchdownVerticalSpeedMps) < 4, `touchdown vertical speed ${result.landing.touchdownVerticalSpeedMps} m/s`);
  assert.ok(Math.abs(result.landing.touchdownHorizontalSpeedMps) < 0.1, `touchdown horizontal speed ${result.landing.touchdownHorizontalSpeedMps} m/s`);
  assert.ok(result.landing.peakLegForceN <= 2 * result.landing.normalForceN,
    `peak leg force ${result.landing.peakLegForceN} N vs settled ${result.landing.normalForceN} N`);
  assert.ok(result.landing.normalForceN > 0);

  // Regression values (see the source note).
  assert.equal(result.ticks, ref.ticks);
  assert.equal(result.landing.touchdownTick, ref.landing.touchdownTick);
  assert.equal(result.landing.settleTicks, ref.landing.settleTicks);
  assert.equal(result.eventCounts.touchdown, 1);
  assert.equal(result.eventCounts.landed, 1);
  const rel = (actual, expected) => Math.abs(actual - expected) / Math.abs(expected);
  assert.ok(rel(result.landing.touchdownVerticalSpeedMps, ref.landing.touchdownVerticalSpeedMps) < 1e-4, 'touchdown vertical speed reference');
  assert.ok(rel(result.landing.normalForceN, ref.landing.normalForceN) < 1e-4, 'settled normal force reference');
  assert.ok(rel(result.landing.peakLegForceN, ref.landing.peakLegForceN) < 1e-4, 'peak leg force reference');
  assert.equal(result.cheated, false);
});
