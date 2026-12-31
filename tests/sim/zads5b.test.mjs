// ZADS-5B Core Overhaul Batch 2 acceptance tests.
// Covers: conserved helium COPV pressurant, S1/S2 dry-mass targets + landing TWR, tail-first
// base drag + lattice grid-fin aero + validity forwarding, liquid roll inertia,
// 2.0 kN booster RCS, COM-shift kinematic continuity, crash consequences, booster-only
// landing-approach and non-zero UI stage-separation impulse / clean push-apart.
import { test, assert } from '../harness.mjs';
import { TICKS, DT, G0 } from '../../src/config/constants.js';
import { createScenario, SCENARIO_IDS } from '../../src/sim/scenarios.js';
import { stepSimulation } from '../../src/sim/core.js';
import { rootPositionEci } from '../../src/sim/state.js';
import { loadVehicleData, buildOne } from '../vehicle/vehicle-data.mjs';
import { loadSitesFile } from '../../src/sim/runner-node.js';
import { computeVehicleAero } from '../../src/vehicle/aero.js';
import { gridFinSurface, surfaceLoad } from '../../src/parts/aero-surfaces.js';
import { checkInertia } from '../../src/vehicle/massprops.js';
import { tankMassProperties } from '../../src/parts/tanks.js';
import { engineThrust } from '../../src/parts/engines.js';
import {
  DEFAULT_BOOSTER_RCS_OVERRIDES,
  DEFAULT_BOOSTER_RCS_PROVENANCE,
} from '../../src/sim/hardware.js';
import {
  createMissionController,
  DEFAULT_STAGE_SEPARATION_IMPULSE_NS,
  DEFAULT_FAIRING_SPLIT_IMPULSE_NS,
} from '../../src/ui/controller.js';

const DATA = loadVehicleData();
const SITES = loadSitesFile();
const scenario = (id, extra = {}) => createScenario(id, { data: DATA, sites: SITES, ...extra });
const deg = (rad) => (rad * 180) / Math.PI;
const closeRel = (a, b, rel, label) =>
  assert.ok(Math.abs(a - b) <= rel * Math.max(1, Math.abs(a), Math.abs(b)), `${label}: ${a} vs ${b}`);

// ---------------------------------------------------------------------------------------------
// Gate 1: conserved Helium COPV pressurant.

