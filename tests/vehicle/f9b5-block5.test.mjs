// F9 Block 5 vehicle specification and aerodynamics acceptance.
import { test, assert } from '../harness.mjs';
import { loadVehicleData, buildOne } from './vehicle-data.mjs';
import { createScenario } from '../../src/sim/scenarios.js';
import { stepSimulation } from '../../src/sim/core.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';
import { contactPointsForBody, CONTACT_DEFAULTS } from '../../src/sim/contact.js';
import { legFootStance } from '../../src/config/hardware-specs.js';
import { createAeroBinding } from '../../src/sim/aero-binding.js';
import { computeVehicleAero } from '../../src/vehicle/aero.js';
import { createF9BoosterTierBAero } from '../../src/vehicle/aero-tier-b.js';
import { engineThrust, resolveEngine } from '../../src/parts/engines.js';
import { tankMassProperties } from '../../src/parts/tanks.js';

const DATA = loadVehicleData();
const SITES = loadSitesFile();
const scenario = (id) => createScenario(id, { data: DATA, sites: SITES });
const within = (x, lo, hi, what) => assert.ok(x >= lo && x <= hi, `${what}: ${x} not in [${lo}, ${hi}]`);
const AREA = Math.PI * 1.83 * 1.83;

function stages() {
  const built = buildOne(DATA, 'f9b5');
  built.assembly.massProperties();
  const out = {};
  for (const info of built.info.parts) {
    const part = built.assembly.get(info.id);
    const s = (out[info.stage] ??= { wet: 0, prop: 0, gas: 0 });
    const h = part.capabilities?.propellantTank;
    if (h) {
      s.wet += tankMassProperties(h.tank, h.state).mass;
      s.prop += h.state.propellantMass;
      s.gas += h.state.ullage.mass + (h.state.ullage.copvGasRemainingKg ?? 0);
      assert.equal(h.tank.propellant.id ?? 'rp1-lox-chilled', 'rp1-lox-chilled');
      assert.equal(h.tank.params.outerRadius, 1.83);
    } else s.wet += part.local?.mass ?? 0;
  }
  return { built, out };
}

test('F9B5: stack height, stage loads and dry masses', () => {
  const { built, out } = stages();
  within(built.info.heightM, 69.8, 70.3, 'stack height');
  within(out.s1.prop, 410999, 411001, 'S1 propellant');
  within(out.s2.prop, 107499, 107501, 'S2 propellant');
  within(out.s1.wet - out.s1.prop - out.s1.gas, 21000, 22500, 'S1 dry');
  within(out.s2.wet - out.s2.prop - out.s2.gas, 3500, 4000, 'S2 dry');
});

test('F9B5: Merlin 1D and MVac thrust, Isp and 39 % throttle floor', () => {
  const m1d = resolveEngine('merlin-1d');
  const sl = engineThrust(m1d, { massFlowFraction: 1, ambientPressurePa: 101325 });
  const vac = engineThrust(m1d, { massFlowFraction: 1, ambientPressurePa: 0 });
  within(sl.thrustN, 844e3, 846e3, 'SL thrust');
  within(vac.thrustN, 931e3, 933e3, 'vacuum thrust');
  within(sl.thrustN / sl.massFlowKgS / 9.80665, 281.5, 282.5, 'SL Isp');
  within(vac.thrustN / vac.massFlowKgS / 9.80665, 310.9, 311.1, 'vacuum Isp');
  assert.equal(m1d.throttleMin, 0.39);
  assert.equal(resolveEngine('merlin-vacuum').throttleMin, 0.39);
});

test('F9B5: contact footpads use the shared leg stance', () => {
  const s = scenario('landing-approach');
  const feet = contactPointsForBody(s.body, 1).filter((p) => p.kind === 'leg');
  const stance = legFootStance({ attachRadius: 1.83, legLength: 7.5, deployedTilt: 1.16 });
  assert.equal(feet.length, 4);
  for (const f of feet) {
    within(Math.hypot(f.point[0], f.point[1]) - stance.radius, -1e-9, 1e-9, 'pad radius');
    within(f.point[2] + stance.drop, -1e-9, 1e-9, 'pad height');
  }
  assert.equal(CONTACT_DEFAULTS.footClearance, stance.drop);
});

