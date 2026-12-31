import { test, assert } from '../harness.mjs';
import { computeImpingementStrength as strength, closedFormParticlePos as pos, createGroundFx } from '../../src/render/fx/ground-fx.js';
import { SIM_HZ } from '../../src/config/constants.js';

class Vec { constructor(x = 0, y = 0, z = 0) { this.set(x, y, z); } set(x, y, z) { Object.assign(this, { x, y, z }); return this; } }
class Node3 {
  constructor() { this.children = []; this.position = new Vec(); }
  add(c) { this.children.push(c); }
  remove(c) { this.children = this.children.filter((x) => x !== c); }
}
class Attr {
  constructor(array) { this.array = array; this.updateRanges = []; }
  addUpdateRange(start, count) { this.updateRanges.push({ start, count }); }
  clearUpdateRanges() { this.updateRanges = []; }
}
class Disposable { dispose() { this.disposed = true; } }
const THREE = {
  Vector3: Vec,
  Sphere: class { constructor(center, radius) { this.center = center; this.radius = radius; } },
  Group: Node3,
  InstancedBufferAttribute: Attr,
  PlaneGeometry: class extends Disposable { attributes = {}; setAttribute(n, a) { this.attributes[n] = a; } },
  ShaderMaterial: class extends Disposable { constructor(p) { super(); Object.assign(this, p); } },
  InstancedMesh: class extends Node3 { constructor(geometry, material, count) { super(); Object.assign(this, { geometry, material, count }); } },
  PointLight: class extends Node3 { constructor(c, intensity) { super(); this.intensity = intensity; this.color = { setRGB() {} }; } },
};

const firing = { thrustNorm: 1, activeEngines: 3, heightAboveSurfaceM: 2 };
const run = (fx, from, frames, extra) => {
  let spawned = 0;
  for (let i = 0; i < frames; i += 1) spawned += fx.update({ tick: from + i, ...extra }).activeSpawned;
  return spawned;
};
const alive = (fx) => {
  const a = fx.mesh.geometry.attributes.aBuoySize.array;
  let n = 0;
  for (let i = 3; i < a.length; i += 4) if (a[i] > 0) n += 1;
  return n;
};

test('impingement decays with height and scales with engine count', () => {
  const at = (h, n = 1, t = 1) => strength({ thrustNorm: t, heightAboveSurfaceM: h, activeEngines: n });
  assert.equal(at(0), 1);
  assert.ok(at(0) > 5 * at(20) && at(20) > 100 * at(150));
  assert.ok(Math.abs(Math.log(at(20, 9)) * 3 - Math.log(at(20))) < 1e-12);
  assert.equal(at(0, 1, 0), 0);
  assert.equal(at(0, 0), 0);
  assert.equal(at(0, 1, 9), 1.5);
});

test('closed-form trajectory', () => {
  const p = pos([1, 2, 3], [10, 0, 0], 2, [0, 0.5, 0], 1.5);
  assert.ok(Math.abs(p[0] - (1 + 10 * (1 - Math.exp(-3)) / 2)) < 1e-12);
  assert.equal(p[1], 2 + 0.5 * 2.25);
  assert.deepEqual(pos([0, 0, 0], [4, 0, 0], 0, [0, 1, 0], 2), [8, 4, 0]);
});

test('one instanced draw, finite bounds, light always present', () => {
  const fx = createGroundFx(THREE);
  assert.equal(fx.group.children.filter((c) => c instanceof THREE.InstancedMesh).length, 1);
  assert.ok(fx.group.children.includes(fx.light));
  assert.equal(fx.light.intensity, 0);
  assert.equal(fx.mesh.boundingSphere.radius, 500);
  run(fx, 0, 5, { ...firing, originRender: [100, 0, 50], plumeOriginRender: [130, 40, 50] });
  assert.ok(fx.light.intensity > 0);
  assert.equal(fx.mesh.position.x, 100);
  assert.equal(fx.mesh.boundingSphere.center.x, 30);
  run(fx, 5, 1, { thrustNorm: 0 });
  assert.equal(fx.light.intensity, 0);
  assert.ok(fx.group.children.includes(fx.light));
});