test('ZADS-5B.1 draining S1 propellant conserves helium COPV gas and separation carries it with S1', () => {
  const sc = scenario('pad-ready');
  const { assembly } = sc.built;
  const { feed, session, body } = sc;
  const tankPart = (id) => assembly.get(id).capabilities.propellantTank;
  const heliumOfPart = (part) => {
    const h = part.capabilities?.propellantTank;
    return h.state.ullage.mass + (h.state.ullage.copvGasRemainingKg ?? 0);
  };
  const propellantOf = (ids) => ids.reduce((sum, id) => sum + tankPart(id).state.propellantMass, 0);
  const heliumOf = (ids) => ids.reduce((sum, id) => sum + heliumOfPart(assembly.get(id)), 0);

  const s1Tanks = ['rp1', 'lox'];
  const allTanks = ['rp1', 'lox', 's2-rp1', 's2-lox'];
  const initialMass = assembly.massProperties().mass;
  const initialPropellant = propellantOf(allTanks);
  const initialS1Propellant = propellantOf(s1Tanks);
  const initialHelium = heliumOf(allTanks);
  const initialS1Helium = heliumOf(s1Tanks);

  assert.ok(initialS1Propellant > 400000, `S1 propellant should be loaded, got ${initialS1Propellant}`);
  assert.ok(initialS1Helium >= 450 && initialS1Helium <= 550, `S1 helium supply should be ~450-550 kg, got ${initialS1Helium}`);

  // Drain 100% of S1 RP-1 (loadTank) and LOX (setTankMasses).
  feed.loadTank('rp1', 0);
  feed.setTankMasses('lox', { fuelMass: 0, oxidizerMass: 0 });

  const drainedMass = assembly.massProperties().mass;
  const drainedPropellant = propellantOf(allTanks);
  const removedPropellant = initialPropellant - drainedPropellant;
  assert.ok(removedPropellant > 410000, `all S1 liquid should be removed, got ${removedPropellant}`);
  assert.ok(propellantOf(s1Tanks) < 1e-9, 'S1 tanks must be empty of liquid');
  assert.ok(Math.abs(initialMass - drainedMass - removedPropellant) < 1e-6,
    `vehicle mass drop (${initialMass - drainedMass}) must equal removed liquid (${removedPropellant}) with zero phantom gas`);
  assert.ok(Math.abs(propellantOf(['s2-rp1', 's2-lox']) - (initialPropellant - initialS1Propellant)) < 1e-9,
    'S2 propellant must be untouched');
  assert.ok(Math.abs(heliumOf(allTanks) - initialHelium) < 1e-6, 'total helium mass must be conserved');
  assert.ok(Math.abs(heliumOf(s1Tanks) - initialS1Helium) < 1e-6, 'S1 COPV helium mass must be conserved');

  // Stage separation carries S1's tanks/COPVs with the booster (the parent body), not the upper stage.
  session.releaseClamps();
  const sep = session.separateStage('s1', { impulseNs: 15000 });
  assert.equal(sep.detached.length, 1, 'S1 separation detaches exactly the upper stack');
  const upper = sep.detached[0].child;
  assert.ok(body.assembly.nodes.has('rp1') && body.assembly.nodes.has('lox'), 'S1 RP-1/LOX tanks and COPVs stay on S1');
  assert.equal(upper.assembly.nodes.has('rp1'), false, 'upper stage must not receive S1 RP-1/COPV');
  assert.equal(upper.assembly.nodes.has('lox'), false, 'upper stage must not receive S1 LOX/COPV');
  assert.ok(upper.assembly.nodes.has('s2-rp1') && upper.assembly.nodes.has('s2-lox'), 'upper stage keeps its own tanks');
  const boosterHelium = heliumOfPart(assembly.get('rp1')) + heliumOfPart(assembly.get('lox'));
  assert.ok(Math.abs(boosterHelium - initialS1Helium) < 1e-6, 'S1 helium COPV gas stays with the separated booster');
  assert.ok(heliumOfPart(upper.assembly.get('s2-rp1')) + heliumOfPart(upper.assembly.get('s2-lox')) > 0,
    'upper stage carries its own helium COPV supply');
});

// ---------------------------------------------------------------------------------------------
// Gate 2: S1/S2 dry-mass targets, leg mass, exact FH mass and realistic TWRs.

