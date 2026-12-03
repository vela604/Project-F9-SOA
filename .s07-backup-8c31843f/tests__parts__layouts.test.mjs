import { test, assert } from '../harness.mjs';
import { listEngineLayouts, getEngineLayout, validateEngineLayout, gimbalSlots, fixedSlots, slotsInRing, lateralCentroidOf } from '../../src/parts/engine-layouts.js';

test('layouts: required layouts exist (octaweb 9, Raptor 3/10/20 = 33, ship 3+3)', () => {
  assert.equal(getEngineLayout('falcon9-octaweb').slots.length, 9);
  assert.equal(getEngineLayout('super-heavy-33').slots.length, 33);
  assert.equal(getEngineLayout('starship-ship-6').slots.length, 6);
});

test('layouts: Super Heavy rings are 3 / 10 / 20; 13 gimbal, 20 fixed', () => {
  const sh = getEngineLayout('super-heavy-33');
  assert.deepEqual([0, 1, 2].map((r) => slotsInRing(sh, r).length), [3, 10, 20]);
  assert.equal(gimbalSlots(sh).length, 13);
  assert.equal(fixedSlots(sh).length, 20);
  assert.ok(slotsInRing(sh, 2).every((s) => s.mobility === 'fixed'));
});

test('layouts: ship has 3 gimbal sea-level + 3 fixed vacuum engines', () => {
  const ship = getEngineLayout('starship-ship-6');
  assert.equal(gimbalSlots(ship).length, 3);
  assert.equal(fixedSlots(ship).length, 3);
});

test('layouts: every catalog layout validates; thrust centroid is on the axis', () => {
  for (const l of listEngineLayouts()) {
    const v = validateEngineLayout(l);
    assert.ok(v.ok, `${l.id}: ${v.errors.map((e) => e.message).join('; ')}`);
    const c = lateralCentroidOf(l.slots);
    assert.ok(Math.hypot(c.y, c.z) < 1e-9, `${l.id} centroid off axis`);
  }
});

test('layouts: slot ids/uids unique and positions follow (axial, r cos phi, r sin phi)', () => {
  for (const l of listEngineLayouts()) {
    assert.equal(new Set(l.slots.map((s) => s.uid)).size, l.slots.length);
    for (const s of l.slots) {
      const phi = (s.azimuthDeg * Math.PI) / 180;
      assert.ok(Math.abs(s.position.y - s.radiusM * Math.cos(phi)) < 1e-9);
      assert.ok(Math.abs(s.position.z - s.radiusM * Math.sin(phi)) < 1e-9);
    }
  }
});

test('layouts: Super Heavy outer-ring hull protrusion is reported as a warning (known input inconsistency)', () => {
  const v = validateEngineLayout(getEngineLayout('super-heavy-33'));
  assert.ok(v.warnings.some((w) => w.code === 'hull_protrusion'));
  assert.ok(v.metrics.minExitGapM > -1e-9, 'exit circles must not overlap');
});

test('layouts: a gimbal slot with a non-gimbal engine is rejected', () => {
  const sh = getEngineLayout('super-heavy-33');
  const bad = validateEngineLayout(sh, { engineLookup: () => ({ gimbal: { capable: false }, performance: { exitDiameter: { value: null } } }) });
  assert.ok(bad.errors.some((e) => e.code === 'gimbal_capability'));
});

test('layouts: catalog data is frozen', () => {
  const l = getEngineLayout('falcon9-octaweb');
  assert.ok(Object.isFrozen(l) && Object.isFrozen(l.slots) && Object.isFrozen(l.slots[0]));
});
