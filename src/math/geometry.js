// Solids of revolution: volume, lateral area and inertia for part geometry (S06a).
//
// Frame convention: a shape lives in its own local frame, axis of symmetry along +Z, datum
// at z = 0. `zMin`/`zMax` bound it. Mass properties are reported about the region's own
// centroid as { Ixx, Iyy, Izz }; Ixx === Iyy by axisymmetry, so the inertia tensor in this
// frame is diag(Ixx, Ixx, Izz) with the symmetry axis along +Z. Axial positions are absolute
// in the shape's frame, so a stack of shapes shares one z axis (see createBodyOfRevolution).
//
// One parameterisation serves every primitive: t in [0, 1] -> { z, r, ri, dz, dr } where dz
// and dr are the meridian derivatives and ri(t) is an optional inner radius (holes/discs).
// Straight-sided shapes (cylinder, frustum, ring) then integrate polynomial integrands
// exactly; curved shapes (dome, ogive) use the same code at a converged quadrature order.
//
// `surfaceArea` is the lateral (meridian-swept) area of the generating surface. End caps are
// separate shapes, exactly as a pressure vessel is built from a barrel plus domes.
//
// Nothing here knows about rockets, materials, part ids or capabilities: tanks.js supplies
// density, wall thickness and the axial stack. Plan §4.3/§5.

import { DEFAULTS } from '../config/constants.js';

const QUADRATURE_ORDER = 12;
const QUADRATURE_DIVISIONS = 8;
const NEWTON_MAX_ITERATIONS = 100;
const INVERSE_ITERATIONS = 64;
const RULE_CACHE = new Map();

const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));

function positive(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name}: must be a finite number > 0, got ${value}`);
  }
  return value;
}

function nonNegative(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name}: must be a finite number >= 0, got ${value}`);
  }
  return value;
}

function finiteNumber(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`${name}: must be a finite number, got ${value}`);
  }
  return value;
}

/**
 * Gauss-Legendre nodes and weights on [-1, 1], computed once per order by Newton iteration
 * on the Legendre polynomial (no stored magic table).
 *
 * The cached rule is private to this module, and every call returns a fresh copy: a caller
 * that writes into `points` or `weights` can never change the nodes later integrations use.
 * @returns {{ points: Float64Array, weights: Float64Array }} a defensive copy
 */
export function gaussLegendre(order = QUADRATURE_ORDER) {
  const { points, weights } = internalRule(order);
  return Object.freeze({ points: Float64Array.from(points), weights: Float64Array.from(weights) });
}

/** Validated, privately cached quadrature rule; never returned to callers. */
function internalRule(order) {
  if (!Number.isInteger(order) || order < 1) {
    throw new RangeError(`gaussLegendre: order must be a positive integer, got ${order}`);
  }
  const cached = RULE_CACHE.get(order);
  if (cached) return cached;

  // [P_order(x), P_{order-1}(x)] by the three-term recurrence.
  const legendre = (x) => {
    let previous = 1;
    let current = x;
    for (let k = 2; k <= order; k += 1) {
      const next = ((2 * k - 1) * x * current - (k - 1) * previous) / k;
      previous = current;
      current = next;
    }
    return [current, previous];
  };

  const points = new Float64Array(order);
  const weights = new Float64Array(order);
  for (let i = 0; i < order; i += 1) {
    let x = Math.cos((Math.PI * (i + 0.75)) / (order + 0.5));
    for (let iteration = 0; iteration < NEWTON_MAX_ITERATIONS; iteration += 1) {
      const [pn, pn1] = legendre(x);
      const derivative = (order * (x * pn - pn1)) / (x * x - 1);
      const step = pn / derivative;
      x -= step;
      if (Math.abs(step) <= Number.EPSILON) break;
    }
    const [pn, pn1] = legendre(x);
    const derivative = (order * (x * pn - pn1)) / (x * x - 1);
    points[i] = x;
    weights[i] = 2 / ((1 - x * x) * derivative * derivative);
  }

  const rule = Object.freeze({ points, weights });
  RULE_CACHE.set(order, rule);
  return rule;
}