test('ZADS-5B.2 S1/S2 dry mass targets, legs, exact FH and liftoff/landing TWRs', () => {
  const f9 = buildOne(DATA, 'f9b5');
  const fh = buildOne(DATA, 'fh');
  const legacy = buildOne(DATA, 'legacy');
  const stageBreakdown = (built, stage) => {
    // Ensure dynamic mass providers (e.g. the ZADS-5D RCS GN2 tanks) are evaluated so
    // part.local is populated before reading per-part local masses.
    built.assembly.massProperties();
    let total = 0;
    let propellant = 0;
    let helium = 0;
    for (const info of built.info.parts) {
      if (info.stage !== stage) continue;
      const part = built.assembly.get(info.id);
      if (!part) continue;
      const h = part.capabilities?.propellantTank;
      if (h) {
        total += tankMassProperties(h.tank, h.state).mass;
        propellant += h.state.propellantMass;
        helium += h.state.ullage.mass + (h.state.ullage.copvGasRemainingKg ?? 0);
      } else if (part.local && typeof part.local.mass === 'number') {
        total += part.local.mass;
      }
    }
    return { total, propellant, helium, dry: total - propellant - helium, dryPlusGas: total - propellant };
  };

  const s1 = stageBreakdown(f9, 's1');
  const s2 = stageBreakdown(f9, 's2');
  assert.ok(s1.dry >= 22200 * 0.9 && s1.dry <= 22200 * 1.1,
    `S1 dry mass (no gas) must be within 20.4-24.0 t, got ${s1.dry}`);
  assert.ok(s1.dryPlusGas >= 22200 * 0.9 && s1.dryPlusGas <= 22200 * 1.1,
    `S1 dry+gas mass must be within 20.4-24.0 t, got ${s1.dryPlusGas}`);
  assert.ok(s2.dry >= 4000 * 0.9 && s2.dry <= 4000 * 1.1,
    `S2 dry mass (no gas) must be within 3.6-4.4 t, got ${s2.dry}`);
  assert.ok(s2.dryPlusGas >= 4000 * 0.9 && s2.dryPlusGas <= 4000 * 1.1,
    `S2 dry+gas mass must be within 3.6-4.4 t, got ${s2.dryPlusGas}`);

  const legsMass = f9.assembly.get('legs').local.mass;
  assert.ok(legsMass > 1500, `four-leg set must exceed 1,500 kg, got ${legsMass}`);

  const f9Mass = f9.assembly.massProperties().mass;
  const fhMass = fh.assembly.massProperties().mass;
  const legacyMass = legacy.assembly.massProperties().mass;
  assert.equal(fhMass, f9Mass + 2 * legacyMass, 'FH mass must equal F9B5 + 2 * legacy booster exactly');

  const s1Engines = [...f9.assembly.nodes.values()]
    .filter((part) => part.capabilities?.stage === 's1' && part.capabilities?.resolvedEngine)
    .map((part) => part.capabilities.resolvedEngine);
  assert.equal(s1Engines.length, 9, 'S1 must have nine Merlin engines');
  let liftoffThrustN = 0;
  for (const engine of s1Engines) {
    liftoffThrustN += engineThrust(engine, { massFlowFraction: 1, ambientPressurePa: 101325 }).thrustN;
  }
  const liftoffTwr = liftoffThrustN / (f9Mass * G0);
  assert.ok(liftoffTwr >= 1.25 && liftoffTwr <= 1.50,
    `liftoff TWR must be in 1.25-1.50, got ${liftoffTwr}`);

  const minThrustN = engineThrust(s1Engines[0], {
    massFlowFraction: s1Engines[0].throttleMin,
    ambientPressurePa: 101325,
  }).thrustN;
  const landingTwr = minThrustN / ((22200 + 6700) * G0);
  // 39 % of mass flow at sea level is ~276 kN: just under the weight of a 28.9 t landing booster.
  assert.equal(s1Engines[0].throttleMin, 0.39);
  assert.ok(landingTwr >= 0.9 && landingTwr <= 1.1,
    `landing booster 1-engine min-throttle TWR must be in 0.9-1.1, got ${landingTwr}`);
});

// ---------------------------------------------------------------------------------------------
// Gate 3: tail-first base aero, lattice grid fins, transonic choking, axial drag & validity.

