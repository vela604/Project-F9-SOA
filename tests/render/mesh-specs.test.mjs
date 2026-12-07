import { test, assert } from '../harness.mjs';
import { TICKS } from '../../src/config/constants.js';
import { buildVehicle } from '../../src/vehicle/stack-builder.js';
import { loadStructureDefinitionsNode, loadVehicleFile, createScenarioWorld, runStagedAscent } from '../../src/sim/runner-node.js';
import { buildMeshSpecs, summarizeSpecs } from '../../src/render/mesh-specs.js';
import { materialKeyForPart } from '../../src/render/palette.js';
import { createFloatingOrigin, focusPointOf } from '../../src/render/floating-origin.js';

const built = () => buildVehicle(loadVehicleFile(), 'f9b5', { structureDefinitions: loadStructureDefinitionsNode() });

test('mesh specs: every visible F9B5 part gets a spec with a finite pose', () => {
  const assembly = built().assembly;
  const specs = buildMeshSpecs(assembly);
  const summary = summarizeSpecs(specs);
  assert.ok(summary.total >= 20, `specs ${summary.total}`);
  assert.ok(summary.byRole.structure >= 5);
  assert.equal(summary.byRole.engine, 10, 'nine first-stage engines plus one vacuum engine');
  assert.equal(summary.byRole.leg, 4);
  assert.equal(summary.byRole.gridFin, 4);
  assert.equal(summary.byRole.tank, 4, 'two tanks per stage');
  assert.equal(summary.byRole.rcs, 1);
  assert.equal(summary.byRole.payload, 1);

  for (const spec of specs) {
    assert.ok(typeof spec.partId === 'string' && spec.partId.length > 0);
    assert.equal(spec.position.length, 3);
    assert.equal(spec.quaternion.length, 4);
    for (const value of [...spec.position, ...spec.quaternion]) assert.ok(Number.isFinite(value), `${spec.partId} has a non-finite pose`);
    const norm = Math.hypot(...spec.quaternion);
    assert.ok(Math.abs(norm - 1) < 1e-9, `${spec.partId} quaternion norm ${norm}`);
    assert.ok(typeof spec.material === 'string');
  }
  assert.ok(Object.isFrozen(specs));
});

test('mesh specs: dimensions come from the part data, not hard-coded shapes', () => {
  const assembly = built().assembly;
  const specs = buildMeshSpecs(assembly);
  const byId = (id) => specs.find((spec) => spec.partId === id);

  const skirt = byId('skirt');
  assert.equal(skirt.shape.type, 'cylinder');
  assert.equal(skirt.shape.radius, 1.83);
  assert.equal(skirt.shape.height, 3);

  const interstage = byId('interstage');
  assert.equal(interstage.shape.height, 5);
  assert.equal(interstage.material, 'carbon');

  const tankPart = assembly.get('rp1');
  const tankSpec = byId('rp1');
  assert.equal(tankSpec.shape.type, 'lathe');
  const maxRadius = Math.max(...tankSpec.shape.profile.map(([r]) => r));
  const maxZ = Math.max(...tankSpec.shape.profile.map(([, z]) => z));
  assert.ok(Math.abs(maxRadius - tankPart.capabilities.propellantTank.tank.params.outerRadius) < 1e-12);
  const p = tankPart.capabilities.propellantTank.tank.params;
  assert.ok(Math.abs(maxZ - (p.aftDomeHeight + p.barrelLength + p.forwardDomeHeight)) < 1e-9);
  assert.equal(tankSpec.shape.profile.length, 2, 'a tank is drawn as its smooth outer skin, not as a domed canister');
  assert.deepEqual(tankSpec.shape.profile[1], [p.outerRadius, p.aftDomeHeight + p.barrelLength + p.forwardDomeHeight]);

  const enginePart = assembly.get('skirt-eng-centre-01');
  const engine = byId('skirt-eng-centre-01');
  const expectedRadius = Math.sqrt(enginePart.capabilities.resolvedEngine.exitAreaM2 / Math.PI);
  assert.ok(Math.abs(engine.shape.radiusBottom - expectedRadius) < 1e-12);
  assert.equal(engine.material, 'engine');

  const fin = byId('gridfin-1');
  assert.equal(fin.shape.type, 'plate');
  assert.ok(fin.shape.chord > 0 && fin.shape.span > 0);

  const fairingA = byId('fairing-a');
  const fairingB = byId('fairing-b');
  assert.equal(fairingA.shape.type, 'lathe');
  assert.ok(Math.abs(fairingA.shape.phiLength - Math.PI) < 1e-12, 'a fairing half is a half shell');
  // Both halves are drawn from the part origin; the second half's pose turns it around, so the
  // specs must NOT also offset the sector (that would overlap the two halves).
  assert.equal(fairingA.shape.phiStart, 0);
  assert.equal(fairingB.shape.phiStart, 0);
  const qb = fairingB.quaternion;
  assert.ok(Math.abs(qb[0]) < 1e-12 && Math.abs(qb[3] - 1) < 1e-12, 'fairing-b is the 180 deg half');
});

