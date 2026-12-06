import { test, assert } from '../harness.mjs';
import { StackBuilderError, buildVehicle, expandItems, setTankMasses } from '../../src/vehicle/stack-builder.js';
import { summariseVehicle } from '../../src/vehicle/vehicle-report.js';
import { collectAeroSurfaces } from '../../src/vehicle/aero.js';
import { getEngineLayout } from '../../src/parts/engine-layouts.js';
import { getPropellant } from '../../src/parts/propellants.js';
import { tankMassProperties } from '../../src/parts/tanks.js';
import { loadVehicleData, buildOne } from './vehicle-data.mjs';

const data = loadVehicleData();
const built = Object.fromEntries(data.vehicles.vehicles.map((v) => [v.id, buildOne(data, v.id)]));
const close = (a, b, rel, label) => assert.ok(Math.abs(a - b) <= rel * Math.max(1, Math.abs(a), Math.abs(b)), `${label}: ${a} vs ${b}`);
const count = (info, pred) => info.parts.filter(pred).length;
const stageMass = (b, prefix) => b.info.parts.filter((p) => p.stage.startsWith(prefix)).reduce((s, p) => s + b.assembly.get(p.id).local.mass, 0);

test('stack-builder: F9B5, FH and legacy build, validate and have positive mass with no special-case code', () => {
  for (const [id, b] of Object.entries(built)) {
    assert.equal(b.assembly.validate().ok, true, id);
    const props = b.assembly.massProperties();
    assert.equal(props.status, 'ok', id);
    assert.ok(props.mass > 0 && Number.isFinite(props.mass), id);
    assert.ok(b.info.parts.every((p) => typeof p.stage === 'string' && p.stage.length > 0), `${id}: every part has a stage tag`);
    assert.equal(new Set(b.info.parts.map((p) => p.id)).size, b.info.parts.length, `${id}: ids unique`);
  }
});

test('stack-builder: engine counts follow the layout data (F9 1+9, FH 1+27, legacy 9)', () => {
  assert.equal(count(built.f9b5.info, (p) => p.kind === 'engine'), 10);
  assert.equal(count(built.fh.info, (p) => p.kind === 'engine'), 28);
  assert.equal(count(built.legacy.info, (p) => p.kind === 'engine'), 9);
});

test('stack-builder: layout frame maps to the part frame (X = y, Y = z, Z = datumZ + x)', () => {
  const layout = getEngineLayout('falcon9-octaweb');
  const asm = built.f9b5.assembly; // first-stage skirt is the root at the origin; datumZ = 0
  for (const slot of layout.slots) {
    const pose = asm.transformOf(`skirt-eng-${slot.id}`);
    close(pose.position[0], slot.position.y, 1e-12, `${slot.id} X`);
    close(pose.position[1], slot.position.z, 1e-12, `${slot.id} Y`);
    close(pose.position[2], slot.position.x, 1e-12, `${slot.id} Z`);
  }
});

test('stack-builder: FH = F9B5 + 2 x legacy booster, exactly (the same templates, no special case)', () => {
  const f9 = built.f9b5.assembly.massProperties().mass;
  const fh = built.fh.assembly.massProperties().mass;
  const booster = built.legacy.assembly.massProperties().mass;
  close(fh, f9 + 2 * booster, 1e-9, 'FH mass');
  close(stageMass(built.fh, 'sl-'), booster, 1e-9, 'left booster');
  close(stageMass(built.fh, 'sr-'), booster, 1e-9, 'right booster');
});

test('stack-builder: symmetric vehicles keep their COM on the axis', () => {
  for (const id of ['f9b5', 'fh', 'legacy']) {
    const com = built[id].assembly.massProperties().centerOfMass;
    assert.ok(Math.abs(com[0]) < 1e-6 && Math.abs(com[1]) < 1e-6, `${id}: COM off axis ${com[0]}, ${com[1]}`);
  }
});

test('stack-builder: tank load, split and O/F come from the data and the propellant record', () => {
  const s = summariseVehicle(built.f9b5);
  close(s.burns[0].propellantKg, 411000, 1e-9, 'stage 1 propellant');
  close(s.burns[1].propellantKg, 107500, 1e-9, 'stage 2 propellant');
  const mix = getPropellant('rp1-lox').mixtureRatio.value;
  const holders = (stage) => built.f9b5.info.parts.filter((p) => p.stage === stage && p.kind === 'tank').map((p) => built.f9b5.assembly.get(p.id).capabilities.propellantTank.masses);
  const [fuel, ox] = holders('s1');
  close(ox.oxidizerMass / fuel.fuelMass, mix, 1e-9, 'O/F');
});