test('ZADS-5B.3 tail-first booster CD, lattice grid-fin loads and aero-validity forwarding', () => {
  const sc = scenario('landing-approach');
  const assembly = sc.built.assembly;
  const skirt = assembly.get('skirt');
  const radius = skirt.capabilities.geometry.params.radius;
  const referenceArea = Math.PI * radius * radius;

  assert.ok(skirt.capabilities.aeroSurface.some((surface) => surface.kind === 'base-disc'),
    'engine skirt must carry a blunt base-disc aero surface');

  // Tail-first (alpha = 180 deg) booster CD across Mach numbers.
  for (const mach of [0.3, 0.8, 1.05, 2.5, 5.0]) {
    const speed = mach * 340;
    const result = computeVehicleAero(assembly, {
      velocity: [0, 0, -speed],
      density: 1.225,
      speedOfSound: 340,
    }, { referenceArea });
    assert.equal(result.status, 'ok', `aero status at M=${mach}`);
    assert.ok(result.coefficients.CD > 0.8,
      `tail-first booster CD at M=${mach} must be > 0.8, got ${result.coefficients.CD}`);
    const base = result.surfaces.find((record) => record.kind === 'base-disc');
    assert.ok(base, `base-disc surface must contribute at M=${mach}`);
    assert.ok(Math.abs(base.alpha - Math.PI) < 1e-9, `tail-first base alpha must be 180 deg, got ${deg(base.alpha)}`);
    assert.ok(base.CA < 0, `windward base CA must be negative tail-first, got ${base.CA}`);
  }

  // Lattice grid fin: 2.51 m^2 frontal outline, q = 20 kPa, alpha = 0.2 rad, M = 0.5.
  const qPa = 20000;
  const alpha = 0.2;
  const flowDir = [Math.sin(alpha), 0, Math.cos(alpha)];
  const fin = gridFinSurface({
    id: 'fin',
    mode: 'lattice',
    frontalArea: 2.51,
    solidity: 0.15,
    chord: 0.4,
    hingeChordFraction: 0.5,
  });
  assert.equal(fin.kind, 'grid-fin');
  assert.ok(fin.sets.some((set) => set.id === 'lattice-grid-fin'), 'mode=lattice must select latticeGridFinSets');
  const builtFin = assembly.get('gridfin-1').capabilities.aeroSurface;
  assert.ok(builtFin.sets.some((set) => set.id === 'lattice-grid-fin'),
    'vehicle grid-fin data must use the lattice model');

  const loadSubsonic = surfaceLoad(fin, { flowDirLocal: flowDir, mach: 0.5 });
  const normalForceSubsonicN = Math.abs(loadSubsonic.CN) * fin.referenceAreas.normal * qPa;
  assert.ok(normalForceSubsonicN >= 20000 && normalForceSubsonicN <= 45000,
    `lattice fin normal force at q=20 kPa, alpha=0.2, M=0.5 must be 20-45 kN, got ${normalForceSubsonicN}`);
  const loadTransonic = surfaceLoad(fin, { flowDirLocal: flowDir, mach: 1.05 });
  const normalForceTransonicN = Math.abs(loadTransonic.CN) * fin.referenceAreas.normal * qPa;
  assert.ok(normalForceTransonicN < normalForceSubsonicN * 0.7,
    `transonic choking dip at M=1.05 must reduce normal force, got ${normalForceTransonicN} vs ${normalForceSubsonicN}`);

  // Axial drag opposes the flow at both nose-first and tail-first alpha = 0 / 180 deg.
  for (const flow of [[0, 0, 1], [0, 0, -1]]) {
    const load = surfaceLoad(fin, { flowDirLocal: flow, mach: 0.5 });
    const forcePerQ = Array.from(load.forcePerQ);
    const axialAlongFlow = forcePerQ[2] * flow[2];
    assert.ok(axialAlongFlow < -0.5, `lattice fin axial force must oppose flow ${flow}, got forcePerQ=${forcePerQ}`);
    assert.equal(Math.sign(load.CA), Math.sign(flow[2]), 'signed CA follows cos(alpha), force opposes it');
  }

  // Aero validity flags are stored on the simulation after a flight tick.
  const mid = scenario('mid-ascent');
  stepSimulation(mid.sim);
  const validity = mid.sim.lastAeroValidity.get(mid.body.id);
  assert.ok(validity, 'sim.lastAeroValidity must be populated after a flight tick');
  assert.equal(typeof validity.allInDomain, 'boolean');
  assert.equal(typeof validity.allWithinEvidence, 'boolean');
  assert.ok(Array.isArray(validity.outOfDomain) && Array.isArray(validity.outOfEvidence ?? validity.outsideEvidence));
});

// ---------------------------------------------------------------------------------------------
// Gate 4: liquid roll inertia and FH side-booster parallel-axis contribution.