/** Composite Gauss-Legendre over [tA, tB] of several integrands in one pass. */
function integrateAll(integrands, tA, tB) {
  const totals = new Array(integrands.length).fill(0);
  const span = tB - tA;
  if (span === 0) return totals;
  const { points, weights } = internalRule(QUADRATURE_ORDER);
  const step = span / QUADRATURE_DIVISIONS;
  for (let division = 0; division < QUADRATURE_DIVISIONS; division += 1) {
    const mid = tA + step * (division + 0.5);
    const half = step * 0.5;
    for (let i = 0; i < points.length; i += 1) {
      const t = mid + half * points[i];
      const weight = weights[i] * half;
      for (let k = 0; k < integrands.length; k += 1) totals[k] += weight * integrands[k](t);
    }
  }
  return totals;
}

function integrate(integrand, tA, tB) {
  return integrateAll([integrand], tA, tB)[0];
}

/** Clamp an axial coordinate into the shape and return the matching parameter range. */
function regionT(shape, zA, zB) {
  const lo = clamp(zA === undefined ? shape.zMin : zA, shape.zMin, shape.zMax);
  const hi = clamp(zB === undefined ? shape.zMax : zB, shape.zMin, shape.zMax);
  if (!(hi > lo)) {
    throw new RangeError(`${shape.kind}: empty axial region [${lo}, ${hi}] m`);
  }
  const tA = clamp(shape.tAtZ(lo), 0, 1);
  const tB = clamp(shape.tAtZ(hi), 0, 1);
  return tA <= tB ? { tA, tB } : { tA: tB, tB: tA };
}

function defineShape(kind, zMin, zMax, at, tAtZ) {
  const shape = {
    kind,
    zMin,
    zMax,
    length: zMax - zMin,
    at,
    tAtZ,
    /** Radius of the outer generating surface at axial position z (clamped to the shape). */
    radiusAt: (z) => at(shape.tAtZ(clamp(z, zMin, zMax))).r,
    volume: (zA, zB) => shapeVolume(shape, zA, zB),
    surfaceArea: (zA, zB) => shapeSurfaceArea(shape, zA, zB),
    solidProperties: (density, zA, zB) => shapeSolidProperties(shape, density, zA, zB),
    shellProperties: (options, zA, zB) => shapeShellProperties(shape, options, zA, zB),
  };
  return Object.freeze(shape);
}

/** Volume of the solid region between zA and zB [m^3]. */
export function shapeVolume(shape, zA, zB) {
  const { tA, tB } = regionT(shape, zA, zB);
  return integrate((t) => {
    const s = shape.at(t);
    return Math.PI * (s.r * s.r - s.ri * s.ri) * s.dz;
  }, tA, tB);
}

/** Lateral (meridian-swept) surface area between zA and zB [m^2]. Flat ends are not added. */
export function shapeSurfaceArea(shape, zA, zB) {
  const { tA, tB } = regionT(shape, zA, zB);
  return integrate((t) => {
    const s = shape.at(t);
    return 2 * Math.PI * s.r * Math.hypot(s.dz, s.dr);
  }, tA, tB);
}

function solidVolumeMoment(shape, tA, tB) {
  return integrateAll([
    (t) => {
      const s = shape.at(t);
      return Math.PI * (s.r * s.r - s.ri * s.ri) * s.dz;
    },
    (t) => {
      const s = shape.at(t);
      return Math.PI * (s.r * s.r - s.ri * s.ri) * s.z * s.dz;
    },
    (t) => {
      const s = shape.at(t);
      const outer = s.r * s.r;
      const inner = s.ri * s.ri;
      return 0.5 * Math.PI * (outer * outer - inner * inner) * s.dz;
    },
  ], tA, tB);
}

