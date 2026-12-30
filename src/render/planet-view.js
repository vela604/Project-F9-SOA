/**
 * S17 planet view + local-flight multi-body trails & predicted osculating trajectory.
 *
 * Owns the local/planet split and renders:
 * - predicted two-body gravitational osculating trajectory per body (dashed camera-facing ribbon +
 *   Line fallback; solved against local oblate WGS84 surface radius & Earth-fixed ToF in local view),
 * - focus-body markers (apoapsis, periapsis, atmosphere entry/exit, ground impact) in planet view,
 * - bounded multi-body flight trails (solid camera-facing ribbon + Line fallback; Earth-fixed in
 *   local view with live tip attachment and distinct per-body colors after separation; ECI in planet view),
 * - a distance-scaled velocity arrow in planet view.
 *
 * Read-only over `sim.state`; receives Three.js by injection (zero top-level `three` import).
 */

import { EARTH } from '../config/constants.js';
import { earthRotationAngle, ecefToEci, eciToEcef } from '../frames/frames.js';
import * as quat from '../math/quat.js';
import { VIEW_MODES } from './cameras.js';
import { computeOsculatingOrbit, sampleOsculatingOrbit } from './orbit-math.js';

export { VIEW_MODES };

const ORBIT_SAMPLES = 360;
const MARKER_RADIUS = 1;

const TWO_PI = Math.PI * 2;
const LOCAL_ARC_SAMPLES = 160;
const LOCAL_TRAIL_MIN_MOVE_M = 8;
const LOCAL_TRAIL_TICK_MIN_MOVE_M = 1.5;
const LOCAL_TRAIL_EVERY_TICKS = 16;
const TRAIL_RESET_JUMP_M = 100000;

const RIBBON_TRAIL_ANGULAR_W = 0.0023;
const RIBBON_ORBIT_ANGULAR_W = 0.0020;
const RIBBON_MIN_HALF_W_LOCAL = 0.14;
const RIBBON_OTHER_TRAIL_SCALE = 0.38; // bodies not under command draw thinner
const ORBIT_DASH_PITCH_RAD = 0.018;
const ORBIT_DASH_DUTY = 0.58;
const REFERENCE_FOV_DEG = 45;
const REFERENCE_HALF_TAN = Math.tan((REFERENCE_FOV_DEG * Math.PI) / 360);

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
  0xc084fc, // upper stage (violet, well apart from the stack's cyan)
  0x38bdf8, // extra body (sky blue)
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
const clamp = (x, lo, hi) => (x < lo ? lo : (x > hi ? hi : x));

function isValidViewMode(mode) {
  return VIEW_MODES.includes(mode);
}

// Exact WGS84 ellipsoid radius along the body's geocentric direction (< 1 m error everywhere).
function localEarthSurfaceRadiusM(rEci) {
  const r = Math.hypot(rEci[0], rEci[1], rEci[2]);
  if (!(r > 1)) return EARTH.a;
  const sinPhi = rEci[2] / r;
  const cos2 = Math.max(0, 1 - sinPhi * sinPhi);
  const a = EARTH.a;
  const b = EARTH.b;
  return (a * b) / Math.sqrt(b * b * cos2 + a * a * sinPhi * sinPhi);
}

function eccentricAnomalyFromTrue(nu, e) {
  let E = 2 * Math.atan2(Math.sqrt(1 - e) * Math.sin(nu * 0.5), Math.sqrt(1 + e) * Math.cos(nu * 0.5));
  if (E < 0) E += TWO_PI;
  return E;
}

function rotateZ(out, v, angle) {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const x = v[0];
  const y = v[1];
  out[0] = c * x - s * y;
  out[1] = s * x + c * y;
  out[2] = v[2];
  return out;
}

