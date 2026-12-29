/**
 * S17 planet view.
 *
 * Owns the local/planet split and everything that only makes sense at orbital scale:
 *   - one osculating orbit line per body (sampled from `orbit-math.js` and pushed through the
 *     floating origin),
 *   - focus-body markers (apoapsis, periapsis, atmosphere entry/exit, ground impact),
 *   - bounded ECI history trails sampled during live flight and fast-forward,
 *   - a distance-scaled velocity arrow.
 *
 * Like the rest of the render layer it is read-only over `sim.state` and receives the Three.js
 * namespace by injection (zero top-level `three` import).
 */

import { EARTH } from '../config/constants.js';
import * as quat from '../math/quat.js';
import { VIEW_MODES } from './cameras.js';
import { computeOsculatingOrbit, sampleOsculatingOrbit } from './orbit-math.js';

export { VIEW_MODES };

const ORBIT_SAMPLES = 360;
const MARKER_RADIUS = 1;

const TWO_PI = Math.PI * 2;
const LOCAL_ARC_SAMPLES = 180;
const LOCAL_TRAIL_MIN_MOVE_M = 15;
const LOCAL_TRAIL_TICK_MIN_MOVE_M = 1.5;
const LOCAL_TRAIL_EVERY_TICKS = 24;
const TRAIL_RESET_JUMP_M = 100000;

const COLOR_FOCUS = 0x38d9a9;
const COLOR_BLIP_FOCUS = 0x35d6ff;
const COLOR_BLIP_BOOSTER = 0xffa94d;
const COLOR_BLIP_FAIRING = 0x94a3b8;
const COLOR_BOOSTER = 0xffa94d;
const COLOR_FAIRING = 0x868e96;
const BODY_TRAIL_PALETTE = Object.freeze([
  0x22d3ee, // primary / stack (electric cyan)
  0xff922b, // booster / stage 1 (launch amber-orange)
  0xf06595, // side booster L (vivid coral-magenta)
  0x69db7c, // side booster R (bright emerald)
  0xa5b4fc, // fairing A (soft lavender)
  0xfacc15, // fairing B / payload (solar gold)
  0x38bdf8, // upper stage (sky blue)
  0xc084fc, // extra body (violet)
]);
const COLOR_APOAPSIS = 0x4dabf7;
const COLOR_PERIAPSIS = 0x51cf66;
const COLOR_ATMOSPHERE = 0xff922b;
const COLOR_IMPACT = 0xff6b6b;

const MARKER_DEFS = Object.freeze([
  { key: 'apoapsis', color: COLOR_APOAPSIS },
  { key: 'periapsis', color: COLOR_PERIAPSIS },
  { key: 'atmosphereEntry', color: COLOR_ATMOSPHERE },
  { key: 'atmosphereExit', color: COLOR_ATMOSPHERE },
  { key: 'groundImpact', color: COLOR_IMPACT },
]);

const isFairing = (id) => /fairing/i.test(String(id));

function isValidViewMode(mode) {
  return VIEW_MODES.includes(mode);
}

/**
 * @param {object} options
 * @param {object} options.THREE  injected Three.js namespace
 * @param {object} options.scene  Three.js scene
 * @param {number} [options.maxTrailPoints=400]
 * @param {number} [options.trailSampleEveryTicks=40]
 * @param {number} [options.trailMinMoveM=250]
 * @param {boolean} [options.showOrbitInLocal=false]
 * @param {number} [options.orbitSamples=360]
 */