// Tank model (tanks.js): the ullage gas sits at the configured constant pressure and temperature, so draining
// liquid enlarges the ullage volume and the modelled gas mass grows with it. The pressurant supply is implicit
// (known limitation, to be replaced by the feed/pressurisation integration). Expected vehicle mass change:
//   delta_vehicle = - removed liquid + delta ullage gas,   delta ullage gas = delta tank-model mass + removed liquid.
test('stack-builder: setTankMasses changes the vehicle mass by the removed liquid plus the modelled ullage-gas change', () => {
  const fresh = buildOne(data, 'f9b5');
  const holder = fresh.assembly.get('rp1').capabilities.propellantTank;
  const fuel = holder.masses.fuelMass;
  const step = fuel / 4;
  let vehicleNow = fresh.assembly.massProperties().mass;
  let tankNow = tankMassProperties(holder.tank, holder.state).mass; // actual tank state before the update
  const ullageGains = [];
  for (const remaining of [(fuel * 3) / 4, fuel / 2]) {
    setTankMasses(fresh.assembly, 'rp1', { fuelMass: remaining });
    const tankAfter = tankMassProperties(holder.tank, holder.state).mass; // actual tank state after the update
    const vehicleAfter = fresh.assembly.massProperties().mass;
    close(vehicleAfter - vehicleNow, tankAfter - tankNow, 1e-9, 'vehicle mass change equals the tank-model change');
    const ullageGain = tankAfter - tankNow + step; // modelled ullage-gas increase for this drain
    assert.ok(ullageGain > 0, `draining liquid must grow the ullage gas mass, got ${ullageGain}`);
    assert.ok(ullageGain < step, `ullage gas is lighter than the liquid it replaces: ${ullageGain} vs ${step}`);
    close(vehicleAfter, vehicleNow - step + ullageGain, 1e-9, 'vehicle mass = before - removed liquid + ullage gain');
    ullageGains.push(ullageGain);
    vehicleNow = vehicleAfter;
    tankNow = tankAfter;
  }
  // Constant-pressure, constant-temperature ullage: gas mass is linear in ullage volume, so equal drains add equal gas.
  close(ullageGains[0], ullageGains[1], 1e-9, 'equal drains add equal ullage gas mass');
});

test('stack-builder: a rejected setTankMasses leaves masses, tank state and assembly mass properties unchanged', () => {
  const fresh = buildOne(data, 'f9b5');
  const holder = fresh.assembly.get('rp1').capabilities.propellantTank;
  const before = fresh.assembly.massProperties();
  const snapshot = { mass: before.mass, com: Array.from(before.centerOfMass), inertia: Array.from(before.inertia) };
  const masses = holder.masses;
  const massesCopy = { ...masses };
  const state = holder.state;
  const tooMuch = holder.tank.capacity.availableVolume * 1e6; // kg: far above any density x volume
  const malformed = [
    { fuelMass: tooMuch }, { fuelMass: Number.NaN }, { fuelMass: -1 }, { fuelMass: Infinity },
    { fuelMass: 100, unexpectedMass: 500 }, // unknown key would be counted by the report
    { fuelMass: '5' }, { fuelMass: null }, { fuelMass: undefined }, {}, // nothing usable to store
    { [Symbol('x')]: 1, fuelMass: 1 },
    null, undefined, 5, 'fuelMass', [1, 2],
  ];
  for (const bad of malformed) {
    assert.throws(() => setTankMasses(fresh.assembly, 'rp1', bad), `rejects ${String(JSON.stringify(bad))}`);
    assert.equal(holder.masses, masses, 'same masses object');
    assert.deepEqual(holder.masses, massesCopy, 'masses values unchanged');
    assert.equal(holder.state, state, 'same tank state object');
    const after = fresh.assembly.massProperties();
    assert.equal(after.mass, snapshot.mass);
    assert.deepEqual(Array.from(after.centerOfMass), snapshot.com);
    assert.deepEqual(Array.from(after.inertia), snapshot.inertia);
  }
  // and a valid update still works afterwards
  const removed = massesCopy.fuelMass / 2;
  const tankBefore = tankMassProperties(holder.tank, state).mass;
  setTankMasses(fresh.assembly, 'rp1', { fuelMass: massesCopy.fuelMass - removed });
  const ullageGain = tankMassProperties(holder.tank, holder.state).mass - tankBefore + removed; // modelled ullage-gas increase
  assert.ok(ullageGain > 0 && ullageGain < removed, `ullage gain ${ullageGain}`);
  close(fresh.assembly.massProperties().mass, snapshot.mass - removed + ullageGain, 1e-9, 'valid update after rejections');
});

test('stack-builder: setTankMasses stores only documented, defined fields (report cannot over-count or go NaN)', () => {
  const fresh = buildOne(data, 'f9b5');
  const fuel = fresh.assembly.get('rp1').capabilities.propellantTank.masses.fuelMass;
  setTankMasses(fresh.assembly, 'rp1', { fuelMass: fuel / 4, oxidizerMass: undefined });
  const holder = fresh.assembly.get('rp1').capabilities.propellantTank;
  assert.deepEqual(Object.keys(holder.masses), ['fuelMass']);
  assert.ok(Object.isFrozen(holder.masses), 'stored masses cannot be mutated from outside');
  const s1 = summariseVehicle(fresh).burns[0];
  assert.ok(Number.isFinite(s1.propellantKg), 'report total is finite');
  close(s1.propellantKg, 411000 - (fuel * 3) / 4, 1e-9, 'report counts exactly the tank-state propellant');
});