/**
 * @param {object} options
 * @param {object} options.THREE injected Three.js namespace
 * @param {object} options.scene Three.js scene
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
  let trajectoryFrame = null; // null: Earth-fixed in local view, inertial in planet view
  const isEarthFrame = () => (trajectoryFrame ?? (viewMode === 'local' ? 'earth' : 'inertial')) === 'earth';
  const orbitsByBody = new Map();
  const trails = new Map();
  const orbitLines = new Map();
  const bodyColors = new Map();
  const lineMaterialByColor = new Map();
  const ribbonMaterialByKey = new Map();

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
  const _eciScratch = new Float64Array(3);
  const _ecefScratch = new Float64Array(3);
  const _dir = new Float64Array(3);
  const _camPos = new Float64Array(3);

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

  const makeLineMat = (hex) => {
    const mat = new THREE.LineBasicMaterial({ color: hex, transparent: true, opacity: 0.95, depthWrite: false, fog: false });
    if ('toneMapped' in mat) mat.toneMapped = false;
    mat.userData = { ...(mat.userData ?? {}), noAtmo: true };
    return mat;
  };

  const orbitMaterials = {
    focus: makeLineMat(COLOR_FOCUS),
    booster: makeLineMat(COLOR_BOOSTER),
    fairing: makeLineMat(COLOR_FAIRING),
  };

  // Lightweight planet-view spacecraft blips: one glowing cone per live body so orbital flight
  // stays legible even when the heavy local vehicle meshes are culled.
  const bodyMarkerGeometry = typeof THREE.ConeGeometry === 'function'
    ? new THREE.ConeGeometry(0.6, 2.2, 16)
    : new THREE.SphereGeometry(1, 12, 8);
  bodyMarkerGeometry.translate?.(0, 1.1, 0);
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

  function lineMaterialForColor(hex) {
    let mat = lineMaterialByColor.get(hex);
    if (!mat) {
      mat = makeLineMat(hex);
      lineMaterialByColor.set(hex, mat);
    }
    return mat;
  }

  function ribbonMaterialFor(hex, opacity = 0.94) {
    const key = `${hex}:${opacity}`;
    let mat = ribbonMaterialByKey.get(key);
    if (!mat) {
      mat = new THREE.MeshBasicMaterial({
        color: hex,
        transparent: true,
        opacity,
        depthWrite: false,
        side: THREE.DoubleSide ?? 2,
        fog: false,
      });
      if ('toneMapped' in mat) mat.toneMapped = false;
      if (typeof mat.color?.multiplyScalar === 'function') mat.color.multiplyScalar(1.18);
      mat.userData = { ...(mat.userData ?? {}), noAtmo: true };
      ribbonMaterialByKey.set(key, mat);
    }
    return mat;
  }

  // Float32BufferAttribute COPIES the array it is given, so per-frame vertex writes must go into the
  // attribute's own array. Writing into the source array left every trail and orbit vertex at zero.
  function dynamicPositions(length) {
    const attr = new THREE.Float32BufferAttribute(new Float32Array(length), 3);
    return { attr, positions: attr.array };
  }

  function createRibbonBuffer(maxSegments, material, name) {
    const segCap = Math.max(16, maxSegments);
    const geometry = new THREE.BufferGeometry();
    const { attr, positions } = dynamicPositions(segCap * 6 * 3);
    geometry.setAttribute('position', attr);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = name;
    mesh.frustumCulled = false;
    mesh.renderOrder = 12;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.visible = false;
    return { mesh, geometry, positions, attr, segCap };
  }

  // Write camera-facing distance-scaled quads along a render-space polyline (solid or screen-dashed).
  function updateRibbon(ribbon, linePositions, pointCount, camPos, {
    dashed = false,
    angularWidth = RIBBON_TRAIL_ANGULAR_W,
    minHalfWidth = RIBBON_MIN_HALF_W_LOCAL,
    dashPitchRad = ORBIT_DASH_PITCH_RAD,
    visible = true,
  } = {}) {
    if (!visible || pointCount < 2) {
      ribbon.mesh.visible = false;
      return 0;
    }
    const maxSegs = pointCount - 1;
    if (maxSegs > ribbon.segCap) {
      ribbon.segCap = Math.max(maxSegs + 16, 400);
      Object.assign(ribbon, dynamicPositions(ribbon.segCap * 6 * 3));
      ribbon.geometry.setAttribute('position', ribbon.attr);
    }
    const out = ribbon.positions;
    const cx = camPos[0];
    const cy = camPos[1];
    const cz = camPos[2];
    let vCount = 0;
    let cumPhase = 0;

    for (let i = 0; i < maxSegs; i += 1) {
      const i0 = i * 3;
      const i1 = i0 + 3;
      const x0 = linePositions[i0];
      const y0 = linePositions[i0 + 1];
      const z0 = linePositions[i0 + 2];
      let x1 = linePositions[i1];
      let y1 = linePositions[i1 + 1];
      let z1 = linePositions[i1 + 2];
      const tx = x1 - x0;
      const ty = y1 - y0;
      const tz = z1 - z0;
      const segLen = Math.hypot(tx, ty, tz);
      if (!(segLen > 1e-4)) continue;

      const mx = 0.5 * (x0 + x1);
      const my = 0.5 * (y0 + y1);
      const mz = 0.5 * (z0 + z1);
      const vx = cx - mx;
      const vy = cy - my;
      const vz = cz - mz;
      const dist = Math.hypot(vx, vy, vz);
      if (!(dist > 1e-3)) continue;

      if (dashed) {
        const ds = segLen / Math.max(0.25, dist * dashPitchRad);
        const midPhase = cumPhase + 0.5 * ds;
        cumPhase += ds;
        if (ds >= 1) {
          // A segment longer than one dash period draws its leading dash instead of being
          // kept or dropped whole, which left random holes near the vehicle.
          const cut = Math.max(ORBIT_DASH_DUTY / ds, 0.35);
          x1 = x0 + tx * cut;
          y1 = y0 + ty * cut;
          z1 = z0 + tz * cut;
        } else if ((midPhase % 1) > ORBIT_DASH_DUTY) continue;
      }

      let sx = ty * vz - tz * vy;
      let sy = tz * vx - tx * vz;
      let sz = tx * vy - ty * vx;
      let sl = Math.hypot(sx, sy, sz);
      if (sl < 1e-6) {
        sx = -ty;
        sy = tx;
        sz = 0;
        sl = Math.hypot(sx, sy, sz);
        if (sl < 1e-6) { sx = 1; sy = 0; sz = 0; sl = 1; }
      }
      // Width follows the distance of each end, so long segments stay a constant size on screen.
      const hw0 = Math.max(minHalfWidth, Math.hypot(cx - x0, cy - y0, cz - z0) * angularWidth) / sl;
      const hw1 = Math.max(minHalfWidth, Math.hypot(cx - x1, cy - y1, cz - z1) * angularWidth) / sl;
      const ax = sx * hw0;
      const ay = sy * hw0;
      const az = sz * hw0;
      const bx = sx * hw1;
      const by = sy * hw1;
      const bz = sz * hw1;

      const o = vCount * 3;
      // Tri 1: (p0 - a), (p0 + a), (p1 + b)
      out[o] = x0 - ax; out[o + 1] = y0 - ay; out[o + 2] = z0 - az;
      out[o + 3] = x0 + ax; out[o + 4] = y0 + ay; out[o + 5] = z0 + az;
      out[o + 6] = x1 + bx; out[o + 7] = y1 + by; out[o + 8] = z1 + bz;
      // Tri 2: (p0 - a), (p1 + b), (p1 - b)
      out[o + 9] = x0 - ax; out[o + 10] = y0 - ay; out[o + 11] = z0 - az;
      out[o + 12] = x1 + bx; out[o + 13] = y1 + by; out[o + 14] = z1 + bz;
      out[o + 15] = x1 - bx; out[o + 16] = y1 - by; out[o + 17] = z1 - bz;
      vCount += 6;
    }

    ribbon.attr.needsUpdate = true;
    ribbon.attr.count = vCount;
    ribbon.geometry.setDrawRange?.(0, vCount);
    ribbon.mesh.visible = vCount > 0;
    return vCount;
  }

  function applyVisibility() {
    const showOrbit = viewMode === 'planet' || showOrbitInLocal || localOrbitOverride;
    orbitGroup.visible = showOrbit && orbitsEnabled;
    markerGroup.visible = viewMode === 'planet';
    trailGroup.visible = trailsEnabled;
    bodyMarkerGroup.visible = viewMode === 'planet';
    velocityGroup.visible = viewMode === 'planet' && Boolean(velocityArrow);
    for (const entry of trails.values()) {
      const hasTrail = trailsEnabled && entry.samples.length >= 2;
      entry.line.visible = hasTrail;
      entry.ribbon.mesh.visible = hasTrail;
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
    const { attr, positions } = dynamicPositions(capacity * 3);
    geometry.setAttribute('position', attr);
    const line = new THREE.Line(geometry, orbitMaterials[roleFor(bodyId, focusId)]);
    line.name = `orbit-${bodyId}`;
    line.frustumCulled = false;
    line.visible = false;
    const ribbon = createRibbonBuffer(capacity, ribbonMaterialFor(COLOR_FOCUS, 0.88), `orbit-ribbon-${bodyId}`);
    orbitGroup.add(line, ribbon.mesh);
    entry = { line, ribbon, geometry, positions, attr, capacity };
    orbitLines.set(bodyId, entry);
    return entry;
  }

  function setTrajectoryFrame(frame) {
    trajectoryFrame = frame === 'earth' || frame === 'inertial' ? frame : null;
    return trajectoryFrame;
  }

  function sampleLocalPredictedArc(elements, body) {
    const earth = isEarthFrame();
    if (viewMode !== 'local' && !earth) {
      return sampleOsculatingOrbit(elements, {
        samples: orbitSamples,
        maxRadiusM: Math.max(elements.ra !== Infinity ? elements.ra * 1.2 : 0, 8e7),
      });
    }
    if (!body?.r || body.constraint?.type === 'pad-hold') return { points: [] };

    const rSurface = localEarthSurfaceRadiusM(body.r);
    if (elements.kind === 'elliptic' && elements.a > 0 && elements.e < 1 && elements.basis) {
      const { a, e, p, basis } = elements;
      const { P, Q } = basis;
      const b = a * Math.sqrt(Math.max(0, 1 - e * e));
      const nuNow = ((elements.trueAnomalyRad % TWO_PI) + TWO_PI) % TWO_PI;
      const E0 = eccentricAnomalyFromTrue(nuNow, e);
      const M0 = E0 - e * Math.sin(E0);
      const nMean = Math.sqrt(elements.mu / (a * a * a));

      if (elements.rp < rSurface) {
        // Sub-orbital pure-gravity predicted arc (ignoring air drag) from current state to
        // predicted surface impact at the exact local oblate WGS84 radius, rotated by -omega*dt
        // into the Earth-fixed local scene so vertical/ballistic arcs align with the pad & ocean.
        if (elements.ra - rSurface < 12) return { points: [] };
        const cosNuGnd = (p / rSurface - 1) / e;
        if (!(Math.abs(cosNuGnd) <= 1)) return { points: [] };
        const nuAsc = Math.acos(clamp(cosNuGnd, -1, 1));
        const nuDesc = TWO_PI - nuAsc;
        const EEnd = eccentricAnomalyFromTrue(nuDesc, e);
        if (EEnd <= E0 + 1e-7) return { points: [] };

        const steps = Math.min(LOCAL_ARC_SAMPLES, orbitSamples);
        const points = [];
        for (let i = 0; i <= steps; i += 1) {
          const E = E0 + (EEnd - E0) * (i / steps) ** 2; // dense near the vehicle
          const x = a * (Math.cos(E) - e);
          const y = b * Math.sin(E);
          _eciScratch[0] = x * P[0] + y * Q[0];
          _eciScratch[1] = x * P[1] + y * Q[1];
          _eciScratch[2] = x * P[2] + y * Q[2];
          const dt = ((E - e * Math.sin(E)) - M0) / nMean;
          const pt = new Float64Array(3);
          rotateZ(pt, _eciScratch, earth ? -EARTH.omega * dt : 0);
          points.push(pt);
        }
        return { points };
      }

      // Already orbital in local view: forward pure-gravity conic arc around Earth.
      const steps = Math.min(LOCAL_ARC_SAMPLES, orbitSamples);
      const points = [];
      for (let i = 0; i <= steps; i += 1) {
        const E = E0 + TWO_PI * (i / steps) ** 2;
        const x = a * (Math.cos(E) - e);
        const y = b * Math.sin(E);
        const pt = Float64Array.of(
          x * P[0] + y * Q[0],
          x * P[1] + y * Q[1],
          x * P[2] + y * Q[2],
        );
        if (earth) rotateZ(pt, pt, -EARTH.omega * ((E - e * Math.sin(E)) - M0) / nMean);
        points.push(pt);
      }
      return { points };
    }

    return sampleOsculatingOrbit(elements, {
      samples: orbitSamples,
      maxRadiusM: Math.max(elements.ra !== Infinity ? elements.ra * 1.2 : 0, 8e7),
    });
  }

  function updateOrbitLine(bodyId, focusId, elements, origin, body = null, camPos = _camPos, fovScale = 1) {
    const entry = ensureOrbitLine(bodyId, focusId);
    const role = roleFor(bodyId, focusId);
    const hex = viewMode === 'local'
      ? colorForBody(bodyId, body)
      : (role === 'focus' ? COLOR_FOCUS : (role === 'fairing' ? COLOR_FAIRING : COLOR_BOOSTER));
    entry.line.material = viewMode === 'local' ? lineMaterialForColor(hex) : orbitMaterials[role];
    entry.ribbon.mesh.material = ribbonMaterialFor(hex, viewMode === 'local' ? 0.9 : 0.85);

    if (!elements?.valid || elements.kind === 'radial') {
      entry.line.visible = false;
      entry.ribbon.mesh.visible = false;
      return 0;
    }
    const { points } = sampleLocalPredictedArc(elements, body);
    if (points.length < 2) {
      entry.line.visible = false;
      entry.ribbon.mesh.visible = false;
      return 0;
    }
    if (points.length > entry.capacity) {
      entry.capacity = Math.max(points.length + 4, 364);
      Object.assign(entry, dynamicPositions(entry.capacity * 3));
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
    const ribbonVertices = updateRibbon(entry.ribbon, entry.positions, points.length, camPos, {
      dashed: true,
      angularWidth: RIBBON_ORBIT_ANGULAR_W * fovScale,
      minHalfWidth: RIBBON_MIN_HALF_W_LOCAL * fovScale, // screen-constant at every zoom & FOV
      dashPitchRad: ORBIT_DASH_PITCH_RAD * fovScale,
      visible: true,
    });
    // In local view the solid 1 px fallback line would fill the gaps of the dashed ribbon.
    if (ribbonVertices > 0) entry.geometry.setDrawRange?.(0, 0);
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
    const capacity = Math.max(maxTrailPoints + 2, 402);
    const geometry = new THREE.BufferGeometry();
    const { attr, positions } = dynamicPositions(capacity * 3);
    geometry.setAttribute('position', attr);
    const hex = colorForBody(bodyId, body);
    const line = new THREE.Line(geometry, lineMaterialForColor(hex));
    line.name = `trail-${bodyId}`;
    line.frustumCulled = false;
    line.visible = false;
    const ribbon = createRibbonBuffer(capacity, ribbonMaterialFor(hex, 0.95), `trail-ribbon-${bodyId}`);
    trailGroup.add(line, ribbon.mesh);
    entry = { samples: [], ecefSamples: [], lastTick: null, lastPos: null, line, ribbon, geometry, positions, attr, capacity };
    trails.set(bodyId, entry);
    return entry;
  }

  /** Append one bounded dual-frame (ECI + ECEF) sample per body if the tick/move threshold is met. */
  function recordSample(sim) {
    if (!sim?.state?.bodies) return { bodies: 0, samples: 0 };
    const tick = Number.isFinite(sim.state.tick) ? sim.state.tick : 0;
    const theta = earthRotationAngle(tick, sim.state.theta0 ?? 0);
    let appended = 0;
    for (const body of sim.state.bodies.values()) {
      const entry = ensureTrail(body.id, body);
      if (entry.lastTick !== null && tick < entry.lastTick) {
        entry.samples.length = 0;
        entry.ecefSamples.length = 0;
        entry.lastTick = null;
      }
      eciToEcef(_ecefScratch, body.r, theta);
      const lastEci = entry.samples[entry.samples.length - 1] ?? null;
      const lastEcef = entry.ecefSamples[entry.ecefSamples.length - 1] ?? null;
      const movedEci = lastEci
        ? Math.hypot(body.r[0] - lastEci[0], body.r[1] - lastEci[1], body.r[2] - lastEci[2])
        : Infinity;
      const movedEcef = lastEcef
        ? Math.hypot(_ecefScratch[0] - lastEcef[0], _ecefScratch[1] - lastEcef[1], _ecefScratch[2] - lastEcef[2])
        : Infinity;

      if (lastEci && movedEci > TRAIL_RESET_JUMP_M && tick - (entry.lastTick ?? 0) <= 2) {
        entry.samples.length = 0;
        entry.ecefSamples.length = 0;
      } else if (lastEci) {
        // At rest on the ground only Earth's spin moves the body: keep those out of the history.
        if (movedEcef < LOCAL_TRAIL_TICK_MIN_MOVE_M) continue;
        if (viewMode === 'local') {
          const tickDue = tick - (entry.lastTick ?? 0) >= LOCAL_TRAIL_EVERY_TICKS && movedEcef >= LOCAL_TRAIL_TICK_MIN_MOVE_M;
          if (movedEcef < LOCAL_TRAIL_MIN_MOVE_M && !tickDue) continue;
        } else {
          if (tick - (entry.lastTick ?? 0) < trailSampleEveryTicks && movedEci < trailMinMoveM) continue;
        }
      }
      entry.samples.push(Float64Array.from(body.r));
      entry.ecefSamples.push(Float64Array.from(_ecefScratch));
      entry.lastTick = tick;
      if (entry.samples.length > maxTrailPoints) {
        // Thin the older half rather than dropping it, so liftoff and separation points survive.
        const half = entry.samples.length >> 1;
        const keep = (_, i) => i >= half || i % 2 === 0;
        entry.samples = entry.samples.filter(keep);
        entry.ecefSamples = entry.ecefSamples.filter(keep);
      }
      appended += 1;
    }
    return { bodies: sim.state.bodies.size, samples: appended };
  }

  function updateTrail(bodyId, origin, body = null, thetaNow = 0, camPos = _camPos, commandedId = null, fovScale = 1) {
    const entry = ensureTrail(bodyId, body);
    const baseCount = entry.samples.length;
    if (baseCount === 0) {
      entry.line.visible = false;
      entry.ribbon.mesh.visible = false;
      return 0;
    }
    const useLocalEcef = isEarthFrame() && entry.ecefSamples.length === baseCount;
    // Append live current position so the trail meets the vehicle seamlessly with zero gap.
    let appendTip = false;
    if (body?.r) {
      const last = useLocalEcef
        ? ecefToEci(_eciScratch, entry.ecefSamples[baseCount - 1], thetaNow)
        : entry.samples[baseCount - 1];
      const tipGap = Math.hypot(body.r[0] - last[0], body.r[1] - last[1], body.r[2] - last[2]);
      appendTip = tipGap > 0.4;
    }
    const count = baseCount + (appendTip ? 1 : 0);
    if (count < 2) {
      entry.line.visible = false;
      entry.ribbon.mesh.visible = false;
      return 0;
    }
    if (count > entry.capacity) {
      entry.capacity = Math.max(count + 4, 402);
      Object.assign(entry, dynamicPositions(entry.capacity * 3));
      entry.geometry.setAttribute('position', entry.attr);
    }
    for (let i = 0; i < baseCount; i += 1) {
      const srcEci = useLocalEcef
        ? ecefToEci(_eciScratch, entry.ecefSamples[i], thetaNow)
        : entry.samples[i];
      origin.eciToRenderPos(_scratch, srcEci);
      entry.positions[i * 3] = _scratch[0];
      entry.positions[i * 3 + 1] = _scratch[1];
      entry.positions[i * 3 + 2] = _scratch[2];
    }
    if (appendTip) {
      origin.eciToRenderPos(_scratch, body.r);
      entry.positions[baseCount * 3] = _scratch[0];
      entry.positions[baseCount * 3 + 1] = _scratch[1];
      entry.positions[baseCount * 3 + 2] = _scratch[2];
    }
    entry.attr.needsUpdate = true;
    entry.attr.count = count;
    entry.geometry.setDrawRange?.(0, count);
    entry.geometry.computeBoundingSphere?.();
    entry.line.visible = trailsEnabled;
    updateRibbon(entry.ribbon, entry.positions, count, camPos, {
      dashed: false,
      angularWidth: RIBBON_TRAIL_ANGULAR_W * fovScale * (commandedId && bodyId !== commandedId ? RIBBON_OTHER_TRAIL_SCALE : 1),
      minHalfWidth: RIBBON_MIN_HALF_W_LOCAL * fovScale, // screen-constant at every zoom & FOV
      visible: trailsEnabled,
    });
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
   * @param {object} origin floating origin
   * @param {number} [cameraDistance=0]
   * @param {object} [options]
   * @param {boolean} [options.record=true] append a trail sample too (the live-sync path)
   * @param {object} [options.camera] Three.js camera for screen-space ribbon facing
   * @param {number} [options.theta] current Earth rotation angle [rad]
   */
  function update(sim, focusBody, origin, cameraDistance = 0, options = {}) {
    if (!sim?.state?.bodies || !origin) return getStats();
    const tick = Number.isFinite(sim.state.tick) ? sim.state.tick : 0;
    const thetaNow = Number.isFinite(options.theta)
      ? options.theta
      : earthRotationAngle(tick, sim.state.theta0 ?? 0);
    const cam = options.camera?.position;
    if (cam && Number.isFinite(cam.x) && Number.isFinite(cam.y) && Number.isFinite(cam.z)) {
      _camPos[0] = cam.x;
      _camPos[1] = cam.y;
      _camPos[2] = cam.z;
    } else {
      const d = Number.isFinite(cameraDistance) && cameraDistance > 1 ? cameraDistance : 100;
      _camPos[0] = 0;
      _camPos[1] = 0;
      _camPos[2] = d;
    }

    const fovDeg = Number.isFinite(options.camera?.fov) && options.camera.fov > 0.5 ? options.camera.fov : REFERENCE_FOV_DEG;
    const fovScale = Math.tan((fovDeg * Math.PI) / 360) / REFERENCE_HALF_TAN;

    // A new vehicle starts the palette again, so its stack gets the primary colour.
    if (bodyColors.size && ![...bodyColors.keys()].some((id) => sim.state.bodies.has(id))) bodyColors.clear();
    if (options.record !== false) recordSample(sim);
    const focusId = focusBody?.id ?? null;
    const computeAll = viewMode === 'planet' || showOrbitInLocal || localOrbitOverride;

    // The predicted trajectory belongs to the vehicle under command, wherever the camera looks.
    const commandedId = sim.state.bodies.has(options.commandedId) ? options.commandedId : focusId;
    let orbitKinds = 0;
    for (const body of sim.state.bodies.values()) {
      const isFocus = body.id === focusId;
      if (!computeAll && !isFocus) continue;
      const elements = computeOsculatingOrbit(body.r, body.v);
      orbitsByBody.set(body.id, elements);
      if (body.id === commandedId) updateOrbitLine(body.id, focusId, elements, origin, body, _camPos, fovScale);
      else {
        const other = orbitLines.get(body.id);
        if (other) other.line.visible = other.ribbon.mesh.visible = false;
      }
      if (elements.valid) orbitKinds += 1;
    }

    // Removed bodies must not leave stale lines behind.
    for (const bodyId of [...orbitLines.keys()]) {
      if (sim.state.bodies.has(bodyId)) continue;
      const entry = orbitLines.get(bodyId);
      entry.line.parent?.remove?.(entry.line);
      entry.line.geometry?.dispose?.();
      entry.ribbon.mesh.parent?.remove?.(entry.ribbon.mesh);
      entry.ribbon.geometry?.dispose?.();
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
        entry.ribbon.mesh.parent?.remove?.(entry.ribbon.mesh);
        entry.ribbon.geometry?.dispose?.();
        trails.delete(bodyId);
        continue;
      }
      updateTrail(bodyId, origin, sim.state.bodies.get(bodyId) ?? null, thetaNow, _camPos, commandedId, fovScale);
    }
    updateVelocity(focusBody, origin, cameraDistance);
    return getStats();
  }

  function clearTrails() {
    for (const entry of trails.values()) {
      entry.samples.length = 0;
      entry.ecefSamples.length = 0;
      entry.lastTick = null;
      entry.lastPos = null;
      entry.line.visible = false;
      entry.ribbon.mesh.visible = false;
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
    for (const entry of orbitLines.values()) {
      entry.geometry.dispose?.();
      entry.ribbon.geometry.dispose?.();
    }
    for (const entry of trails.values()) {
      entry.geometry.dispose?.();
      entry.ribbon.geometry.dispose?.();
    }
    for (const group of [orbitGroup, markerGroup, trailGroup, velocityGroup, bodyMarkerGroup]) scene.remove?.(group);
    markerGeometry.dispose?.();
    for (const material of markerMaterials.values()) material.dispose?.();
    for (const material of Object.values(orbitMaterials)) material.dispose?.();
    for (const material of lineMaterialByColor.values()) material.dispose?.();
    for (const material of ribbonMaterialByKey.values()) material.dispose?.();
    lineMaterialByColor.clear();
    ribbonMaterialByKey.clear();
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
    setTrajectoryFrame,
    update,
    recordSample,
    clearTrails,
    getOrbitElements,
    getTrailSamples,
    getStats,
    dispose,
  };
}