test('every surface spawns; deluge mist works before ignition', () => {
  const pad = createGroundFx(THREE);
  assert.ok(run(pad, 0, 40, { surfaceKind: 'pad', delugeActive: true }) > 0);
  assert.equal(pad.light.intensity, 0);
  for (const surfaceKind of ['pad', 'lz', 'droneship', 'ocean']) {
    const fx = createGroundFx(THREE);
    assert.ok(run(fx, 0, 40, { ...firing, surfaceKind }) > 0, surfaceKind);
  }
  const still = createGroundFx(THREE);
  const moving = createGroundFx(THREE);
  run(still, 0, 10, { ...firing, surfaceKind: 'droneship' });
  run(moving, 0, 10, { ...firing, surfaceKind: 'droneship', deckVelocityRender: [5, 0, 0] });
  const vx = (fx) => fx.mesh.geometry.attributes.aVelDrag.array[0];
  assert.ok(Math.abs(vx(moving) - vx(still) - 5) < 1e-4);
});

test('partial uploads use addUpdateRange and split at the ring wrap', () => {
  const fx = createGroundFx(THREE, { tier: 'low' });
  const attr = fx.mesh.geometry.attributes.aOriginLife;
  let wrapped = false;
  for (let i = 0; i < 300; i += 1) {
    const { activeSpawned } = fx.update({ tick: i * 7, ...firing });
    if (!activeSpawned) continue;
    const total = attr.updateRanges.reduce((s, r) => s + r.count, 0);
    assert.equal(total, activeSpawned * 4);
    assert.ok(attr.updateRanges.every((r) => r.start + r.count <= 150 * 4));
    wrapped ||= attr.updateRanges.length === 2;
  }
  assert.ok(wrapped);
  assert.equal(attr.updateRange, undefined);
});

test('rewind, epoch change and resetPool clear the pool; replay is identical', () => {
  const fx = createGroundFx(THREE);
  const attr = fx.mesh.geometry.attributes.aVelDrag;
  run(fx, 100, 20, firing);
  const first = attr.array.slice(0, 40);
  assert.ok(alive(fx) > 0);
  run(fx, 100, 20, firing); // tick goes backwards: pool resets, then replays
  assert.deepEqual(attr.array.slice(0, 40), first);
  fx.update({ tick: 50, thrustNorm: 0 });
  assert.equal(alive(fx), 0);
  fx.update({ tick: 200, epoch: 1 });
  assert.equal(alive(fx), 0);
  run(fx, 201, 10, { ...firing, epoch: 1 });
  assert.deepEqual(attr.updateRanges, [{ start: 0, count: 8000 }]);
  fx.resetPool();
  assert.equal(alive(fx), 0);
  assert.equal(fx.light.intensity, 0);
});

test('tier limits and dispose', () => {
  const fx = createGroundFx(THREE);
  for (const [tier, n] of [['low', 150], ['medium', 400], ['high', 1000], ['ultra', 2000]]) {
    fx.setTier(tier);
    assert.equal(fx.mesh.count, n);
    fx.resetPool();
    run(fx, 0, 400, firing);
    assert.ok(alive(fx) <= n);
    fx.resetPool();
  }
  fx.dispose();
  assert.equal(fx.group.children.length, 0);
  assert.ok(fx.mesh.geometry.disposed && fx.mesh.material.disposed);
});

test('low tier alone converts to sRGB, un-premultiplied', () => {
  const fx = createGroundFx(THREE, { tier: 'low' });
  assert.equal(fx.uniforms.uOutputSrgb.value, 1);
  for (const tier of ['medium', 'high', 'ultra', 'low']) {
    fx.setTier(tier);
    assert.equal(fx.uniforms.uOutputSrgb.value, tier === 'low' ? 1 : 0);
  }
  fx.update({ tick: 1, exposure: 1.4 });
  assert.equal(fx.uniforms.uExposure.value, 1.4);
  const src = fx.mesh.material.fragmentShader;
  const at = ['outColor.rgb / max(outColor.a, 1e-4)', 'toDisplay(straight) * outColor.a'].map((s) => src.indexOf(s));
  assert.ok(at[0] > 0 && at[1] > at[0]);
  fx.setDepthTexture({}, 512, 288);
  assert.deepEqual(fx.uniforms.uDepthRes.value, [512, 288]);
});