/**
 * Mass properties of the solid region between zA and zB at a uniform density.
 * Inertia is about the region's centroid: Izz polar about the symmetry axis (unchanged by
 * axial shifts), Ixx = Iyy transverse. The transverse moment is integrated about the
 * centroid directly, so no cancellation is involved.
 */
export function shapeSolidProperties(shape, density, zA, zB) {
  positive(density, 'density');
  const { tA, tB } = regionT(shape, zA, zB);
  const [volume, moment, polar] = solidVolumeMoment(shape, tA, tB);
  const centroidZ = volume > 0 ? moment / volume : 0;
  const transverse = integrate((t) => {
    const s = shape.at(t);
    const outer = s.r * s.r;
    const inner = s.ri * s.ri;
    const offset = s.z - centroidZ;
    return Math.PI * (outer - inner) * (0.25 * (outer + inner) + offset * offset) * s.dz;
  }, tA, tB);
  return Object.freeze({
    mass: density * volume,
    volume,
    centroidZ,
    inertia: Object.freeze({ Ixx: density * transverse, Iyy: density * transverse, Izz: density * polar }),
  });
}

/**
 * Mass properties of a thin-walled shell of revolution: thickness is applied normal to the
 * generating surface and the wall is treated as areal mass (thin-wall approximation, valid
 * while thickness is small compared with the local radius).
 */
export function shapeShellProperties(shape, { thickness, density }, zA, zB) {
  positive(density, 'density');
  positive(thickness, 'thickness');
  const { tA, tB } = regionT(shape, zA, zB);
  const [area, moment, polar] = integrateAll([
    (t) => {
      const s = shape.at(t);
      return 2 * Math.PI * s.r * Math.hypot(s.dz, s.dr);
    },
    (t) => {
      const s = shape.at(t);
      return 2 * Math.PI * s.r * Math.hypot(s.dz, s.dr) * s.z;
    },
    (t) => {
      const s = shape.at(t);
      return 2 * Math.PI * s.r * s.r * s.r * Math.hypot(s.dz, s.dr);
    },
  ], tA, tB);
  const arealMass = density * thickness;
  const centroidZ = area > 0 ? moment / area : 0;
  const transverse = integrate((t) => {
    const s = shape.at(t);
    const offset = s.z - centroidZ;
    return 2 * Math.PI * s.r * Math.hypot(s.dz, s.dr) * (0.5 * s.r * s.r + offset * offset);
  }, tA, tB);
  return Object.freeze({
    mass: arealMass * area,
    area,
    volume: (arealMass * area) / density,
    centroidZ,
    inertia: Object.freeze({ Ixx: arealMass * transverse, Iyy: arealMass * transverse, Izz: arealMass * polar }),
  });
}

/** Right circular cylinder. `z` is the axial position of its aft end. */
export function cylinder({ radius, length, z = 0 } = {}) {
  positive(radius, 'cylinder.radius');
  positive(length, 'cylinder.length');
  finiteNumber(z, 'cylinder.z');
  return defineShape(
    'cylinder',
    z,
    z + length,
    (t) => ({ z: z + t * length, r: radius, ri: 0, dz: length, dr: 0 }),
    (value) => (value - z) / length,
  );
}

/** Truncated cone (frustum). A zero radius at either end gives a cone. */
export function frustum({ aftRadius, forwardRadius, length, z = 0 } = {}) {
  nonNegative(aftRadius, 'frustum.aftRadius');
  nonNegative(forwardRadius, 'frustum.forwardRadius');
  positive(length, 'frustum.length');
  finiteNumber(z, 'frustum.z');
  if (aftRadius === 0 && forwardRadius === 0) {
    throw new RangeError('frustum: at least one end radius must be > 0');
  }
  const dr = forwardRadius - aftRadius;
  return defineShape(
    'frustum',
    z,
    z + length,
    (t) => ({ z: z + t * length, r: aftRadius + dr * t, ri: 0, dz: length, dr }),
    (value) => (value - z) / length,
  );
}

