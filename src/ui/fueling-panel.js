// Fueling panel model (S18b, Plan §4.4, §9.2).
//
// Loads are normalized fractions in [0, 1] (S08b contract), never percentages: the panel shows a
// percentage but sends the fraction, so a `50` typed into a "%" box cannot be mistaken for 50 %.
// The tank rows come from the feed snapshot, so per-tank masses, fill fraction and propellant id are
// the same numbers the physics uses. A load is applied through `loadMaster` / `loadTank`; refreshing
// the assembly mass properties is the caller's job (`onLoad` is the hook for it).

export class FuelingError extends Error {
  constructor(code, path, message) {
    super(`${path}: ${message}`);
    this.name = 'FuelingError';
    this.code = code;
    this.path = path;
  }
}

const fail = (code, path, message) => {
  throw new FuelingError(code, path, message);
};

const fraction = (value, path) => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    fail('bad_value', path, `must be a finite fraction in [0, 1] (1 = full), got ${String(value)}`);
  }
  return value;
};

/**
 * @param {object} options
 * @param {object} options.feed       S08b feed system
 * @param {Function|null} [options.onLoad] called after a successful load: ({ kind, tankId?, fraction })
 */
export function createFuelingPanel({ feed, onLoad = null } = {}) {
  if (!feed || typeof feed.snapshot !== 'function' || typeof feed.loadTank !== 'function' || typeof feed.loadMaster !== 'function') {
    throw new TypeError('createFuelingPanel: needs an S08b feed system');
  }
  if (onLoad !== null && typeof onLoad !== 'function') throw new TypeError('createFuelingPanel: onLoad must be a function');

  function tanks() {
    return feed.snapshot().tanks;
  }

  function rows() {
    return Object.freeze(tanks().map((tank) => Object.freeze({
      id: tank.id,
      propellantId: tank.propellantId,
      fuelMassKg: tank.fuelMassKg,
      oxidizerMassKg: tank.oxidizerMassKg,
      propellantMassKg: tank.propellantMassKg,
      totalMassKg: tank.totalMassKg,
      fillFraction: tank.fillFraction,
      percent: tank.fillFraction * 100,
    })));
  }

  /**
   * Aggregate fill fraction of every tank, weighted by its own full capacity. A tank with an
   * unknown capacity (fill fraction 0 and no propellant) contributes nothing rather than 0/0.
   */
  function masterFraction() {
    let loaded = 0;
    let capacity = 0;
    for (const tank of tanks()) {
      loaded += tank.propellantMassKg;
      if (tank.fillFraction > 0) capacity += tank.propellantMassKg / tank.fillFraction;
    }
    return capacity > 0 ? loaded / capacity : 0;
  }

  const panel = {
    rows,
    masterFraction,
    /** Load every routed tank group to `value` (fraction of routed capacity). */
    setMaster(value) {
      const next = fraction(value, 'master');
      feed.loadMaster(next);
      onLoad?.({ kind: 'master', fraction: next });
      return next;
    },
    /** Load one tank to `value` (fraction of that tank's capacity). */
    setTank(tankId, value) {
      if (typeof tankId !== 'string' || tankId.length === 0) fail('bad_id', 'tankId', 'must be a non-empty string');
      if (!tanks().some((tank) => tank.id === tankId)) fail('unknown_tank', 'tankId', `no tank "${tankId}"`);
      const next = fraction(value, 'fraction');
      feed.loadTank(tankId, next);
      onLoad?.({ kind: 'tank', tankId, fraction: next });
      return next;
    },
    /** Plain state for a layout save or a UI snapshot. */
    snapshot() {
      return Object.freeze({ master: masterFraction(), tanks: rows() });
    },
  };
  return Object.freeze(panel);
}
