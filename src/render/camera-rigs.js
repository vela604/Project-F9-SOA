// Camera rig registry (S17, Plan §9.2).
//
// Every camera mode is a pure function from a body/site/focus context to a pose in render space
// (the floating-origin frame: world ECI minus the focus point). The registry names the nine rigs
// the plan asks for; a caller (the render world, the demo, later the S18 UI) applies the pose to a
// THREE camera with `applyCameraPose`. Keeping the maths here means the rigs are tested headless
// and a new camera is one small function, not a second scene graph.
//
// Contexts carry ECI values; `focus` is the render origin (normally the followed body's centre of
// mass). A rig that follows the ground (`pad`, `ground`, `droneship`) needs a site frame resolved
// to ECI - `siteFrameAtEci` builds one from a `createSiteFrame` result and an Earth rotation angle.

import { EARTH } from '../config/constants.js';
import { siteEciPosition, siteToEciVector } from '../frames/frames.js';
import * as quat from '../math/quat.js';
import * as vec3 from '../math/vec3.js';

const Z_AXIS = Float64Array.of(0, 0, 1);
const Y_AXIS = Float64Array.of(0, 1, 0);
const BODY_X = Float64Array.of(1, 0, 0);
const BODY_NOSE = Float64Array.of(0, 0, 1);

export const CAMERA_RIG_IDS = Object.freeze([
  'chase',
  'pad',
  'booster-follow',
  'onboard',
  'ground',
  'droneship',
  'orbit',
  'free',
  'cinematic',
]);

export const CAMERA_RIG_INFO = Object.freeze({
  chase: Object.freeze({ id: 'chase', label: 'Chase', needsSite: false }),
  pad: Object.freeze({ id: 'pad', label: 'Pad', needsSite: true }),
  'booster-follow': Object.freeze({ id: 'booster-follow', label: 'Booster follow', needsSite: false }),
  onboard: Object.freeze({ id: 'onboard', label: 'Onboard', needsSite: false }),
  ground: Object.freeze({ id: 'ground', label: 'Ground tracking', needsSite: true }),
  droneship: Object.freeze({ id: 'droneship', label: 'Droneship cam', needsSite: true }),
  orbit: Object.freeze({ id: 'orbit', label: 'Orbit', needsSite: false }),
  free: Object.freeze({ id: 'free', label: 'Free', needsSite: false }),
  cinematic: Object.freeze({ id: 'cinematic', label: 'Cinematic', needsSite: false }),
});

