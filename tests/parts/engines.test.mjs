import { test, assert } from '../harness.mjs';
import { evaluateReferences, listEngineIds, getEngine, engineThrust, resolveEngine, stepEngine, createEngineState, validateEngineState, ignitionsRemaining, defineEngine, describeEngineProvenance, EngineDataError } from '../../src/parts/engines.js';
import { RAPTOR_EXIT_DIAMETER_HISTORICAL_FAA, URL_SPACEX_F9, URL_SPACEX_UPDATES } from '../../src/parts/engine-data.js';
import { published, toSI } from '../../src/parts/provenance.js';

const SL = 101325;

test('engines: every datasheet-anchored THRUST reference is within its tolerance (1 %)', () => {
  let checked = 0;
  for (const id of listEngineIds()) {
    for (const row of evaluateReferences(id)) {
      if (row.quantity !== 'thrust' || row.knownDiscrepancy) continue;
      assert.ok(row.withinTolerance, `${id}/${row.id}: relError ${row.relError}`);
      assert.ok(Math.abs(row.relError) <= 0.01);
      checked += 1;
    }
  }
  assert.ok(checked >= 4);
});

test('engines: Merlin 1D sea-level thrust is the 845 kN calibration anchor', () => {
  const row = evaluateReferences('merlin-1d').find((r) => r.id === 'sl-thrust-spacex');
  assert.equal(row.independent, false);
  assert.ok(Math.abs(row.relError) < 1e-9);
});

test('engines: thrust is mdot*Ve - Pa*Ae and never negative', () => {
  const e = resolveEngine('merlin-1d');
  const vac = engineThrust(e, { massFlowFraction: 1, ambientPressurePa: 0 });
  const sl = engineThrust(e, { massFlowFraction: 1, ambientPressurePa: SL });
  assert.ok(vac.thrustN > sl.thrustN);
  assert.ok(Math.abs(vac.thrustN - sl.thrustN - sl.pressureLossN) < 1e-6);
  assert.equal(engineThrust(e, { massFlowFraction: 0, ambientPressurePa: SL }).thrustN, 0);
});

test('engines: unknown data is refused, never invented (cold gas at Pa > 0 needs an exit area)', () => {
  assert.throws(() => engineThrust('cold-gas-n2-reference', { massFlowFraction: 1, ambientPressurePa: SL }), (err) => err instanceof EngineDataError && err.code === 'not_established');
  assert.equal(engineThrust('cold-gas-n2-reference', { massFlowFraction: 1, ambientPressurePa: 0 }).thrustN > 0, true);
});

test('engines: invalid inputs are rejected', () => {
  assert.throws(() => engineThrust('merlin-1d', { massFlowFraction: 1.5, ambientPressurePa: 0 }), EngineDataError);
  assert.throws(() => engineThrust('merlin-1d', { massFlowFraction: 1 }), EngineDataError);
  assert.equal(getEngine('nope'), undefined);
});

test('engines: records are frozen and every record has an id and references array', () => {
  for (const id of listEngineIds()) {
    const e = getEngine(id);
    assert.ok(Object.isFrozen(e));
    assert.ok(Array.isArray(e.references));
  }
});

test('engines: state machine off -> starting -> running -> stopping -> off is deterministic', () => {
  const run = () => {
    const engine = resolveEngine('merlin-1d', { acceptLegacy: true });
    let s = createEngineState();
    const phases = [];
    for (let i = 0; i < 4000; i += 1) {
      const t = i * 0.01;
      const out = stepEngine(engine, s, { run: t < 20, throttle: 1 }, 0.01, 0);
      s = out.state ?? out;
      if (phases[phases.length - 1] !== s.phase) phases.push(s.phase);
    }
    return phases;
  };
  const a = run();
  assert.deepEqual(a, ['starting', 'running', 'stopping', 'off']);
  assert.deepEqual(run(), a);
});

/* ───────────── references: independent vs by-construction ───────────── */

