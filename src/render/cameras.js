/**
 * S17 nine-camera rig.
 *
 * The rig keeps the user-controlled orbit state (yaw/pitch/distance) and resolves one of nine
 * viewpoints each frame. It is read-only with respect to the simulation: every mode samples the
 * focus body, the sites registry and the ephemeris clock, then writes only the injected camera.
 *
 * Two view modes change the zoom envelope:
 *   local  — 8 m .. 50 km, for flying next to the vehicle;
 *   planet — 500 m .. 80,000 km, for orbital tracks and the ground track.
 *
 * Three.js is injected by the caller (through the camera it already owns), so this module has no
 * top-level `three` import and stays headless-testable.
 */

import { EARTH } from '../config/constants.js';
import { INTERSTAGE_SPEC } from '../config/hardware-specs.js';
import { DEG } from '../config/units.js';
import { earthRotationAngle, siteEciPosition, siteToEci } from '../frames/frames.js';
import * as quat from '../math/quat.js';
import { rootPositionEci } from '../sim/state.js';

export const CAMERA_MODES = Object.freeze([
  'chase',
  'pad',
  'booster-follow',
  'onboard',
  'ground-tracking',
  'droneship',
  'orbit',
  'free',
  'cinematic',
]);

export const VIEW_MODES = Object.freeze(['local', 'planet']);

export const LOCAL_ZOOM = Object.freeze({ minM: 8, maxM: 50000, defaultM: 170 });
export const PLANET_ZOOM = Object.freeze({ minM: 500, maxM: 8e7, defaultM: 2e7 });

const PAD_EAST_M = 4 * 20; // 80 m east of the pad centre
const PAD_UP_M = 12;
const GROUND_UP_M = 15;
const ONBOARD_OFFSET_BODY = Object.freeze([2.4, 0, 42]);
const ONBOARD_LOOK_BODY = Object.freeze([0, 0, -10]);
const DRONESHIP_ENU = Object.freeze([22, 36, 4]);

const clamp = (x, lo, hi) => (x < lo ? lo : (x > hi ? hi : x));

/**
 * Every ground asset a camera may anchor to: launch pads, landing zones and droneships.
 * Exported so the acceptance suite can prove droneships are part of the ground-tracking lookup.
 */
export function groundSiteCandidates(sites) {
  if (!sites || typeof sites.byType !== 'function') return [];
  return Object.freeze([
    ...sites.byType('launchPad'),
    ...sites.byType('landingZone'),
    ...(sites.byType('droneship') ?? []),
  ]);
}

const _root = new Float64Array(3);
const _target = new Float64Array(3);
const _up = new Float64Array(3);
const _east = new Float64Array(3);
const _north = new Float64Array(3);
const _offset = new Float64Array(3);
const _offsetEci = new Float64Array(3);
const _siteEci = new Float64Array(3);
const _siteRender = new Float64Array(3);
const _look = new Float64Array(3);

function normalize(out, a) {
  const length = Math.hypot(a[0], a[1], a[2]);
  if (!(length > 0)) return out.fill(0);
  out[0] = a[0] / length;
  out[1] = a[1] / length;
  out[2] = a[2] / length;
  return out;
}

function cross(out, a, b) {
  out[0] = a[1] * b[2] - a[2] * b[1];
  out[1] = a[2] * b[0] - a[0] * b[2];
  out[2] = a[0] * b[1] - a[1] * b[0];
  return out;
}

/** Rotate an ENU offset by the site's true heading (clockwise from north). */
function headingEnu(out, enu, headingRad) {
  const c = Math.cos(headingRad);
  const s = Math.sin(headingRad);
  const east = enu[0];
  const north = enu[1];
  out[0] = east * c + north * s;
  out[1] = -east * s + north * c;
  out[2] = enu[2];
  return out;
}

function isValidMode(mode) {
  return CAMERA_MODES.includes(mode);
}

function isValidViewMode(mode) {
  return VIEW_MODES.includes(mode);
}