test('stack-builder: burn summary is physically sensible (TWR, Isp, delta-v)', () => {
  const s = summariseVehicle(built.f9b5);
  const [b1, b2] = s.burns;
  assert.ok(b1.twrSl > 1.1 && b1.twrSl < 2, `liftoff TWR ${b1.twrSl}`);
  assert.ok(b1.ispVacS > 280 && b1.ispVacS < 340, `stage 1 Isp ${b1.ispVacS}`);
  close(b2.ispVacS, 348, 0.01, 'stage 2 Isp');
  close(b1.thrustSlN, 9 * 845e3, 0.02, 'sea-level thrust');
  assert.ok(b1.endMassKg < b1.startMassKg && b2.startMassKg < b1.endMassKg, 'stage 1 and fairing are dropped before burn 2');
  assert.ok(s.totalDvVacMps > 7000 && s.totalDvVacMps < 13000, `total dv ${s.totalDvVacMps}`);
});

test('stack-builder: FH burns throttle-assumption is explicit and the core keeps propellant for burn 2', () => {
  const s = summariseVehicle(built.fh);
  assert.equal(s.burns.length, 3);
  assert.ok(s.burns[1].propellantKg > 0 && s.burns[1].engineCount === 9);
  assert.ok(s.burns[0].twrSl > 1.1 && s.burns[0].twrSl < 2, `FH TWR ${s.burns[0].twrSl}`);
});

test('stack-builder: vehicle sanity targets are within their stated tolerances', () => {
  for (const id of ['f9b5', 'fh', 'legacy']) {
    for (const t of summariseVehicle(built[id]).targets) assert.ok(t.ok, `${id}/${t.id}: model ${t.actual} vs ${t.expected} (tol ${t.toleranceRel})`);
  }
});

test('stack-builder: grid fins carry aero surfaces (4 on F9B5, 12 on FH) and the hull is wired', () => {
  const f9 = collectAeroSurfaces(built.f9b5.assembly);
  const fh = collectAeroSurfaces(built.fh.assembly);
  const fins = (list) => list.filter((s) => s.surface.kind === 'grid-fin').length;
  assert.equal(fins(f9), 4);
  assert.equal(fins(fh), 12);
  // G1: tanks, skirts, interstage, fairing halves / nose cones and legs contribute external skin.
  assert.ok(f9.length > fins(f9), `F9B5 should carry hull surfaces too, got ${f9.length}`);
  assert.ok(fh.length > fins(fh), `FH should carry hull surfaces too, got ${fh.length}`);
  assert.ok(f9.some((s) => s.surface.kind === 'cylinder' && s.part.kind === 'tank'));
  assert.ok(f9.some((s) => s.part.capabilities?.structureReport && s.surface.kind === 'cylinder'));
});

test('stack-builder: FH side boosters detach as subtrees and leave the F9B5 mass behind', () => {
  const fresh = buildOne(data, 'fh');
  const booster = built.legacy.assembly.massProperties().mass;
  const a = fresh.assembly.detach('sl-skirt');
  const b = fresh.assembly.detach('sr-skirt');
  close(a.assembly.massProperties().mass, booster, 1e-9, 'left booster subtree');
  close(b.assembly.massProperties().mass, booster, 1e-9, 'right booster subtree');
  close(fresh.assembly.massProperties().mass, built.f9b5.assembly.massProperties().mass, 1e-9, 'remaining stack');
});

test('stack-builder: deterministic (two builds give identical mass properties)', () => {
  const a = buildOne(data, 'fh').assembly.massProperties();
  const b = buildOne(data, 'fh').assembly.massProperties();
  assert.equal(a.mass, b.mass);
  assert.deepEqual(Array.from(a.inertia), Array.from(b.inertia));
});

test('stack-builder: bad input raises StackBuilderError with a code', () => {
  const code = (fn, expected) => assert.throws(fn, (e) => e instanceof StackBuilderError && e.code === expected, expected);
  code(() => buildVehicle(data.vehicles, 'nope', { structureDefinitions: data.structures }), 'unknown_vehicle');
  code(() => expandItems([{ use: 'missing' }], {}), 'unknown_template');
  code(() => expandItems([{ use: 'a' }], { a: [{ use: 'a' }] }), 'template_depth');
  const broken = structuredClone(data.vehicles);
  broken.vehicles[0].stack[0] = { id: 'x', stage: 's', part: { structure: 'no-such-definition' } };
  code(() => buildVehicle(broken, 'f9b5', { structureDefinitions: data.structures }), 'unknown_structure');
});