test('F9B5: pusher separation gives about 2 m/s relative velocity', () => {
  const s = scenario('staging-gate');
  s.session.send({ type: 'stage.separate', source: 'script', bodyId: s.body.id, stageId: 's1' });
  stepSimulation(s.sim);
  const [a, b] = [...s.sim.state.bodies.values()];
  within(Math.hypot(a.v[0] - b.v[0], a.v[1] - b.v[1], a.v[2] - b.v[2]), 2.1, 2.4, 'relative dv');
});

test('aero: live ascent CD over Mach 0-25 with stowed fins, no steps', () => {
  const s = scenario('pad-ready');
  const cd = (mach) => {
    const v = Math.max(mach, 1e-3) * 340;
    const r = s.sim.config.aero({
      body: s.body, assembly: s.body.assembly, velocityBody: [0, 0, v], omegaBody: [0, 0, 0],
      comRoot: s.body.comRoot, density: 1, speedOfSound: 340, thrustN: 0,
    });
    return -r.forceBody[2] / (0.5 * v * v * AREA);
  };
  within(cd(0.3), 0.35, 0.45, 'CD M0.3');
  within(cd(1.05), 0.75, 0.91, 'CD M1.05');
  within(cd(2), 0.5, 0.7, 'CD M2');
  within(cd(5), 0.6, 0.8, 'CD M5');
  let prev = cd(0.01);
  for (let m = 0.02; m <= 25; m += 0.01) {
    const next = cd(m);
    assert.ok(Number.isFinite(next) && Math.abs(next - prev) < 0.03, `CD step at Mach ${m.toFixed(2)}: ${prev} -> ${next}`);
    prev = next;
  }
});

test('aero: Tier A omega x r damping removes rotational energy', () => {
  const { built } = stages();
  for (const mach of [0.5, 1.2, 3, 8]) {
    const flow = { velocity: [0, 0, 340 * mach], density: 1, speedOfSound: 340 };
    const options = { momentReference: [0, 0, 25] };
    const still = computeVehicleAero(built.assembly, flow, options);
    for (const omega of [[0.2, 0, 0], [0, -0.2, 0]]) {
      const spun = computeVehicleAero(built.assembly, { ...flow, omega }, options);
      const power = [0, 1, 2].reduce((sum, i) => sum + (spun.moment[i] - still.moment[i]) * omega[i], 0);
      assert.ok(power < 0, `Mach ${mach} omega ${omega}: damping power ${power}`);
    }
  }
});

test('aero: Tier B damps rotation and follows the live COM', () => {
  const tierB = createF9BoosterTierBAero();
  const at = (extra) => {
    const r = tierB({ mach: 0.8, alphaRad: 3.0, qPa: 30000, velocityBody: [30, 0, -270], density: 0.8, comRootZ: 15, lengthM: 45, radiusM: 1.83, ...extra });
    return [...r.momentBody];
  };
  const still = at({});
  for (const omega of [[0.2, 0, 0], [0, 0.2, 0], [0, -0.2, 0]]) {
    const spun = at({ omegaBody: omega });
    assert.ok((spun[0] - still[0]) * omega[0] + (spun[1] - still[1]) * omega[1] < 0, `damping for ${omega}`);
  }
  assert.notDeepEqual(at({ comRootZ: 22 }), still);
});

test('aero: a separated FH side booster flies Tier B', () => {
  const { assembly, info } = buildOne(DATA, 'fh');
  const root = info.parts.find((p) => p.stage === 'sl-b');
  assert.ok(root, 'FH has an sl-b stage');
  const side = assembly.detach(root.id).assembly;
  const bind = createAeroBinding({ tierB: createF9BoosterTierBAero() });
  const r = bind({ assembly: side, velocityBody: [10, 0, -200], comRoot: [0, 0, 15], density: 1, speedOfSound: 340 });
  assert.equal(r.status, 'tier-b');
});