test('ZADS-5B.4 full-stack roll inertia is realistic, checkInertia passes and FH boosters add parallel-axis roll inertia', () => {
  const f9 = buildOne(DATA, 'f9b5');
  const props = f9.assembly.massProperties();
  assert.ok(props.inertia[8] < 250000,
    `full-stack Izz must be < 250,000 kg m^2 (old rigid liquid 908,461), got ${props.inertia[8]}`);
  assert.ok(props.inertia[8] > 0, 'Izz must be positive');
  const inertiaCheck = checkInertia(props.inertia, props.mass);
  assert.equal(inertiaCheck.ok, true, 'checkInertia must accept the full-stack inertia tensor');

  const fh = buildOne(DATA, 'fh');
  const fullIzz = fh.assembly.massProperties().inertia[8];
  const leftPos = Array.from(fh.assembly.transformOf('sl-skirt').position);
  const rightPos = Array.from(fh.assembly.transformOf('sr-skirt').position);
  const left = fh.assembly.detach('sl-skirt');
  const leftProps = left.assembly.massProperties();
  const right = fh.assembly.detach('sr-skirt');
  const rightProps = right.assembly.massProperties();
  const coreProps = fh.assembly.massProperties();
  const parallelAxis = (p, pos) => p.inertia[8] + p.mass * (pos[0] * pos[0] + pos[1] * pos[1]);
  const leftContribution = parallelAxis(leftProps, leftPos);
  const rightContribution = parallelAxis(rightProps, rightPos);
  const expected = coreProps.inertia[8] + leftContribution + rightContribution;
  assert.ok(leftContribution > leftProps.inertia[8], 'FH left booster must add parallel-axis roll inertia');
  assert.ok(rightContribution > rightProps.inertia[8], 'FH right booster must add parallel-axis roll inertia');
  closeRel(fullIzz, expected, 1e-9, 'FH full-stack Izz equals core + both boosters with parallel-axis term');
});

// ---------------------------------------------------------------------------------------------
// Gate 5: realistic 2.0 kN booster RCS.

