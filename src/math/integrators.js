// Fixed-step integrators on Float64Array state vectors, allocation-free in the hot path.
//
// Derivative callbacks have the form  f(t, y, dydt)  and WRITE the derivative into dydt.
// State may pack several things (r, v, q, omega, ...). Quaternions inside a packed state
// drift off unit length; call renormalizeQuats(y, offsets) after each step.
//
//   const ws = createWorkspace(y.length);       // once
//   rk4(f, t, y, h, ws);                        // y advanced in place

const HALF = 0.5;
const SIXTH = 1 / 6;

/** Scratch buffers for rk4() / euler() on state vectors of length n. */
export function createWorkspace(n) {
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`createWorkspace: bad length ${n}`);
  return {
    n,
    k1: new Float64Array(n),
    k2: new Float64Array(n),
    k3: new Float64Array(n),
    k4: new Float64Array(n),
    tmp: new Float64Array(n),
  };
}

function checkWorkspace(ws, y) {
  if (ws.n !== y.length) {
    throw new RangeError(`integrator workspace length ${ws.n} != state length ${y.length}`);
  }
}

/** Classical 4th-order Runge-Kutta step. Writes the new state to `out` (default: in place). */
export function rk4(f, t, y, h, ws, out = y) {
  checkWorkspace(ws, y);
  const { n, k1, k2, k3, k4, tmp } = ws;
  const hh = h * HALF;
  f(t, y, k1);
  for (let i = 0; i < n; i += 1) tmp[i] = y[i] + hh * k1[i];
  f(t + hh, tmp, k2);
  for (let i = 0; i < n; i += 1) tmp[i] = y[i] + hh * k2[i];
  f(t + hh, tmp, k3);
  for (let i = 0; i < n; i += 1) tmp[i] = y[i] + h * k3[i];
  f(t + h, tmp, k4);
  const hs = h * SIXTH;
  for (let i = 0; i < n; i += 1) {
    out[i] = y[i] + hs * (k1[i] + 2 * k2[i] + 2 * k3[i] + k4[i]);
  }
  return out;
}

/** Bind f and a state length once: returns step(t, y, h, out = y). */
export function createRk4(f, n) {
  const ws = createWorkspace(n);
  return (t, y, h, out = y) => rk4(f, t, y, h, ws, out);
}

/** Explicit Euler (reference / testing; first order). */
export function euler(f, t, y, h, ws, out = y) {
  checkWorkspace(ws, y);
  f(t, y, ws.k1);
  for (let i = 0; i < ws.n; i += 1) out[i] = y[i] + h * ws.k1[i];
  return out;
}

/**
 * Semi-implicit (symplectic) Euler for x'' = a. In place on x and v:
 *   v += a dt ; x += v dt   (uses the UPDATED v).
 * `a` is the acceleration at the current state.
 */
export function semiImplicitEuler(x, v, a, dt) {
  for (let i = 0; i < x.length; i += 1) {
    v[i] += a[i] * dt;
    x[i] += v[i] * dt;
  }
}

/**
 * Velocity-Verlet for x'' = accel(x). In place on x, v and a (a = acceleration at x on entry
 * and on exit). `accel(x, out)` writes the acceleration; aNew is a scratch buffer.
 * Valid for position-dependent forces only (no velocity dependence).
 */
export function velocityVerlet(accel, x, v, a, dt, aNew) {
  const n = x.length;
  const half = HALF * dt * dt;
  for (let i = 0; i < n; i += 1) x[i] += v[i] * dt + a[i] * half;
  accel(x, aNew);
  const hd = HALF * dt;
  for (let i = 0; i < n; i += 1) {
    v[i] += (a[i] + aNew[i]) * hd;
    a[i] = aNew[i];
  }
}

/**
 * Renormalise the quaternions packed in y at each offset (each occupies y[o..o+3]).
 * Works in place without allocating (no subarray views). Throws on a zero or non-finite
 * quaternion: in an integrator state that is a failed run, not something to rescue.
 */
export function renormalizeQuats(y, offsets) {
  for (let i = 0; i < offsets.length; i += 1) {
    const o = offsets[i];
    if (!(o >= 0 && o + 4 <= y.length && Number.isInteger(o))) {
      throw new RangeError(`renormalizeQuats: bad offset ${o} for state length ${y.length}`);
    }
    const n = Math.sqrt(y[o] * y[o] + y[o + 1] * y[o + 1] + y[o + 2] * y[o + 2] + y[o + 3] * y[o + 3]);
    if (!(n > 0) || !Number.isFinite(n)) {
      throw new RangeError(`renormalizeQuats: cannot normalise quaternion at offset ${o}`);
    }
    const k = 1 / n;
    y[o] *= k;
    y[o + 1] *= k;
    y[o + 2] *= k;
    y[o + 3] *= k;
  }
  return y;
}
