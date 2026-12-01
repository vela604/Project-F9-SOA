// Seeded, serialisable PRNG: mulberry32 (32-bit state) plus Gaussian samples.
// The only randomness allowed in core (Plan §2.6). Same seed -> same stream.
//
//   const rng = createPrng(12345);
//   rng.next();            // uniform [0, 1)
//   rng.gaussian(0, 2);    // normal(mean 0, sd 2)
//   const snap = rng.getState();  rng.setState(snap);   // quicksave / quickload
//   const sensorRng = rng.split('imu');                // independent, reproducible sub-stream
//
// Gaussians use Box-Muller, which relies on Math.log/cos/sin. Those are identical on one
// engine/platform but not guaranteed bit-identical across engines (see STATE open issues).

const TWO_POW_32 = 4294967296;
const TWO_PI = 2 * Math.PI;

/** FNV-1a 32-bit hash of a string (UTF-16 code units). Used to derive seeds. */
export function hashString(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

const INT32_MIN = -(2 ** 31);

function toSeed(seed) {
  if (typeof seed === 'string') return hashString(seed);
  // The state is 32 bits. A wider integer would silently collide with a narrower one
  // (2^32 + 5 and 5 giving the same stream), so it is rejected: use a string seed instead.
  if (!Number.isInteger(seed) || seed < INT32_MIN || seed >= TWO_POW_32) {
    throw new RangeError(
      `createPrng: seed must be an integer in [-2^31, 2^32) or a string, got ${seed}`,
    );
  }
  return seed >>> 0;
}

export class Prng {
  constructor(seed) {
    this.seed = toSeed(seed);
    this.a = this.seed;
    this.spare = null; // cached second Box-Muller sample
  }

  /** Next raw unsigned 32-bit integer. */
  nextUint32() {
    this.a = (this.a + 0x6d2b79f5) | 0;
    let t = Math.imul(this.a ^ (this.a >>> 15), 1 | this.a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  }

  /** Uniform in [0, 1). */
  next() {
    return this.nextUint32() / TWO_POW_32;
  }

  /** Uniform in [lo, hi). */
  uniform(lo = 0, hi = 1) {
    return lo + (hi - lo) * this.next();
  }

  /** Integer in [0, n). Modulo bias is negligible for n << 2^32. */
  int(n) {
    if (!Number.isInteger(n) || n < 1 || n > TWO_POW_32) {
      throw new RangeError(`Prng.int: n must be an integer in [1, 2^32], got ${n}`);
    }
    return Math.floor(this.next() * n);
  }

  /** true with probability p. */
  bool(p = 0.5) {
    return this.next() < p;
  }

  /** Normal(mean, sd). Consumes two uniforms per pair of samples. */
  gaussian(mean = 0, sd = 1) {
    if (this.spare !== null) {
      const z = this.spare;
      this.spare = null;
      return mean + sd * z;
    }
    const u1 = 1 - this.next(); // (0, 1]: log is finite
    const u2 = this.next();
    const r = Math.sqrt(-2 * Math.log(u1));
    const angle = TWO_PI * u2;
    this.spare = r * Math.sin(angle);
    return mean + sd * (r * Math.cos(angle));
  }

  /** Fill a 3-vector with independent Normal(0, sd) components. */
  gaussianVec3(out, sd = 1) {
    out[0] = this.gaussian(0, sd);
    out[1] = this.gaussian(0, sd);
    out[2] = this.gaussian(0, sd);
    return out;
  }

  /** Uniformly distributed unit vector on the sphere. */
  unitVec3(out) {
    const z = this.uniform(-1, 1);
    const phi = this.uniform(0, TWO_PI);
    const s = Math.sqrt(1 - z * z);
    out[0] = s * Math.cos(phi);
    out[1] = s * Math.sin(phi);
    out[2] = z;
    return out;
  }

  /** Independent reproducible stream: depends on this stream's ORIGINAL seed and the label only. */
  split(label) {
    return new Prng((this.seed ^ hashString(String(label))) >>> 0);
  }

  /** JSON-serialisable state for snapshots. */
  getState() {
    return { seed: this.seed, a: this.a >>> 0, spare: this.spare };
  }

  setState(state) {
    if (!Number.isInteger(state?.a) || !Number.isInteger(state?.seed)) {
      throw new RangeError('Prng.setState: invalid state');
    }
    this.seed = state.seed >>> 0;
    this.a = state.a | 0;
    this.spare = state.spare ?? null;
  }
}

export function createPrng(seed) {
  return new Prng(seed);
}