export function createPlanetView({
  THREE,
  scene,
  maxTrailPoints = 400,
  trailSampleEveryTicks = 40,
  trailMinMoveM = 250,
  showOrbitInLocal = false,
  orbitSamples = ORBIT_SAMPLES,
} = {}) {
  if (!THREE) throw new TypeError('createPlanetView: THREE must be injected');
  if (!scene || typeof scene.add !== 'function') throw new TypeError('createPlanetView: pass a Three.js scene');

  let viewMode = 'local';
  let orbitsEnabled = true;
  let localOrbitOverride = false;
  let trailsEnabled = true;
  const orbitsByBody = new Map();
  const trails = new Map();
  const orbitLines = new Map();
  const bodyColors = new Map();
  const lineMaterialByColor = new Map();

  const orbitGroup = new THREE.Group();
  orbitGroup.name = 'planet-orbit-lines';
  const markerGroup = new THREE.Group();
  markerGroup.name = 'planet-markers';
  const trailGroup = new THREE.Group();
  trailGroup.name = 'planet-trails';
  const velocityGroup = new THREE.Group();
  velocityGroup.name = 'planet-velocity';
  const bodyMarkerGroup = new THREE.Group();
  bodyMarkerGroup.name = 'planet-body-markers';
  scene.add(orbitGroup, markerGroup, trailGroup, velocityGroup, bodyMarkerGroup);

  const _scratch = new Float64Array(3);
  const _dir = new Float64Array(3);

  const markerMaterials = new Map();
  const markerGeometry = new THREE.SphereGeometry(MARKER_RADIUS, 8, 6);
  const markers = new Map();
  for (const def of MARKER_DEFS) {
    const material = new THREE.MeshBasicMaterial({ color: def.color });
    markerMaterials.set(def.key, material);
    const mesh = new THREE.Mesh(markerGeometry, material);
    mesh.name = `planet-marker-${def.key}`;
    mesh.visible = false;
    markerGroup.add(mesh);
    markers.set(def.key, mesh);
  }

  const orbitMaterials = {
    focus: new THREE.LineBasicMaterial({ color: COLOR_FOCUS }),
    booster: new THREE.LineBasicMaterial({ color: COLOR_BOOSTER }),
    fairing: new THREE.LineBasicMaterial({ color: COLOR_FAIRING }),
  };

  // Lightweight planet-view spacecraft blips: one glowing sphere per live body so orbital flight
  // stays legible even when the heavy local vehicle meshes are culled.
  const bodyMarkerGeometry = typeof THREE.ConeGeometry === 'function'
    ? new THREE.ConeGeometry(0.6, 2.2, 16)
    : new THREE.SphereGeometry(1, 12, 8);
  bodyMarkerGeometry.translate?.(0, 1.1, 0); // base sits on the vehicle, tip along the nose
  const _nose = [0, 0, 0];
  const bodyMarkerMaterials = {
    focus: new THREE.MeshBasicMaterial({ color: COLOR_BLIP_FOCUS }),
    booster: new THREE.MeshBasicMaterial({ color: COLOR_BLIP_BOOSTER }),
    fairing: new THREE.MeshBasicMaterial({ color: COLOR_BLIP_FAIRING }),
  };
  const bodyMarkers = new Map();

  const velocityArrow = typeof THREE.ArrowHelper === 'function'
    ? new THREE.ArrowHelper(new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 0), 1, 0xffffff)
    : null;
  if (velocityArrow) velocityGroup.add(velocityArrow);

  function roleFor(bodyId, focusId) {
    if (bodyId === focusId) return 'focus';
    if (isFairing(bodyId)) return 'fairing';
    return 'booster';
  }

  function colorForBody(bodyId, body = null) {
    if (bodyColors.has(bodyId)) return bodyColors.get(bodyId);
    const id = String(bodyId ?? '');
    const role = String(body?.role ?? '');
    let chosen = null;
    if (bodyColors.size === 0) {
      chosen = BODY_TRAIL_PALETTE[0];
    } else if (/fairing/i.test(id)) {
      chosen = /b|2|right|starboard/i.test(id) ? BODY_TRAIL_PALETTE[5] : BODY_TRAIL_PALETTE[4];
    } else if (/sl[-_]?b|left|port/i.test(id)) {
      chosen = BODY_TRAIL_PALETTE[2];
    } else if (/sr[-_]?b|right|starboard/i.test(id)) {
      chosen = BODY_TRAIL_PALETTE[3];
    } else if (role === 'upper' || /s2|upper/i.test(id)) {
      chosen = BODY_TRAIL_PALETTE[6];
    } else if (role === 'booster' || /s1|booster|core/i.test(id)) {
      chosen = BODY_TRAIL_PALETTE[1];
    }
    const used = new Set(bodyColors.values());
    if (chosen === null || used.has(chosen)) {
      chosen = BODY_TRAIL_PALETTE.find((c) => !used.has(c))
        ?? BODY_TRAIL_PALETTE[bodyColors.size % BODY_TRAIL_PALETTE.length];
    }
    bodyColors.set(bodyId, chosen);
    return chosen;
  }

  function materialForColor(hex) {
    let mat = lineMaterialByColor.get(hex);
    if (!mat) {
      mat = new THREE.LineBasicMaterial({ color: hex });
      lineMaterialByColor.set(hex, mat);
    }
    return mat;
  }

  function applyVisibility() {
    const showOrbit = viewMode === 'planet' || showOrbitInLocal || localOrbitOverride;
    orbitGroup.visible = showOrbit && orbitsEnabled;
    markerGroup.visible = viewMode === 'planet';
    trailGroup.visible = trailsEnabled;
    bodyMarkerGroup.visible = viewMode === 'planet';
    velocityGroup.visible = viewMode === 'planet' && Boolean(velocityArrow);
    for (const entry of trails.values()) {
      entry.line.visible = trailsEnabled && entry.samples.length >= 2;
    }
  }
  applyVisibility();

  function setOrbitVisible(visible) {
    orbitsEnabled = Boolean(visible);
    localOrbitOverride = orbitsEnabled;
    applyVisibility();
    return orbitsEnabled;
  }

  function setTrailsVisible(visible) {
    trailsEnabled = Boolean(visible);
    applyVisibility();
    return trailsEnabled;
  }

  function setViewMode(mode) {
    if (!isValidViewMode(mode)) throw new RangeError(`planetView.setViewMode: unknown view mode "${String(mode)}"`);
    viewMode = mode;
    applyVisibility();
    return viewMode;
  }

  function ensureOrbitLine(bodyId, focusId) {
    let entry = orbitLines.get(bodyId);
    if (entry) return entry;
    const capacity = Math.max(orbitSamples + 4, 364);
    const geometry = new THREE.BufferGeometry();
    const positions = new Float32Array(capacity * 3);
    const attr = new THREE.Float32BufferAttribute(positions, 3);
    geometry.setAttribute('position', attr);
    const line = new THREE.Line(geometry, orbitMaterials[roleFor(bodyId, focusId)]);
    line.name = `orbit-${bodyId}`;
    line.frustumCulled = false;
    line.visible = false;
    orbitGroup.add(line);
    entry = { line, geometry, positions, attr, capacity };
    orbitLines.set(bodyId, entry);
    return entry;
  }

  function sampleLocalPredictedArc(elements) {
    // Sub-orbital local view: sample dense forward pure-gravity osculating arc from current
    // position to predicted ground impact (ignoring air drag), instead of wasting vertices
    // inside Earth's interior.
    if (
      viewMode === 'local'
      && elements.kind === 'elliptic'
      && elements.rp < EARTH.a
      && elements.groundIntersections
      && elements.eciAtTrueAnomaly
    ) {
      const nuAsc = Math.abs(elements.groundIntersections.ascending.nu);
      const nuDesc = TWO_PI - nuAsc;
      const nuNow = ((elements.trueAnomalyRad % TWO_PI) + TWO_PI) % TWO_PI;
      if (nuNow >= nuDesc - 1e-6) return { points: [] };
      const span = nuDesc - nuNow;
      // Skip tiny degenerate pad-rest micro-arcs (< 0.001 rad ~ 6 km chord at apoapsis <= pad).
      if (elements.ra - EARTH.a < 25 || span < 1e-5) return { points: [] };
      const points = [];
      const steps = Math.min(LOCAL_ARC_SAMPLES, orbitSamples);
      for (let i = 0; i <= steps; i += 1) {
        const nu = nuNow + (span * i) / steps;
        points.push(elements.eciAtTrueAnomaly(nu));
      }
      return { points };
    }
    return sampleOsculatingOrbit(elements, {
      samples: orbitSamples,
      maxRadiusM: Math.max(elements.ra !== Infinity ? elements.ra * 1.2 : 0, 8e7),
    });
  }

  function updateOrbitLine(bodyId, focusId, elements, origin, body = null) {
    const entry = ensureOrbitLine(bodyId, focusId);
    entry.line.material = viewMode === 'local'
      ? materialForColor(colorForBody(bodyId, body))
      : orbitMaterials[roleFor(bodyId, focusId)];
    if (!elements?.valid || elements.kind === 'radial') {
      entry.line.visible = false;
      return 0;
    }
    const { points } = sampleLocalPredictedArc(elements);
    if (points.length < 2) {
      entry.line.visible = false;
      return 0;
    }
    if (points.length > entry.capacity) {
      entry.capacity = Math.max(points.length + 4, 364);
      entry.positions = new Float32Array(entry.capacity * 3);
      entry.attr = new THREE.Float32BufferAttribute(entry.positions, 3);
      entry.geometry.setAttribute('position', entry.attr);
    }
    for (let i = 0; i < points.length; i += 1) {
      origin.eciToRenderPos(_scratch, points[i]);
      entry.positions[i * 3] = _scratch[0];
      entry.positions[i * 3 + 1] = _scratch[1];
      entry.positions[i * 3 + 2] = _scratch[2];
    }
    entry.attr.needsUpdate = true;
    entry.attr.count = points.length;
    entry.geometry.setDrawRange?.(0, points.length);
    entry.geometry.computeBoundingSphere?.();
    entry.line.visible = true;
    return points.length;
  }

  function updateMarkers(elements, origin, cameraDistance) {
    const scale = Math.max(1, (Number.isFinite(cameraDistance) ? cameraDistance : 1) * 0.004);
    for (const def of MARKER_DEFS) {
      const mesh = markers.get(def.key);
      const marker = elements?.markers?.[def.key] ?? null;
      if (!marker?.rEci) {
        mesh.visible = false;
        continue;
      }
      origin.eciToRenderPos(_scratch, marker.rEci);
      mesh.position.set(_scratch[0], _scratch[1], _scratch[2]);
      mesh.scale?.set?.(scale, scale, scale);
      mesh.visible = viewMode === 'planet';
    }
  }

  function updateBodyMarkers(sim, focusBody, origin, cameraDistance) {
    const focusId = focusBody?.id ?? null;
    const scale = Math.max(4, (Number.isFinite(cameraDistance) ? cameraDistance : 0) * 0.018);
    for (const body of sim.state.bodies.values()) {
      const role = roleFor(body.id, focusId);
      let entry = bodyMarkers.get(body.id);
      if (!entry) {
        const mesh = new THREE.Mesh(bodyMarkerGeometry, bodyMarkerMaterials[role]);
        mesh.name = 'planet-body-dot';
        mesh.userData = { bodyId: body.id, role };
        bodyMarkerGroup.add(mesh);
        entry = { mesh };
        bodyMarkers.set(body.id, entry);
      } else {
        entry.mesh.material = bodyMarkerMaterials[role];
        entry.mesh.userData.role = role;
      }
      origin.eciToRenderPos(_scratch, body.r);
      entry.mesh.position.set(_scratch[0], _scratch[1], _scratch[2]);
      entry.mesh.scale?.set?.(scale, scale, scale);
      if (body.q && entry.mesh.quaternion?.setFromUnitVectors) {
        quat.rotate(_nose, body.q, [0, 0, 1]);
        origin.eciDirToRenderDir(_nose, _nose);
        entry.mesh.quaternion.setFromUnitVectors(
          new THREE.Vector3(0, 1, 0), new THREE.Vector3(_nose[0], _nose[1], _nose[2]).normalize(),
        );
      }
      entry.mesh.visible = viewMode === 'planet';
    }
    for (const bodyId of [...bodyMarkers.keys()]) {
      if (sim.state.bodies.has(bodyId)) continue;
      const entry = bodyMarkers.get(bodyId);
      entry.mesh.parent?.remove?.(entry.mesh);
      bodyMarkers.delete(bodyId);
    }
    return bodyMarkers.size;
  }

  function ensureTrail(bodyId, body = null) {
    let entry = trails.get(bodyId);
    if (entry) return entry;
    const capacity = Math.max(maxTrailPoints, 400);
    const geometry = new THREE.BufferGeometry();
    const positions = new Float32Array(capacity * 3);
    const attr = new THREE.Float32BufferAttribute(positions, 3);
    geometry.setAttribute('position', attr);
    const mat = materialForColor(colorForBody(bodyId, body));
    const line = new THREE.Line(geometry, mat);
    line.name = `trail-${bodyId}`;
    line.frustumCulled = false;
    line.visible = false;
    trailGroup.add(line);
    entry = { samples: [], lastTick: null, lastPos: null, line, geometry, positions, attr, capacity };
    trails.set(bodyId, entry);
    return entry;
  }

  /** Append one bounded ECI sample per body if the tick/move threshold is met. */
  function recordSample(sim) {
    if (!sim?.state?.bodies) return { bodies: 0, samples: 0 };
    const tick = Number.isFinite(sim.state.tick) ? sim.state.tick : 0;
    let appended = 0;
    for (const body of sim.state.bodies.values()) {
      const entry = ensureTrail(body.id, body);
      // Reset stale trail cleanly on scenario rewind or teleport jump.
      if (entry.lastTick !== null && tick < entry.lastTick) {
        entry.samples.length = 0;
        entry.lastTick = null;
      }
      const last = entry.samples[entry.samples.length - 1] ?? null;
      const moved = last
        ? Math.hypot(body.r[0] - last[0], body.r[1] - last[1], body.r[2] - last[2])
        : Infinity;
      if (last && moved > TRAIL_RESET_JUMP_M && tick - (entry.lastTick ?? 0) <= 2) {
        entry.samples.length = 0;
      } else if (last) {
        if (viewMode === 'local') {
          const tickDue = tick - (entry.lastTick ?? 0) >= LOCAL_TRAIL_EVERY_TICKS && moved >= LOCAL_TRAIL_TICK_MIN_MOVE_M;
          if (moved < LOCAL_TRAIL_MIN_MOVE_M && !tickDue) continue;
        } else {
          if (tick - (entry.lastTick ?? 0) < trailSampleEveryTicks && moved < trailMinMoveM) continue;
        }
      }
      entry.samples.push(Float64Array.from(body.r));
      entry.lastTick = tick;
      if (entry.samples.length > maxTrailPoints) entry.samples.splice(0, entry.samples.length - maxTrailPoints);
      appended += 1;
    }
    return { bodies: sim.state.bodies.size, samples: appended };
  }

  function updateTrail(bodyId, origin, body = null) {
    const entry = ensureTrail(bodyId, body);
    if (entry.samples.length < 2) {
      entry.line.visible = false;
      return 0;
    }
    const count = entry.samples.length;
    if (count > entry.capacity) {
      entry.capacity = Math.max(count + 4, 400);
      entry.positions = new Float32Array(entry.capacity * 3);
      entry.attr = new THREE.Float32BufferAttribute(entry.positions, 3);
      entry.geometry.setAttribute('position', entry.attr);
    }
    for (let i = 0; i < count; i += 1) {
      origin.eciToRenderPos(_scratch, entry.samples[i]);
      entry.positions[i * 3] = _scratch[0];
      entry.positions[i * 3 + 1] = _scratch[1];
      entry.positions[i * 3 + 2] = _scratch[2];
    }
    entry.attr.needsUpdate = true;
    entry.attr.count = count;
    entry.geometry.setDrawRange?.(0, count);
    entry.geometry.computeBoundingSphere?.();
    entry.line.visible = trailsEnabled;
    return count;
  }

  function updateVelocity(focusBody, origin, cameraDistance) {
    if (!velocityArrow || !focusBody) return;
    const speed = Math.hypot(focusBody.v[0], focusBody.v[1], focusBody.v[2]);
    if (!(speed > 0)) {
      velocityGroup.visible = false;
      return;
    }
    _dir[0] = focusBody.v[0] / speed;
    _dir[1] = focusBody.v[1] / speed;
    _dir[2] = focusBody.v[2] / speed;
    origin.eciDirToRenderDir(_dir, _dir);
    origin.eciToRenderPos(_scratch, focusBody.r);
    velocityArrow.position.set(_scratch[0], _scratch[1], _scratch[2]);
    const len = Math.max(1, (Number.isFinite(cameraDistance) ? cameraDistance : 1) * 0.08);
    velocityArrow.length = len;
    velocityArrow.setLength?.(len);
    velocityArrow.setDirection?.(new THREE.Vector3(_dir[0], _dir[1], _dir[2]));
    velocityGroup.visible = viewMode === 'planet';
  }

  /**
   * Refresh orbit lines, markers, trails and the velocity arrow.
   * @param {object} sim
   * @param {object} focusBody
   * @param {object} origin       floating origin
   * @param {number} [cameraDistance=0]
   * @param {object} [options]
   * @param {boolean} [options.record=true]  append a trail sample too (the live-sync path)
   */
  function update(sim, focusBody, origin, cameraDistance = 0, options = {}) {
    if (!sim?.state?.bodies || !origin) return getStats();
    if (options.record !== false) recordSample(sim);
    const focusId = focusBody?.id ?? null;
    const computeAll = viewMode === 'planet' || showOrbitInLocal || localOrbitOverride;

    let orbitKinds = 0;
    for (const body of sim.state.bodies.values()) {
      const isFocus = body.id === focusId;
      if (!computeAll && !isFocus) continue;
      const elements = computeOsculatingOrbit(body.r, body.v);
      orbitsByBody.set(body.id, elements);
      updateOrbitLine(body.id, focusId, elements, origin, body);
      if (elements.valid) orbitKinds += 1;
    }

    // Removed bodies must not leave stale lines behind.
    for (const bodyId of [...orbitLines.keys()]) {
      if (sim.state.bodies.has(bodyId)) continue;
      const entry = orbitLines.get(bodyId);
      entry.line.parent?.remove?.(entry.line);
      entry.line.geometry?.dispose?.();
      orbitLines.delete(bodyId);
      orbitsByBody.delete(bodyId);
    }

    const focusElements = focusId ? (orbitsByBody.get(focusId) ?? null) : null;
    updateMarkers(focusElements, origin, cameraDistance);
    updateBodyMarkers(sim, focusBody, origin, cameraDistance);
    for (const bodyId of [...trails.keys()]) {
      if (!sim.state.bodies.has(bodyId)) {
        const entry = trails.get(bodyId);
        entry.line.parent?.remove?.(entry.line);
        entry.line.geometry?.dispose?.();
        trails.delete(bodyId);
        continue;
      }
      updateTrail(bodyId, origin, sim.state.bodies.get(bodyId) ?? null);
    }
    updateVelocity(focusBody, origin, cameraDistance);
    return getStats();
  }

  function clearTrails() {
    for (const entry of trails.values()) {
      entry.samples.length = 0;
      entry.lastTick = null;
      entry.lastPos = null;
      entry.line.visible = false;
    }
    return trails.size;
  }

  function getOrbitElements(bodyId) {
    return orbitsByBody.get(bodyId) ?? null;
  }

  function getTrailSamples(bodyId) {
    return trails.get(bodyId)?.samples ?? [];
  }

  function getStats() {
    let orbitLineCount = 0;
    for (const entry of orbitLines.values()) if (entry.line.visible) orbitLineCount += 1;
    let trailPointCount = 0;
    for (const entry of trails.values()) trailPointCount += entry.samples.length;
    return {
      viewMode,
      orbitLines: orbitLineCount,
      bodies: orbitsByBody.size,
      trailPoints: trailPointCount,
      markersVisible: viewMode === 'planet',
      bodyMarkers: bodyMarkers.size,
      bodyDotsVisible: viewMode === 'planet' && bodyMarkerGroup.visible,
    };
  }

  function dispose() {
    for (const entry of orbitLines.values()) entry.geometry.dispose?.();
    for (const entry of trails.values()) entry.geometry.dispose?.();
    for (const group of [orbitGroup, markerGroup, trailGroup, velocityGroup, bodyMarkerGroup]) scene.remove?.(group);
    markerGeometry.dispose?.();
    for (const material of markerMaterials.values()) material.dispose?.();
    for (const material of Object.values(orbitMaterials)) material.dispose?.();
    for (const material of lineMaterialByColor.values()) material.dispose?.();
    lineMaterialByColor.clear();
    bodyColors.clear();
    for (const group of [bodyMarkerGroup]) group.clear?.();
    bodyMarkerGeometry.dispose?.();
    for (const material of Object.values(bodyMarkerMaterials)) material.dispose?.();
    orbitLines.clear();
    trails.clear();
    orbitsByBody.clear();
    bodyMarkers.clear();
  }

  return {
    viewModes: VIEW_MODES,
    orbitGroup,
    markerGroup,
    trailGroup,
    velocityGroup,
    bodyMarkerGroup,
    bodyMarkers,
    orbitLines,
    trails,
    orbitsByBody,
    markers,
    velocityArrow,
    get orbitSamples() { return orbitSamples; },
    get viewMode() { return viewMode; },
    get orbitsEnabled() { return orbitsEnabled; },
    get trailsEnabled() { return trailsEnabled; },
    setOrbitVisible,
    setTrailsVisible,
    setViewMode,
    update,
    recordSample,
    clearTrails,
    getOrbitElements,
    getTrailSamples,
    getStats,
    dispose,
  };
}
