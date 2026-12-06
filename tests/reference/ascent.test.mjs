// S22 reference suite: vehicle mass table, thrust and ideal vacuum Δv for F9B5 and Falcon Heavy.
//
// Source note: the numbers below were frozen on 2026-12-06 from this repository's own data and
// `summariseVehicle` (the model is the artefact under test; published figures are the S10 sanity
// targets, ±15 % mass / ±10 % height / ±3 % sea-level thrust / ±30 % ideal vacuum Δv). They are a
// regression baseline, not an independent measurement. A physics or data change that moves them
// must be called out in PnI/STATE.md (Plan §10 regression rule).
//
// Tolerances: 1e-4 relative, which absorbs float re-association but catches any data edit.

import { test, assert } from '../harness.mjs';
import { TICKS } from '../../src/config/constants.js';
import { buildVehicle } from '../../src/vehicle/stack-builder.js';
import { summariseVehicle } from '../../src/vehicle/vehicle-report.js';
import { loadStructureDefinitionsNode, loadVehicleFile, runAscent, runStagedAscent } from '../../src/sim/runner-node.js';

export const REFERENCE = Object.freeze({
  f9b5: Object.freeze({
    massKg: 549687.763039022,
    heightM: 74.36668541032255,
    partCount: 27,
    totalDvVacMps: 10880.033335000693,
    burns: Object.freeze([
      Object.freeze({ id: 'stage1', engineCount: 9, m0: 549687.763039022, m1: 138687.763039022, thrustSlN: 7619787.820059775, twrSl: 1.413533591617376, ispVacS: 311.00000000000006, dvVacMps: 4200.050640236779, burnTimeS: 152.38217963165576 }),
      Object.freeze({ id: 'stage2', engineCount: 1, m0: 125178.7116977767, m1: 17678.7116977767, ispVacS: 348, dvVacMps: 6679.982694763914, burnTimeS: 373.97224923547395 }),
    ]),
  }),
  fh: Object.freeze({
    massKg: 1394871.7015033208,
    heightM: 74.36668541032255,
    partCount: 63,
    totalDvVacMps: 13509.08483153924,
    burns: Object.freeze([
      Object.freeze({ id: 'liftoff', engineCount: 27, m0: 1394871.7015033208, m1: 346821.70150332083, thrustSlN: 22859363.46017934, twrSl: 1.6711259905536633, ispVacS: 311.0000000000001, dvVacMps: 4244.644544410611, burnTimeS: 129.5248526869074 }),
      Object.freeze({ id: 'core', engineCount: 9, m0: 323637.763039022, m1: 138687.76303902201, ispVacS: 311.00000000000006, dvVacMps: 2584.457592364714, burnTimeS: 68.57198083424508 }),
      Object.freeze({ id: 'stage2', engineCount: 1, m0: 125178.7116977767, m1: 17678.7116977767, ispVacS: 348, dvVacMps: 6679.982694763914, burnTimeS: 373.97224923547395 }),
    ]),
  }),
});

const REL = 1e-4;

const runAscentFor = (id) => runAscent({ vehicleId: id, maxTicks: TICKS(400), includeCommands: true });
const runStagedFor = (id) => runStagedAscent({ vehicleId: id, maxTicks: TICKS(240) });

function near(actual, expected, label, rel = REL) {
  const error = Math.abs(actual - expected) / Math.max(Number.EPSILON, Math.abs(expected));
  assert.ok(error <= rel, `${label}: ${actual} vs ${expected} (relative error ${error.toExponential(2)} > ${rel})`);
}

test('reference: F9B5 and FH mass table, thrust and burn plan match the stored run', () => {
  const data = loadVehicleFile();
  const structures = loadStructureDefinitionsNode();
  for (const id of ['f9b5', 'fh']) {
    const expected = REFERENCE[id];
    const summary = summariseVehicle(buildVehicle(data, id, { structureDefinitions: structures }));
    near(summary.massKg, expected.massKg, `${id} mass`);
    near(summary.heightM, expected.heightM, `${id} height`);
    assert.equal(summary.partCount, expected.partCount, `${id} part count`);
    near(summary.totalDvVacMps, expected.totalDvVacMps, `${id} total ideal vacuum Δv`);
    assert.equal(summary.burns.length, expected.burns.length, `${id} burn count`);
    for (const [index, burn] of summary.burns.entries()) {
      const want = expected.burns[index];
      assert.equal(burn.id, want.id, `${id} burn ${index} id`);
      assert.equal(burn.engineCount, want.engineCount, `${id} ${burn.id} engine count`);
      near(burn.startMassKg, want.m0, `${id} ${burn.id} start mass`);
      near(burn.endMassKg, want.m1, `${id} ${burn.id} end mass`);
      if (want.thrustSlN !== undefined) near(burn.thrustSlN, want.thrustSlN, `${id} ${burn.id} sea-level thrust`);
      if (want.twrSl !== undefined) near(burn.twrSl, want.twrSl, `${id} ${burn.id} liftoff T/W`);
      near(burn.ispVacS, want.ispVacS, `${id} ${burn.id} vacuum Isp`);
      near(burn.dvVacMps, want.dvVacMps, `${id} ${burn.id} ideal vacuum Δv`);
      if (want.burnTimeS !== undefined) near(burn.burnTimeS, want.burnTimeS, `${id} ${burn.id} burn time`);
    }
  }
});

