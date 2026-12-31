// GNC preparation acceptance tests:
// 1. obs.propulsion exposes deep-frozen per-body tanks, stage totals, engine states, and RCS gas.
// 2. Mission controller guidance lifecycle (engageGuidance / disengageGuidance / getGuidanceState)
//    and slosh environment toggle stay clean, deterministic, and boundary-compliant.
import { test, assert } from '../harness.mjs';
import { createScenario } from '../../src/sim/scenarios.js';
import { buildObservation } from '../../src/sim/observation.js';
import { createNoopGnc } from '../../src/gnc/noop.js';
import {
  DEFAULT_STAGE_SEPARATION_IMPULSE_NS,
  createMissionController,
} from '../../src/ui/controller.js';
import { loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { loadSitesFile } from '../../src/sim/runner-node.js';

const DATA = loadVehicleData();
const SITES = loadSitesFile();

const isDeepFrozen = (value, seen = new Set()) => {
  if (value === null || typeof value !== 'object' || seen.has(value)) return true;
  seen.add(value);
  if (!Object.isFrozen(value)) return false;
  for (const key of Object.keys(value)) {
    if (!isDeepFrozen(value[key], seen)) return false;
  }
  return true;
};

test('obs.propulsion exposes deep-frozen tanks, byStage, engines, and RCS with post-staging isolation', () => {
  const sc = createScenario('pad-ready', { data: DATA, sites: SITES });
  const obs = buildObservation(sc.session, sc.body.id);

  assert.ok(obs.propulsion, 'observation must include propulsion block');
  assert.equal(isDeepFrozen(obs.propulsion), true, 'obs.propulsion must be deeply frozen');
  assert.ok(obs.propulsion.totalPropellantKg > 500000, 'full F9B5 stack carries >500 t chilled propellant');
  assert.ok(obs.propulsion.byStage.s1.propellantMassKg > 400000, 's1 propellant summary present');
  assert.ok(obs.propulsion.byStage.s2.propellantMassKg > 100000, 's2 propellant summary present');
  assert.equal(obs.propulsion.engines.length, 10, 'full stack reports 9 M1D + 1 MVac');
  assert.ok(obs.propulsion.engines.every((e) => e.phase === 'off' && e.massFlowFraction === 0));
  assert.ok(obs.propulsion.rcs && obs.propulsion.rcs.gasMassKg > 100, 'booster RCS gas mass reported');

  // Mid-ascent separation isolates booster vs upper stage propulsion telemetry.
  const mid = createScenario('mid-ascent', { data: DATA, sites: SITES });
  const sep = mid.session.separateStage('s1');
  const boosterId = mid.body.id;
  const upperId = sep.detached[0].child.id;

  const boosterObs = buildObservation(mid.session, boosterId);
  const upperObs = buildObservation(mid.session, upperId);
  assert.equal(boosterObs.propulsion.engines.length, 9, 'separated booster sees only 9 M1D engines');
  assert.equal(upperObs.propulsion.engines.length, 1, 'separated upper stage sees only 1 MVac engine');
  assert.ok(boosterObs.propulsion.tanks.every((t) => t.stage === 's1'), 'booster sees only S1 tanks');
  assert.ok(upperObs.propulsion.tanks.every((t) => t.stage === 's2'), 'upper stage sees only S2 tanks');
});

test('controller guidance lifecycle, Block 5 separation impulse, and slosh toggle work end-to-end', () => {
  assert.equal(DEFAULT_STAGE_SEPARATION_IMPULSE_NS, 50000, 'default stage separation impulse matches Block 5 50 kN·s');

  const controller = createMissionController({ scenarioId: 'pad-ready', data: DATA, sites: SITES });
  try {
    assert.equal(controller.getGuidanceState().engaged, false);
    assert.equal(controller.getUiState().guidance.engaged, false);

    // Slosh toggle wires directly to sim.config.slosh
    assert.ok(typeof controller.sim.config.slosh === 'function', 'slosh hook active by default');
    const offEnv = controller.setEnvironment({ sloshEnabled: false });
    assert.equal(offEnv.sloshEnabled, false);
    assert.equal(controller.sim.config.slosh, null, 'disabling slosh clears sim.config.slosh');
    const onEnv = controller.setEnvironment({ sloshEnabled: true });
    assert.equal(onEnv.sloshEnabled, true);
    assert.ok(typeof controller.sim.config.slosh === 'function', 're-enabling slosh restores sim.config.slosh');

    // Engage real GNC instance through controller and verify step() receives obs.propulsion
    let seenPropulsion = false;
    let stepCalls = 0;
    const probe = {
      id: 'probe-gnc',
      phase: 'PAD_HOLD',
      init() {},
      onTopologyChange() {},
      step(obs) {
        stepCalls += 1;
        if (obs.propulsion && obs.propulsion.engines.length === 10) seenPropulsion = true;
        return [];
      },
      exportState() { return { stepCalls }; },
      importState() {},
    };

    const engaged = controller.engageGuidance({ factory: () => probe, periodTicks: 1 });
    assert.equal(engaged.engaged, true);
    assert.equal(engaged.id, 'probe-gnc');
    assert.equal(engaged.phase, 'PAD_HOLD');
    assert.deepEqual(engaged.activeBodies, [controller.body.id]);

    controller.stepOnce();
    controller.stepOnce();
    assert.equal(stepCalls, 2, 'controller-engaged GNC runs on fixed-tick pipeline');
    assert.equal(seenPropulsion, true, 'GNC step() receives frozen obs.propulsion');

    const disengaged = controller.disengageGuidance();
    assert.equal(disengaged.engaged, false);
    assert.deepEqual(disengaged.activeBodies, []);
    controller.stepOnce();
    assert.equal(stepCalls, 2, 'disengaged GNC stops running immediately');

    // No-op factory smoke check + scenario reload clears guidance cleanly
    controller.engageGuidance({ factory: () => createNoopGnc() });
    assert.equal(controller.getGuidanceState().engaged, true);
    controller.loadScenario('pad-ready');
    assert.equal(controller.getGuidanceState().engaged, false, 'loadScenario clears guidance engagement');
  } finally {
    controller.dispose();
  }
});