test('ZADS-5B.5 2.0 kN booster RCS gives >1,500 N per thruster and real attitude authority on pad-ready', () => {
  assert.equal(DEFAULT_BOOSTER_RCS_OVERRIDES['performance.veVac'], 686.5);
  assert.equal(DEFAULT_BOOSTER_RCS_PROVENANCE.thrustVacN, 2000);

  {
    const sc = scenario('pad-ready');
    const { body, session } = sc;
    const ctrl = session.hardware.get(body.id);
    const layout = ctrl.rcsLayout();
    assert.ok(layout, 'pad-ready must have the booster RCS layout attached');
    assert.deepEqual(ctrl.rcsOverrides(), DEFAULT_BOOSTER_RCS_OVERRIDES,
      'pad-ready must use the default 2.0 kN booster RCS overrides');

    for (const thruster of layout.thrusters) {
      const duty = { [thruster.id]: 1 };
      const slWrench = ctrl.computeRcsWrench(body, duty, 101325);
      const slForceN = Math.hypot(...slWrench.forceBody);
      assert.ok(slForceN > 1500, `${thruster.id}: sea-level thrust must be > 1,500 N, got ${slForceN}`);
      assert.ok(slForceN < 2100, `${thruster.id}: sea-level thrust must be around 2.0 kN class, got ${slForceN}`);
      const vacWrench = ctrl.computeRcsWrench(body, duty, 0);
      const vacForceN = Math.hypot(...vacWrench.forceBody);
      assert.ok(vacForceN > 1900 && vacForceN < 2100, `${thruster.id}: vacuum thrust must be ~2.0 kN, got ${vacForceN}`);
    }

    // Every scenario gets the kN-class booster RCS.
    for (const id of SCENARIO_IDS) {
      const s = scenario(id);
      const c = s.session.hardware.get(s.body.id);
      assert.ok(c.rcsLayout(), `${id} must have the booster RCS attached`);
    }
  }

  // Pitch impulse on pad-ready: positive, physically consistent with torque / Iyy.
  const pitchSc = scenario('pad-ready');
  pitchSc.session.releaseClamps();
  stepSimulation(pitchSc.sim);
  assert.equal(pitchSc.body.constraint, null, 'clamps must be released');
  const pitchCtrl = pitchSc.session.hardware.get(pitchSc.body.id);
  const pitchWrench = pitchCtrl.computeRcsWrench(pitchSc.body, { 'c1-out': 1 }, 101325);
  const expectedPitchDegS2 = deg(Math.abs(pitchWrench.torqueBody[1]) / pitchSc.body.inertia[4]);
  const pitchW0 = Array.from(pitchSc.body.w);
  pitchSc.session.send({
    type: 'rcs.fire',
    source: 'script',
    bodyId: pitchSc.body.id,
    duties: { 'c1-out': 1 },
    tick: pitchSc.sim.state.tick,
  });
  stepSimulation(pitchSc.sim);
  const pitchAccelDegS2 = deg(Math.abs(pitchSc.body.w[1] - pitchW0[1]) / DT);
  assert.ok(pitchAccelDegS2 > 0.003,
    `pad-ready pitch acceleration must be well above the old 0.00003 deg/s^2, got ${pitchAccelDegS2}`);
  assert.ok(pitchAccelDegS2 > expectedPitchDegS2 * 0.75 && pitchAccelDegS2 < expectedPitchDegS2 * 1.25,
    `integrated pitch acceleration (${pitchAccelDegS2}) must match torque/Iyy (${expectedPitchDegS2})`);

  // Roll impulse on pad-ready: all four ccw thrusters give a pure roll torque and >0.4 deg/s^2.
  const rollSc = scenario('pad-ready');
  rollSc.session.releaseClamps();
  stepSimulation(rollSc.sim);
  const rollCtrl = rollSc.session.hardware.get(rollSc.body.id);
  const rollDuties = { 'c1-ccw': 1, 'c2-ccw': 1, 'c3-ccw': 1, 'c4-ccw': 1 };
  const rollWrench = rollCtrl.computeRcsWrench(rollSc.body, rollDuties, 101325);
  const expectedRollDegS2 = deg(Math.abs(rollWrench.torqueBody[2]) / rollSc.body.inertia[8]);
  const rollW0 = Array.from(rollSc.body.w);
  rollSc.session.send({
    type: 'rcs.fire',
    source: 'script',
    bodyId: rollSc.body.id,
    duties: rollDuties,
    tick: rollSc.sim.state.tick,
  });
  stepSimulation(rollSc.sim);
  const rollAccelDegS2 = deg(Math.abs(rollSc.body.w[2] - rollW0[2]) / DT);
  assert.ok(rollAccelDegS2 > 0.4,
    `pad-ready roll acceleration must be > 0.4 deg/s^2 (not 0.00003), got ${rollAccelDegS2}`);
  assert.ok(rollAccelDegS2 > expectedRollDegS2 * 0.75 && rollAccelDegS2 < expectedRollDegS2 * 1.25,
    `integrated roll acceleration (${rollAccelDegS2}) must match torque/Izz (${expectedRollDegS2})`);

  // Booster-only body has kN-class pitch authority too (landing-approach, 43.5 t wet booster).
  const boosterSc = scenario('landing-approach');
  const boosterCtrl = boosterSc.session.hardware.get(boosterSc.body.id);
  const boosterW0 = Array.from(boosterSc.body.w);
  boosterSc.session.send({
    type: 'rcs.fire',
    source: 'script',
    bodyId: boosterSc.body.id,
    duties: { 'c1-out': 1 },
    tick: boosterSc.sim.state.tick,
  });
  stepSimulation(boosterSc.sim);
  const boosterPitchDegS2 = deg(Math.abs(boosterSc.body.w[1] - boosterW0[1]) / DT);
  assert.ok(boosterPitchDegS2 > 0.2,
    `booster-only pitch acceleration must be kN-class, got ${boosterPitchDegS2}`);
});

// ---------------------------------------------------------------------------------------------
// Gate 6: COM-shift kinematic continuity during a 5 s free-flight S1 burn.

