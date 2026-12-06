import { test, assert } from '../harness.mjs';
import { readFileSync } from 'node:fs';
import { createPartsEditor, fieldsFor } from '../../src/ui/fleet/parts-editor.js';
import { createStackDocument, createStackItem, ENGINE_LAYOUT_CHOICES } from '../../src/ui/fleet/stack-document.js';
import { createFleetStore, FLEET_SCHEMA } from '../../src/ui/fleet/fleet-store.js';
import { loadVehicleData } from '../vehicle/vehicle-data.mjs';

const definitions = JSON.parse(readFileSync(new URL('../../data/parts/f9b5-structures.json', import.meta.url), 'utf8')).parts;
const base = loadVehicleData().vehicles;

test('parts editor: forms come from the parameter schema and validate through it', () => {
  const editor = createPartsEditor({ definitions });
  const list = editor.parts();
  assert.ok(list.length >= 4);
  const first = list[0];
  editor.select(first.id);
  const fields = editor.fields();
  assert.ok(fields.length > 0);
  assert.equal(fieldsFor(editor.definition()).length, fields.length);
  const numeric = fields.find((field) => field.type === 'number');
  const midpoint = (numeric.min + numeric.max) / 2;
  editor.set(numeric.key, midpoint);
  assert.equal(editor.values()[numeric.key], midpoint);
  assert.ok(editor.validate().ok, JSON.stringify(editor.validate().errors));
  assert.throws(() => editor.set(numeric.key, numeric.max * 10), /above the maximum|must be/);

  const saved = editor.exportJSON();
  assert.equal(saved.partId, first.id);
  const other = createPartsEditor({ definitions });
  other.applyJSON(saved);
  assert.deepEqual(other.values(), editor.values());
  assert.throws(() => editor.select('nope'), /no part definition/);
  editor.reset();
  assert.equal(editor.values()[numeric.key], numeric.default);
});

test('stack document: blocks build a real vehicle preview and keep ids unique', () => {
  const doc = createStackDocument({ id: 'test-stack', name: 'Test stack' });
  doc.updateItem('block-1', { massKg: 30000, lengthM: 25, radiusM: 1.83, stage: 's1' });
  doc.setEngines('block-1', { layout: 'falcon9-octaweb', datumZ: 0 });
  doc.addItem({ id: 'upper', name: 'Upper stage', stage: 's2', massKg: 5000, radiusM: 1.83, lengthM: 8 });
  doc.setEngines('upper', { layout: 'falcon9-second-stage', datumZ: -2.5 });

  assert.deepEqual(doc.validate(), []);
  const preview = doc.preview(base);
  assert.ok(preview.ok, JSON.stringify(preview.errors));
  assert.equal(preview.blockCount, 2);
  assert.ok(preview.massKg > 35000, `mass includes engines: ${preview.massKg}`);
  assert.ok(Math.abs(preview.heightM - 33) < 1e-9);
  assert.ok(preview.parts > 2);

  assert.throws(() => doc.addItem({ id: 'upper' }), /already used/);
  const single = createStackDocument({ id: 'single' });
  assert.throws(() => single.removeItem('block-1'), /at least one/);
  doc.move('upper', -1);
  assert.deepEqual(doc.items().map((item) => item.id), ['upper', 'block-1']);
});

test('stack document: a radial booster becomes an attachment subtree', () => {
  const doc = createStackDocument({ id: 'radial-stack' });
  doc.setEngines('block-1', { layout: 'falcon9-octaweb' });
  const radial = doc.addRadial('block-1', { id: 'booster-l', azimuthDeg: 0, radiusM: 1.6, massKg: 18000, lengthM: 14 });
  assert.equal(radial.azimuthDeg, 0);
  assert.throws(() => doc.addRadial('block-1', { id: 'booster-l' }), /already used/);
  doc.addRadial('block-1', { id: 'booster-r', azimuthDeg: 180 });
  doc.updateRadial('block-1', 'booster-r', { azimuthDeg: 180, massKg: 19000 });
  const preview = doc.preview(base);
  assert.ok(preview.ok, JSON.stringify(preview.errors));
  assert.equal(preview.radialCount, 2);

  const vehicle = doc.toVehicle();
  assert.equal(vehicle.stack[0].attachments.length, 2);
  assert.equal(vehicle.stack[0].attachments[0].stack[0].id, 'booster-l-body');
  assert.ok(vehicle.stack[0].attachments[0].point.faceOutward);
  doc.removeRadial('block-1', 'booster-l');
  assert.equal(doc.toVehicle().stack[0].attachments.length, 1);
});

test('stack document: export/import round-trips and refuses a broken document', () => {
  const doc = createStackDocument({ id: 'round-trip', name: 'Round trip' });
  doc.addItem({ id: 'block-2', massKg: 4000, lengthM: 4, stage: 's2' });
  const text = doc.exportJSON();
  const copy = createStackDocument({ id: 'placeholder' });
  copy.load(JSON.parse(text));
  assert.deepEqual(copy.toJSON().items, doc.toJSON().items);
  assert.equal(copy.name, 'Round trip');
  assert.throws(() => copy.load({ schema: 99, items: [] }), /must be/);
  assert.throws(() => createStackItem({ id: 'x' }).id === 'x' && doc.setEngines('block-1', { layout: 'nope' }), /no engine layout/);
});

test('fleet store: stacks, payloads, missions, overrides and the Fly-this URL round-trip', () => {
  const store = createFleetStore();
  store.addStack({ id: 'my-stack', name: 'My stack', vehicle: { vehicles: [] } });
  store.updateStack({ id: 'my-stack', name: 'My stack v2', vehicle: { vehicles: [] } });
  assert.equal(store.getStack('my-stack').name, 'My stack v2');
  store.addPayload({ id: 'payload-1', name: 'Payload', massKg: 5000, radiusM: 1.5, lengthM: 3 });
  const mission = store.addMission({ id: 'm1', name: 'Demo', vehicleId: 'custom-stack', siteId: 'launch-f9-fl', stackId: 'my-stack', payloadId: 'payload-1', targetAltitudeM: 200000 });
  assert.equal(mission.targetAltitudeM, 200000);
  assert.equal(store.missionFlyUrl('m1'), '/src/ui/pages/sim-full.html?mission=m1&vehicle=custom-stack&site=launch-f9-fl');
  store.setPartOverride('f9b5-fairing-half', { radius: 2.6 });
  assert.equal(store.partOverrides()['f9b5-fairing-half'].radius, 2.6);

  const doc = store.toJSON();
  assert.equal(doc.schema, FLEET_SCHEMA);
  const other = createFleetStore();
  other.load(JSON.parse(JSON.stringify(doc)));
  assert.deepEqual(other.toJSON(), doc);
  assert.throws(() => other.addStack({ id: 'my-stack' }), /already exists/);
  assert.throws(() => other.addMission({ id: 'm2', vehicleId: 'x' }), /siteId/);
  assert.throws(() => other.load({ schema: 1, missions: 'nope' }), /must be an array/);
  other.removePayload('payload-1');
  assert.equal(other.getMission('m1').payloadId, null);
});

test('engine layout menu entries are all real data layouts', () => {
  const doc = createStackDocument({ id: 'layout-check' });
  for (const choice of ENGINE_LAYOUT_CHOICES) {
    if (choice.value === '') continue;
    doc.setEngines('block-1', { layout: choice.value });
    assert.equal(doc.items()[0].engines.layout, choice.value);
  }
});
