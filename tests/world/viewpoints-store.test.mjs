import { readFileSync } from 'node:fs';
import { assert, test } from '../harness.mjs';
import {
  VIEWPOINTS_STORAGE_KEY,
  VIEWPOINT_PRESETS,
  createViewpointsStore,
  loadViewpointsData,
} from '../../src/world/viewpoints-store.js';

const base = () => JSON.parse(readFileSync(new URL('../../data/viewpoints.json', import.meta.url), 'utf8'));

function memoryStorage() {
  const backing = new Map();
  return {
    backing,
    getItem(key) { return backing.has(key) ? backing.get(key) : null; },
    setItem(key, value) { backing.set(key, String(value)); },
    removeItem(key) { backing.delete(key); },
  };
}

test('loadViewpointsData: shipped fallback, valid override and invalid override guards', () => {
  const shipped = base();
  const storage = memoryStorage();
  assert.equal(VIEWPOINTS_STORAGE_KEY, 'f9soa.viewpoints.v1');
  assert.ok(VIEWPOINT_PRESETS.tripod && VIEWPOINT_PRESETS['pad-remote'] && VIEWPOINT_PRESETS.boat);
  for (const preset of Object.values(VIEWPOINT_PRESETS)) {
    assert.equal(typeof preset.rangeM, 'number');
    assert.equal(typeof preset.bearingDeg, 'number');
    assert.equal(typeof preset.heightM, 'number');
    assert.equal(preset.mic, 'ground');
  }

  const fallback = loadViewpointsData(shipped, storage);
  assert.deepEqual(fallback, shipped);
  fallback.viewpoints[0].name = 'mutated';
  assert.notEqual(shipped.viewpoints[0].name, 'mutated', 'fallback is a clone');

  const custom = {
    schema: 1,
    viewpoints: [{ ...shipped.viewpoints[0], id: 'custom-vp', rangeM: 42 }],
  };
  storage.setItem(VIEWPOINTS_STORAGE_KEY, JSON.stringify(custom));
  const loaded = loadViewpointsData(shipped, storage);
  assert.equal(loaded.viewpoints.length, 1);
  assert.equal(loaded.viewpoints[0].id, 'custom-vp');
  assert.equal(loaded.viewpoints[0].rangeM, 42);

  const invalidPayloads = [
    '{not json',
    JSON.stringify({ schema: 2, viewpoints: [] }),
    JSON.stringify({ schema: 1, viewpoints: 'nope' }),
    JSON.stringify({ schema: 1, viewpoints: [{ ...shipped.viewpoints[0], id: '' }] }),
    JSON.stringify({ schema: 1, viewpoints: [{ ...shipped.viewpoints[0], siteId: '' }] }),
    JSON.stringify({ schema: 1, viewpoints: [shipped.viewpoints[0], shipped.viewpoints[0]] }),
    JSON.stringify({ schema: 1, viewpoints: [{ ...shipped.viewpoints[0], rangeM: 0 }] }),
    JSON.stringify({ schema: 1, viewpoints: [{ ...shipped.viewpoints[0], bearingDeg: Infinity }] }),
    JSON.stringify({ schema: 1, viewpoints: [{ ...shipped.viewpoints[0], minFovDeg: 0 }] }),
    JSON.stringify({ schema: 1, viewpoints: [{ ...shipped.viewpoints[0], minFovDeg: 30, maxFovDeg: 20 }] }),
    JSON.stringify({ schema: 1, viewpoints: [{ ...shipped.viewpoints[0], fill: -1 }] }),
  ];
  for (const payload of invalidPayloads) {
    storage.setItem(VIEWPOINTS_STORAGE_KEY, payload);
    const result = loadViewpointsData(shipped, storage);
    assert.equal(result.viewpoints.length, shipped.viewpoints.length, `falls back for ${payload.slice(0, 42)}`);
  }
});