test('engines: reference rows - by-construction anchors are labelled, only independent rows count as validation', () => {
  let independentPass = 0;
  for (const id of listEngineIds()) {
    for (const row of evaluateReferences(id)) {
      if (!row.independent) {
        // an input anchor matches by construction: it must say so and must not be the only evidence
        // 2e-4 allows for F_vac being the rounded 932 kN (845 * 311 / 282 = 931.9)
        assert.ok(Math.abs(row.relError) < 2e-4, `${id}/${row.id}: non-independent anchor should match exactly`);
      } else if (row.quantity === 'thrust') {
        assert.ok(row.withinTolerance || row.knownDiscrepancy, `${id}/${row.id} independent thrust reference fails (${row.relError})`);
        if (row.withinTolerance) independentPass += 1;
      }
      if (!row.withinTolerance) assert.ok(row.knownDiscrepancy, `${id}/${row.id} out of tolerance must be a declared known discrepancy`);
    }
  }
  // The 845 kN calibration consumed the only independent thrust row: the record must say so.
  assert.equal(independentPass, 0);
  assert.ok(getEngine('merlin-1d').validationLimits.some((t) => /none of them is an independent validation/.test(t)));
});

test('engines: Merlin 1D sea-level Isp is a labelled calibration anchor, not independent validation', () => {
  const row = evaluateReferences('merlin-1d').find((r) => r.id === 'sl-isp-literature');
  assert.equal(row.independent, false);
  assert.equal(row.withinTolerance, true);
  assert.ok(!row.knownDiscrepancy);
});

/* ───────────── Raptor 3: current V3 vs historical ───────────── */

test('engines: Raptor 3 current V3 and historical developmental records are distinct, linked versions', () => {
  const cur = getEngine('raptor-3');
  const hist = getEngine('raptor-3-dev-2024');
  assert.notEqual(cur, undefined);
  assert.notEqual(hist, undefined);
  assert.equal(cur.supersedes, 'raptor-3-dev-2024');
  assert.equal(hist.supersededBy, 'raptor-3');
  assert.equal(hist.status, 'historical');
  assert.equal(getEngine('raptor-3-vacuum').supersedes, 'raptor-3-vacuum-dev');
  assert.equal(toSI(hist.dryMass.mass) > 0, true);
});

test('engines: V3 nominal thrust is 250 tf (sea level) / 275 tf (vacuum); lbf figures agree with tf within 0.1 %', () => {
  const sl = getEngine('raptor-3').datasheet;
  const vac = getEngine('raptor-3-vacuum').datasheet;
  assert.equal(sl.nominalThrust.value, 250);
  assert.equal(vac.nominalThrust.value, 275);
  for (const d of [sl, vac]) {
    const rel = Math.abs(toSI(d.nominalThrust) - toSI(d.nominalThrustLbf)) / toSI(d.nominalThrust);
    assert.ok(rel < 1e-3, `tf vs lbf mismatch ${rel}`);
    assert.equal(d.nominalThrust.source, URL_SPACEX_UPDATES);
  }
  assert.equal(getEngine('raptor-3').dryMass.mass.value, 1525);
});

test('engines: V3 does not reuse the 2024 test figures - missing inputs are unknown and thrust is refused', () => {
  for (const id of ['raptor-3', 'raptor-3-vacuum']) {
    const e = getEngine(id);
    for (const path of ['veVac', 'maxMassFlow', 'exitDiameter', 'exitArea']) assert.equal(e.performance[path].value, null, `${id}.${path} must be unknown`);
    assert.deepEqual(e.references, [], `${id} must not carry a calibrated thrust reference`);
    assert.throws(() => engineThrust(id, { massFlowFraction: 1, ambientPressurePa: 0 }), (err) => err instanceof EngineDataError && err.code === 'not_established');
  }
});

test('engines: historical developmental Raptor records keep the 2024 figures and are labelled', () => {
  const hist = getEngine('raptor-3-dev-2024');
  assert.ok(/HISTORICAL/.test(hist.name));
  assert.ok(hist.performance.maxMassFlow.value > 0);
  assert.ok(Array.isArray(hist.performance.maxMassFlow.uncertainty.range));
});

test('engines: FAA historical exit diameter is 51.226 in = 1.301 m and is not assigned to the V3 record', () => {
  assert.ok(Math.abs(toSI(RAPTOR_EXIT_DIAMETER_HISTORICAL_FAA) - 1.3011) < 1e-3);
  assert.ok(/NOT STATED|not stated/.test(RAPTOR_EXIT_DIAMETER_HISTORICAL_FAA.condition));
  assert.equal(getEngine('raptor-3').performance.exitDiameter.value, null);
});

/* ───────────── provenance consistency ───────────── */

