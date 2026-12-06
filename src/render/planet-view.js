// Planet view (S17, Plan §9.2): the whole-Earth view with body arrows, trails, osculating orbit
// lines and ground/atmosphere intersection markers.
//
// It draws from the same ECI state the simulation uses. Points are stored in world ECI (Float64)
// and converted to the floating-origin frame on every sync, so a trail saved during a deep-space
// fast-forward stays correct when the focus moves. The view can be fed live bodies (`sync`) or
// fast-forward planet samples (`ingestSamples`, from sim/fastforward.js), which is how the planet
// view stays live while the simulation is being advanced off-screen.
//
// The orbit line is the two-body osculating path from (r, v) (orbit.js): no drag, J2 or third
// bodies. It is a display product, not a propagation of the state.

import * as THREE from 'three';
import { EARTH, US76 } from '../config/constants.js';
import { orbitElements, sampleOrbitPath, sphereIntersections } from './orbit.js';
import { resolveQuality } from './quality.js';

const Y_AXIS = new THREE.Vector3(0, 1, 0);
const Z_AXIS = new THREE.Vector3(0, 0, 1);
const GROUND_RADIUS_M = EARTH.meanRadius;
const ATMOSPHERE_RADIUS_M = EARTH.meanRadius + US76.topGeometricAltitude;
const TRAIL_COLORS = Object.freeze([0x8fd3ff, 0xffc46b, 0x9dffb0, 0xff9ad5, 0xc7b3ff, 0xffe680]);
const ORBIT_SAMPLES = 128;
const MAX_ORBIT_RADIUS_M = 1e9;
const MIN_MARKER_SIZE_M = 25;
const MARKER_SIZE_FRACTION = 0.01;

const tmpRender = new Float64Array(3);
const tmpDirection = new THREE.Vector3();
const tmpNormal = new THREE.Vector3();

function requireParent(parent) {
  if (!parent || typeof parent.add !== 'function') throw new TypeError('createPlanetView: needs a THREE parent object');
}

function markerSizeFor(viewDistanceM) {
  return Math.max(MIN_MARKER_SIZE_M, viewDistanceM * MARKER_SIZE_FRACTION);
}

function radialDirection(state) {
  const length = Math.hypot(state.r[0], state.r[1], state.r[2]);
  if (!(length > 0)) return tmpDirection.set(0, 0, 1);
  return tmpDirection.set(state.r[0] / length, state.r[1] / length, state.r[2] / length);
}

function velocityDirection(state) {
  const speed = Math.hypot(state.v[0], state.v[1], state.v[2]);
  if (!(speed > 0)) return radialDirection(state);
  return tmpDirection.set(state.v[0] / speed, state.v[1] / speed, state.v[2] / speed);
}

/**
 * @param {THREE.Scene|THREE.Object3D} parent
 * @param {{quality?: string|object, orbitSamples?: number, maxOrbitRadiusM?: number}} [options]
 */