test('mesh specs: leg deployment moves the struts and stows them along the body', () => {
  const assembly = built().assembly;
  const stowed = buildMeshSpecs(assembly, { legsDeploy: 0 }).filter((spec) => spec.role === 'leg');
  const deployed = buildMeshSpecs(assembly, { legsDeploy: 1 }).filter((spec) => spec.role === 'leg');
  assert.equal(stowed.length, 4);
  assert.equal(deployed.length, 4);
  for (let i = 0; i < 4; i += 1) {
    assert.notDeepEqual(stowed[i].shape.direction, deployed[i].shape.direction);
    assert.ok(deployed[i].shape.direction[2] < 0, 'the deployed leg points down');
    assert.ok(Math.abs(stowed[i].position[2] - 7.5) < 1e-9, 'the hinge is at the leg-set plane');
  }
  const radius = Math.hypot(deployed[0].position[0], deployed[0].position[1]);
  assert.ok(Math.abs(radius - assembly.get('legs').params.attachRadius) < 1e-9);
  assert.throws(() => buildMeshSpecs(assembly, { legsDeploy: 2 }), /legsDeploy/);
});

test('mesh specs: material keys follow the part roles', () => {
  const assembly = built().assembly;
  assert.equal(materialKeyForPart(assembly.get('skirt')), 'metal', 'the skirt is Al-Li, not composite');
  assert.equal(materialKeyForPart(assembly.get('interstage')), 'carbon');
  assert.equal(materialKeyForPart(assembly.get('fairing-a')), 'fairing');
  assert.equal(materialKeyForPart(assembly.get('skirt-eng-centre-01')), 'engine');
  assert.equal(materialKeyForPart(assembly.get('rp1')), 'tank');
  assert.equal(materialKeyForPart(assembly.get('gridfin-1')), 'fin');
  assert.equal(materialKeyForPart(assembly.get('legs')), 'leg');
  assert.equal(materialKeyForPart(assembly.get('payload')), 'payload');
});

test('floating origin: render coordinates stay small and round-trip', () => {
  const origin = createFloatingOrigin([1e7, -2e7, 3e6]);
  const world = [1e7 + 12.5, -2e7 - 3, 3e6 + 42];
  const render = origin.toRender(new Float64Array(3), world);
  assert.deepEqual([...render], [12.5, -3, 42]);
  const back = origin.toWorld(new Float64Array(3), render);
  assert.deepEqual([...back], world);
  assert.ok(origin.distance(world) < 50);
  origin.setFocus(world);
  assert.equal(origin.distance(world), 0);

  const world0 = createScenarioWorld({ scenarioId: 'pad' });
  const focus = focusPointOf(world0.sim.state.bodies);
  assert.equal(focus, world0.body.r);
  assert.equal(focusPointOf(world0.sim.state.bodies, 'f9b5'), world0.body.r);
  assert.throws(() => focusPointOf(world0.sim.state.bodies, 'nope'), /no body/);
  assert.throws(() => createFloatingOrigin([0, 0]), /3 finite/);
});

test('mesh specs: a staged vehicle keeps one spec set per separated body', () => {
  const summary = runStagedAscent({ vehicleId: 'f9b5', maxTicks: TICKS(170), withInternals: true });
  assert.equal(summary.bodies.length, 4);
  const specsByBody = new Map();
  for (const body of summary.internals.sim.state.bodies.values()) {
    const specs = buildMeshSpecs(body.assembly);
    specsByBody.set(body.id, specs);
    assert.ok(specs.length > 0, `${body.id} has no mesh specs`);
    for (const spec of specs) assert.ok(body.assembly.nodes.has(spec.partId));
  }
  const upperParts = new Set(specsByBody.get('f9b5-upper').map((spec) => spec.partId));
  const boosterParts = new Set(specsByBody.get('f9b5').map((spec) => spec.partId));
  assert.ok(upperParts.has('s2-rp1'));
  assert.ok(!upperParts.has('rp1'), 'the upper stack does not draw the booster tanks');
  assert.ok(boosterParts.has('rp1'));
  const fairingSpecs = specsByBody.get('f9b5-fairing-1');
  assert.equal(fairingSpecs.length, 1, 'each half is its own body with one shell');
  assert.ok(fairingSpecs[0].partId.startsWith('fairing-'));
});