/**
 * Ellipsoidal dome: a half-ellipsoid with equatorial radius `radius` and axial `height`.
 * `direction: 'aft'` puts the apex at z and the equator at z + height (bottom of a tank);
 * `direction: 'forward'` puts the equator at z and the apex at z + height (top of a tank).
 * height === radius is a hemisphere.
 */
export function ellipsoidDome({ radius, height, direction = 'forward', z = 0 } = {}) {
  positive(radius, 'ellipsoidDome.radius');
  positive(height, 'ellipsoidDome.height');
  finiteNumber(z, 'ellipsoidDome.z');
  if (direction !== 'forward' && direction !== 'aft') {
    throw new RangeError(`ellipsoidDome.direction: must be "forward" or "aft", got ${direction}`);
  }
  const quarter = Math.PI / 2;
  const at = direction === 'forward'
    ? (t) => {
      const phi = t * quarter;
      return {
        z: z + height * Math.sin(phi),
        r: radius * Math.cos(phi),
        ri: 0,
        dz: height * Math.cos(phi) * quarter,
        dr: -radius * Math.sin(phi) * quarter,
      };
    }
    : (t) => {
      const phi = t * quarter;
      return {
        z: z + height * (1 - Math.cos(phi)),
        r: radius * Math.sin(phi),
        ri: 0,
        dz: height * Math.sin(phi) * quarter,
        dr: radius * Math.cos(phi) * quarter,
      };
    };
  const tAtZ = direction === 'forward'
    ? (value) => Math.asin(clamp((value - z) / height, 0, 1)) / quarter
    : (value) => Math.acos(clamp(1 - (value - z) / height, -1, 1)) / quarter;
  return defineShape(direction === 'forward' ? 'forwardDome' : 'aftDome', z, z + height, at, tAtZ);
}

/**
 * Tangent ogive nose: base radius `radius` at z, point at z + length, tangent to the barrel
 * at the base. Requires length >= radius, as every tangent-ogive nose does.
 */
export function ogive({ radius, length, z = 0 } = {}) {
  positive(radius, 'ogive.radius');
  positive(length, 'ogive.length');
  finiteNumber(z, 'ogive.z');
  if (length < radius) {
    throw new RangeError(`ogive.length: ${length} m must be at least the base radius ${radius} m`);
  }
  const rho = (radius * radius + length * length) / (2 * radius);
  const thetaTip = Math.asin(length / rho);
  return defineShape(
    'ogive',
    z,
    z + length,
    (t) => {
      const theta = t * thetaTip;
      return {
        z: z + rho * Math.sin(theta),
        r: radius - rho + rho * Math.cos(theta),
        ri: 0,
        dz: rho * Math.cos(theta) * thetaTip,
        dr: -rho * Math.sin(theta) * thetaTip,
      };
    },
    (value) => Math.asin(clamp((value - z) / rho, 0, 1)) / thetaTip,
  );
}

/** Annulus of revolution: a tube, a disc (innerRadius 0) or a baffle plate. */
export function ring({ outerRadius, innerRadius = 0, length, z = 0 } = {}) {
  positive(outerRadius, 'ring.outerRadius');
  nonNegative(innerRadius, 'ring.innerRadius');
  positive(length, 'ring.length');
  finiteNumber(z, 'ring.z');
  if (innerRadius >= outerRadius) {
    throw new RangeError(`ring.innerRadius: ${innerRadius} m must be below the outer radius ${outerRadius} m`);
  }
  return defineShape(
    'ring',
    z,
    z + length,
    (t) => ({ z: z + t * length, r: outerRadius, ri: innerRadius, dz: length, dr: 0 }),
    (value) => (value - z) / length,
  );
}