test('ZADS-5B.6 5 s free-flight S1 burn shifts COM without a backward root-position jump', () => {
  const sc = scenario('mid-ascent');
  const { sim, body } = sc;
  const com0 = body.comRoot[2];
  const positions = [];
  for (let i = 0; i < TICKS(5); i += 1) {
    stepSimulation(sim);
    positions.push(Array.from(rootPositionEci(new Float64Array(3), body)));
  }
  const comShift = body.comRoot[2] - com0;
  assert.ok(Math.abs(comShift) > 0.05, `COM must shift during the burn, got ${comShift} m`);

  const deltas = [];
  for (let i = 1; i < positions.length; i += 1) {
    deltas.push(positions[i].map((value, axis) => value - positions[i - 1][axis]));
  }
  let maxSecondDiff = 0;
  let minAlongPrevious = Infinity;
  for (let i = 0; i < deltas.length; i += 1) {
    const delta = deltas[i];
    const norm = Math.hypot(...delta);
    assert.ok(Number.isFinite(norm) && norm > 0, `root displacement at tick ${i} must be finite and forward`);
    if (i === 0) continue;
    const previous = deltas[i - 1];
    const previousNorm = Math.hypot(...previous);
    const along = (delta[0] * previous[0] + delta[1] * previous[1] + delta[2] * previous[2]) / previousNorm;
    minAlongPrevious = Math.min(minAlongPrevious, along);
    const second = Math.hypot(delta[0] - previous[0], delta[1] - previous[1], delta[2] - previous[2]);
    maxSecondDiff = Math.max(maxSecondDiff, second);
  }
  assert.ok(minAlongPrevious > 0, `root position must never jump backward, min along-track step ${minAlongPrevious}`);
  assert.ok(maxSecondDiff < 0.01,
    `root acceleration per tick must stay smooth (< 0.01 m/tick^2), got ${maxSecondDiff}`);
});

// ---------------------------------------------------------------------------------------------
// Gate 7: booster-only landing-approach, crash consequences and clean UI separation.

