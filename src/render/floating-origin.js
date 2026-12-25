/**
 * S16 floating origin: the double-precision bridge between the physics frame and Three.js.
 *
 * Physics (`src/sim`) is right-handed ECI: +Z is the North Pole, +X the Vernal Equinox, +Y +90 deg RA.
 * Three.js is right-handed Y-up. The exact change of basis is Rx(-90 deg):
 *
 *   (x, y, z)_three = (xEci - ox, zEci - oz, -(yEci - oy))
 *
 * Subtracting the origin in Float64 *before* the caller writes to a Float32 Vector3 keeps orbital
 * scenes free of mesh jitter. The matching attitude quaternion (in the physics [w, x, y, z] order)
 * is Q_ECI_TO_THREE = [sqrt(1/2), -sqrt(1/2), 0, 0]; `eciQuatToRenderQuat` writes the result in the
 * Three.js [x, y, z, w] order.
 *
 * This module never touches Three.js so it can be unit-tested with zero dependencies.
 */

import * as quat from '../math/quat.js';
import { ecefToGeodetic, eciToEcef } from '../frames/frames.js';

/** Rotation ECI -> Three.js Y-up, in the physics quaternion order [w, x, y, z]. */
export const Q_ECI_TO_THREE = Object.freeze([Math.SQRT1_2, -Math.SQRT1_2, 0, 0]);

const _q = new Float64Array(4);
const _ecef = new Float64Array(3);
const _lla = new Float64Array(3);
const _upEci = new Float64Array(3);
const _eastEci = new Float64Array(3);
const _northEci = new Float64Array(3);

const isFinite3 = (v) => (Array.isArray(v) || ArrayBuffer.isView(v))
  && v.length === 3
  && Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);

function requireOut(out, length, where) {
  if (!Array.isArray(out) && !ArrayBuffer.isView(out)) throw new TypeError(`${where}: out must be an array or typed array`);
  if (out.length !== length) throw new RangeError(`${where}: out must have length ${length}`);
}

/**
 * Create a floating origin. `origin` is the current origin in ECI metres (Float64).
 * @param {number[]|Float64Array} [initialEci=[0,0,0]]
 */
export function createFloatingOrigin(initialEci = [0, 0, 0]) {
  if (!isFinite3(initialEci)) throw new RangeError('createFloatingOrigin: initialEci must be 3 finite numbers');
  const origin = new Float64Array(3);

  function setOrigin(rEci) {
    if (!isFinite3(rEci)) throw new RangeError('floatingOrigin.setOrigin: rEci must be 3 finite numbers');
    origin[0] = rEci[0];
    origin[1] = rEci[1];
    origin[2] = rEci[2];
    return origin;
  }

  /** ECI position -> render position relative to the current origin (Float64, then safe for Float32). */
  function eciToRenderPos(out, rEci) {
    requireOut(out, 3, 'floatingOrigin.eciToRenderPos');
    if (!isFinite3(rEci)) throw new RangeError('floatingOrigin.eciToRenderPos: rEci must be 3 finite numbers');
    out[0] = rEci[0] - origin[0];
    out[2] = -(rEci[1] - origin[1]);
    out[1] = rEci[2] - origin[2];
    return out;
  }

  /** ECI free vector -> render direction (no origin translation). */
  function eciDirToRenderDir(out, dEci) {
    requireOut(out, 3, 'floatingOrigin.eciDirToRenderDir');
    if (!isFinite3(dEci)) throw new RangeError('floatingOrigin.eciDirToRenderDir: dEci must be 3 finite numbers');
    out[0] = dEci[0];
    out[1] = dEci[2];
    out[2] = -dEci[1];
    return out;
  }

  /**
   * Physics attitude (body -> ECI, [w, x, y, z]) -> Three.js quaternion [x, y, z, w].
   * `out` may be a plain Array or a Float64Array.
   */
  function eciQuatToRenderQuat(out, qEci) {
    requireOut(out, 4, 'floatingOrigin.eciQuatToRenderQuat');
    if (!qEci || qEci.length !== 4 || !Number.isFinite(qEci[0]) || !Number.isFinite(qEci[1]) || !Number.isFinite(qEci[2]) || !Number.isFinite(qEci[3])) {
      throw new RangeError('floatingOrigin.eciQuatToRenderQuat: qEci must be [w, x, y, z]');
    }
    quat.multiply(_q, Q_ECI_TO_THREE, qEci);
    out[0] = _q[1];
    out[1] = _q[2];
    out[2] = _q[3];
    out[3] = _q[0];
    return out;
  }

  /**
   * Exact WGS84 geodetic Up at `rEci`, rotated into render axes (unit vector). Used for horizon
   * alignment, ocean/pad orientation and camera up hints.
   * @param {number[]|Float64Array} out
   * @param {number[]|Float64Array} rEci
   * @param {number} theta  Earth rotation angle at the same tick [rad]
   */
  function localUpRender(out, rEci, theta) {
    requireOut(out, 3, 'floatingOrigin.localUpRender');
    if (!isFinite3(rEci)) throw new RangeError('floatingOrigin.localUpRender: rEci must be 3 finite numbers');
    if (!Number.isFinite(theta)) throw new RangeError('floatingOrigin.localUpRender: theta must be finite');
    eciToEcef(_ecef, rEci, theta);
    ecefToGeodetic(_lla, _ecef);
    const lat = _lla[0];
    const lonEci = _lla[1] + theta;
    const cl = Math.cos(lat);
    _upEci[0] = cl * Math.cos(lonEci);
    _upEci[1] = cl * Math.sin(lonEci);
    _upEci[2] = Math.sin(lat);
    return eciDirToRenderDir(out, _upEci);
  }

  function localEnuRender(eastOut, northOut, upOut, rEci, theta) {
    requireOut(eastOut, 3, 'floatingOrigin.localEnuRender(east)');
    requireOut(northOut, 3, 'floatingOrigin.localEnuRender(north)');
    requireOut(upOut, 3, 'floatingOrigin.localEnuRender(up)');
    if (!isFinite3(rEci)) throw new RangeError('floatingOrigin.localEnuRender: rEci must be 3 finite numbers');
    if (!Number.isFinite(theta)) throw new RangeError('floatingOrigin.localEnuRender: theta must be finite');
    eciToEcef(_ecef, rEci, theta);
    ecefToGeodetic(_lla, _ecef);
    const lat = _lla[0];
    const lonEci = _lla[1] + theta;
    const cl = Math.cos(lat);
    const sl = Math.sin(lat);
    const cL = Math.cos(lonEci);
    const sL = Math.sin(lonEci);
    _eastEci[0] = -sL;
    _eastEci[1] = cL;
    _eastEci[2] = 0;
    _northEci[0] = -sl * cL;
    _northEci[1] = -sl * sL;
    _northEci[2] = cl;
    _upEci[0] = cl * cL;
    _upEci[1] = cl * sL;
    _upEci[2] = sl;
    eciDirToRenderDir(eastOut, _eastEci);
    eciDirToRenderDir(northOut, _northEci);
    eciDirToRenderDir(upOut, _upEci);
    return upOut;
  }

  setOrigin(initialEci);

  return Object.freeze({ origin, setOrigin, eciToRenderPos, eciDirToRenderDir, eciQuatToRenderQuat, localUpRender, localEnuRender });
}
