import { test, assert } from '../harness.mjs';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { buildScenerySpecs, createSceneryView, SCENERY_KINDS } from '../../src/render/scenery.js';
import { createSitesRegistry } from '../../src/world/sites.js';
import { createFloatingOrigin } from '../../src/render/floating-origin.js';
import { loadVehicleData, buildOne } from '../vehicle/vehicle-data.mjs';

const sites = createSitesRegistry(JSON.parse(readFileSync(new URL('../../data/sites.json', import.meta.url), 'utf8')));

test('scenery: every site type contributes its asset set', () => {
  const specs = buildScenerySpecs({ sites });
  assert.ok(specs.length >= sites.sites.length);
  const kinds = new Set(specs.map((spec) => spec.kind));
  for (const kind of kinds) assert.ok(SCENERY_KINDS.includes(kind));
  assert.ok(kinds.has('pad') && kinds.has('tower') && kinds.has('landingZone') && kinds.has('droneship'));
  const pads = specs.filter((spec) => spec.kind === 'pad');
  assert.ok(pads.length >= 2);
  assert.ok(pads.every((pad) => pad.siteType === 'launchPad'));
  assert.ok(specs.every((spec) => Array.isArray(spec.shape.size) || spec.shape.radius > 0));
  const only = buildScenerySpecs({ sites, kinds: ['pad'] });
  assert.ok(only.every((spec) => spec.kind === 'pad'));
  assert.throws(() => buildScenerySpecs({ sites, kinds: ['nope'] }), /subset/);
});

test('scenery: THREE assets place relative to the floating origin and can be toggled', () => {
  const scene = new THREE.Scene();
  const view = createSceneryView({ scene, sites, quality: 'low' });
  const origin = createFloatingOrigin([sites.sites[0].frame.ecef[0], sites.sites[0].frame.ecef[1], sites.sites[0].frame.ecef[2]]);
  view.sync({ origin, theta: 0 });
  const description = view.describe();
  assert.equal(description.assets, view.specs().length);
  assert.equal(description.visible, true);
  for (const child of view.group.children) {
    assert.ok(Number.isFinite(child.position.x) && Number.isFinite(child.position.y) && Number.isFinite(child.position.z));
    assert.ok(Number.isFinite(child.quaternion.w));
  }
  view.setVisible(false);
  assert.equal(view.describe().visible, false);
  view.setVisible(true);

  const built = buildOne(loadVehicleData(), 'f9b5');
  view.addShowVehicle({ id: 'show-f9', assembly: built.assembly, siteId: sites.sites[0].id, enu: [0, 0, 0] });
  view.sync({ origin, theta: 0 });
  assert.equal(view.describe().showVehicles, 1);
  view.setShowVehicles(false);
  assert.equal(view.vehiclesVisible, false);
  view.removeShowVehicle('show-f9');
  assert.equal(view.describe().showVehicles, 0);

  view.dispose();
  assert.equal(scene.children.includes(view.group), false);
});