test('ZADS-5B.7 booster-only landing-approach excludes upper stack, crashes without landing and UI separation pushes apart', () => {
  // Booster-only landing-approach scenario.
  {
    const sc = scenario('landing-approach');
    const assembly = sc.built.assembly;
    assert.ok(sc.body.mass < 50000, `booster-only landing-approach mass must be < 50 t, got ${sc.body.mass}`);
    for (const absent of ['s2-skirt', 'fairing-a', 'fairing-b', 'payload']) {
      assert.equal(assembly.nodes.has(absent), false, `landing-approach must not include "${absent}"`);
    }
    assert.ok(sc.built.info.parts.every((part) => assembly.nodes.has(part.id)),
      'built.info.parts must be filtered to the booster-only assembly');
    for (const present of ['skirt', 'rp1', 'lox', 'legs', 'interstage', 'gridfin-1', 'gridfin-2', 'gridfin-3', 'gridfin-4']) {
      assert.ok(assembly.nodes.has(present), `landing-approach must retain "${present}"`);
    }
  }

  // -50 m/s crash on deployed legs: logs crash, collapses leg support, cuts engines, never lands/bounces.
  {
    const sc = scenario('landing-approach', { altitudeM: 25, descentSpeedMps: -50 });
    const { sim, body, session, built } = sc;
    const ctrl = session.hardware.get(body.id);
    ctrl.applyLegDeploy(true);
    for (let i = 0; i < 400; i += 1) ctrl.step(body);
    assert.equal(ctrl.legsLocked(body), true, 'legs must be locked before the -50 m/s impact');

    for (const part of built.assembly.nodes.values()) {
      if (!part.capabilities?.resolvedEngine) continue;
      session.send({
        type: 'engine.ignite',
        source: 'script',
        bodyId: body.id,
        engineId: part.id,
        throttle: 1,
      });
    }
    let engineRunBeforeCrash = false;
    for (let i = 0; i < TICKS(6); i += 1) {
      stepSimulation(sim);
      if (i === 1) engineRunBeforeCrash = [...session.controls.values()].some((control) => control.command.run);
      const crashEvent = session.events.log.latest('crash');
      if (crashEvent && sim.state.tick >= crashEvent.tick + TICKS(1)) break;
    }
    const crashEvent = session.events.log.latest('crash');
    assert.ok(engineRunBeforeCrash, 'engines must be commanded running before the crash');
    assert.ok(crashEvent, 'a -50 m/s impact must log a crash event');
    assert.ok(/^crash: (hard_impact|leg_overload|legs_up_impact|tip_over)$/.test(crashEvent.message),
      `unexpected crash message: ${crashEvent.message}`);
    assert.ok(crashEvent.severity === 'error', 'crash must be logged at error severity');
    assert.equal(session.events.log.count('landed'), 0, 'crashed booster must never log landed');
    assert.equal(session.events.log.has('landed'), false, 'crashed booster must never log landed');

    const status = session.contactStatus(body.id);
    assert.equal(status.crashLogged, true);
    assert.equal(status.landedLogged, false);
    assert.equal(status.settled, false);

    const summary = session.contactSummary(body.id);
    assert.ok(summary, 'contact summary must exist after crash');
    assert.ok(summary.hullInContact > 0, 'crashed booster rests on its hull');
    assert.equal(summary.legsInContact, 0, 'broken legs must not provide support after crash');
    assert.equal(summary.maxLegForceN, 0, 'crashed leg support must be collapsed to zero');
    assert.ok(Math.abs(summary.motion.normalSpeedMps) < 1.0,
      `crashed booster must not bounce, normal speed ${summary.motion.normalSpeedMps}`);
    for (const control of session.controls.values()) {
      assert.equal(control.command.run, false, `crash must cut engine "${control.part.id}"`);
    }

    // Coast another second and verify it still never bounces upright or logs landed.
    for (let i = 0; i < TICKS(1); i += 1) stepSimulation(sim);
    assert.equal(session.events.log.count('landed'), 0, 'crashed booster must never log landed after settling');
    assert.equal(session.contactStatus(body.id).landedLogged, false);
    assert.equal(session.contactSummary(body.id).legsInContact, 0);
    assert.ok(session.contactSummary(body.id).hullInContact > 0);
  }

  // UI controller.separateStage('s1') uses the non-zero default impulse and pushes bodies apart.
  {
    assert.equal(DEFAULT_STAGE_SEPARATION_IMPULSE_NS, 15000);
    assert.equal(DEFAULT_FAIRING_SPLIT_IMPULSE_NS, 1500);
    const sc = scenario('staging-gate');
    const controller = createMissionController({ scenario: sc, data: DATA, sites: SITES });
    controller.separateStage('s1');
    stepSimulation(controller.sim);
    assert.equal(controller.sim.state.bodies.size, 2, 'UI separation must create two bodies');
    const separation = controller.session.events.log.latest('separation');
    assert.ok(separation, 'UI separation must log a separation event');
    assert.equal(separation.data.impulseNs, DEFAULT_STAGE_SEPARATION_IMPULSE_NS,
      'UI separation must forward the default 15,000 N s impulse');
    const bodies = [...controller.sim.state.bodies.values()];
    const distances = [];
    const a = new Float64Array(3);
    const b = new Float64Array(3);
    for (let i = 0; i < TICKS(5); i += 1) {
      stepSimulation(controller.sim);
      rootPositionEci(a, bodies[0]);
      rootPositionEci(b, bodies[1]);
      distances.push(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]));
    }
    for (let i = 1; i < distances.length; i += 1) {
      assert.ok(distances[i] > distances[i - 1],
        `stage distance must strictly increase over 5 s coast (tick ${i}: ${distances[i - 1]} -> ${distances[i]})`);
    }
    assert.ok(distances[distances.length - 1] > distances[0], 'stages must end farther apart than they started');
    controller.dispose();
  }
});