export class CameraRigError extends Error {
  constructor(code, message) {
    super(`cameraRigs: ${message}`);
    this.name = 'CameraRigError';
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new CameraRigError(code, message);
};

const isVec3 = (v) =>
  (Array.isArray(v) || ArrayBuffer.isView(v)) &&
  v.length === 3 &&
  Array.from(v).every((x) => typeof x === 'number' && Number.isFinite(x));

function requireBody(context, rigId) {
  const body = context.body;
  if (!body || !isVec3(body.r)) fail('bad_body', `${rigId} rig needs context.body with an ECI r`);
  return body;
}

function requireSite(context, rigId) {
  const site = context.site;
  if (!site || !isVec3(site.position) || !isVec3(site.up)) {
    fail('bad_site', `${rigId} rig needs context.site = { position, east, north, up } in ECI (see siteFrameAtEci)`);
  }
  return site;
}

/** Resolve a `createSiteFrame` result to ECI vectors at Earth rotation angle `theta`. */
export function siteFrameAtEci(site, theta = 0) {
  if (!site || !site.ecef) fail('bad_site', 'siteFrameAtEci needs a site frame with ecef');
  if (typeof theta !== 'number' || !Number.isFinite(theta)) fail('bad_theta', 'theta must be a finite angle [rad]');
  const basis = (enu) => siteToEciVector(new Float64Array(3), site, enu, theta);
  return Object.freeze({
    position: siteEciPosition(new Float64Array(3), site, theta),
    east: basis(Float64Array.of(1, 0, 0)),
    north: basis(Float64Array.of(0, 1, 0)),
    up: basis(Float64Array.of(0, 0, 1)),
  });
}

/**
 * Local frame of a body: geocentric up, horizontal forward (velocity direction, else the body's
 * +X axis, which the pad convention points east) and the east/north pair.
 */
export function bodyFrame(body) {
  if (!body || !isVec3(body.r)) fail('bad_body', 'bodyFrame needs a body with an ECI r');
  const up = vec3.normalize(new Float64Array(3), body.r);
  const east = vec3.normalizeOr(new Float64Array(3), vec3.cross(new Float64Array(3), Z_AXIS, up), BODY_X);
  const north = vec3.cross(new Float64Array(3), up, east);
  const horizontal = body.v && isVec3(body.v) ? vec3.reject(new Float64Array(3), body.v, up) : new Float64Array(3);
  let forward;
  if (vec3.length(horizontal) > 1e-3) {
    forward = vec3.normalize(new Float64Array(3), horizontal);
  } else if (body.q && body.q.length === 4) {
    quat.rotate(horizontal, body.q, BODY_X);
    const projected = vec3.reject(new Float64Array(3), horizontal, up);
    forward = vec3.length(projected) > 1e-9 ? vec3.normalize(new Float64Array(3), projected) : vec3.clone(east);
  } else {
    forward = vec3.clone(east);
  }
  return { up, forward, east, north };
}

function renderPose(context, position, target, up, fovDeg) {
  const focus = isVec3(context.focus) ? context.focus : Float64Array.of(0, 0, 0);
  return Object.freeze({
    position: Object.freeze(Array.from(position, (value, i) => value - focus[i])),
    target: Object.freeze(Array.from(target, (value, i) => value - focus[i])),
    up: Object.freeze(Array.from(vec3.normalize(new Float64Array(3), up))),
    fovDeg,
  });
}

function offset(base, ...terms) {
  const out = Float64Array.from(base);
  for (const [direction, distance] of terms) vec3.madd(out, out, direction, distance);
  return out;
}

const RIG_COMPUTE = {
  /** Behind and above the body, along its horizontal velocity. */
  chase(context, options) {
    const body = requireBody(context, 'chase');
    const frame = bodyFrame(body);
    const distanceM = options.distanceM ?? 120;
    const heightM = options.heightM ?? 28;
    const lookAheadM = options.lookAheadM ?? 12;
    const position = offset(body.r, [frame.forward, -distanceM], [frame.up, heightM]);
    const target = offset(body.r, [frame.forward, lookAheadM]);
    return renderPose(context, position, target, frame.up, options.fovDeg ?? 50);
  },

  /** Fixed camera at the launch site, tracking the focused body. */
  pad(context, options) {
    const body = requireBody(context, 'pad');
    const site = requireSite(context, 'pad');
    const frame = bodyFrame(body);
    const position = offset(
      site.position,
      [site.east, options.sideM ?? 70],
      [site.north, options.backM ?? -120],
      [site.up, options.heightM ?? 22],
    );
    const target = offset(body.r, [frame.up, options.aimHeightM ?? 20]);
    return renderPose(context, position, target, site.up, options.fovDeg ?? 50);
  },

  /** Frame a selected booster (or the focused body) from behind at a wider distance. */
  'booster-follow'(context, options) {
    const fallback = requireBody(context, 'booster-follow');
    let body = fallback;
    if (context.targetBody) {
      body = context.targetBody;
    } else if (options.targetBodyId !== undefined) {
      body = context.bodies?.get?.(options.targetBodyId);
      if (!body) fail('unknown_body', `booster-follow: no body "${options.targetBodyId}" in context.bodies`);
    }
    const frame = bodyFrame(body);
    const position = offset(
      body.r,
      [frame.forward, -(options.distanceM ?? 300)],
      [frame.up, options.heightM ?? 70],
    );
    return renderPose(context, position, body.r, frame.up, options.fovDeg ?? 46);
  },

  /** On the vehicle: a body-frame offset looking along the nose (+Z). */
  onboard(context, options) {
    const body = requireBody(context, 'onboard');
    const frame = bodyFrame(body);
    const offsetM = options.offsetM ?? Float64Array.of(0, -3, 26);
    if (!isVec3(offsetM)) fail('bad_offset', 'onboard: offsetM must be 3 finite numbers');
    const local = body.q && body.q.length === 4 ? quat.rotate(new Float64Array(3), body.q, offsetM) : Float64Array.from(offsetM);
    const position = offset(body.r, [local, 1]);
    const nose = body.q && body.q.length === 4 ? quat.rotate(new Float64Array(3), body.q, BODY_NOSE) : frame.forward;
    const target = offset(position, [nose, options.lookAheadM ?? 600]);
    const up = body.q && body.q.length === 4 ? quat.rotate(new Float64Array(3), body.q, Y_AXIS) : frame.up;
    return renderPose(context, position, target, up, options.fovDeg ?? 65);
  },

  /** Ground tracking camera on a site, looking at the body. */
  ground(context, options) {
    const body = requireBody(context, 'ground');
    const site = requireSite(context, 'ground');
    const position = offset(
      site.position,
      [site.east, options.eastM ?? 0],
      [site.north, options.northM ?? 0],
      [site.up, options.heightM ?? 10],
    );
    return renderPose(context, position, body.r, site.up, options.fovDeg ?? 38);
  },

  /** Low camera on a droneship deck, wide field so the whole approach stays in frame. */
  droneship(context, options) {
    const body = requireBody(context, 'droneship');
    const site = requireSite(context, 'droneship');
    const position = offset(
      site.position,
      [site.east, options.eastM ?? 26],
      [site.north, options.northM ?? -12],
      [site.up, options.heightM ?? 7],
    );
    return renderPose(context, position, body.r, site.up, options.fovDeg ?? 62);
  },

  /** Planet-scale view: a high camera looking down at the focused body. */
  orbit(context, options) {
    const body = requireBody(context, 'orbit');
    const frame = bodyFrame(body);
    const distanceM = options.distanceM ?? 3 * EARTH.meanRadius;
    if (!(typeof distanceM === 'number' && Number.isFinite(distanceM) && distanceM > 0)) {
      fail('bad_distance', 'orbit: distanceM must be a finite number > 0');
    }
    const azimuth = options.azimuthRad ?? 0.6;
    const elevation = options.elevationRad ?? 0.45;
    const ce = Math.cos(elevation);
    const direction = offset(
      Float64Array.of(0, 0, 0),
      [frame.east, ce * Math.cos(azimuth)],
      [frame.north, ce * Math.sin(azimuth)],
      [frame.up, Math.sin(elevation)],
    );
    const position = offset(body.r, [direction, distanceM]);
    return renderPose(context, position, body.r, frame.up, options.fovDeg ?? 40);
  },

  /** Caller-supplied pose (mouse/keyboard orbit, saved layouts). */
  free(context) {
    const camera = context.free;
    if (!camera || !isVec3(camera.position) || !isVec3(camera.target) || !isVec3(camera.up)) {
      fail('bad_free', 'free rig needs context.free = { position, target, up } in ECI');
    }
    return renderPose(context, Float64Array.from(camera.position), Float64Array.from(camera.target), Float64Array.from(camera.up), camera.fovDeg ?? 50);
  },

  /** Slow orbit around the body; the caller advances `phaseRad` (deterministic, no clock here). */
  cinematic(context, options) {
    const body = requireBody(context, 'cinematic');
    const frame = bodyFrame(body);
    const phase = options.phaseRad ?? context.timeS ?? 0;
    if (!Number.isFinite(phase)) fail('bad_phase', 'cinematic: phaseRad must be finite');
    const distanceM = options.distanceM ?? 160;
    const elevation = options.elevationRad ?? 0.22;
    const ce = Math.cos(elevation);
    const direction = offset(
      Float64Array.of(0, 0, 0),
      [frame.east, ce * Math.cos(phase)],
      [frame.north, ce * Math.sin(phase)],
      [frame.up, Math.sin(elevation)],
    );
    const position = offset(body.r, [direction, distanceM]);
    return renderPose(context, position, body.r, frame.up, options.fovDeg ?? 45);
  },
};

/**
 * Pose for one rig in render space.
 * @param {string} rigId  one of CAMERA_RIG_IDS
 * @param {object} context  { focus, body, bodies?, site?, targetBody?, free?, timeS? }
 * @param {object} [options]  rig tuning (distanceM, heightM, fovDeg, ...)
 */
export function rigPose(rigId, context = {}, options = {}) {
  if (!Object.hasOwn(RIG_COMPUTE, rigId)) {
    fail('unknown_rig', `unknown camera rig "${String(rigId)}"; known: ${CAMERA_RIG_IDS.join(', ')}`);
  }
  if (context === null || typeof context !== 'object') fail('bad_context', 'context must be an object');
  if (options === null || typeof options !== 'object') fail('bad_options', 'options must be an object');
  return RIG_COMPUTE[rigId](context, options);
}

/** Rig ids and their display labels, for menus. */
export function cameraRigLabels() {
  return Object.freeze(Object.fromEntries(CAMERA_RIG_IDS.map((id) => [id, CAMERA_RIG_INFO[id].label])));
}

/**
 * Apply a pose to a THREE camera (or any object with position/up vectors and lookAt).
 * The camera keeps its projection unless the pose names a different fov.
 */
export function applyCameraPose(camera, pose) {
  if (!camera || !camera.position || typeof camera.position.set !== 'function' || typeof camera.lookAt !== 'function') {
    fail('bad_camera', 'applyCameraPose needs a camera with position, up and lookAt');
  }
  if (!pose || !isVec3(pose.position) || !isVec3(pose.target)) fail('bad_pose', 'pose needs position and target');
  camera.position.set(pose.position[0], pose.position[1], pose.position[2]);
  if (camera.up && typeof camera.up.set === 'function') camera.up.set(pose.up[0], pose.up[1], pose.up[2]);
  if (typeof pose.fovDeg === 'number' && Number.isFinite(pose.fovDeg) && 'fov' in camera && Math.abs(camera.fov - pose.fovDeg) > 1e-9) {
    camera.fov = pose.fovDeg;
    camera.updateProjectionMatrix?.();
  }
  camera.lookAt(pose.target[0], pose.target[1], pose.target[2]);
  return camera;
}