test('engines: MVac 348 s is not attributed to a page that does not contain it', () => {
  const mvac = getEngine('merlin-vacuum');
  const rows = describeEngineProvenance(mvac);
  const isp = rows.find((r) => r.path === 'performance.veVac') ?? rows.find((r) => /veVac/.test(r.path));
  assert.ok(isp);
  assert.ok(!isp.source.startsWith(URL_SPACEX_F9), 'veVac must not cite the SpaceX Falcon 9 page');
  assert.ok(/secondary|mirror/i.test(isp.source + ' ' + (isp.reason ?? '')));
});

test('engines: every record quantity states a source unless it is unknown (no silent attributions)', () => {
  for (const id of listEngineIds()) {
    for (const row of describeEngineProvenance(id)) {
      if (row.kind === 'unknown') continue;
      assert.ok(typeof row.source === 'string' && row.source.length > 0, `${id} ${row.path} has no source`);
    }
  }
});

/* ───────────── state contract ───────────── */

const mk = (over = {}) => ({ phase: 'off', massFlowFraction: 0, ignitionsUsed: 0, phaseTimeS: 0, ...over });
const merlin = () => resolveEngine('merlin-1d', { acceptLegacy: true });

test('engine state: createEngineState rejects invalid phase / flow / ignitions / phase time', () => {
  for (const bad of [{ phase: 'burning' }, { massFlowFraction: 1.01 }, { massFlowFraction: -0.1 }, { massFlowFraction: NaN },
    { ignitionsUsed: -1 }, { ignitionsUsed: 1.5 }, { phaseTimeS: -1 }, { phaseTimeS: NaN }, { phaseTimeS: Infinity }, { phase: 'off', massFlowFraction: 0.5 }, { phase: 'running', massFlowFraction: 0 }]) {
    assert.throws(() => createEngineState(bad), EngineDataError, JSON.stringify(bad));
  }
  assert.deepEqual(createEngineState(), mk());
});

test('engine state: stepEngine refuses invalid states supplied directly', () => {
  const e = merlin();
  for (const bad of [mk({ phaseTimeS: -1 }), mk({ phase: 'nope' }), mk({ massFlowFraction: 2 }), mk({ ignitionsUsed: -2 }), mk({ phaseTimeS: NaN }), null, undefined, mk({ phase: 'off', massFlowFraction: 0.3 })]) {
    assert.throws(() => stepEngine(e, bad, { run: false, throttle: 1 }, 0.01, 0), EngineDataError);
  }
});

test('engine state: running flow outside the throttle range is refused when the range is known', () => {
  const e = merlin();
  const below = mk({ phase: 'running', massFlowFraction: 0.05, ignitionsUsed: 1 });
  assert.equal(validateEngineState(below, e).ok, false);
  assert.equal(validateEngineState(mk({ phase: 'running', massFlowFraction: 1, ignitionsUsed: 1 }), e).ok, true);
});

test('engine state: a started engine must have a recorded ignition (counted engines)', () => {
  assert.equal(validateEngineState(mk({ phase: 'starting', massFlowFraction: 0.1, ignitionsUsed: 0 }), merlin()).ok, false);
});

function run(engine, state, steps, commandOf, dt = 0.01) {
  const log = [];
  let s = state;
  for (let i = 0; i < steps; i += 1) {
    const out = stepEngine(engine, s, commandOf(i * dt), dt, 0);
    s = out.state;
    for (const ev of out.events) log.push(ev.type);
  }
  return { state: s, log };
}

test('engine transitions: full cycle emits the documented event sequence, deterministically', () => {
  const a = run(merlin(), createEngineState(), 3000, (t) => ({ run: t < 10, throttle: 1 }));
  assert.deepEqual(a.log, ['ignition', 'startup_complete', 'shutdown_commanded', 'shutdown_complete']);
  assert.equal(a.state.phase, 'off');
  assert.equal(a.state.massFlowFraction, 0);
  assert.equal(a.state.ignitionsUsed, 1);
  assert.deepEqual(run(merlin(), createEngineState(), 3000, (t) => ({ run: t < 10, throttle: 1 })), a);
});

test('engine transitions: aborted startup goes to stopping, keeps the ignition counted, flow ramps down to off', () => {
  const r = run(merlin(), createEngineState(), 1000, (t) => ({ run: t < 0.5, throttle: 1 }));
  assert.deepEqual(r.log, ['ignition', 'start_aborted', 'shutdown_complete']);
  assert.equal(r.state.ignitionsUsed, 1);
  assert.equal(r.state.phase, 'off');
});

