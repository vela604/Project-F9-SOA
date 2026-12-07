import { test, assert } from '../harness.mjs';
import { TICKS } from '../../src/config/constants.js';
import * as THREE from 'three';
import { createScenarioWorld, runStagedAscent } from '../../src/sim/runner-node.js';
import { buildVehicleMesh, createFleetView, disposeVehicleMesh } from '../../src/render/vehicle-view.js';
import { buildMeshSpecs } from '../../src/render/mesh-specs.js';
import { createFloatingOrigin } from '../../src/render/floating-origin.js';

test('vehicle mesh: one THREE object per spec, posed from the part tree', () => {
  const world = createScenarioWorld({ scenarioId: 'pad' });
  const specs = buildMeshSpecs(world.built.assembly);
  const group = buildVehicleMesh(world.built.assembly, { quality: 'low' });
  assert.ok(group.isGroup);
  const objects = group.children.filter((child) => !child.name.startsWith('plume'));
  assert.equal(objects.length, specs.length);
  assert.equal(group.userData.meshes.length, specs.length);
  assert.ok(group.userData.summary.total >= 20);
  assert.equal(group.userData.plumes.object.visible, false, 'plume FX are off at low quality');

  const skirtObject = group.getObjectByName('structure:skirt');
  assert.ok(skirtObject?.isMesh);
  assert.ok(Math.abs(skirtObject.position.z) < 1e-9);
  assert.equal(skirtObject.castShadow, false, 'low quality has no shadows');

  // Core [w, x, y, z] must become THREE (x, y, z, w): a tank whose pose is not identity would
  // otherwise be drawn upside down (regression: fairing halves had flipped lathe axes).
  const interstage = group.getObjectByName('structure:interstage');
  const interstageSpec = specs.find((spec) => spec.partId === 'interstage');
  assert.equal(interstage.quaternion.x, interstageSpec.quaternion[1]);
  assert.equal(interstage.quaternion.y, interstageSpec.quaternion[2]);
  assert.equal(interstage.quaternion.z, interstageSpec.quaternion[3]);
  assert.equal(interstage.quaternion.w, interstageSpec.quaternion[0]);
  const tankBox = new THREE.Box3().setFromObject(group.getObjectByName('tank:rp1'));
  assert.ok(tankBox.min.z > -1, `the tank sits above its part origin, got min z ${tankBox.min.z}`);

  const engineObjects = group.userData.meshes.filter((mesh) => mesh.name.startsWith('engine:'));
  assert.equal(engineObjects.length, 10);
  assert.equal(group.userData.engines.length, 10);
  for (const engine of group.userData.engines) {
    assert.ok(Math.hypot(...engine.direction) > 0.99, 'engine thrust axis is a unit vector');
  }
  disposeVehicleMesh(group);
});

test('vehicle mesh: shadow and plume settings follow the quality preset', () => {
  const world = createScenarioWorld({ scenarioId: 'pad' });
  const group = buildVehicleMesh(world.built.assembly, { quality: 'high' });
  assert.equal(group.userData.plumes.object.visible, true);
  for (const mesh of group.userData.meshes.slice(0, 5)) assert.equal(mesh.castShadow, true);
  group.userData.plumes.setFlow('skirt-eng-centre-01', 0.6);
  const plume = group.userData.plumes.meshes.get('skirt-eng-centre-01');
  assert.ok(plume?.visible, 'a fired engine shows a plume');
  assert.ok(plume.scale.y > 0);
  group.userData.plumes.setFlow('skirt-eng-centre-01', 0);
  assert.equal(plume.visible, false);
  disposeVehicleMesh(group);
});