test('reference: ascent max-Q timing and peak dynamic pressure for F9B5 and FH', () => {
  const expected = {
    f9b5: { maxQPa: 36081.01893560899, maxQSeconds: 64.03750000000001, maxQTick: 5123, liftoffTick: 321, altitudeM: 84203.08049697801 },
    fh: { maxQPa: 48249.48087715423, maxQSeconds: 51.962500000000006, maxQTick: 4157, liftoffTick: 321, altitudeM: 143235.833085238 },
  };
  for (const id of ['f9b5', 'fh']) {
    const ascent = runAscentFor(id);
    const want = expected[id];
    near(ascent.maxQPa, want.maxQPa, `${id} peak dynamic pressure`);
    near(ascent.maxQSeconds, want.maxQSeconds, `${id} max-Q time`);
    near(ascent.altitudeM, want.altitudeM, `${id} altitude at 400 s`);
    const maxQ = ascent.events.find((event) => event.type === 'max_q');
    const liftoff = ascent.events.find((event) => event.type === 'liftoff');
    assert.ok(maxQ, `${id} emitted max_q`);
    assert.ok(liftoff, `${id} emitted liftoff`);
    assert.equal(maxQ.tick, want.maxQTick, `${id} max-Q tick`);
    assert.equal(liftoff.tick, want.liftoffTick, `${id} liftoff tick`);
    assert.equal(ascent.eventCounts.clamps_released, 1, `${id} one clamp release`);
  }
});

test('reference: staging timeline and detached hardware for F9B5 and FH', () => {
  const expected = {
    f9b5: {
      ticks: 19200,
      altitudeM: 193216.06738651823,
      separations: [
        { tick: 12189, partId: 's2-skirt', massKg: 126414.87068978549 },
        { tick: 12830, partId: 'fairing-b', massKg: 618.0794960043871 },
        { tick: 12830, partId: 'fairing-a', massKg: 618.0794960043871 },
      ],
      bodyIds: ['f9b5', 'f9b5-upper', 'f9b5-fairing-1', 'f9b5-fairing-2'],
    },
    fh: {
      ticks: 19200,
      altitudeM: 362609.69885141123,
      separations: [
        { tick: 12189, partId: 'sl-skirt', massKg: 19011.179130364915 },
        { tick: 12189, partId: 'sr-skirt', massKg: 19011.179130364915 },
        { tick: 12190, partId: 's2-skirt', massKg: 126414.87068978549 },
        { tick: 12831, partId: 'fairing-b', massKg: 618.0794960043871 },
        { tick: 12831, partId: 'fairing-a', massKg: 618.0794960043871 },
      ],
      bodyIds: ['fh', 'fh-sl-skirt', 'fh-sr-skirt', 'fh-upper', 'fh-fairing-1', 'fh-fairing-2'],
    },
  };
  for (const id of ['f9b5', 'fh']) {
    const staged = runStagedFor(id);
    const want = expected[id];
    assert.equal(staged.ticks, want.ticks, `${id} staged run ticks`);
    assert.equal(staged.fairingSplit, true, `${id} fairing split`);
    near(staged.altitudeM, want.altitudeM, `${id} altitude at 240 s`);
    assert.equal(staged.separations.length, want.separations.length, `${id} separation count`);
    for (const [index, separation] of staged.separations.entries()) {
      const ref = want.separations[index];
      assert.equal(separation.partId, ref.partId, `${id} separation ${index} part`);
      assert.equal(separation.tick, ref.tick, `${id} ${ref.partId} separation tick`);
      near(separation.detachedMassKg, ref.massKg, `${id} ${ref.partId} detached mass`);
    }
    assert.deepEqual(staged.bodies.map((body) => body.id), want.bodyIds, `${id} final body ids`);
  }
});