export function createPlanetView(parent, { quality = 'low', orbitSamples = ORBIT_SAMPLES, maxOrbitRadiusM = MAX_ORBIT_RADIUS_M } = {}) {
  requireParent(parent);
  if (!Number.isSafeInteger(orbitSamples) || orbitSamples < 8) {
    throw new RangeError('createPlanetView: orbitSamples must be an integer >= 8');
  }
  if (typeof maxOrbitRadiusM !== 'number' || !Number.isFinite(maxOrbitRadiusM) || maxOrbitRadiusM <= 0) {
    throw new RangeError('createPlanetView: maxOrbitRadiusM must be a finite number > 0');
  }
  const preset = typeof quality === 'string' ? resolveQuality(quality) : quality;
  const maxTrailPoints = preset.trailPoints;

  const group = new THREE.Group();
  group.name = 'planet-view';
  group.visible = false;
  parent.add(group);

  // Shared geometry/materials: only per-body lines and marker materials are owned by an entry.
  const markerGeometry = new THREE.ConeGeometry(1, 2.4, 6);
  const ringGeometry = new THREE.RingGeometry(0.86, 1, 24);
  const groundMaterial = new THREE.MeshBasicMaterial({
    color: 0xffa257, transparent: true, opacity: 0.95, depthTest: false, side: THREE.DoubleSide,
  });
  const atmosphereMaterial = new THREE.MeshBasicMaterial({
    color: 0x5fb8ff, transparent: true, opacity: 0.8, depthTest: false, side: THREE.DoubleSide,
  });

  const entries = new Map();
  let nextColor = 0;

  function ensureEntry(id) {
    if (entries.has(id)) return entries.get(id);
    const color = TRAIL_COLORS[nextColor % TRAIL_COLORS.length];
    nextColor += 1;

    const marker = new THREE.Mesh(markerGeometry, new THREE.MeshBasicMaterial({
      color, transparent: true, depthTest: false,
    }));
    marker.name = `planet-marker:${id}`;
    marker.renderOrder = 3;
    group.add(marker);

    const orbitGeometry = new THREE.BufferGeometry();
    orbitGeometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array((orbitSamples + 1) * 3), 3));
    orbitGeometry.setDrawRange(0, 0);
    const orbitLine = new THREE.Line(orbitGeometry, new THREE.LineBasicMaterial({
      color, transparent: true, opacity: 0.6, depthWrite: false,
    }));
    orbitLine.name = `planet-orbit:${id}`;
    orbitLine.frustumCulled = false;
    group.add(orbitLine);

    const trailGeometry = new THREE.BufferGeometry();
    trailGeometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(maxTrailPoints * 3), 3));
    trailGeometry.setDrawRange(0, 0);
    const trailLine = new THREE.Line(trailGeometry, new THREE.LineBasicMaterial({
      color, transparent: true, opacity: 0.9, depthWrite: false,
    }));
    trailLine.name = `planet-trail:${id}`;
    trailLine.frustumCulled = false;
    group.add(trailLine);

    const rings = [];
    for (let i = 0; i < 4; i += 1) {
      const ring = new THREE.Mesh(ringGeometry, i < 2 ? groundMaterial : atmosphereMaterial);
      ring.name = `planet-intersection:${id}:${i}`;
      ring.visible = false;
      ring.renderOrder = 4;
      group.add(ring);
      rings.push(ring);
    }

    const entry = {
      id,
      color,
      marker,
      orbitGeometry,
      orbitLine,
      trailGeometry,
      trailLine,
      rings,
      trail: new Float64Array(maxTrailPoints * 3),
      trailCount: 0,
      trailLastTick: null,
      state: null,
      elements: null,
    };
    entries.set(id, entry);
    return entry;
  }

  function removeEntry(id) {
    const entry = entries.get(id);
    if (!entry) return;
    group.remove(entry.marker, entry.orbitLine, entry.trailLine, ...entry.rings);
    entry.marker.material.dispose();
    entry.orbitGeometry.dispose();
    entry.orbitLine.material.dispose();
    entry.trailGeometry.dispose();
    entry.trailLine.material.dispose();
    entries.delete(id);
  }

  function pushTrail(entry, r, tick) {
    if (entry.trailLastTick === tick) return false;
    entry.trailLastTick = tick;
    if (entry.trailCount === maxTrailPoints) {
      entry.trail.copyWithin(0, 3);
      entry.trailCount -= 1;
    }
    const at = entry.trailCount * 3;
    entry.trail[at] = r[0];
    entry.trail[at + 1] = r[1];
    entry.trail[at + 2] = r[2];
    entry.trailCount += 1;
    return true;
  }

  function clearRings(entry, from = 0) {
    for (let i = from; i < entry.rings.length; i += 1) entry.rings[i].visible = false;
  }

  function placeRings(entry, hits, origin, sizeM, firstSlot) {
    for (let i = 0; i < hits.length && i < 2; i += 1) {
      const hit = hits[i];
      const ring = entry.rings[firstSlot + i];
      origin.toRender(tmpRender, hit.position);
      ring.position.set(tmpRender[0], tmpRender[1], tmpRender[2]);
      const length = Math.hypot(hit.position[0], hit.position[1], hit.position[2]);
      tmpNormal.set(hit.position[0] / length, hit.position[1] / length, hit.position[2] / length);
      ring.quaternion.setFromUnitVectors(Z_AXIS, tmpNormal);
      ring.scale.setScalar(sizeM);
      ring.visible = true;
    }
  }

  function updateOrbit(entry, origin, markerScale) {
    let elements;
    try {
      elements = orbitElements(entry.state.r, entry.state.v);
    } catch {
      entry.elements = null;
      entry.orbitLine.visible = false;
      clearRings(entry);
      return;
    }
    entry.elements = elements;
    const path = sampleOrbitPath(elements, { samples: orbitSamples, maxRadius: maxOrbitRadiusM });
    const attribute = entry.orbitGeometry.getAttribute('position');
    const array = attribute.array;
    for (let i = 0; i < path.count; i += 1) {
      const at = i * 3;
      origin.toRender(tmpRender, path.points.subarray(at, at + 3));
      array[at] = tmpRender[0];
      array[at + 1] = tmpRender[1];
      array[at + 2] = tmpRender[2];
    }
    attribute.needsUpdate = true;
    entry.orbitGeometry.setDrawRange(0, path.count);
    entry.orbitLine.visible = true;

    clearRings(entry);
    placeRings(entry, sphereIntersections(elements, GROUND_RADIUS_M), origin, markerScale * 1.4, 0);
    placeRings(entry, sphereIntersections(elements, ATMOSPHERE_RADIUS_M), origin, markerScale * 1.1, 2);
  }

  const view = {
    object: group,
    get visible() { return group.visible; },
    get bodies() { return entries.size; },
    get quality() { return preset.id; },

    setVisible(value) {
      group.visible = value === true;
      return group.visible;
    },

    /**
     * Update from live bodies (or re-draw the stored fast-forward samples when `bodies` is null).
     * @param {{bodies?: Map|null, origin: object, tick?: number, viewDistanceM?: number|null}} state
     */
    sync({ bodies = null, origin, tick = 0, viewDistanceM = null } = {}) {
      if (!origin || typeof origin.toRender !== 'function') {
        throw new TypeError('planetView.sync: needs a floating origin with toRender');
      }
      if (bodies) {
        for (const [id, body] of bodies) {
          const entry = ensureEntry(id);
          entry.state = {
            r: Float64Array.from(body.r),
            v: body.v && body.v.length === 3 ? Float64Array.from(body.v) : Float64Array.of(0, 0, 0),
            tick,
          };
          pushTrail(entry, body.r, tick);
        }
        for (const id of [...entries.keys()]) if (!bodies.has(id)) removeEntry(id);
      }
      if (!group.visible || entries.size === 0) {
        return Object.freeze({ visible: group.visible, bodies: entries.size, trailPoints: 0 });
      }
      const markerScale = markerSizeFor(typeof viewDistanceM === 'number' && Number.isFinite(viewDistanceM) ? viewDistanceM : 1000);
      let trailPoints = 0;
      for (const entry of entries.values()) {
        if (!entry.state) continue;
        const state = entry.state;
        origin.toRender(tmpRender, state.r);
        entry.marker.position.set(tmpRender[0], tmpRender[1], tmpRender[2]);
        entry.marker.quaternion.setFromUnitVectors(Y_AXIS, velocityDirection(state));
        entry.marker.scale.setScalar(markerScale);

        updateOrbit(entry, origin, markerScale);

        const attribute = entry.trailGeometry.getAttribute('position');
        const array = attribute.array;
        for (let i = 0; i < entry.trailCount; i += 1) {
          const at = i * 3;
          origin.toRender(tmpRender, entry.trail.subarray(at, at + 3));
          array[at] = tmpRender[0];
          array[at + 1] = tmpRender[1];
          array[at + 2] = tmpRender[2];
        }
        attribute.needsUpdate = true;
        entry.trailGeometry.setDrawRange(0, entry.trailCount);
        trailPoints += entry.trailCount;
      }
      return Object.freeze({ visible: true, bodies: entries.size, trailPoints });
    },

    /**
     * Feed planet-view samples from `sim/fastforward.js` (JSON-safe rows) into the trails and the
     * current state. Repeated ticks are de-duplicated per body, so a sample stream can be appended
     * safely while a fast-forward job posts progress.
     */
    ingestSamples(samples) {
      if (!Array.isArray(samples)) throw new TypeError('planetView.ingestSamples: samples must be an array');
      let trailPoints = 0;
      for (const sample of samples) {
        const tick = Number.isFinite(sample?.tick) ? sample.tick : 0;
        for (const row of sample?.bodies ?? []) {
          if (!row?.id || !row.r || row.r.length !== 3) continue;
          const entry = ensureEntry(row.id);
          entry.state = {
            r: Float64Array.from(row.r),
            v: row.v && row.v.length === 3 ? Float64Array.from(row.v) : Float64Array.of(0, 0, 0),
            tick,
          };
          if (pushTrail(entry, row.r, tick)) trailPoints += 1;
        }
      }
      return Object.freeze({ samples: samples.length, trailPoints, bodies: entries.size });
    },

    /** Trail length currently held for a body (0 if unknown). */
    trailPointCount(id) {
      return entries.get(id)?.trailCount ?? 0;
    },

    describe() {
      let trailPoints = 0;
      for (const entry of entries.values()) trailPoints += entry.trailCount;
      return Object.freeze({
        visible: group.visible,
        bodies: entries.size,
        trailPoints,
        quality: preset.id,
      });
    },

    dispose() {
      group.visible = false;
      for (const id of [...entries.keys()]) removeEntry(id);
      markerGeometry.dispose();
      ringGeometry.dispose();
      groundMaterial.dispose();
      atmosphereMaterial.dispose();
      group.removeFromParent();
    },
  };
  return view;
}
