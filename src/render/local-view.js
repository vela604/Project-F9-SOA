// Local view (S17, Plan §9.2): the close-in camera around the focused vehicle.
//
// Local view is a constrained orbit camera: it always looks at the focus point, swings around the
// local vertical (azimuth) and up/down (elevation), and its zoom is limited to a metre-scale range
// so a drag or a pinch cannot fling the camera to the planet or into the vehicle. The planet-scale
// camera is the orbit rig / planet view, not this one.
//
// Pure math: no THREE, no DOM. The caller maps pointer/wheel input to `orbit`/`zoomBy` and applies
// the pose with `applyCameraPose` (camera-rigs.js).

const Z_AXIS = Float64Array.of(0, 0, 1);
const X_AXIS = Float64Array.of(1, 0, 0);

export const LOCAL_VIEW_LIMITS = Object.freeze({
  minDistanceM: 12,
  maxDistanceM: 3000,
  minElevationRad: -1.35,
  maxElevationRad: 1.35,
});

export class LocalViewError extends Error {
  constructor(code, message) {
    super(`localView: ${message}`);
    this.name = 'LocalViewError';
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new LocalViewError(code, message);
};

const isVec3 = (v) =>
  (Array.isArray(v) || ArrayBuffer.isView(v)) &&
  v.length === 3 &&
  Array.from(v).every((x) => typeof x === 'number' && Number.isFinite(x));

const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));

function normalize(out, v, fallback) {
  const length = Math.hypot(v[0], v[1], v[2]);
  if (!(length > 0)) {
    out.set(fallback);
    return out;
  }
  out.set([v[0] / length, v[1] / length, v[2] / length]);
  return out;
}

function cross(out, a, b) {
  const x = a[1] * b[2] - a[2] * b[1];
  const y = a[2] * b[0] - a[0] * b[2];
  const z = a[0] * b[1] - a[1] * b[0];
  out.set([x, y, z]);
  return out;
}

/**
 * @param {object} [options]
 * @param {number} [options.distanceM]      start distance from the focus [m]
 * @param {number} [options.minDistanceM]   closest dolly-in [m]
 * @param {number} [options.maxDistanceM]   furthest dolly-out [m]
 * @param {number} [options.azimuthRad]     horizontal angle around the local vertical [rad]
 * @param {number} [options.elevationRad]   angle above the local horizon [rad]
 * @param {number} [options.fovDeg]
 */