test('createViewpointsStore: CRUD, presets, persistence, subscribe and guards', () => {
  const shipped = base();
  const storage = memoryStorage();
  const events = [];
  const store = createViewpointsStore({ baseData: shipped, storage });
  const unsubscribe = store.subscribe((event) => events.push(event));

  assert.equal(store.storageKey, VIEWPOINTS_STORAGE_KEY);
  const baseCount = store.listViewpoints().length;
  assert.equal(store.listViewpoints('launch-f9-fl').length, shipped.viewpoints.filter((v) => v.siteId === 'launch-f9-fl').length);
  assert.equal(store.getViewpoint('pad-remote-f9').siteId, 'launch-f9-fl');
  assert.equal(store.getViewpoint('missing'), null);

  const created = store.createViewpoint({ siteId: 'launch-f9-fl', style: 'boat', rangeM: 640 });
  assert.ok(created.id.startsWith('boat-'));
  assert.equal(created.siteId, 'launch-f9-fl');
  assert.equal(created.style, 'boat');
  assert.equal(created.mic, 'ground');
  assert.equal(created.rangeM, 640);
  assert.equal(created.bearingDeg, VIEWPOINT_PRESETS.boat.bearingDeg);
  assert.equal(created.heightM, VIEWPOINT_PRESETS.boat.heightM);
  assert.equal(created.minFovDeg, VIEWPOINT_PRESETS.boat.minFovDeg);
  assert.equal(created.maxFovDeg, VIEWPOINT_PRESETS.boat.maxFovDeg);
  assert.equal(created.fill, VIEWPOINT_PRESETS.boat.fill);
  assert.equal(store.listViewpoints().length, baseCount + 1);

  const second = store.createViewpoint({ siteId: 'lz-fl-1' });
  assert.ok(second.id.startsWith('tripod-'));
  assert.equal(second.style, 'tripod');
  assert.equal(store.listViewpoints('lz-fl-1').some((vp) => vp.id === second.id), true);

  const updated = store.saveViewpoint({ ...created, name: 'Edited boat', bearingDeg: 95 });
  assert.equal(updated.name, 'Edited boat');
  assert.equal(store.getViewpoint(created.id).bearingDeg, 95);
  assert.equal(store.listViewpoints().length, baseCount + 2, 'saveViewpoint upserts rather than duplicates');
  assert.equal(events.length, 3, 'mutations notify subscribers');
  assert.equal(events.at(-1).type, 'saveViewpoint');

  const loaded = loadViewpointsData(shipped, storage);
  assert.equal(loaded.viewpoints.length, baseCount + 2);
  assert.equal(loaded.viewpoints.find((vp) => vp.id === created.id).name, 'Edited boat');

  assert.throws(() => store.saveViewpoint(null), /entry must be an object/);
  assert.throws(() => store.saveViewpoint({ ...created, id: '' }), /non-empty string/);
  assert.throws(() => store.saveViewpoint({ ...created, rangeM: 0 }), /rangeM must be > 0/);
  assert.throws(() => store.saveViewpoint({ ...created, maxFovDeg: 1, minFovDeg: 5 }), /maxFovDeg/);
  assert.throws(() => store.createViewpoint({ siteId: 'launch-f9-fl', style: 'drone' }), /unknown preview style/);
  assert.equal(store.listViewpoints().length, baseCount + 2, 'rejected writes are not committed');

  const deleted = store.deleteViewpoint(created.id);
  assert.equal(deleted.id, created.id);
  assert.equal(store.getViewpoint(created.id), null);
  assert.throws(() => store.deleteViewpoint(created.id), /unknown viewpoint id/);

  unsubscribe();
  events.length = 0;
  store.deleteViewpoint(second.id);
  assert.equal(events.length, 0, 'unsubscribe stops notifications');
});

test('createViewpointsStore: export/import round-trip, backward-friendly validation and reset', () => {
  const shipped = base();
  const storage = memoryStorage();
  const store = createViewpointsStore({ baseData: shipped, storage });
  store.createViewpoint({ siteId: 'launch-fh-fl', style: 'pad-remote', rangeM: 310 });

  const exported = store.exportJson();
  const parsed = JSON.parse(exported);
  assert.equal(parsed.schema, 1);
  assert.ok(Array.isArray(parsed.viewpoints));
  assert.equal(parsed.viewpoints.length, shipped.viewpoints.length + 1);

  const otherStorage = memoryStorage();
  const other = createViewpointsStore({ baseData: shipped, storage: otherStorage });
  const imported = other.importJson(exported);
  assert.equal(imported.viewpoints.length, parsed.viewpoints.length);
  assert.equal(other.listViewpoints().length, parsed.viewpoints.length);
  assert.equal(otherStorage.backing.has(VIEWPOINTS_STORAGE_KEY), true);
  assert.throws(() => other.importJson(''), /JSON string is required/);
  assert.throws(() => other.importJson('not json'), /invalid JSON/);
  assert.throws(() => other.importJson('{"schema":1,"viewpoints":[{}]}'), /id must be a non-empty string/);
  assert.throws(() => other.importJson('{"schema":1}'), /viewpoints: \[\.\.\.\]/);
  assert.equal(other.listViewpoints().length, parsed.viewpoints.length, 'failed import leaves store intact');

  const resetStorage = memoryStorage();
  const resetStore = createViewpointsStore({ baseData: shipped, storage: resetStorage });
  resetStore.createViewpoint({ siteId: 'launch-f9-fl' });
  resetStore.resetDefaults();
  assert.equal(resetStore.listViewpoints().length, shipped.viewpoints.length);
  assert.equal(resetStorage.backing.has(VIEWPOINTS_STORAGE_KEY), false, 'reset clears persisted override');
  assert.deepEqual(resetStore.listViewpoints(), shipped.viewpoints);
});