test('fleet: sync follows bodies through a floating origin and adds separated bodies', () => {
  const pad = createScenarioWorld({ scenarioId: 'pad' });
  const scene = new THREE.Scene();
  const fleet = createFleetView(scene, { quality: 'low' });
  const origin = createFloatingOrigin(pad.body.r);

  fleet.sync(pad.sim.state.bodies, origin);
  assert.equal(fleet.size, 1);
  const group = fleet.groups.get('f9b5');
  assert.ok(group);
  // Meshes are in root-part coordinates: the group sits at the root (aft) origin, which is one COM
  // offset below the focused COM, not at the render origin itself.
  const comOffset = new THREE.Vector3(...pad.body.comRoot)
    .applyQuaternion(new THREE.Quaternion(pad.body.q[1], pad.body.q[2], pad.body.q[3], pad.body.q[0]));
  assert.ok(comOffset.length() > 10, `comRoot offset ${comOffset.length()}`);
  assert.ok(group.position.distanceTo(comOffset.clone().negate()) < 1e-6, 'the group is the root, not the COM');
  assert.ok(Math.abs(group.quaternion.w - pad.body.q[0]) < 1e-12);
  assert.ok(Math.abs(group.quaternion.x - pad.body.q[1]) < 1e-12);

  // Move the focus off the body: the group must follow in render space, not in world space.
  origin.setFocus([pad.body.r[0] + 100, pad.body.r[1], pad.body.r[2]]);
  fleet.sync(pad.sim.state.bodies, origin);
  assert.ok(Math.abs(group.position.x - (-100 - comOffset.x)) < 1e-9);

  // Staging: every separated body gets its own mesh group.
  const staged = runStagedAscent({ vehicleId: 'f9b5', maxTicks: TICKS(170), withInternals: true });
  fleet.sync(staged.internals.sim.state.bodies, createFloatingOrigin());
  assert.equal(fleet.size, 4);
  assert.deepEqual([...fleet.groups.keys()].sort(), ['f9b5', 'f9b5-fairing-1', 'f9b5-fairing-2', 'f9b5-upper']);
  for (const bodyGroup of fleet.groups.values()) assert.ok(bodyGroup.userData.summary.total > 0);

  // Removing bodies (e.g. a cleaned-up fleet) removes and disposes their groups.
  const fewer = new Map([...staged.internals.sim.state.bodies].slice(0, 1));
  fleet.sync(fewer, createFloatingOrigin());
  assert.equal(fleet.size, 1);
  assert.equal(scene.children.filter((child) => child.name.startsWith('body:')).length, 1);
  fleet.dispose();
  assert.equal(fleet.size, 0);
  assert.equal(scene.children.filter((child) => child.name.startsWith('body:')).length, 0);
});

test('fleet: a staging cut rebuilds the parent body and removes the detached parts', () => {
  const pad = createScenarioWorld({ scenarioId: 'pad' });
  const scene = new THREE.Scene();
  const fleet = createFleetView(scene, { quality: 'low' });
  const origin = createFloatingOrigin(pad.body.r);
  fleet.sync(pad.sim.state.bodies, origin);
  const before = fleet.groups.get('f9b5');
  assert.ok(before.userData.partIds.includes('fairing-a'));
  const specsBefore = before.userData.specs.length;

  // Mutating the assembly (as a separation does) bumps its revision; the next sync must rebuild.
  pad.body.assembly.detach('fairing-a');
  fleet.sync(pad.sim.state.bodies, origin);
  const after = fleet.groups.get('f9b5');
  assert.notEqual(after, before, 'the cached group is replaced');
  assert.equal(after.userData.assemblyRevision, pad.body.assembly.revision);
  assert.ok(after.userData.specs.length < specsBefore, 'the detached half is no longer drawn');
  assert.ok(!after.userData.partIds.includes('fairing-a'));
  assert.equal(scene.children.filter((child) => child.name === 'body:f9b5').length, 1, 'the old group is removed');
  fleet.dispose();
});

test('fleet: plume flows reach every body engine group, missing flows clear', () => {
  const world = createScenarioWorld({ scenarioId: 'pad' });
  const fleet = createFleetView(new THREE.Scene(), { quality: 'medium' });
  fleet.sync(world.sim.state.bodies, createFloatingOrigin());
  const group = fleet.groups.get('f9b5');
  fleet.setFlows({ 'skirt-eng-centre-01': 1 });
  const plume = group.userData.plumes.meshes.get('skirt-eng-centre-01');
  assert.ok(plume.visible);
  fleet.setFlows({});
  assert.equal(plume.visible, false);
  fleet.dispose();
});