/**
 * Combine mass properties that share one z axis, using the parallel-axis theorem.
 * Each item is { mass, centroidZ, inertia: { Ixx, Iyy, Izz } } (inertia about its centroid);
 * `volume` is optional and summed when present.
 */
export function combineMassProperties(items) {
  if (!Array.isArray(items)) throw new TypeError('combineMassProperties: items must be an array');
  let mass = 0;
  let volume = 0;
  let moment = 0;
  let polar = 0;
  let transverse = 0;
  for (const item of items) {
    if (!item || typeof item !== 'object') throw new TypeError('combineMassProperties: every item must be an object');
    const { Ixx, Izz } = item.inertia ?? {};
    if (!Number.isFinite(item.mass) || item.mass < 0) {
      throw new RangeError(`combineMassProperties: item mass must be a finite number >= 0, got ${item.mass}`);
    }
    if (!Number.isFinite(item.centroidZ)) {
      throw new RangeError(`combineMassProperties: item centroidZ must be finite, got ${item.centroidZ}`);
    }
    if (!Number.isFinite(Ixx) || !Number.isFinite(Izz)) {
      throw new RangeError('combineMassProperties: item inertia must provide finite Ixx and Izz');
    }
    mass += item.mass;
    volume += Number.isFinite(item.volume) ? item.volume : 0;
    moment += item.mass * item.centroidZ;
    polar += Izz;
    transverse += Ixx + item.mass * item.centroidZ * item.centroidZ;
  }
  const centroidZ = mass > 0 ? moment / mass : 0;
  const Ixx = transverse - mass * centroidZ * centroidZ;
  return Object.freeze({
    mass,
    volume,
    centroidZ,
    inertia: Object.freeze({ Ixx, Iyy: Ixx, Izz: polar }),
  });
}

/**
 * Mass properties of `total` minus a non-overlapping part that shares the same z axis.
 * Both inputs are about their own centroids; the result is about its own centroid. Used to
 * take solid baffles out of the fluid volume without disturbing the cavity's own properties.
 */
export function subtractMassProperties(total, part) {
  if (!total || !part || typeof total !== 'object' || typeof part !== 'object') {
    throw new TypeError('subtractMassProperties: pass two mass-property objects');
  }
  const mass = total.mass - part.mass;
  if (!(mass > 0)) {
    throw new RangeError(
      `subtractMassProperties: removing ${part.mass} kg from ${total.mass} kg leaves no mass`,
    );
  }
  const volume = (Number.isFinite(total.volume) ? total.volume : 0)
    - (Number.isFinite(part.volume) ? part.volume : 0);
  const centroidZ = (total.mass * total.centroidZ - part.mass * part.centroidZ) / mass;
  const polar = total.inertia.Izz - part.inertia.Izz;
  const transverse = total.inertia.Ixx + total.mass * (total.centroidZ - centroidZ) ** 2
    - (part.inertia.Ixx + part.mass * (part.centroidZ - centroidZ) ** 2);
  return Object.freeze({
    mass,
    volume,
    centroidZ,
    inertia: Object.freeze({ Ixx: transverse, Iyy: transverse, Izz: polar }),
  });
}

function eachRegion(shapes, zA, zB, visit) {
  for (const shape of shapes) {
    const lo = Math.max(zA, shape.zMin);
    const hi = Math.min(zB, shape.zMax);
    if (hi > lo) visit(shape, lo, hi);
  }
}

/**
 * A stack of contiguous shapes sharing one z axis: the geometry of a tank (aft dome, barrel,
 * forward dome) or any other body of revolution. Adds region queries and the volume -> z
 * inversion that partial propellant fills need.
 */
