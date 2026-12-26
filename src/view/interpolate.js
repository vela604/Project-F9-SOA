/**
 * ZADS-6A: epoch-safe, zero-allocation FrameSnapshot interpolation.
 * Imports only the fixed frame layout.
 */

import {
  BODY_STRIDE,
  ENGINE_STRIDE,
  FRAME_FLOATS,
  MAX_BODIES,
  MAX_ENGINES,
  OFFSETS,
} from './snapshot-layout.js';

const TWO_PI = Math.PI * 2;

/** Shortest signed angular delta from a0 to a1, wrapped to [-pi, pi]. */
export function wrapDeltaAngle(a0, a1) {
  let d = (a1 - a0) % TWO_PI;
  if (d > Math.PI) d -= TWO_PI;
  else if (d < -Math.PI) d += TWO_PI;
  return d;
}

/** Normalized linear quaternion interpolation taking the shortest hemisphere. */
export function nlerpHemisphere(outQ, q0, q1, alpha) {
  const a = alpha <= 0 ? 0 : (alpha >= 1 ? 1 : alpha);
  const dot = q0[0] * q1[0] + q0[1] * q1[1] + q0[2] * q1[2] + q0[3] * q1[3];
  const s = dot < 0 ? -1 : 1;
  const w = q0[0] + (s * q1[0] - q0[0]) * a;
  const x = q0[1] + (s * q1[1] - q0[1]) * a;
  const y = q0[2] + (s * q1[2] - q0[2]) * a;
  const z = q0[3] + (s * q1[3] - q0[3]) * a;
  const inv = Math.hypot(w, x, y, z);
  if (inv > 1e-12) {
    outQ[0] = w / inv; outQ[1] = x / inv; outQ[2] = y / inv; outQ[3] = z / inv;
  } else {
    outQ[0] = 1; outQ[1] = 0; outQ[2] = 0; outQ[3] = 0;
  }
  return outQ;
}

/** Reusable output structure for interpolateFrameSnapshots (zero per-call allocation). */
export function createInterpolatedFrame() {
  const bodies = [];
  for (let i = 0; i < MAX_BODIES; i += 1) {
    bodies.push({
      r: new Float64Array(3),
      v: new Float64Array(3),
      q: new Float64Array(4),
      w: new Float64Array(3),
    });
  }
  const engines = [];
  for (let i = 0; i < MAX_ENGINES; i += 1) {
    engines.push({ throttle: 0, gimbalY: 0, gimbalZ: 0 });
  }
  return {
    bodies,
    scalars: {
      alt: 0,
      airspeed: 0,
      mach: 0,
      qbar: 0,
      pAmb: 0,
      rho: 0,
      legFrac: 0,
      contact: 0,
      finAngle: new Float64Array(4),
    },
    engines,
    theta: 0,
    snapped: false,
  };
}

const _q0 = new Float64Array(4);
const _q1 = new Float64Array(4);

function copyCurr(out, currF64) {
  out.theta = currF64[OFFSETS.THETA];
  const bodyCount = Math.max(0, Math.min(MAX_BODIES, Math.trunc(currF64[OFFSETS.BODY_COUNT])));
  for (let i = 0; i < MAX_BODIES; i += 1) {
    const body = out.bodies[i];
    if (i < bodyCount) {
      const base = OFFSETS.BODIES + i * BODY_STRIDE;
      body.r[0] = currF64[base + 0]; body.r[1] = currF64[base + 1]; body.r[2] = currF64[base + 2];
      body.v[0] = currF64[base + 3]; body.v[1] = currF64[base + 4]; body.v[2] = currF64[base + 5];
      body.q[0] = currF64[base + 6]; body.q[1] = currF64[base + 7]; body.q[2] = currF64[base + 8]; body.q[3] = currF64[base + 9];
      body.w[0] = currF64[base + 10]; body.w[1] = currF64[base + 11]; body.w[2] = currF64[base + 12];
    } else {
      body.r.fill(0); body.v.fill(0); body.q.fill(0); body.w.fill(0);
    }
  }
  const scalars = out.scalars;
  scalars.alt = currF64[OFFSETS.ALT];
  scalars.airspeed = currF64[OFFSETS.AIRSPEED];
  scalars.mach = currF64[OFFSETS.MACH];
  scalars.qbar = currF64[OFFSETS.QBAR];
  scalars.pAmb = currF64[OFFSETS.P_AMB];
  scalars.rho = currF64[OFFSETS.RHO];
  scalars.legFrac = currF64[OFFSETS.LEG_FRAC];
  scalars.contact = currF64[OFFSETS.CONTACT];
  scalars.finAngle[0] = currF64[OFFSETS.FIN_0];
  scalars.finAngle[1] = currF64[OFFSETS.FIN_1];
  scalars.finAngle[2] = currF64[OFFSETS.FIN_2];
  scalars.finAngle[3] = currF64[OFFSETS.FIN_3];
  for (let i = 0; i < MAX_ENGINES; i += 1) {
    const engine = out.engines[i];
    const base = OFFSETS.ENGINES + i * ENGINE_STRIDE;
    engine.throttle = currF64[base + 0];
    engine.gimbalY = currF64[base + 1];
    engine.gimbalZ = currF64[base + 2];
  }
}

