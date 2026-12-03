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
// Straight-sided shapes (cylinder, frustum, ring) integrate polynomial integrands exactly
// with one Gauss-Legendre panel; curved shapes (dome, ogive) use the same code on a composite
// of panels at a converged order. Each shape is evaluated once per quadrature node.
//
// `surfaceArea` is the lateral (meridian-swept) area of the generating surface. End caps are
// separate shapes, exactly as a pressure vessel is built from a barrel plus domes.
//
// Walls are best taken as the EXACT difference of two solids (outer minus cavity), which is
// why `ellipsoidDome` can build the cavity of a shell as an exact inward normal offset
// (`inset`). `shellProperties` is the thin-wall (areal) shortcut: it applies the thickness to
// the generating surface and overstates the wall volume by about t / (2 R) for a barrel and
// by more where the meridian is oblique; use it only for thin skins whose generating surface
// is the mid-surface, and never to cross-check a cavity.
//
// Nothing here knows about rockets, materials, part ids or capabilities: tanks.js supplies
// density, wall thickness and the axial stack. Plan §4.3/§5.

import { DEFAULTS } from '../config/constants.js';

const QUADRATURE_ORDER = 12;
const QUADRATURE_DIVISIONS = 8; // panels per curved shape; straight shapes need one
const NEWTON_MAX_ITERATIONS = 100;
const INVERSION_MAX_ITERATIONS = 200;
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

/**
 * Composite Gauss-Legendre over [tA, tB] of several integrands in one pass. Each integrand
 * receives the shape's sample `s = shape.at(t)`, which is evaluated once per node.
 */
function integrateAll(shape, terms, tA, tB) {
  const totals = new Array(terms.length).fill(0);
  const span = tB - tA;
  if (span === 0) return totals;
  const { points, weights } = internalRule(QUADRATURE_ORDER);
  const divisions = shape.curved ? QUADRATURE_DIVISIONS : 1;
  const step = span / divisions;
  const half = step * 0.5;
  for (let division = 0; division < divisions; division += 1) {
    const mid = tA + step * (division + 0.5);
    for (let i = 0; i < points.length; i += 1) {
      const sample = shape.at(mid + half * points[i]);
      const weight = weights[i] * half;
      for (let k = 0; k < terms.length; k += 1) totals[k] += weight * terms[k](sample);
    }
  }
  return totals;
}

/**
 * Solve fn(x) = target for a NON-DECREASING fn on [lo, hi]: Newton steps when `derivative`
 * is given and useful, bisection whenever a Newton step leaves the bracket or stalls, so
 * convergence is guaranteed. Returns lo / hi when the target lies outside [fn(lo), fn(hi)].
 * Stops when |fn(x) - target| <= tolerance or the bracket reaches machine resolution.
 */