test('engine transitions: run=true while stopping is ignored until the engine is off, then a restart is a new counted ignition', () => {
  const e = merlin();
  let s = run(e, createEngineState(), 500, (t) => ({ run: true, throttle: 1 })).state; // running
  assert.equal(s.phase, 'running');
  let out = stepEngine(e, s, { run: false, throttle: 1 }, 0.01, 0);
  s = out.state;
  assert.equal(s.phase, 'stopping');
  out = stepEngine(e, s, { run: true, throttle: 1 }, 0.01, 0); // restart command while stopping
  assert.equal(out.state.phase, 'stopping');
  assert.equal(out.state.ignitionsUsed, 1);
  assert.ok(!out.events.some((ev) => ev.type === 'ignition'));
  const r = run(e, out.state, 600, () => ({ run: true, throttle: 1 }));
  assert.equal(r.state.ignitionsUsed, 2);
  assert.ok(r.log.includes('ignition'));
});

test('ignition limit: an exhausted KNOWN limit refuses ignition and leaves the engine off', () => {
  const base = getEngine('merlin-1d');
  const limited = defineEngine({ ...base, id: 'test-limited', ignition: { ...base.ignition, limit: published(2, '-', { confidence: 'high', condition: 'test', source: 'test fixture' }) } });
  const e = resolveEngine(limited, { acceptLegacy: true });
  assert.equal(ignitionsRemaining(e, createEngineState({ ignitionsUsed: 1 })), 1);
  assert.equal(ignitionsRemaining(e, createEngineState({ ignitionsUsed: 2 })), 0);
  const out = stepEngine(e, createEngineState({ ignitionsUsed: 2 }), { run: true, throttle: 1 }, 0.01, 0);
  assert.equal(out.state.phase, 'off');
  assert.equal(out.state.ignitionsUsed, 2);
  assert.deepEqual(out.events.map((ev) => ev.type), ['ignition_refused']);
  assert.equal(validateEngineState(createEngineState({ ignitionsUsed: 3 }), e).ok, false, 'more ignitions than the known limit is an invalid state');
});

test('ignition limit: an UNKNOWN limit is reported as null and never refuses an ignition', () => {
  const e = merlin();
  assert.equal(ignitionsRemaining(e, createEngineState({ ignitionsUsed: 50 })), null);
  const out = stepEngine(e, createEngineState({ ignitionsUsed: 50 }), { run: true, throttle: 1 }, 0.01, 0);
  assert.equal(out.state.phase, 'starting');
  assert.equal(out.state.ignitionsUsed, 51);
});

test('engine thrust: no default ambient pressure is assumed', () => {
  assert.throws(() => engineThrust('merlin-1d', { massFlowFraction: 1 }), EngineDataError);
  assert.throws(() => engineThrust('merlin-1d', { massFlowFraction: 1, ambientPressurePa: undefined }), EngineDataError);
});


test('engines: current V3 records do not inherit unverified 2024 throttle, transient, ignition or gimbal limits', () => {
  const sl = getEngine('raptor-3');
  const vac = getEngine('raptor-3-vacuum');
  for (const e of [sl, vac]) {
    assert.equal(e.performance.mixtureRatio.value, null, e.id + ': current mixture ratio must remain unknown');
    assert.equal(e.throttle.min.value, null, e.id + ': current minimum throttle must remain unknown');
    assert.equal(e.throttle.rateUp.value, null);
    assert.equal(e.throttle.rateDown.value, null);
    assert.equal(e.transients.startup.duration.value, null);
    assert.equal(e.transients.shutdown.duration.value, null);
    assert.equal(e.ignition.limit.value, null);
    assert.equal(e.ignition.restartCapable.value, null, 'a redesigned ignition system does not itself establish relight capability');
    assert.equal(e.gimbal.maxAngle.value, null);
    assert.equal(e.gimbal.maxRate.value, null);
    assert.equal(e.gimbal.maxAccel.value, null);
  }
  assert.equal(sl.gimbal.capable, true, 'the layout uses this engine type in gimballed slots; its numeric envelope remains unknown');
  assert.equal(vac.gimbal.capable, false);
});