/**
 * @param {object} options
 * @param {object} options.camera   injected Three.js PerspectiveCamera
 * @param {object} options.origin   floating origin (createFloatingOrigin)
 * @param {object|null} [options.sites]  sites registry (launch pads, landing zones, droneship)
 * @param {object|null} [options.canvas] DOM canvas for pointer/wheel controls
 * @param {string} [options.initialMode='chase']
 * @param {string} [options.initialViewMode='local']
 * @param {number} [options.distance=170]
 * @param {number} [options.yaw=0.65]
 * @param {number} [options.pitch=0.22]
 */
export function createCameraRig({
  camera,
  origin,
  sites = null,
  canvas = null,
  initialMode = 'chase',
  initialViewMode = 'local',
  distance = LOCAL_ZOOM.defaultM,
  yaw = 0.65,
  pitch = 0.22,
} = {}) {
  if (!camera || typeof camera.position?.set !== 'function') throw new TypeError('createCameraRig: pass a Three.js camera');
  if (!origin || typeof origin.eciToRenderPos !== 'function') throw new TypeError('createCameraRig: pass a floating origin');
  if (!isValidMode(initialMode)) throw new RangeError(`createCameraRig: unknown camera mode "${initialMode}"`);
  if (!isValidViewMode(initialViewMode)) throw new RangeError(`createCameraRig: unknown view mode "${initialViewMode}"`);

  let mode = initialMode;
  let viewMode = initialViewMode;
  let lastTargetBodyId = null;
  let lastTargetSiteId = null;
  let controlsDetached = false;

  const state = {
    yaw,
    pitch: clamp(pitch, -1.45, 1.45),
    distance: clamp(distance, localLimits().minM, localLimits().maxM),
  };
  let lastLocalDistance = state.distance;
  let cinematicAngle = 0;
  let lastCinematicMs = null;

  const freePos = new Float64Array(3);
  let freeInitialized = false;
  let freeYaw = yaw;
  let freePitch = pitch;

  function localLimits() {
    return viewMode === 'planet' ? PLANET_ZOOM : LOCAL_ZOOM;
  }

  function clampDistance(value) {
    const limits = localLimits();
    state.distance = clamp(Number.isFinite(value) ? value : limits.defaultM, limits.minM, limits.maxM);
    return state.distance;
  }

  function setDistance(value) {
    return clampDistance(value);
  }

  function setViewMode(next) {
    if (!isValidViewMode(next)) throw new RangeError(`cameraRig.setViewMode: unknown view mode "${String(next)}"`);
    if (next === viewMode) {
      clampDistance(state.distance);
      return viewMode;
    }
    if (next === 'planet') {
      if (viewMode === 'local') lastLocalDistance = state.distance;
      viewMode = 'planet';
      if (state.distance < 1e6) clampDistance(PLANET_ZOOM.defaultM);
      else clampDistance(state.distance);
    } else {
      viewMode = 'local';
      clampDistance(lastLocalDistance);
    }
    return viewMode;
  }

  function setMode(next, options = {}) {
    if (!isValidMode(next)) throw new RangeError(`cameraRig.setMode: unknown camera mode "${String(next)}"`);
    const previous = mode;
    mode = next;
    if (options.distance !== undefined) clampDistance(options.distance);
    if (next === 'free' && previous !== 'free') {
      freePos[0] = camera.position.x;
      freePos[1] = camera.position.y;
      freePos[2] = camera.position.z;
      freeYaw = state.yaw;
      freePitch = state.pitch;
      freeInitialized = true;
    }
    return mode;
  }

  function applyFov(degrees) {
    camera.fov = degrees;
    camera.updateProjectionMatrix?.();
  }

  function lookAtTarget() {
    camera.lookAt(_target[0], _target[1], _target[2]);
  }

  function setUp(up) {
    camera.up?.set?.(up[0], up[1], up[2]);
  }

  /** Local horizon frame at the current target: up, east, north (render space, orthonormal). */
  function buildHorizon() {
    const refX = Math.abs(_up[1]) > 0.99 ? 0 : 0;
    const refY = Math.abs(_up[1]) > 0.99 ? 0 : 1;
    const refZ = Math.abs(_up[1]) > 0.99 ? 1 : 0;
    cross(_east, Float64Array.of(refX, refY, refZ), _up);
    normalize(_east, _east);
    cross(_north, _up, _east);
    normalize(_north, _north);
  }

  /** Orbit the target in the local horizon frame (chase/cinematic/booster-follow). */
  function localOrbit(target, distanceM, yawRad, pitchRad) {
    buildHorizon();
    const cosPitch = Math.cos(pitchRad);
    const east = distanceM * cosPitch * Math.sin(yawRad);
    const north = distanceM * cosPitch * Math.cos(yawRad);
    const up = distanceM * Math.sin(pitchRad);
    camera.position.set(
      target[0] + east * _east[0] + north * _north[0] + up * _up[0],
      target[1] + east * _east[1] + north * _north[1] + up * _up[1],
      target[2] + east * _east[2] + north * _north[2] + up * _up[2],
    );
    setUp(_up);
    lookAtTarget();
  }

  /** Inertial orbit around the target with render +Y (ECI +Z) up. */
  function inertialOrbit(target, distanceM, yawRad, pitchRad) {
    const cosPitch = Math.cos(pitchRad);
    camera.position.set(
      target[0] + distanceM * cosPitch * Math.sin(yawRad),
      target[1] + distanceM * Math.sin(pitchRad),
      target[2] + distanceM * cosPitch * Math.cos(yawRad),
    );
    camera.up?.set?.(0, 1, 0);
    lookAtTarget();
  }

  function siteOrNull(id) {
    if (!sites || typeof sites.get !== 'function' || (typeof sites.has === 'function' && !sites.has(id))) return null;
    try {
      return sites.get(id);
    } catch (error) {
      return null;
    }
  }

  function firstSiteOfType(type) {
    return typeof sites?.byType === 'function' ? (sites.byType(type)[0] ?? null) : null;
  }

  /** Place the camera at a site ENU offset and aim at the target. */
  function placeAtSite(site, enu, theta) {
    siteToEci(_siteEci, site.frame, enu, theta);
    origin.eciToRenderPos(_siteRender, _siteEci);
    camera.position.set(_siteRender[0], _siteRender[1], _siteRender[2]);
    setUp(_up);
    lookAtTarget();
  }

  /** True when the straight line from a ground site to the target clears Earth's limb. */
  function hasLineOfSight(siteEci, targetEci) {
    const ax = siteEci[0];
    const ay = siteEci[1];
    const az = siteEci[2];
    const bx = targetEci[0] - ax;
    const by = targetEci[1] - ay;
    const bz = targetEci[2] - az;
    const len2 = bx * bx + by * by + bz * bz;
    let t = len2 > 0 ? -(ax * bx + ay * by + az * bz) / len2 : 0;
    t = clamp(t, 0, 1);
    const cx = ax + bx * t;
    const cy = ay + by * t;
    const cz = az + bz * t;
    return Math.hypot(cx, cy, cz) >= EARTH.b;
  }

  /** Ground station nearest the target with clear line-of-sight (launch pads, landing zones, droneship). */
  function nearestGroundSite(theta) {
    const candidates = groundSiteCandidates(sites);
    let best = null;
    let bestDistance = Infinity;
    for (const site of candidates) {
      siteEciPosition(_siteEci, site.frame, theta);
      if (!hasLineOfSight(_siteEci, _root)) continue;
      const dx = _siteEci[0] - _root[0];
      const dy = _siteEci[1] - _root[1];
      const dz = _siteEci[2] - _root[2];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < bestDistance) {
        bestDistance = d2;
        best = site;
      }
    }
    return best;
  }

  function resolveBooster(sim, focusBody) {
    let root = null;
    for (const body of sim.state.bodies.values()) {
      const id = String(body.id).toLowerCase();
      if (/(^|[^a-z])(s1|core|booster)([^a-z]|$)/.test(id)) return body;
      if (root === null && !id.includes(':')) root = body;
    }
    return root ?? focusBody;
  }

  function bodyRootEci(out, body) {
    if (body.assembly) rootPositionEci(out, body);
    else {
      out[0] = body.r[0];
      out[1] = body.r[1];
      out[2] = body.r[2];
    }
    return out;
  }

  /** Resolve the viewpoint target for the current mode. */
  function resolveTarget(sim, focusBody) {
    if (mode === 'booster-follow') return resolveBooster(sim, focusBody);
    return focusBody;
  }

  function visualCenterZ(body) {
    if (!body?.assembly?.nodes) return 0;
    let maxZ = 0;
    for (const part of body.assembly.nodes.values()) {
      const pose = body.assembly.transformOf?.(part.id);
      const z = pose?.position?.[2] ?? 0;
      const len = part.capabilities?.propellantTank?.tank?.geometry?.outer?.length
        ?? part.capabilities?.geometry?.params?.length
        ?? ((part.capabilities?.geometry?.params?.cylinderLength ?? 0) + (part.capabilities?.geometry?.params?.ogiveLength ?? 0))
        ?? 0;
      if (z + len > maxZ) maxZ = z + len;
    }
    return maxZ > 4 ? maxZ * 0.46 : 0;
  }
  function onboardMountZ(body) {
    if (!body?.assembly?.nodes) return ONBOARD_OFFSET_BODY[2];
    let finZ = 0;
    let interstageTopZ = 0;
    for (const part of body.assembly.nodes.values()) {
      const pose = body.assembly.transformOf?.(part.id);
      const z = pose?.position?.[2] ?? 0;
      if (part.kind === 'gridfin' && z > finZ) finZ = z;
      if (part.kind === 'interstage') {
        const len = Math.max(part.capabilities?.geometry?.params?.length ?? 5, INTERSTAGE_SPEC.visualMinLengthM);
        if (z + len > interstageTopZ) interstageTopZ = z + len;
      }
    }
    if (finZ > 0) return Math.max(finZ + 1.4, interstageTopZ - 0.4);
    return ONBOARD_OFFSET_BODY[2];
  }

  function applyFreeView() {
    applyFov(55);
    if (!freeInitialized) {
      freePos[0] = camera.position.x;
      freePos[1] = camera.position.y;
      freePos[2] = camera.position.z;
      freeInitialized = true;
    }
    camera.position.set(freePos[0], freePos[1], freePos[2]);
    const cosPitch = Math.cos(freePitch);
    camera.lookAt(
      freePos[0] + cosPitch * Math.sin(freeYaw),
      freePos[1] + Math.sin(freePitch),
      freePos[2] + cosPitch * Math.cos(freeYaw),
    );
  }

  function update(sim, focusBody, options = {}) {
    if (!sim?.state?.bodies) throw new TypeError('cameraRig.update: pass a simulation');
    const focusSite = options.focusSite ?? null;
    if (!focusBody && !focusSite) {
      lastTargetBodyId = null;
      lastTargetSiteId = null;
      return { mode, viewMode, targetBodyId: null, targetSiteId: null, distance: state.distance };
    }

    const theta = Number.isFinite(options.theta)
      ? options.theta
      : earthRotationAngle(sim.state.tick ?? 0, sim.state.theta0 ?? 0);

    if (focusSite) {
      lastTargetBodyId = null;
      lastTargetSiteId = focusSite.id ?? null;
      const enu = Float64Array.of(0, 0, focusSite.supportAltM ?? 0);
      siteToEci(_root, focusSite.frame, enu, theta);
      origin.eciToRenderPos(_target, _root);
      origin.localUpRender(_up, _root, theta);

      if (mode === 'free') {
        applyFreeView();
      } else if (mode === 'orbit') {
        applyFov(50);
        inertialOrbit(_target, state.distance, state.yaw, state.pitch);
      } else {
        applyFov(55);
        localOrbit(_target, state.distance, state.yaw, state.pitch);
      }

      return {
        mode,
        viewMode,
        targetBodyId: lastTargetBodyId,
        targetSiteId: lastTargetSiteId,
        distance: state.distance,
        fov: camera.fov,
      };
    }

    lastTargetSiteId = null;
    const targetBody = resolveTarget(sim, focusBody);
    lastTargetBodyId = targetBody?.id ?? null;

    bodyRootEci(_root, targetBody);
    const midZ = visualCenterZ(targetBody);
    if (midZ > 0 && targetBody.q) {
      quat.rotate(_offsetEci, targetBody.q, Float64Array.of(0, 0, midZ));
      _offset[0] = _root[0] + _offsetEci[0];
      _offset[1] = _root[1] + _offsetEci[1];
      _offset[2] = _root[2] + _offsetEci[2];
      origin.eciToRenderPos(_target, _offset);
    } else {
      origin.eciToRenderPos(_target, _root);
    }
    origin.localUpRender(_up, _root, theta);

    switch (mode) {
      case 'chase':
        applyFov(55);
        localOrbit(_target, state.distance, state.yaw, state.pitch);
        break;

      case 'pad': {
        applyFov(48);
        const site = siteOrNull(options.siteId ?? 'launch-f9-fl') ?? firstSiteOfType('launchPad');
        const enu = Float64Array.of(PAD_EAST_M, 0, PAD_UP_M);
        if (site) placeAtSite(site, enu, theta);
        else localOrbit(_target, state.distance, state.yaw, state.pitch);
        break;
      }

      case 'booster-follow':
        applyFov(55);
        localOrbit(_target, state.distance, state.yaw, state.pitch);
        break;

      case 'onboard': {
        applyFov(72);
        const mountZ = onboardMountZ(targetBody);
        quat.rotate(_offset, targetBody.q, Float64Array.of(2.15, 0, mountZ));
        quat.rotate(_look, targetBody.q, Float64Array.of(1.1, 0, -4));
        for (let i = 0; i < 3; i += 1) {
          _offset[i] += _root[i];
          _look[i] += _root[i];
        }
        origin.eciToRenderPos(_target, _offset);
        origin.eciToRenderPos(_siteRender, _look);
        camera.position.set(_target[0], _target[1], _target[2]);
        quat.rotate(_offset, targetBody.q, Float64Array.of(0, 1, 0));
        origin.eciDirToRenderDir(_offset, _offset);
        setUp(_offset);
        camera.lookAt(_siteRender[0], _siteRender[1], _siteRender[2]);
        break;
      }

      case 'ground-tracking': {
        const site = nearestGroundSite(theta);
        if (site) {
          siteEciPosition(_siteEci, site.frame, theta);
          origin.eciToRenderPos(_siteRender, _siteEci);
          const range = Math.hypot(
            _target[0] - _siteRender[0],
            _target[1] - _siteRender[1],
            _target[2] - _siteRender[2],
          );
          const enu = Float64Array.of(0, 0, GROUND_UP_M);
          placeAtSite(site, enu, theta);
          const fovRad = clamp(2 * Math.atan(45 / Math.max(range, PAD_EAST_M)), 6 * DEG, 50 * DEG);
          applyFov(fovRad / DEG);
        } else {
          applyFov(50);
          localOrbit(_target, state.distance, state.yaw, state.pitch);
        }
        break;
      }

      case 'droneship': {
        applyFov(52);
        const site = siteOrNull('droneship-atlantic')
          ?? (typeof sites?.byType === 'function' ? sites.byType('droneship')[0] : null);
        if (site) {
          const enu = headingEnu(new Float64Array(3), DRONESHIP_ENU, site.heading ?? 0);
          placeAtSite(site, enu, theta);
        } else {
          localOrbit(_target, state.distance, state.yaw, state.pitch);
        }
        break;
      }

      case 'orbit':
        applyFov(50);
        inertialOrbit(_target, state.distance, state.yaw, state.pitch);
        break;

      case 'free':
        applyFreeView();
        break;

      case 'cinematic': {
        applyFov(46);
        const nowMs = typeof performance !== 'undefined' && typeof performance.now === 'function'
          ? performance.now()
          : Date.now();
        let dt = 1 / 60;
        if (lastCinematicMs !== null) {
          const elapsed = (nowMs - lastCinematicMs) / 1000;
          dt = elapsed > 0 ? Math.min(0.1, elapsed) : 1 / 60;
        }
        lastCinematicMs = nowMs;
        cinematicAngle += 0.12 * dt;
        const cinematicYaw = state.yaw + cinematicAngle;
        const cinematicPitch = clamp(state.pitch + 0.06 * Math.sin(cinematicAngle * 0.5), -1.45, 1.45);
        const cinematicDistance = clamp(state.distance, 20, 400);
        localOrbit(_target, cinematicDistance, cinematicYaw, cinematicPitch);
        break;
      }

      default:
        applyFov(55);
        localOrbit(_target, state.distance, state.yaw, state.pitch);
    }

    return {
      mode,
      viewMode,
      targetBodyId: lastTargetBodyId,
      targetSiteId: lastTargetSiteId,
      distance: state.distance,
      fov: camera.fov,
    };
  }

  function moveFree(dx, dy, dz) {
    freePos[0] += Number.isFinite(dx) ? dx : 0;
    freePos[1] += Number.isFinite(dy) ? dy : 0;
    freePos[2] += Number.isFinite(dz) ? dz : 0;
    if (mode === 'free') camera.position.set(freePos[0], freePos[1], freePos[2]);
    return freePos;
  }

  // Pointer / wheel controls. S16 attached these in scene.js; S17 owns them here.
  let detachControls = () => {};
  if (canvas && typeof canvas.addEventListener === 'function') {
    if (canvas.style) canvas.style.touchAction = 'none';
    const activePointers = new Map();
    let prevPinchDist = null;

    const pinchDistance = () => {
      if (activePointers.size < 2) return null;
      const pts = [...activePointers.values()];
      return Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
    };

    const down = (event) => {
      const id = event.pointerId ?? 0;
      activePointers.set(id, { x: event.clientX ?? 0, y: event.clientY ?? 0 });
      canvas.setPointerCapture?.(id);
      prevPinchDist = pinchDistance();
    };
    const move = (event) => {
      const id = event.pointerId ?? 0;
      const prev = activePointers.get(id);
      if (!prev) return;
      const nx = event.clientX ?? 0;
      const ny = event.clientY ?? 0;
      const dx = nx - prev.x;
      const dy = ny - prev.y;
      prev.x = nx;
      prev.y = ny;

      if (activePointers.size >= 2) {
        const dist = pinchDistance();
        if (prevPinchDist && dist && dist > 10) {
          clampDistance(state.distance * (prevPinchDist / dist));
        }
        prevPinchDist = dist;
        return;
      }
      if (mode === 'free') {
        freeYaw += dx * 0.006;
        freePitch = clamp(freePitch + dy * 0.006, -1.45, 1.45);
      } else {
        state.yaw += dx * 0.006;
        state.pitch = clamp(state.pitch + dy * 0.006, -1.45, 1.45);
      }
    };
    const up = (event) => {
      const id = event.pointerId ?? 0;
      activePointers.delete(id);
      prevPinchDist = pinchDistance();
    };
    const wheel = (event) => {
      event.preventDefault?.();
      const scale = Math.exp((event.deltaY ?? 0) * 0.001);
      clampDistance(state.distance * scale);
    };
    canvas.addEventListener('pointerdown', down);
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerup', up);
    canvas.addEventListener('pointercancel', up);
    canvas.addEventListener('pointerleave', up);
    canvas.addEventListener('wheel', wheel, { passive: false });
    detachControls = () => {
      if (controlsDetached) return;
      controlsDetached = true;
      canvas.removeEventListener?.('pointerdown', down);
      canvas.removeEventListener?.('pointermove', move);
      canvas.removeEventListener?.('pointerup', up);
      canvas.removeEventListener?.('pointercancel', up);
      canvas.removeEventListener?.('pointerleave', up);
      canvas.removeEventListener?.('wheel', wheel);
    };
  }

  function dispose() {
    detachControls();
  }

  // Apply the initial local clamp now that `viewMode` exists.
  clampDistance(distance);

  return {
    modes: CAMERA_MODES,
    viewModes: VIEW_MODES,
    state,
    origin,
    sites,
    get mode() { return mode; },
    get viewMode() { return viewMode; },
    get distance() { return state.distance; },
    get lastTargetBodyId() { return lastTargetBodyId; },
    get lastTargetSiteId() { return lastTargetSiteId; },
    setMode,
    setViewMode,
    setDistance,
    moveFree,
    update,
    dispose,
    earthRadiusM: EARTH.a,
  };
}