/** Interpolate prev -> curr into the reusable out frame, snapping on epoch/topology change. */
export function interpolateFrameSnapshots(out, prevF64, currF64, alpha) {
  if (!currF64 || typeof currF64.length !== 'number' || currF64.length < FRAME_FLOATS) {
    throw new RangeError(`interpolateFrameSnapshots: curr frame must have at least ${FRAME_FLOATS} floats`);
  }
  const sameEpoch = Boolean(prevF64)
    && prevF64.length >= FRAME_FLOATS
    && prevF64[OFFSETS.EPOCH] === currF64[OFFSETS.EPOCH]
    && prevF64[OFFSETS.BODY_COUNT] === currF64[OFFSETS.BODY_COUNT];

  if (!sameEpoch) {
    out.snapped = true;
    copyCurr(out, currF64);
    return out;
  }

  out.snapped = false;
  const a = typeof alpha === 'number' && Number.isFinite(alpha)
    ? (alpha <= 0 ? 0 : (alpha >= 1 ? 1 : alpha))
    : 0;
  out.theta = prevF64[OFFSETS.THETA] + a * wrapDeltaAngle(prevF64[OFFSETS.THETA], currF64[OFFSETS.THETA]);

  const bodyCount = Math.max(0, Math.min(MAX_BODIES, Math.trunc(currF64[OFFSETS.BODY_COUNT])));
  for (let i = 0; i < MAX_BODIES; i += 1) {
    const body = out.bodies[i];
    if (i < bodyCount) {
      const base = OFFSETS.BODIES + i * BODY_STRIDE;
      for (let k = 0; k < 3; k += 1) {
        body.r[k] = prevF64[base + k] + (currF64[base + k] - prevF64[base + k]) * a;
        body.v[k] = prevF64[base + 3 + k] + (currF64[base + 3 + k] - prevF64[base + 3 + k]) * a;
        body.w[k] = prevF64[base + 10 + k] + (currF64[base + 10 + k] - prevF64[base + 10 + k]) * a;
      }
      for (let k = 0; k < 4; k += 1) {
        _q0[k] = prevF64[base + 6 + k];
        _q1[k] = currF64[base + 6 + k];
      }
      nlerpHemisphere(body.q, _q0, _q1, a);
    } else {
      body.r.fill(0); body.v.fill(0); body.q.fill(0); body.w.fill(0);
    }
  }

  const scalars = out.scalars;
  scalars.alt = prevF64[OFFSETS.ALT] + (currF64[OFFSETS.ALT] - prevF64[OFFSETS.ALT]) * a;
  scalars.airspeed = prevF64[OFFSETS.AIRSPEED] + (currF64[OFFSETS.AIRSPEED] - prevF64[OFFSETS.AIRSPEED]) * a;
  scalars.mach = prevF64[OFFSETS.MACH] + (currF64[OFFSETS.MACH] - prevF64[OFFSETS.MACH]) * a;
  scalars.qbar = prevF64[OFFSETS.QBAR] + (currF64[OFFSETS.QBAR] - prevF64[OFFSETS.QBAR]) * a;
  scalars.pAmb = prevF64[OFFSETS.P_AMB] + (currF64[OFFSETS.P_AMB] - prevF64[OFFSETS.P_AMB]) * a;
  scalars.rho = prevF64[OFFSETS.RHO] + (currF64[OFFSETS.RHO] - prevF64[OFFSETS.RHO]) * a;
  scalars.legFrac = prevF64[OFFSETS.LEG_FRAC] + (currF64[OFFSETS.LEG_FRAC] - prevF64[OFFSETS.LEG_FRAC]) * a;
  scalars.contact = currF64[OFFSETS.CONTACT];
  for (let k = 0; k < 4; k += 1) {
    const off = OFFSETS.FIN_0 + k;
    scalars.finAngle[k] = prevF64[off] + (currF64[off] - prevF64[off]) * a;
  }

  for (let i = 0; i < MAX_ENGINES; i += 1) {
    const engine = out.engines[i];
    const base = OFFSETS.ENGINES + i * ENGINE_STRIDE;
    engine.throttle = prevF64[base + 0] + (currF64[base + 0] - prevF64[base + 0]) * a;
    engine.gimbalY = prevF64[base + 1] + (currF64[base + 1] - prevF64[base + 1]) * a;
    engine.gimbalZ = prevF64[base + 2] + (currF64[base + 2] - prevF64[base + 2]) * a;
  }
  return out;
}
