// Descriptive statistics on plain arrays / typed arrays. Inputs are never modified.
// Empty input throws (a silent NaN would hide a missing-data bug).

function need(xs, min, name) {
  if (!xs || xs.length < min) throw new RangeError(`${name}: need at least ${min} value(s)`);
}

/** Compensated (Kahan-Neumaier) sum. */
export function sum(xs) {
  let s = 0;
  let c = 0;
  for (let i = 0; i < xs.length; i += 1) {
    const x = xs[i];
    const t = s + x;
    c += Math.abs(s) >= Math.abs(x) ? s - t + x : x - t + s;
    s = t;
  }
  const total = s + c;
  // With an Infinity in the data the compensation term is NaN; the plain sum is then the answer
  // (+-Infinity, or NaN if the data really contained NaN or opposite infinities).
  return Number.isFinite(total) ? total : s;
}

export function mean(xs) {
  need(xs, 1, 'mean');
  return sum(xs) / xs.length;
}

/** Variance by two-pass algorithm. `sample` true: divide by n-1 (needs n >= 2). */
export function variance(xs, sample = true) {
  need(xs, sample ? 2 : 1, 'variance');
  const m = mean(xs);
  let acc = 0;
  for (let i = 0; i < xs.length; i += 1) acc += (xs[i] - m) * (xs[i] - m);
  return acc / (xs.length - (sample ? 1 : 0));
}

export function stddev(xs, sample = true) {
  return Math.sqrt(variance(xs, sample));
}

export function rms(xs) {
  need(xs, 1, 'rms');
  let acc = 0;
  for (let i = 0; i < xs.length; i += 1) acc += xs[i] * xs[i];
  return Math.sqrt(acc / xs.length);
}

/** Smallest value; NaN if any value is NaN (never depends on where the NaN sits). */
export function min(xs) {
  need(xs, 1, 'min');
  let m = xs[0];
  for (let i = 0; i < xs.length; i += 1) {
    if (Number.isNaN(xs[i])) return NaN;
    if (xs[i] < m) m = xs[i];
  }
  return m;
}

/** Largest value; NaN if any value is NaN. */
export function max(xs) {
  need(xs, 1, 'max');
  let m = xs[0];
  for (let i = 0; i < xs.length; i += 1) {
    if (Number.isNaN(xs[i])) return NaN;
    if (xs[i] > m) m = xs[i];
  }
  return m;
}

/**
 * Quantile at fraction f in [0, 1] (0.5 = median, 0.95 = 95th percentile), linear
 * interpolation between order statistics (R-7 / Excel). A fraction, not a percent, so no
 * rate-like literal such as 100 appears in code.
 */
export function quantile(xs, f) {
  need(xs, 1, 'quantile');
  if (!(f >= 0 && f <= 1)) throw new RangeError(`quantile: f must be in [0, 1], got ${f}`);
  const sorted = Float64Array.from(xs).sort();
  if (Number.isNaN(sorted[sorted.length - 1])) return NaN; // NaN sorts last
  const pos = f * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(lo + 1, sorted.length - 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export function median(xs) {
  return quantile(xs, 0.5);
}

export function covariance(xs, ys, sample = true) {
  need(xs, sample ? 2 : 1, 'covariance');
  if (xs.length !== ys.length) throw new RangeError('covariance: length mismatch');
  const mx = mean(xs);
  const my = mean(ys);
  let acc = 0;
  for (let i = 0; i < xs.length; i += 1) acc += (xs[i] - mx) * (ys[i] - my);
  return acc / (xs.length - (sample ? 1 : 0));
}

/** Pearson correlation; NaN if either series is constant. */
export function correlation(xs, ys) {
  return covariance(xs, ys) / (stddev(xs) * stddev(ys));
}

/**
 * Equal-width histogram over [lo, hi]. Values outside the range, and NaN, are not counted;
 * hi goes in the last bin.
 */
export function histogram(xs, bins, lo, hi) {
  if (!Number.isInteger(bins) || bins < 1) throw new RangeError('histogram: bins must be >= 1');
  if (!(hi > lo)) throw new RangeError('histogram: need hi > lo');
  const counts = new Array(bins).fill(0);
  const width = (hi - lo) / bins;
  for (let i = 0; i < xs.length; i += 1) {
    const x = xs[i];
    if (!(x >= lo && x <= hi)) continue; // also skips NaN (would otherwise index counts[NaN])
    counts[Math.min(Math.floor((x - lo) / width), bins - 1)] += 1;
  }
  return counts;
}

/** Streaming mean/variance/min/max (Welford); mergeable (Chan), for Monte-Carlo batches. */
export class RunningStats {
  constructor() {
    this.reset();
  }

  reset() {
    this.n = 0;
    this.mean = 0;
    this.m2 = 0;
    this.min = Infinity;
    this.max = -Infinity;
  }

  push(x) {
    this.n += 1;
    const d = x - this.mean;
    this.mean += d / this.n;
    this.m2 += d * (x - this.mean);
    // Math.min/max propagate NaN, like the mean and variance do.
    this.min = Math.min(this.min, x);
    this.max = Math.max(this.max, x);
  }

  /** Sample variance (n-1), NaN for n < 2. */
  variance() {
    return this.n < 2 ? NaN : this.m2 / (this.n - 1);
  }

  stddev() {
    return Math.sqrt(this.variance());
  }

  merge(other) {
    if (other.n === 0) return this;
    if (this.n === 0) {
      this.n = other.n;
      this.mean = other.mean;
      this.m2 = other.m2;
      this.min = other.min;
      this.max = other.max;
      return this;
    }
    const n = this.n + other.n;
    const d = other.mean - this.mean;
    this.m2 += other.m2 + (d * d * this.n * other.n) / n;
    this.mean += (d * other.n) / n;
    this.n = n;
    this.min = Math.min(this.min, other.min);
    this.max = Math.max(this.max, other.max);
    return this;
  }
}
