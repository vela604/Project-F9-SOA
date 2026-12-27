/**
 * Render-only sub-tick interpolation. The earth, pad and scenery are drawn at the tick's rotation
 * angle, so bodies advance by their EARTH-RELATIVE velocity (v - omega x r) only: a rocket on the
 * pad stays put, and vehicle meshes, floating origin and camera targets all move together.
 */
import { EARTH } from '../config/constants.js';

/** Add the interpolation offset of `body` to `out` (ECI, metres). `body` is never mutated. */
export function addRenderInterp(out, body, accS) {
  const r = body?.r;
  const v = body?.v;
  if (!(accS > 0) || !r || !v) return out;
  const vx = v[0] + EARTH.omega * r[1];
  const vy = v[1] - EARTH.omega * r[0];
  const vz = v[2];
  if (!Number.isFinite(vx + vy + vz)) return out;
  out[0] += vx * accS;
  out[1] += vy * accS;
  out[2] += vz * accS;
  return out;
}
