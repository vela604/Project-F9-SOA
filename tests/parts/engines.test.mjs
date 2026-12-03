import { test, assert } from '../harness.mjs';
import { evaluateReferences, listEngineIds, getEngine, engineThrust, resolveEngine, stepEngine, createEngineState, EngineDataError } from '../../src/parts/engines.js';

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

test('engines: Merlin 1D sea-level thrust is an independent check within 1 % of 845 kN', () => {
  const row = evaluateReferences('merlin-1d').find((r) => r.id === 'sl-thrust-spacex');
  assert.equal(row.independent, true);
  assert.ok(Math.abs(row.relError) <= 0.01);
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