export function createLocalView({
  distanceM = 140,
  minDistanceM = LOCAL_VIEW_LIMITS.minDistanceM,
  maxDistanceM = LOCAL_VIEW_LIMITS.maxDistanceM,
  azimuthRad = Math.PI * 0.75,
  elevationRad = 0.18,
  minElevationRad = LOCAL_VIEW_LIMITS.minElevationRad,
  maxElevationRad = LOCAL_VIEW_LIMITS.maxElevationRad,
  fovDeg = 50,
} = {}) {
  for (const [name, value] of Object.entries({ distanceM, minDistanceM, maxDistanceM, azimuthRad, elevationRad, minElevationRad, maxElevationRad })) {
    if (!isFiniteNumber(value)) fail('bad_option', `${name} must be finite, got ${String(value)}`);
  }
  if (!(minDistanceM > 0) || !(maxDistanceM >= minDistanceM)) fail('bad_limits', 'need 0 < minDistanceM <= maxDistanceM');
  if (!(maxElevationRad >= minElevationRad) || maxElevationRad - minElevationRad > Math.PI) {
    fail('bad_limits', 'need minElevationRad <= maxElevationRad with a span <= pi');
  }
  if (!isFiniteNumber(fovDeg) || fovDeg <= 0 || fovDeg >= 180) fail('bad_option', 'fovDeg must be in (0, 180)');

  let distance = clamp(distanceM, minDistanceM, maxDistanceM);
  let azimuth = azimuthRad;
  let elevation = clamp(elevationRad, minElevationRad, maxElevationRad);

  const view = {
    get distanceM() { return distance; },
    get azimuthRad() { return azimuth; },
    get elevationRad() { return elevation; },
    get fovDeg() { return fovDeg; },
    get limits() { return Object.freeze({ minDistanceM, maxDistanceM, minElevationRad, maxElevationRad }); },

    /** Set the camera distance; clamped to the zoom limits. Returns the distance used. */
    setDistance(value) {
      if (!isFiniteNumber(value)) fail('bad_distance', `distance must be finite, got ${String(value)}`);
      distance = clamp(value, minDistanceM, maxDistanceM);
      return distance;
    },
    /** Multiply the distance (wheel/pinch); clamped. Returns the distance used. */
    zoomBy(factor) {
      if (!isFiniteNumber(factor) || factor <= 0) fail('bad_zoom', 'zoom factor must be a finite number > 0');
      return view.setDistance(distance * factor);
    },
    /** Drag: swing around the vertical and raise/lower the camera; elevation is clamped. */
    orbit(deltaAzimuthRad, deltaElevationRad = 0) {
      if (!isFiniteNumber(deltaAzimuthRad) || !isFiniteNumber(deltaElevationRad)) {
        fail('bad_orbit', 'orbit deltas must be finite numbers [rad]');
      }
      azimuth = ((azimuth + deltaAzimuthRad) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
      elevation = clamp(elevation + deltaElevationRad, minElevationRad, maxElevationRad);
      return Object.freeze({ azimuthRad: azimuth, elevationRad: elevation });
    },
    reset() {
      distance = clamp(distanceM, minDistanceM, maxDistanceM);
      azimuth = azimuthRad;
      elevation = clamp(elevationRad, minElevationRad, maxElevationRad);
      return view;
    },
    snapshot() {
      return Object.freeze({ distanceM: distance, azimuthRad: azimuth, elevationRad: elevation });
    },
    restore(data) {
      if (!data || !isFiniteNumber(data.distanceM) || !isFiniteNumber(data.azimuthRad) || !isFiniteNumber(data.elevationRad)) {
        fail('bad_snapshot', 'restore needs { distanceM, azimuthRad, elevationRad }');
      }
      distance = clamp(data.distanceM, minDistanceM, maxDistanceM);
      azimuth = ((data.azimuthRad % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
      elevation = clamp(data.elevationRad, minElevationRad, maxElevationRad);
      return view;
    },
    /**
     * Camera pose in render space. `focus` is the render origin (the floating-origin point, usually
     * the followed body's centre of mass), so the target is the origin and the camera sits
     * `distance` metres along the orbit direction from it.
     * @param {{focus?: ArrayLike<number>, body?: object}} point
     */
    pose({ focus = null, body = null } = {}) {
      const point = focus ?? body?.r;
      if (!isVec3(point)) fail('bad_focus', 'pose needs focus (ECI [m]) or a body with r');
      const up = normalize(new Float64Array(3), point, Z_AXIS);
      const east = normalize(new Float64Array(3), cross(new Float64Array(3), Z_AXIS, up), X_AXIS);
      const north = cross(new Float64Array(3), up, east);
      const ce = Math.cos(elevation);
      const direction = Float64Array.of(
        ce * Math.cos(azimuth) * east[0] + ce * Math.sin(azimuth) * north[0] + Math.sin(elevation) * up[0],
        ce * Math.cos(azimuth) * east[1] + ce * Math.sin(azimuth) * north[1] + Math.sin(elevation) * up[1],
        ce * Math.cos(azimuth) * east[2] + ce * Math.sin(azimuth) * north[2] + Math.sin(elevation) * up[2],
      );
      return Object.freeze({
        position: Object.freeze([direction[0] * distance, direction[1] * distance, direction[2] * distance]),
        target: Object.freeze([0, 0, 0]),
        up: Object.freeze(Array.from(up)),
        fovDeg,
      });
    },
  };
  return Object.freeze(view);
}
