// GNC preparation acceptance tests:
// 1. obs.propulsion exposes deep-frozen per-body tanks, stage totals, engine states, and RCS gas.
// 2. Mission controller guidance lifecycle (engageGuidance / disengageGuidance / getGuidanceState)
//    and slosh environment toggle stay clean, deterministic, and boundary-compliant.
import { test, assert } from '../harness.mjs';
import { createScenario } from '../../src/sim/scenarios.js';
import { stepSimulation } from '../../src/sim/core.js';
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

test('pre-GNC audit fixes: effector specs, obs nav/inertia/target/windScale, tick-0 IMU, and quickload GNC rewind', () => {
  const sc = createScenario('pad-ready', { data: DATA, sites: SITES });
  const desc = sc.session.effectorDescriptor(sc.body.id);
  const m1d = desc.engines.find((e) => e.stage === 's1');
  assert.ok(m1d && m1d.gimbalRateRadS > 0.5, 'gimbalRateRadS must read resolved gimbalMaxRateRadS');
  assert.ok(m1d.gimbalAccelRadS2 > 1, 'gimbalAccelRadS2 must be exposed');
  assert.ok(m1d.veVacMps > 3000 && m1d.thrustVacN > 900000, 'engine Ve and vacuum thrust exposed');
  assert.equal(m1d.maxIgnitions, 4, 'M1D ignition limit exposed');
  assert.equal(m1d.startupS, 3, 'M1D startup transient exposed');
  assert.equal(m1d.shutdownS, 2, 'M1D shutdown transient exposed');
  assert.ok(desc.rcs && desc.rcs.thrusters[0].thrustVacN > 1900, 'RCS thruster vacuum thrust exposed');

  const padObs = buildObservation(sc.session, sc.body.id, { targetSiteId: 'lz-fl-1' });
  assert.equal(padObs.vehicle.inertia.length, 9, 'live inertia tensor exposed on obs.vehicle');
  assert.ok(padObs.vehicle.inertia[0] > 1e6 && padObs.vehicle.inertia[8] > 1e4, 'inertia diagonals valid');
  assert.ok(Number.isFinite(padObs.nav.earthRotationRad) && Number.isFinite(padObs.nav.latRad), 'nav frame angles exposed');
  assert.ok(padObs.target?.enuFromEcef?.length === 9 && padObs.target?.targetEcef?.length === 3, 'target ENU matrix & ECEF exposed');
  const m1dState = padObs.propulsion.engines.find((e) => e.stage === 's1');
  assert.equal(m1dState.ignitionsRemaining, 4, 'ignitionsRemaining reads engine.ignitionLimit');

  // windScale applies identically in observation airData
  const windy = createScenario('mid-ascent', { data: DATA, sites: SITES, wind: { mode: 'steady', steady: { speed: 20, from: 0 } } });
  windy.sim.config.windScale = 0;
  const obsZeroWind = buildObservation(windy.session, windy.body.id);
  windy.sim.config.windScale = 2;
  const obsDoubleWind = buildObservation(windy.session, windy.body.id);
  const dv = Math.hypot(
    obsDoubleWind.airData.velocityBody[0] - obsZeroWind.airData.velocityBody[0],
    obsDoubleWind.airData.velocityBody[1] - obsZeroWind.airData.velocityBody[1],
    obsDoubleWind.airData.velocityBody[2] - obsZeroWind.airData.velocityBody[2],
  );
  assert.ok(Math.abs(dv - 40) < 0.1, 'windScale=2 must shift obs.airData.velocityBody by 40 m/s, got ' + dv);

  // Tick-0 in-flight GNC does not receive a fake valid=true zero IMU sample
  const inflight = createScenario('staging-gate', { data: DATA, sites: SITES });
  const imuValidByCall = [];
  inflight.session.registerGnc(inflight.body.id, {
    id: 'imu-check',
    init() {},
    step(o) { imuValidByCall.push(o.imu.valid); return []; },
    exportState() { return null; },
    importState() {},
  }, { periodTicks: 1 });
  stepSimulation(inflight.sim);
  stepSimulation(inflight.sim);
  assert.equal(imuValidByCall[0], false, 'tick-0 in-flight GNC sees imu.valid=false before first force pass');
  assert.equal(imuValidByCall[1], true, 'tick-1 in-flight GNC sees real imu.valid=true');

  // Quickload to a pre-GNC snapshot cleanly disengages post-snapshot GNC in session and controller
  const controller = createMissionController({ scenarioId: 'pad-ready', data: DATA, sites: SITES });
  try {
    const preSnap = controller.quicksave();
    let calls = 0;
    controller.engageGuidance({
      factory: () => ({
        id: 'rewind-probe',
        init() {},
        step() { calls += 1; return []; },
        exportState() { return null; },
        importState() {},
      }),
    });
    controller.stepOnce();
    assert.equal(calls, 1);
    assert.equal(controller.getGuidanceState().engaged, true);

    controller.quickload(preSnap);
    assert.equal(controller.getGuidanceState().engaged, false, 'quickload to pre-GNC snapshot clears controller engaged state');
    assert.equal(controller.session.gncRegistry.size, 0, 'quickload to pre-GNC snapshot prunes post-snapshot GNC');
    controller.stepOnce();
    assert.equal(calls, 1, 'pruned GNC must not execute after quickload');
  } finally {
    controller.dispose();
  }
});
