// Table lookup for coefficient tables (Cd(Mach), Cd(Mach, alpha), atmosphere layers, ...).
// Tables are validated once at creation; lookups allocate nothing.
//   1D: piecewise linear. mode 'clamp' (default) holds the end values outside the range;
//       mode 'linear' extrapolates the end segments.
//   2D: bilinear on a rectangular grid, clamped on both axes. values[i][j] is at (xs[i], ys[j]).
// A NaN input gives NaN (the run's NaN guard catches it); nothing is silently clamped to a number.

export function clamp(x, lo, hi) {
  return x < lo ? lo : x > hi ? hi : x;
}

export function lerp(a, b, t) {
  return a + (b - a) * t;
}

/** Fraction of [a, b] at which x lies (unclamped). */
export function inverseLerp(a, b, x) {
  return (x - a) / (b - a);
}

/** Smooth 0..1 ramp between edges e0 < e1. */
export function smoothstep(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

function checkAxis(name, xs) {
  if (!xs || xs.length < 1) throw new RangeError(`${name}: need at least one breakpoint`);
  for (let i = 0; i < xs.length; i += 1) {
    if (!Number.isFinite(xs[i])) throw new RangeError(`${name}: breakpoint ${i} is not finite`);
    if (i > 0 && !(xs[i] > xs[i - 1])) {
      throw new RangeError(`${name}: breakpoints must be strictly increasing (index ${i})`);
    }
  }
}

/**
 * Index i in [0, n-2] with xs[i] <= x < xs[i+1] (binary search), clamped to the ends.
 * For a single-point axis returns 0.
 */
export function findInterval(xs, x) {
  const n = xs.length;
  if (n < 2 || x <= xs[0]) return 0;
  if (x >= xs[n - 1]) return n - 2;
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
    if (xs[mid] <= x) lo = mid;
    else hi = mid;
  }
  return lo;
}

export function createTable1D(xs, ys) {
  checkAxis('createTable1D', xs);
  if (!ys || ys.length !== xs.length) {
    throw new RangeError('createTable1D: xs and ys must have the same length');
  }
  for (let i = 0; i < ys.length; i += 1) {
    if (!Number.isFinite(ys[i])) throw new RangeError(`createTable1D: value ${i} is not finite`);
  }
  return Object.freeze({ xs: Float64Array.from(xs), ys: Float64Array.from(ys), n: xs.length });
}

function checkMode(mode) {
  if (mode !== 'clamp' && mode !== 'linear') {
    throw new RangeError(`interp: mode must be 'clamp' or 'linear', got '${mode}'`);
  }
}

/** Value at x. mode: 'clamp' (default) or 'linear' (extrapolate end segments). NaN x -> NaN. */
export function interp1D(table, x, mode = 'clamp') {
  checkMode(mode);
  const { xs, ys, n } = table;
  if (Number.isNaN(x)) return NaN;
  if (n === 1) return ys[0];
  if (mode === 'clamp') {
    if (x <= xs[0]) return ys[0];
    if (x >= xs[n - 1]) return ys[n - 1];
  }
  const i = findInterval(xs, x);
  const t = (x - xs[i]) / (xs[i + 1] - xs[i]);
  return ys[i] + (ys[i + 1] - ys[i]) * t;
}

/** Slope dy/dx of the segment containing x (0 outside the range in clamp mode). */
export function slope1D(table, x, mode = 'clamp') {
  checkMode(mode);
  const { xs, ys, n } = table;
  if (Number.isNaN(x)) return NaN;
  if (n === 1) return 0;
  if (mode === 'clamp' && (x < xs[0] || x > xs[n - 1])) return 0;
  const i = findInterval(xs, x);
  return (ys[i + 1] - ys[i]) / (xs[i + 1] - xs[i]);
}

/** values: array of rows, values[i][j] at (xs[i], ys[j]). */
export function createTable2D(xs, ys, values) {
  checkAxis('createTable2D x', xs);
  checkAxis('createTable2D y', ys);
  if (!values || values.length !== xs.length) {
    throw new RangeError('createTable2D: values must have one row per x breakpoint');
  }
  const nx = xs.length;
  const ny = ys.length;
  const z = new Float64Array(nx * ny);
  for (let i = 0; i < nx; i += 1) {
    if (values[i].length !== ny) {
      throw new RangeError(`createTable2D: row ${i} must have ${ny} values`);
    }
    for (let j = 0; j < ny; j += 1) {
      if (!Number.isFinite(values[i][j])) {
        throw new RangeError(`createTable2D: value [${i}][${j}] is not finite`);
      }
      z[i * ny + j] = values[i][j];
    }
  }
  return Object.freeze({ xs: Float64Array.from(xs), ys: Float64Array.from(ys), z, nx, ny });
}

/** Bilinear lookup, clamped on both axes. */
export function interp2D(table, x, y) {
  const { xs, ys, z, nx, ny } = table;
  // Checked explicitly: on a one-point axis the weight is forced to 0 and would hide the NaN.
  if (Number.isNaN(x) || Number.isNaN(y)) return NaN;
  const cx = clamp(x, xs[0], xs[nx - 1]);
  const cy = clamp(y, ys[0], ys[ny - 1]);
  const i = findInterval(xs, cx);
  const j = findInterval(ys, cy);
  const i1 = nx === 1 ? 0 : i + 1;
  const j1 = ny === 1 ? 0 : j + 1;
  const tx = nx === 1 ? 0 : (cx - xs[i]) / (xs[i1] - xs[i]);
  const ty = ny === 1 ? 0 : (cy - ys[j]) / (ys[j1] - ys[j]);
  const z00 = z[i * ny + j];
  const z01 = z[i * ny + j1];
  const z10 = z[i1 * ny + j];
  const z11 = z[i1 * ny + j1];
  const a = z00 + (z01 - z00) * ty;
  const b = z10 + (z11 - z10) * ty;
  return a + (b - a) * tx;
}
