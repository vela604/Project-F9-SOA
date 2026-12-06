// Floating origin (S16, Plan §9.3).
//
// Rendering happens relative to a focus point (normally the followed body's centre of mass), so a
// vehicle on the pad and a vehicle in a 200 km orbit are both drawn within a few hundred metres of
// the origin. All positions in THREE are then float32-safe; the simulation's Float64 ECI state is
// never rounded. This module is pure math: no THREE, no DOM, so it can be tested headless.
//
// Convention: render position = world ECI position - focus ECI position. The focus itself is the
// render origin. Rotations are untouched (a floating origin translates only).

export class FloatingOriginError extends Error {
  constructor(code, message) {
    super(`floatingOrigin: ${message}`);
    this.name = 'FloatingOriginError';
    this.code = code;
  }
}
const fail = (code, message) => {
  throw new FloatingOriginError(code, message);
};

const isVec3 = (v) => (Array.isArray(v) || ArrayBuffer.isView(v)) && v.length === 3 && Array.from(v).every((x) => typeof x === 'number' && Number.isFinite(x));

/**
 * A focus-relative frame.
 * @param {ArrayLike<number>} [focus=[0,0,0]] initial focus in world ECI [m]
 */
export function createFloatingOrigin(focus = [0, 0, 0]) {
  if (!isVec3(focus)) fail('bad_focus', 'focus must be 3 finite numbers');
  const f = Float64Array.from(focus);
  return Object.freeze({
    /** The current focus point (live array; do not mutate). */
    focus: f,
    /** Re-centre on a world point. */
    setFocus(point) {
      if (!isVec3(point)) fail('bad_focus', 'focus must be 3 finite numbers');
      f.set(point);
      return f;
    },
    /** World ECI position -> render position. `out` may alias `rWorld`. */
    toRender(out, rWorld) {
      if (!isVec3(rWorld)) fail('bad_position', 'world position must be 3 finite numbers');
      out[0] = rWorld[0] - f[0];
      out[1] = rWorld[1] - f[1];
      out[2] = rWorld[2] - f[2];
      return out;
    },
    /** Render position -> world ECI position. */
    toWorld(out, rRender) {
      if (!isVec3(rRender)) fail('bad_position', 'render position must be 3 finite numbers');
      out[0] = rRender[0] + f[0];
      out[1] = rRender[1] + f[1];
      out[2] = rRender[2] + f[2];
      return out;
    },
    /** World distance from the focus [m]. */
    distance(rWorld) {
      if (!isVec3(rWorld)) fail('bad_position', 'world position must be 3 finite numbers');
      return Math.hypot(rWorld[0] - f[0], rWorld[1] - f[1], rWorld[2] - f[2]);
    },
  });
}

/** Pick a focus point from a body map and an optional body id (default: the first body). */
export function focusPointOf(bodies, bodyId = null) {
  if (!bodies || typeof bodies.get !== 'function') fail('bad_bodies', 'bodies must be a Map');
  const body = bodyId === null ? bodies.values().next().value : bodies.get(bodyId);
  if (!body) fail('unknown_body', `no body "${String(bodyId)}" to focus on`);
  return body.r;
}