export function createBodyOfRevolution(shapes, { name = 'body' } = {}) {
  if (!Array.isArray(shapes) || shapes.length === 0) {
    throw new TypeError('createBodyOfRevolution: shapes must be a non-empty array');
  }
  shapes.forEach((shape, index) => {
    if (!shape || typeof shape.at !== 'function' || typeof shape.tAtZ !== 'function') {
      throw new TypeError(
        `createBodyOfRevolution: shapes[${index}] is not a shape; build it with cylinder(), frustum(), ellipsoidDome(), ogive() or ring()`,
      );
    }
    if (index > 0 && Math.abs(shape.zMin - shapes[index - 1].zMax) > DEFAULTS.tolerance.absolute) {
      throw new RangeError(
        `createBodyOfRevolution: shapes[${index}] starts at z = ${shape.zMin} m but shapes[${index - 1}] ends at ${shapes[index - 1].zMax} m; shapes must be contiguous`,
      );
    }
  });

  const stack = Object.freeze([...shapes]);
  const zMin = stack[0].zMin;
  const zMax = stack[stack.length - 1].zMax;
  const bounds = (zA, zB) => [Math.max(zA ?? zMin, zMin), Math.min(zB ?? zMax, zMax)];

  function volume(zA, zB) {
    const [lo, hi] = bounds(zA, zB);
    if (!(hi > lo)) return 0;
    let total = 0;
    eachRegion(stack, lo, hi, (shape, regionLo, regionHi) => {
      total += shapeVolume(shape, regionLo, regionHi);
    });
    return total;
  }

  function surfaceArea(zA, zB) {
    const [lo, hi] = bounds(zA, zB);
    if (!(hi > lo)) return 0;
    let total = 0;
    eachRegion(stack, lo, hi, (shape, regionLo, regionHi) => {
      total += shapeSurfaceArea(shape, regionLo, regionHi);
    });
    return total;
  }

  function solidProperties(density, zA, zB) {
    const [lo, hi] = bounds(zA, zB);
    if (!(hi > lo)) throw new RangeError(`body "${name}": empty axial region [${lo}, ${hi}] m`);
    const items = [];
    eachRegion(stack, lo, hi, (shape, regionLo, regionHi) => {
      items.push(shapeSolidProperties(shape, density, regionLo, regionHi));
    });
    return combineMassProperties(items);
  }

  function shellProperties({ density, thickness }, zA, zB) {
    const [lo, hi] = bounds(zA, zB);
    if (!(hi > lo)) throw new RangeError(`body "${name}": empty axial region [${lo}, ${hi}] m`);
    const items = [];
    eachRegion(stack, lo, hi, (shape, regionLo, regionHi) => {
      const wall = typeof thickness === 'function' ? thickness(shape) : thickness;
      items.push(shapeShellProperties(shape, { density, thickness: wall }, regionLo, regionHi));
    });
    return combineMassProperties(items);
  }

  function radiusAt(z) {
    const value = clamp(z, zMin, zMax);
    for (const shape of stack) {
      if (value >= shape.zMin && value <= shape.zMax) return shape.radiusAt(value);
    }
    return stack[stack.length - 1].radiusAt(zMax);
  }

  /** Cumulative volume from zMin up to z (monotone, clamped to the body's extent). */
  function volumeUpTo(z) {
    return volume(zMin, z);
  }

  /** Axial position at which the cumulative volume from the aft end reaches `target`. */
  function zAtVolume(target) {
    const total = volume();
    if (!Number.isFinite(target)) throw new RangeError(`body "${name}": target volume must be finite, got ${target}`);
    if (target <= 0) return zMin;
    if (target >= total) return zMax;
    let lo = zMin;
    let hi = zMax;
    for (let iteration = 0; iteration < INVERSE_ITERATIONS; iteration += 1) {
      const mid = 0.5 * (lo + hi);
      if (volume(zMin, mid) < target) lo = mid;
      else hi = mid;
    }
    return 0.5 * (lo + hi);
  }

  return Object.freeze({
    name,
    zMin,
    zMax,
    length: zMax - zMin,
    shapes: stack,
    radiusAt,
    volume,
    surfaceArea,
    volumeUpTo,
    zAtVolume,
    solidProperties,
    shellProperties,
  });
}
