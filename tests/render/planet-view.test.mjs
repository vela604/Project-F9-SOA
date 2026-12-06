import { test, assert } from '../harness.mjs';
import * as THREE from 'three';
import { EARTH } from '../../src/config/constants.js';
import { createFloatingOrigin } from '../../src/render/floating-origin.js';
import { createPlanetView } from '../../src/render/planet-view.js';
import { createScenarioWorld } from '../../src/sim/runner-node.js';
import { fastForward } from '../../src/sim/fastforward.js';

const R = EARTH.meanRadius;
const ATMOSPHERE_R = R + 86e3;

function suborbitalBody(id = 'test') {
  const radius = R + 200e3;
  const speed = 0.55 * Math.sqrt(EARTH.GM / radius);
  return { id, r: Float64Array.of(radius, 0, 0), v: Float64Array.of(0, speed, 0) };
}

test('planet view: arrows, orbit line, trail and intersection markers from a live body', () => {
  const scene = new THREE.Scene();
  const planet = createPlanetView(scene, { quality: 'low' });
  assert.equal(planet.visible, false);
  assert.ok(scene.getObjectByName('planet-view'));
  planet.setVisible(true);

  const body = suborbitalBody();
  const bodies = new Map([[body.id, body]]);
  const origin = createFloatingOrigin(body.r);
  const info = planet.sync({ bodies, origin, tick: 0, viewDistanceM: 2e6 });
  assert.equal(info.bodies, 1);
  assert.equal(info.trailPoints, 1);
  assert.equal(planet.bodies, 1);

  const marker = scene.getObjectByName('planet-marker:test');
  assert.ok(marker.visible);
  assert.ok(marker.position.length() < 1e-9, 'the focus body marker sits at the render origin');
  assert.ok(marker.scale.x > 20, 'the marker is scaled for the view distance');

  const orbitLine = scene.getObjectByName('planet-orbit:test');
  assert.ok(orbitLine.visible);
  assert.ok(orbitLine.geometry.drawRange.count > 64, `orbit line has ${orbitLine.geometry.drawRange.count} points`);

  const rings = [0, 1, 2, 3].map((i) => scene.getObjectByName(`planet-intersection:test:${i}`));
  assert.equal(rings.filter((ring) => ring.visible).length, 4, 'two ground and two atmosphere crossings');
  const focus = new THREE.Vector3(...origin.focus);
  for (const ring of rings) {
    if (!ring.visible) continue;
    const radius = ring.position.clone().add(focus).length();
    const matches = Math.abs(radius - R) < 1 || Math.abs(radius - ATMOSPHERE_R) < 1;
    assert.ok(matches, `intersection marker radius ${radius} is ground or atmosphere`);
  }

  // One trail point per tick; repeated syncs at the same tick do not duplicate it.
  planet.sync({ bodies, origin, tick: 1 });
  assert.equal(planet.trailPointCount('test'), 2);
  planet.sync({ bodies, origin, tick: 1 });
  assert.equal(planet.trailPointCount('test'), 2);

  // A radial state has no orbital plane: keep the marker, hide the orbit and its markers.
  planet.sync({ bodies: new Map([['test', { id: 'test', r: body.r, v: [0, 0, 0] }]]), origin, tick: 2 });
  assert.equal(scene.getObjectByName('planet-orbit:test').visible, false);
  assert.equal(rings.filter((ring) => ring.visible).length, 0);

  // Removing a body disposes its draw objects.
  planet.sync({ bodies: new Map(), origin, tick: 3 });
  assert.equal(planet.bodies, 0);
  assert.equal(scene.getObjectByName('planet-orbit:test'), undefined);
  assert.equal(planet.trailPointCount('test'), 0);

  planet.dispose();
  assert.equal(scene.getObjectByName('planet-view'), undefined);
});

test('planet view: fast-forward samples feed trails and state while the view stays live', () => {
  const simWorld = createScenarioWorld({ scenarioId: 'orbit' });
  const result = fastForward(simWorld.sim, { durationSeconds: 1, sampleEveryS: 0.25 });
  assert.ok(result.samples.length >= 4);
  assert.equal(result.samples[0].bodies[0].id, 'f9b5');

  const scene = new THREE.Scene();
  const planet = createPlanetView(scene, { quality: 'medium' });
  planet.setVisible(true);
  const ingested = planet.ingestSamples(result.samples);
  assert.equal(ingested.bodies, 1);
  assert.equal(ingested.trailPoints, result.samples.length);
  assert.equal(planet.trailPointCount('f9b5'), result.samples.length);

  const origin = createFloatingOrigin(result.samples[result.samples.length - 1].bodies[0].r);
  const info = planet.sync({ origin, tick: result.endTick, viewDistanceM: 5e7 });
  assert.equal(info.bodies, 1);
  assert.ok(info.trailPoints >= result.samples.length);
  const orbitLine = scene.getObjectByName('planet-orbit:f9b5');
  assert.ok(orbitLine.visible);
  const rings = [0, 1, 2, 3].map((i) => scene.getObjectByName(`planet-intersection:f9b5:${i}`));
  assert.equal(rings.filter((ring) => ring.visible).length, 0, 'a 200 km circular orbit crosses neither ground nor atmosphere');
  planet.dispose();

  assert.throws(() => createPlanetView(new THREE.Scene(), { orbitSamples: 2 }), /orbitSamples/);
  assert.throws(() => createPlanetView(null), /parent/);
  const view = createPlanetView(new THREE.Scene());
  view.setVisible(true);
  assert.throws(() => view.sync({ origin: {} }), /floating origin/);
  assert.throws(() => view.ingestSamples({}), /array/);
  view.dispose();
});