export function invertMonotone(fn, target, lo, hi, { derivative, tolerance = 0 } = {}) {
  if (typeof fn !== 'function') throw new TypeError('invertMonotone: fn must be a function');
  finiteNumber(target, 'invertMonotone.target');
  finiteNumber(lo, 'invertMonotone.lo');
  finiteNumber(hi, 'invertMonotone.hi');
  nonNegative(tolerance, 'invertMonotone.tolerance');
  if (!(hi > lo)) throw new RangeError(`invertMonotone: empty bracket [${lo}, ${hi}]`);
  const fLo = fn(lo);
  const fHi = fn(hi);
  if (target <= fLo) return lo;
  if (target >= fHi) return hi;

  let a = lo;
  let b = hi;
  let x = a + ((b - a) * (target - fLo)) / (fHi - fLo);
  if (!(x > a && x < b)) x = 0.5 * (a + b);
  let widthTwoAgo = Infinity;
  let widthOneAgo = b - a;
  for (let iteration = 0; iteration < INVERSION_MAX_ITERATIONS; iteration += 1) {
    const error = fn(x) - target;
    if (Math.abs(error) <= tolerance) return x;
    if (error < 0) a = x;
    else b = x;
    const width = b - a;
    if (width <= 4 * Number.EPSILON * Math.max(Math.abs(a), Math.abs(b), 1)) return 0.5 * (a + b);
    let next = Number.NaN;
    if (derivative && width < 0.5 * widthTwoAgo) {
      const slope = derivative(x);
      if (slope > 0) next = x - error / slope;
    }
    if (!(next > a && next < b)) next = 0.5 * (a + b);
    widthTwoAgo = widthOneAgo;
    widthOneAgo = width;
    x = next;
  }
  return x;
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

function defineShape(kind, zMin, zMax, at, tAtZ, curved) {
  const shape = {
    kind,
    zMin,
    zMax,
    length: zMax - zMin,
    curved,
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
  return integrateAll(shape, [(s) => Math.PI * (s.r * s.r - s.ri * s.ri) * s.dz], tA, tB)[0];
}

/** Lateral (meridian-swept) surface area between zA and zB [m^2]. Flat ends are not added. */
export function shapeSurfaceArea(shape, zA, zB) {
  const { tA, tB } = regionT(shape, zA, zB);
  return integrateAll(shape, [(s) => 2 * Math.PI * s.r * Math.hypot(s.dz, s.dr)], tA, tB)[0];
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
  const [volume, moment, polar] = integrateAll(shape, [
    (s) => Math.PI * (s.r * s.r - s.ri * s.ri) * s.dz,
    (s) => Math.PI * (s.r * s.r - s.ri * s.ri) * s.z * s.dz,
    (s) => {
      const outer = s.r * s.r;
      const inner = s.ri * s.ri;
      return 0.5 * Math.PI * (outer * outer - inner * inner) * s.dz;
    },
  ], tA, tB);
  const centroidZ = volume > 0 ? moment / volume : 0;
  const [transverse] = integrateAll(shape, [(s) => {
    const outer = s.r * s.r;
    const inner = s.ri * s.ri;
    const offset = s.z - centroidZ;
    return Math.PI * (outer - inner) * (0.25 * (outer + inner) + offset * offset) * s.dz;
  }], tA, tB);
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
 * while thickness is small compared with the local radius of curvature). It is NOT the exact
 * volume between two surfaces; see the module header.
 */
export function shapeShellProperties(shape, { thickness, density }, zA, zB) {
  positive(density, 'density');
  positive(thickness, 'thickness');
  const { tA, tB } = regionT(shape, zA, zB);
  const [area, moment, polar, radialMoment, radialAxialMoment] = integrateAll(shape, [
    (s) => 2 * Math.PI * s.r * Math.hypot(s.dz, s.dr),
    (s) => 2 * Math.PI * s.r * Math.hypot(s.dz, s.dr) * s.z,
    (s) => 2 * Math.PI * s.r * s.r * s.r * Math.hypot(s.dz, s.dr),
    // Raw moments needed to recover the exact COM offset of an azimuthal sector.
    // dm = arealMass * 2 pi r ds; therefore integral(r dm) and integral(r z dm)
    // carry r^2 in the surface integrand.
    (s) => 2 * Math.PI * s.r * s.r * Math.hypot(s.dz, s.dr),
    (s) => 2 * Math.PI * s.r * s.r * s.z * Math.hypot(s.dz, s.dr),
  ], tA, tB);
  const arealMass = density * thickness;
  const centroidZ = area > 0 ? moment / area : 0;
  const [transverse] = integrateAll(shape, [(s) => {
    const offset = s.z - centroidZ;
    return 2 * Math.PI * s.r * Math.hypot(s.dz, s.dr) * (0.5 * s.r * s.r + offset * offset);
  }], tA, tB);
  return Object.freeze({
    mass: arealMass * area,
    area,
    volume: (arealMass * area) / density,
    centroidZ,
    inertia: Object.freeze({ Ixx: arealMass * transverse, Iyy: arealMass * transverse, Izz: arealMass * polar }),
    // Raw mass-weighted radial moments: integral(r dm) [kg m] and
    // integral(r z dm) [kg m^2]. Add these across shell components before normalising.
    radialMassMomentKgM: arealMass * radialMoment,
    radialMassAxialMomentKgM2: arealMass * radialAxialMoment,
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
    false,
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
    false,
  );
}

/**
 * Ellipsoidal dome: a half-ellipsoid with equatorial radius `radius` and axial `height`.
 * `direction: 'aft'` puts the apex at z and the equator at z + height (bottom of a tank);
 * `direction: 'forward'` puts the equator at z and the apex at z + height (top of a tank).
 * height === radius is a hemisphere.
 *
 * `inset` (default 0) moves the generating surface inward along its NORMAL by that distance:
 * the result is the exact cavity of a dome shell of uniform normal thickness `inset`. The
 * parallel curve of an ellipse is not an ellipse, so it is parameterised directly. With the
 * apex angle theta (0 at the apex), Q = sqrt(a^2 cos^2 + b^2 sin^2) and inward unit normal
 * (-b sin, a cos) / Q in (r, axial-from-apex) coordinates:
 *   r(theta) = sin(theta) (a - inset b / Q)
 *   h(theta) = b (1 - cos(theta)) + inset a cos(theta) / Q
 *   d/dtheta of the offset point = (1 - inset kappa) x (a cos, b sin),  kappa = a b / Q^3
 * The offset exists while inset < the smallest radius of curvature min(a^2/b, b^2/a); beyond
 * that it folds over itself and an error is thrown. The inset dome spans z + inset (aft) or
 * z + height - inset (forward) to the equatorial plane.
 */
export function ellipsoidDome({ radius, height, direction = 'forward', z = 0, inset = 0 } = {}) {
  positive(radius, 'ellipsoidDome.radius');
  positive(height, 'ellipsoidDome.height');
  finiteNumber(z, 'ellipsoidDome.z');
  nonNegative(inset, 'ellipsoidDome.inset');
  if (direction !== 'forward' && direction !== 'aft') {
    throw new RangeError(`ellipsoidDome.direction: must be "forward" or "aft", got ${direction}`);
  }
  const a = radius;
  const b = height;
  const curvatureFloor = Math.min((a * a) / b, (b * b) / a);
  if (inset >= curvatureFloor) {
    throw new RangeError(
      `ellipsoidDome.inset: ${inset} m must be below the smallest radius of curvature ${curvatureFloor} m of the dome, or the offset surface folds over itself`,
    );
  }
  const quarter = Math.PI / 2;
  // Meridian measured from the apex: h is the axial distance from the apex plane.
  const fromApex = (theta) => {
    const sin = Math.sin(theta);
    const cos = Math.cos(theta);
    const q = Math.hypot(a * cos, b * sin);
    const stretch = inset === 0 ? 1 : 1 - (inset * a * b) / (q * q * q);
    const offsetR = inset === 0 ? 0 : (inset * b) / q;
    const offsetH = inset === 0 ? 0 : (inset * a * cos) / q;
    return {
      r: sin * (a - offsetR),
      h: b * (1 - cos) + offsetH,
      dr: a * cos * stretch * quarter,
      dh: b * sin * stretch * quarter,
    };
  };
  const at = direction === 'forward'
    ? (t) => {
      const f = fromApex((1 - t) * quarter);
      return { z: z + b - f.h, r: f.r, ri: 0, dz: f.dh, dr: -f.dr };
    }
    : (t) => {
      const f = fromApex(t * quarter);
      return { z: z + f.h, r: f.r, ri: 0, dz: f.dh, dr: f.dr };
    };
  const zMin = direction === 'forward' ? z : z + inset;
  const zMax = direction === 'forward' ? z + b - inset : z + b;
  let tAtZ;
  if (inset === 0) {
    tAtZ = direction === 'forward'
      ? (value) => Math.asin(clamp((value - z) / b, 0, 1)) / quarter
      : (value) => Math.acos(clamp(1 - (value - z) / b, -1, 1)) / quarter;
  } else {
    tAtZ = (value) => invertMonotone(
      (t) => at(t).z,
      clamp(value, zMin, zMax),
      0,
      1,
      { derivative: (t) => at(t).dz, tolerance: 4 * Number.EPSILON * Math.max(Math.abs(zMin), Math.abs(zMax), 1) },
    );
  }
  return defineShape(direction === 'forward' ? 'forwardDome' : 'aftDome', zMin, zMax, at, tAtZ, true);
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
    true,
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
    false,
  );
}

/**
 * Check that `item` is a physically possible axisymmetric mass-property record
 * { mass, centroidZ, inertia: { Ixx, Izz } } (Iyy optional, must equal Ixx): finite, mass and
 * moments >= 0, and Izz <= 2 Ixx (the triangle inequality Izz <= Ixx + Iyy that every rigid
 * body obeys about its centroid). Round-off within DEFAULTS.tolerance.relative is accepted.
 */
export function assertMassProperties(item, name = 'mass properties') {
  if (!item || typeof item !== 'object') {
    throw new TypeError(`${name}: must be an object { mass, centroidZ, inertia }`);
  }
  const { Ixx, Iyy, Izz } = item.inertia ?? {};
  if (!Number.isFinite(item.mass) || item.mass < 0) {
    throw new RangeError(`${name}: mass must be a finite number >= 0, got ${item.mass}`);
  }
  if (!Number.isFinite(item.centroidZ)) {
    throw new RangeError(`${name}: centroidZ must be finite, got ${item.centroidZ}`);
  }
  if (!Number.isFinite(Ixx) || !Number.isFinite(Izz)) {
    throw new RangeError(`${name}: inertia must provide finite Ixx and Izz`);
  }
  const tolerance = DEFAULTS.tolerance.relative * Math.max(Math.abs(Ixx), Math.abs(Izz));
  if (Iyy !== undefined && !(Math.abs(Iyy - Ixx) <= tolerance)) {
    throw new RangeError(`${name}: Iyy (${Iyy}) must equal Ixx (${Ixx}) for an axisymmetric body`);
  }
  if (Ixx < -tolerance || Izz < -tolerance) {
    throw new RangeError(`${name}: moments of inertia must be >= 0, got Ixx ${Ixx}, Izz ${Izz}`);
  }
  if (Izz > 2 * Ixx + tolerance) {
    throw new RangeError(`${name}: Izz ${Izz} exceeds Ixx + Iyy = ${2 * Ixx}; no rigid body has that inertia`);
  }
  return item;
}

/**
 * Combine mass properties that share one z axis, using the parallel-axis theorem.
 * Each item is { mass, centroidZ, inertia: { Ixx, Iyy, Izz } } (inertia about its centroid);
 * `volume` is optional and summed when present. Every item is validated with
 * assertMassProperties.
 */
export function combineMassProperties(items) {
  if (!Array.isArray(items)) throw new TypeError('combineMassProperties: items must be an array');
  let mass = 0;
  let volume = 0;
  let moment = 0;
  let polar = 0;
  let transverse = 0;
  items.forEach((item, index) => {
    if (!item || typeof item !== 'object') throw new TypeError('combineMassProperties: every item must be an object');
    assertMassProperties(item, `combineMassProperties: item ${index}`);
    mass += item.mass;
    volume += Number.isFinite(item.volume) ? item.volume : 0;
    moment += item.mass * item.centroidZ;
    polar += item.inertia.Izz;
    transverse += item.inertia.Ixx + item.mass * item.centroidZ * item.centroidZ;
  });
  const centroidZ = mass > 0 ? moment / mass : 0;
  const Ixx = Math.max(0, transverse - mass * centroidZ * centroidZ);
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
 * take solid baffles out of the fluid volume and cavities out of solids.
 *
 * Both inputs are validated, and the remainder must itself be a physical body: positive mass,
 * non-negative moments (round-off within DEFAULTS.tolerance.relative is clamped to zero),
 * Izz <= 2 Ixx, and a non-negative volume when both volumes are given. A part that is not
 * contained in the total, or does not share its density, normally violates one of these and
 * is reported instead of returning negative inertia.
 */
export function subtractMassProperties(total, part) {
  if (!total || !part || typeof total !== 'object' || typeof part !== 'object') {
    throw new TypeError('subtractMassProperties: pass two mass-property objects');
  }
  assertMassProperties(total, 'subtractMassProperties: total');
  assertMassProperties(part, 'subtractMassProperties: part');
  const mass = total.mass - part.mass;
  if (!(mass > 0)) {
    throw new RangeError(
      `subtractMassProperties: removing ${part.mass} kg from ${total.mass} kg leaves no mass`,
    );
  }
  const totalVolume = Number.isFinite(total.volume) ? total.volume : 0;
  const volume = totalVolume - (Number.isFinite(part.volume) ? part.volume : 0);
  const centroidZ = (total.mass * total.centroidZ - part.mass * part.centroidZ) / mass;
  const polarRaw = total.inertia.Izz - part.inertia.Izz;
  const transverseRaw = total.inertia.Ixx + total.mass * (total.centroidZ - centroidZ) ** 2
    - (part.inertia.Ixx + part.mass * (part.centroidZ - centroidZ) ** 2);
  const scale = Math.max(
    total.inertia.Izz,
    total.inertia.Ixx + total.mass * (total.centroidZ - centroidZ) ** 2,
  );
  const tolerance = DEFAULTS.tolerance.relative * scale;
  if (polarRaw < -tolerance || transverseRaw < -tolerance) {
    throw new RangeError(
      `subtractMassProperties: the remainder has negative inertia (Ixx ${transverseRaw}, Izz ${polarRaw}); the part is not contained in the total or has a different density`,
    );
  }
  const polar = Math.max(0, polarRaw);
  const transverse = Math.max(0, transverseRaw);
  if (polar > 2 * transverse + tolerance) {
    throw new RangeError(
      `subtractMassProperties: the remainder is not a physical body (Izz ${polar} > 2 Ixx ${2 * transverse})`,
    );
  }
  if (Number.isFinite(total.volume) && volume < -DEFAULTS.tolerance.relative * Math.abs(totalVolume)) {
    throw new RangeError(`subtractMassProperties: the part volume exceeds the total volume (remainder ${volume} m^3)`);
  }
  return Object.freeze({
    mass,
    volume: Math.max(0, volume),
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
 *
 * Shapes must be contiguous in z; their radii need NOT match at a joint (a cavity whose dome
 * wall is thinner than its barrel wall steps in radius there, which is physical). At such a
 * joint `radiusAt` returns the first shape's radius; use `minRadiusBetween` for a
 * clearance question, which takes every shape's radius into account.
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
  const bounds = (zA, zB) => {
    for (const [value, label] of [[zA, 'zA'], [zB, 'zB']]) {
      if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
        throw new RangeError(`body "${name}": axial bound ${label} must be a finite number or omitted, got ${value}`);
      }
    }
    return [Math.max(zA ?? zMin, zMin), Math.min(zB ?? zMax, zMax)];
  };

  // Cumulative volume at the start of each shape (computed once; shapes are immutable).
  const cumulative = [0];
  for (const shape of stack) cumulative.push(cumulative[cumulative.length - 1] + shapeVolume(shape));
  const totalVolume = cumulative[cumulative.length - 1];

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

  /**
   * Smallest radius over the closed axial interval [zA, zB]. Every shape's radius is monotone
   * (or constant) along its own axis, so each overlapping shape is probed at its two clipped
   * ends; a radial step between shapes is therefore seen from both sides.
   */
  function minRadiusBetween(zA, zB) {
    const [lo, hi] = bounds(zA, zB);
    if (hi < lo) throw new RangeError(`body "${name}": empty axial interval [${lo}, ${hi}] m`);
    let minimum = Infinity;
    for (const shape of stack) {
      const from = Math.max(lo, shape.zMin);
      const to = Math.min(hi, shape.zMax);
      if (to < from) continue;
      minimum = Math.min(minimum, shape.radiusAt(from), shape.radiusAt(to));
    }
    return minimum;
  }

  /** Cross-section area pi (r^2 - ri^2) at z, from the shape that contains z. */
  function crossSectionAt(z) {
    const value = clamp(z, zMin, zMax);
    const shape = stack.find((candidate) => value >= candidate.zMin && value <= candidate.zMax) ?? stack[stack.length - 1];
    const sample = shape.at(shape.tAtZ(value));
    return Math.PI * (sample.r * sample.r - sample.ri * sample.ri);
  }

  /** Cumulative volume from zMin up to z (monotone, clamped to the body's extent). */
  function volumeUpTo(z) {
    return volume(zMin, z);
  }

  /** Axial position at which the cumulative volume from the aft end reaches `target`. */
  function zAtVolume(target) {
    if (!Number.isFinite(target)) throw new RangeError(`body "${name}": target volume must be finite, got ${target}`);
    if (target <= 0) return zMin;
    if (target >= totalVolume) return zMax;
    let index = 0;
    while (index < stack.length - 1 && target > cumulative[index + 1]) index += 1;
    const shape = stack[index];
    const before = cumulative[index];
    return invertMonotone(
      (z) => (z > shape.zMin ? before + shapeVolume(shape, shape.zMin, z) : before),
      target,
      shape.zMin,
      shape.zMax,
      {
        derivative: (z) => {
          const sample = shape.at(shape.tAtZ(z));
          return Math.PI * (sample.r * sample.r - sample.ri * sample.ri);
        },
        tolerance: 8 * Number.EPSILON * totalVolume,
      },
    );
  }

  return Object.freeze({
    name,
    zMin,
    zMax,
    length: zMax - zMin,
    shapes: stack,
    radiusAt,
    minRadiusBetween,
    crossSectionAt,
    volume,
    surfaceArea,
    volumeUpTo,
    zAtVolume,
    solidProperties,
    shellProperties,
  });
}

// ---------------------------------------------------------------------------- lattice (S06b)

const LATTICE_MIN_LONGERONS = 3; // < 3 evenly spaced members is not axisymmetric: Ixx = Iyy would not hold
const LATTICE_MIN_DIAGONALS = 3; // same reason for the helical braces
const LATTICE_MAX_SWEEP = 2 * Math.PI; // one full turn; more is outside the modelled regime
const LATTICE_GROUP_KEYS = Object.freeze({
  longerons: ['count', 'area'],
  hoops: ['count', 'area'],
  diagonals: ['count', 'area', 'sweepAngle'],
});

/**
 * Validate one member group. Optional groups (hoops, diagonals) are DISABLED, identically, by
 * `undefined`, `null`, or `{ count: 0 }` (area is then ignored). Enabled groups need an
 * integer count >= minCount and a finite area > 0. Unknown keys are rejected: the only supported
 * layout is evenly spaced, so an `angles` / `offset` style field would silently break Ixx = Iyy.
 */
function memberGroup(spec, name, { minCount, optional }) {
  if (spec === undefined || spec === null) {
    if (!optional) throw new TypeError(`lattice.${name}: required (a lattice needs axial members)`);
    return { count: 0, area: 0 };
  }
  if (typeof spec !== 'object' || Array.isArray(spec)) throw new TypeError(`lattice.${name}: must be an object { count, area }`);
  for (const key of Object.keys(spec)) {
    if (!LATTICE_GROUP_KEYS[name].includes(key)) {
      throw new RangeError(`lattice.${name}.${key}: unsupported (members are always evenly spaced; allowed keys: ${LATTICE_GROUP_KEYS[name].join(', ')})`);
    }
  }
  const count = spec.count;
  if (optional && count === 0) return { count: 0, area: 0 };
  if (!Number.isInteger(count) || count < minCount) {
    throw new RangeError(`lattice.${name}.count: must be an integer >= ${minCount}${optional ? ' (or 0 to disable)' : ''}, got ${count}`);
  }
  if (typeof spec.area !== 'number' || !Number.isFinite(spec.area) || !(spec.area > 0)) {
    throw new RangeError(`lattice.${name}.area: must be a finite number > 0, got ${spec.area}`);
  }
  return { count, area: spec.area };
}

/**
 * Axisymmetric lattice (truss) cylinder, for interstage trusses, thrust structures and any
 * open framework whose members are given by cross-section area rather than a solid wall.
 *
 *   longerons: { count >= 3, area }   straight members parallel to the axis, evenly spaced (required)
 *   hoops:     { count >= 1, area }   full rings at the middle of `count` equal bays (optional)
 *   diagonals: { count >= 3, area, sweepAngle? }  (optional) helical braces of ONE handedness,
 *              evenly spaced in azimuth at every z; each spans the full length and turns through
 *              `sweepAngle` [rad], finite, |sweepAngle| <= 2 pi (default: one longeron bay, 2 pi / N_long)
 *   Optional groups are disabled by undefined, null or count 0 (area ignored) - all three the same.
 *
 * Symmetry assumptions (enforced, not just documented): N evenly spaced identical members with
 * N >= 3 have a vanishing second azimuthal moment (sum cos 2 theta = sum sin 2 theta = 0), so the
 * transverse inertia tensor is isotropic: Ixx = Iyy exactly, with no cross term. Diagonals keep
 * this at every z because the whole set rotates rigidly with z. Longerons and diagonals share one
 * common axis (the cylinder axis) and have uniform mass per unit z. Layouts that would break it
 * (fewer than 3 members, per-member angles or offsets, non-finite sweep) are rejected.
 *
 * Members lie on the cylinder of `radius`, so Izz = m r^2 exactly. Transverse inertia of
 * longerons and diagonals is Ixx = m (r^2/2 + L^2/12); hoops are rings at their own z.
 * Joints and gussets are not modelled (the caller adds them as a named subsystem mass).
 * solidProperties(density) is the same record the other shapes return, but `surfaceArea()` is the
 * ENVELOPE area 2 pi r L (aerodynamic/thermal use), not member area.
 */
export function lattice({ radius, length, z = 0, longerons, hoops, diagonals } = {}) {
  positive(radius, 'lattice.radius');
  positive(length, 'lattice.length');
  finiteNumber(z, 'lattice.z');
  const long = memberGroup(longerons, 'longerons', { minCount: LATTICE_MIN_LONGERONS, optional: false });
  const hoop = memberGroup(hoops, 'hoops', { minCount: 1, optional: true });
  const diag = memberGroup(diagonals, 'diagonals', { minCount: LATTICE_MIN_DIAGONALS, optional: true });
  let sweepAngle = 0;
  if (diag.count > 0) {
    sweepAngle = diagonals.sweepAngle === undefined ? (2 * Math.PI) / long.count : diagonals.sweepAngle;
    if (typeof sweepAngle !== 'number' || !Number.isFinite(sweepAngle) || Math.abs(sweepAngle) > LATTICE_MAX_SWEEP) {
      throw new RangeError(`lattice.diagonals.sweepAngle: must be a finite number with |value| <= 2 pi, got ${sweepAngle}`);
    }
  }
  const diagonalLength = Math.hypot(length, radius * sweepAngle);

  const members = Object.freeze([
    Object.freeze({ kind: 'longeron', count: long.count, area: long.area, memberLength: length, volume: long.count * long.area * length }),
    ...(hoop.count > 0
      ? [Object.freeze({ kind: 'hoop', count: hoop.count, area: hoop.area, memberLength: 2 * Math.PI * radius, volume: hoop.count * hoop.area * 2 * Math.PI * radius })]
      : []),
    ...(diag.count > 0
      ? [Object.freeze({ kind: 'diagonal', count: diag.count, area: diag.area, memberLength: diagonalLength, sweepAngle, volume: diag.count * diag.area * diagonalLength })]
      : []),
  ]);
  const totalVolume = members.reduce((sum, member) => sum + member.volume, 0);

  function solidProperties(density) {
    positive(density, 'density');
    const zc = z + length / 2;
    const r2 = radius * radius;
    const axialRod = (volume) => ({ m: density * volume, Ixx: density * volume * (r2 / 2 + (length * length) / 12), Izz: density * volume * r2 });
    const items = [];
    for (const member of members) {
      if (member.kind === 'hoop') {
        const each = density * member.area * member.memberLength;
        for (let i = 0; i < member.count; i += 1) {
          const zi = z + ((i + 0.5) * length) / member.count;
          items.push({ mass: each, centroidZ: zi, inertia: { Ixx: (each * r2) / 2, Iyy: (each * r2) / 2, Izz: each * r2 } });
        }
      } else {
        const rod = axialRod(member.volume);
        items.push({ mass: rod.m, centroidZ: zc, inertia: { Ixx: rod.Ixx, Iyy: rod.Ixx, Izz: rod.Izz } });
      }
    }
    const combined = combineMassProperties(items);
    return Object.freeze({ ...combined, volume: totalVolume });
  }

  return Object.freeze({
    kind: 'lattice',
    zMin: z,
    zMax: z + length,
    length,
    radius,
    curved: false,
    members,
    volume: () => totalVolume,
    surfaceArea: () => 2 * Math.PI * radius * length,
    solidProperties,
  });
}
