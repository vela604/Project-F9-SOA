/**
 * Multi-ring 3D engine layouts (S07). Layouts are DATA (engine-layout-data.js); this module
 * holds the generic builder, validator and catalog. Nothing here branches on a layout id,
 * vehicle id or engine id.
 *
 * ── Frame ─────────────────────────────────────────────────────────────────────────────
 *   Layout body frame (right-handed): +x = vehicle long axis pointing toward the nose, origin
 *   on the axis at the layout's DATUM plane (stated per layout, normally an engine exit plane).
 *   A slot at azimuth phi [deg] and pitch-circle radius r [m] sits at
 *       position = ( axial, r cos(phi), r sin(phi) )         [m]
 *   phi is measured about +x from +y toward +z (right-handed about +x, i.e. counter-clockwise
 *   seen from the nose looking aft). Mapping phi = 0 onto a vehicle feature (a grid fin, a
 *   strongback side ...) is the vehicle-assembly step's job (S08/S10), not stored here.
 *   Thrust acts along -x. `axial` is the engine EXIT-plane offset from the datum (negative =
 *   further aft).
 *
 * ── Definition (data) ─────────────────────────────────────────────────────────────────
 *   { id, name, description, datum: string, hullRadius: quantity(m) | null,
 *     groups: [{ id, ring, ringIndex, engineId, gimbal: boolean, throttleGroup, count,
 *                radius: quantity(m), axialOffset: quantity(m),
 *                azimuths: { mode:'uniform', start: quantity(deg) }       // start + k * 360/count
 *                        | { mode:'explicit', values: [quantity(deg), ...] },
 *                exitDiameter?: quantity(m)   // optional layout-level exit diameter with its own provenance
 *                symmetry: { rotationalOrder?: n, mirrorAzimuthDeg?: deg }, capabilityBasis }],
 *     expect: { totalSlots, groups: { [groupId]: count } },
 *     constraints: { fitsWithinHull: boolean },  notes: [string] }
 *   Every number that is not a definition carries provenance (estimates are labelled).
 *
 * ── Slot (built, frozen) ──────────────────────────────────────────────────────────────
 *   { id, uid, layoutId, groupId, ring, ringIndex, indexInGroup, engineId, throttleGroup,
 *     mobility: 'gimbal' | 'fixed', capabilities: { gimbal, throttle },
 *     azimuthDeg, radiusM, axialM, position: {x,y,z},
 *     provenance: { radius, azimuth, axial } }
 *   `id` is stable within the layout ("<groupId>-<nn>", 1-based); `uid` is "<layoutId>/<id>".
 *   Slot order is deterministic: group order, then azimuth order as listed / ascending k.
 *
 * ── What the exit-plane validator can and cannot establish ─────────────────────────────
 *   CAN: coincident engine locations (3D distance), exit-CIRCLE overlap between exits that lie
 *   in the same plane (|axial difference| <= COPLANAR_TOL_M = 1e-9 m), hull radial extent of the
 *   exit circles, symmetry, counts, gimbal consistency.
 *   CANNOT: collision of full nozzle bodies. The schema stores only each exit's centre and
 *   diameter, not nozzle length, contour or cant. Exits in DIFFERENT axial planes that overlap
 *   laterally are reported as a 'exit_planes_offset' warning (not an error, not cleared).
 *   Passing validation therefore does NOT mean the engines physically fit.
 *
 * ── Validation (validateEngineLayout) ─────────────────────────────────────────────────
 *   unique slot ids, finite positions, declared counts (total and per group), ring membership,
 *   declared rotational / mirror symmetry of every group, gimbal capability consistent with the
 *   engine record (a fixed engine cannot sit in a gimbal slot), no coincident slots, exit
 *   circles not overlapping (lateral distance, when exit diameters are known), and the optional
 *   fit within the hull radius. Returns { ok, errors, warnings, metrics }; never throws.
 */

import { DEFAULTS } from '../config/constants.js';
import { ValidationError } from './schema.js';
import { getEngine } from './engines.js';
import { LAYOUT_DEFINITIONS } from './engine-layout-data.js';
import { dimensionOf, isQuantity, provenanceOf, toSI } from './provenance.js';

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const FULL_TURN_DEG = DEFAULTS.angles.fullTurnDeg;
const TOL = DEFAULTS.tolerance.absolute;
const SYMMETRY_TOL_DEG = 1e-6; // degrees: azimuth comparison tolerance (data is exact)
const GEOMETRY_TOL_M = 1e-9;
/** Two exit planes count as the same plane when their axial offsets differ by at most this [m]. Layout data is exact, so it equals the geometry tolerance. */
const COPLANAR_TOL_M = GEOMETRY_TOL_M;

const wrapDeg = (a) => ((a % FULL_TURN_DEG) + FULL_TURN_DEG) % FULL_TURN_DEG;
const angularDiff = (a, b) => {
  const d = Math.abs(wrapDeg(a) - wrapDeg(b));
  return Math.min(d, FULL_TURN_DEG - d);
};
const deg2rad = (d) => (d * Math.PI) / (FULL_TURN_DEG / 2);

function pad(n) { return String(n).padStart(2, '0'); }

/** Build one frozen layout from a definition. Throws ValidationError on malformed input or on a failed validation. */
export function buildEngineLayout(definition, { engineLookup = getEngine } = {}) {
  const errors = [];
  const fail = (path, code, message) => errors.push({ path, code, message: `${path}: ${message}` });
  if (!definition || typeof definition !== 'object') {
    throw new ValidationError('engine layout', [{ path: 'layout', code: 'not_an_object', message: 'layout: must be an object' }]);
  }
  const subject = `engine layout "${definition.id}"`;
  if (typeof definition.id !== 'string' || !ID_PATTERN.test(definition.id)) fail('id', 'bad_id', 'must match /^[a-z0-9][a-z0-9-]*$/');
  if (typeof definition.name !== 'string' || definition.name.trim() === '') fail('name', 'bad_field', 'must be a non-empty string');
  if (typeof definition.datum !== 'string' || definition.datum.trim() === '') fail('datum', 'bad_field', 'must describe the datum plane');
  if (!Array.isArray(definition.groups) || definition.groups.length === 0) fail('groups', 'bad_field', 'must be a non-empty array');
  if (definition.hullRadius !== null && definition.hullRadius !== undefined) {
    if (!isQuantity(definition.hullRadius) || dimensionOf(definition.hullRadius) !== 'length') fail('hullRadius', 'bad_dimension', 'must be a length quantity or null');
  }
  if (errors.length > 0) throw new ValidationError(subject, errors);

  const quantityOf = (q, dimension, path) => {
    if (!isQuantity(q)) { fail(path, 'missing_quantity', 'must be a provenance quantity'); return null; }
    if (dimensionOf(q) !== dimension) { fail(path, 'bad_dimension', `needs dimension ${dimension}, got ${dimensionOf(q)}`); return null; }
    if (q.value === null) { fail(path, 'not_established', `is not established (${q.reason})`); return null; }
    return toSI(q);
  };

  const slots = [];
  const groups = [];
  definition.groups.forEach((group, gi) => {
    const gp = `groups[${gi}]`;
    if (typeof group.id !== 'string' || !ID_PATTERN.test(group.id)) fail(`${gp}.id`, 'bad_id', 'must match /^[a-z0-9][a-z0-9-]*$/');
    if (!Number.isInteger(group.count) || group.count < 1) fail(`${gp}.count`, 'bad_field', 'must be an integer >= 1');
    if (!Number.isInteger(group.ringIndex) || group.ringIndex < 0) fail(`${gp}.ringIndex`, 'bad_field', 'must be an integer >= 0');
    if (typeof group.gimbal !== 'boolean') fail(`${gp}.gimbal`, 'bad_field', 'must be a boolean');
    if (typeof group.engineId !== 'string') fail(`${gp}.engineId`, 'bad_field', 'must be a string');
    if (typeof group.throttleGroup !== 'string' || group.throttleGroup === '') fail(`${gp}.throttleGroup`, 'bad_field', 'must be a non-empty string');
    const radius = quantityOf(group.radius, 'length', `${gp}.radius`);
    const axial = quantityOf(group.axialOffset, 'length', `${gp}.axialOffset`);
    // Optional layout-level exit diameter, used when the engine record does not establish one (or to pin a geometry assumption with its own provenance).
    const exitD = group.exitDiameter === undefined || group.exitDiameter === null ? null : quantityOf(group.exitDiameter, 'length', `${gp}.exitDiameter`);
    if (exitD !== null && !(exitD > 0)) fail(`${gp}.exitDiameter`, 'out_of_range', `must be > 0, got ${exitD}`);
    if (radius !== null && radius < 0) fail(`${gp}.radius`, 'out_of_range', `must be >= 0, got ${radius}`);

    let azimuths = [];
    let azimuthStamp = null;
    const az = group.azimuths;
    if (az?.mode === 'uniform') {
      const start = quantityOf(az.start, 'angle', `${gp}.azimuths.start`);
      if (start !== null) {
        const startDeg = start * (FULL_TURN_DEG / 2) / Math.PI;
        azimuths = Array.from({ length: group.count }, (_, k) => wrapDeg(startDeg + (k * FULL_TURN_DEG) / group.count));
        azimuthStamp = provenanceOf(az.start);
      }
    } else if (az?.mode === 'explicit' && Array.isArray(az.values)) {
      if (az.values.length !== group.count) fail(`${gp}.azimuths.values`, 'bad_field', `has ${az.values.length} entries but count is ${group.count}`);
      az.values.forEach((q, k) => {
        const rad = quantityOf(q, 'angle', `${gp}.azimuths.values[${k}]`);
        if (rad !== null) azimuths.push(wrapDeg(rad * (FULL_TURN_DEG / 2) / Math.PI));
      });
      azimuthStamp = az.values.length > 0 ? provenanceOf(az.values[0]) : null;
    } else {
      fail(`${gp}.azimuths`, 'bad_field', "must be { mode:'uniform', start } or { mode:'explicit', values }");
    }

    groups.push(Object.freeze({
      id: group.id, ring: group.ring, ringIndex: group.ringIndex, engineId: group.engineId,
      gimbal: group.gimbal, throttleGroup: group.throttleGroup, count: group.count,
      symmetry: Object.freeze({ ...(group.symmetry ?? {}) }), capabilityBasis: group.capabilityBasis ?? '',
    }));

    if (radius === null || axial === null || azimuths.length !== group.count) return;
    azimuths.forEach((azimuthDeg, k) => {
      const phi = deg2rad(azimuthDeg);
      const id = `${group.id}-${pad(k + 1)}`;
      slots.push(Object.freeze({
        id,
        uid: `${definition.id}/${id}`,
        layoutId: definition.id,
        groupId: group.id,
        ring: group.ring,
        ringIndex: group.ringIndex,
        indexInGroup: k,
        engineId: group.engineId,
        throttleGroup: group.throttleGroup,
        mobility: group.gimbal ? 'gimbal' : 'fixed',
        capabilities: Object.freeze({ gimbal: group.gimbal, throttle: true }),
        azimuthDeg,
        radiusM: radius,
        axialM: axial,
        exitDiameterM: exitD,
        position: Object.freeze({ x: axial, y: radius * Math.cos(phi), z: radius * Math.sin(phi) }),
        provenance: Object.freeze({ radius: provenanceOf(group.radius), azimuth: azimuthStamp, axial: provenanceOf(group.axialOffset), exitDiameter: exitD === null ? null : provenanceOf(group.exitDiameter) }),
      }));
    });
  });
  if (errors.length > 0) throw new ValidationError(subject, errors);

  const layout = Object.freeze({
    id: definition.id,
    name: definition.name,
    description: definition.description ?? '',
    datum: definition.datum,
    hullRadiusM: definition.hullRadius ? toSI(definition.hullRadius) : null,
    hullProvenance: definition.hullRadius ? provenanceOf(definition.hullRadius) : null,
    groups: Object.freeze(groups),
    slots: Object.freeze(slots),
    expect: Object.freeze({ totalSlots: definition.expect?.totalSlots ?? null, groups: Object.freeze({ ...(definition.expect?.groups ?? {}) }) }),
    constraints: Object.freeze({ fitsWithinHull: definition.constraints?.fitsWithinHull === true }),
    notes: Object.freeze([...(definition.notes ?? [])]),
  });

  const result = validateEngineLayout(layout, { engineLookup });
  if (!result.ok) throw new ValidationError(subject, result.errors);
  return layout;
}

/** Validate a built layout. Never throws; see header for the checks. */
export function validateEngineLayout(layout, { engineLookup = getEngine } = {}) {
  const errors = [];
  const warnings = [];
  const fail = (code, message) => errors.push({ path: layout.id, code, message: `${layout.id}: ${message}` });

  const seen = new Set();
  for (const slot of layout.slots) {
    if (seen.has(slot.id)) fail('duplicate_slot_id', `slot id "${slot.id}" is not unique`);
    seen.add(slot.id);
  }

  for (const slot of layout.slots) {
    const { x, y, z } = slot.position;
    if (![x, y, z, slot.azimuthDeg, slot.radiusM, slot.axialM].every(Number.isFinite)) fail('non_finite_position', `slot "${slot.id}" has a non-finite coordinate`);
  }

  const groupIds = new Set(layout.groups.map((g) => g.id));
  if (layout.expect.totalSlots !== null && layout.slots.length !== layout.expect.totalSlots) {
    fail('slot_count', `expected ${layout.expect.totalSlots} slots, found ${layout.slots.length}`);
  }
  for (const [groupId, count] of Object.entries(layout.expect.groups)) {
    if (!groupIds.has(groupId)) fail('unknown_group', `expectation names unknown group "${groupId}"`);
    else if (layout.slots.filter((s) => s.groupId === groupId).length !== count) fail('group_count', `group "${groupId}" expected ${count} slots`);
  }
  for (const group of layout.groups) {
    const members = layout.slots.filter((s) => s.groupId === group.id);
    if (members.length !== group.count) fail('group_count', `group "${group.id}" declares ${group.count} slots but has ${members.length}`);
    if (members.some((s) => s.ringIndex !== group.ringIndex || s.ring !== group.ring)) fail('ring_membership', `group "${group.id}" has a slot outside its ring`);
    const radii = members.map((s) => s.radiusM);
    if (radii.some((r) => Math.abs(r - radii[0]) > GEOMETRY_TOL_M)) fail('ring_radius', `group "${group.id}" slots do not share one pitch-circle radius`);
  }
  for (const slot of layout.slots) {
    if (!groupIds.has(slot.groupId)) fail('ring_membership', `slot "${slot.id}" belongs to unknown group "${slot.groupId}"`);
  }

  for (const group of layout.groups) {
    const az = layout.slots.filter((s) => s.groupId === group.id).map((s) => s.azimuthDeg);
    const hasMatch = (target) => az.some((a) => angularDiff(a, target) <= SYMMETRY_TOL_DEG);
    const { rotationalOrder, mirrorAzimuthDeg } = group.symmetry;
    if (rotationalOrder !== undefined) {
      const step = FULL_TURN_DEG / rotationalOrder;
      if (!az.every((a) => hasMatch(a + step))) fail('symmetry', `group "${group.id}" is not ${rotationalOrder}-fold rotationally symmetric`);
    }
    if (mirrorAzimuthDeg !== undefined) {
      if (!az.every((a) => hasMatch(2 * mirrorAzimuthDeg - a))) fail('symmetry', `group "${group.id}" is not mirror-symmetric about azimuth ${mirrorAzimuthDeg} deg`);
    }
  }

  const exitDiameter = new Map();
  for (const slot of layout.slots) {
    const engine = engineLookup(slot.engineId);
    if (!engine) { fail('unknown_engine', `slot "${slot.id}" references unknown engine "${slot.engineId}"`); continue; }
    if (slot.capabilities.gimbal && !engine.gimbal.capable) fail('gimbal_capability', `slot "${slot.id}" is a gimbal slot but engine "${slot.engineId}" cannot gimbal`);
    const d = engine.performance.exitDiameter;
    // The layout's own exit diameter (with its provenance) wins; otherwise the engine record's, which may be unknown (null => no overlap/hull check for that slot).
    exitDiameter.set(slot.id, slot.exitDiameterM ?? (d.value === null ? null : toSI(d)));
  }

  let minGapM = Infinity;
  let offsetPlaneOverlaps = 0;
  const finitePosition = (slot) => [slot.position.x, slot.position.y, slot.position.z].every(Number.isFinite);
  for (let i = 0; i < layout.slots.length; i += 1) {
    for (let j = i + 1; j < layout.slots.length; j += 1) {
      const a = layout.slots[i];
      const b = layout.slots[j];
      if (!finitePosition(a) || !finitePosition(b)) continue; // already reported as non_finite_position
      // 1. Coincident engines: full 3D distance (an axial offset separates two engines on one line).
      const dist3 = Math.hypot(a.position.x - b.position.x, a.position.y - b.position.y, a.position.z - b.position.z);
      if (dist3 <= GEOMETRY_TOL_M) { fail('coincident_slots', `slots "${a.id}" and "${b.id}" coincide in 3D`); continue; }
      const da = exitDiameter.get(a.id);
      const db = exitDiameter.get(b.id);
      if (da == null || db == null) continue;
      const lateral = Math.hypot(a.position.y - b.position.y, a.position.z - b.position.z);
      const gap = lateral - (da + db) / 2;
      // 2. Exit-circle overlap is only meaningful for exits in the same plane (|dx| <= COPLANAR_TOL_M).
      if (Math.abs(a.position.x - b.position.x) <= COPLANAR_TOL_M) {
        minGapM = Math.min(minGapM, gap);
        if (gap < -GEOMETRY_TOL_M) fail('exit_overlap', `exit circles of "${a.id}" and "${b.id}" overlap by ${(-gap).toFixed(3)} m`);
      } else if (gap < -GEOMETRY_TOL_M) {
        // 3. Different exit planes: the disks do not intersect, but nozzle BODIES may still collide. Not established.
        offsetPlaneOverlaps += 1;
        warnings.push({ code: 'exit_planes_offset', message: `${layout.id}: "${a.id}" and "${b.id}" overlap laterally by ${(-gap).toFixed(3)} m but their exit planes differ axially by ${Math.abs(a.position.x - b.position.x).toFixed(3)} m; nozzle-envelope collision is not checked (no nozzle geometry in the layout schema)` });
      }
    }
  }
  let maxExtentM = 0;
  for (const slot of layout.slots) {
    const d = exitDiameter.get(slot.id);
    if (d != null) maxExtentM = Math.max(maxExtentM, slot.radiusM + d / 2);
  }
  if (layout.hullRadiusM !== null) {
    if (maxExtentM > layout.hullRadiusM + GEOMETRY_TOL_M) {
      const message = `engine exits reach ${maxExtentM.toFixed(3)} m from the axis, beyond the hull radius ${layout.hullRadiusM.toFixed(3)} m`;
      if (layout.constraints.fitsWithinHull) fail('hull_fit', message);
      else warnings.push({ code: 'hull_protrusion', message: `${layout.id}: ${message} (declared allowed)` });
    }
  }

  const lateralCentroid = lateralCentroidOf(layout.slots);
  return { ok: errors.length === 0, errors, warnings, metrics: { slotCount: layout.slots.length, offsetPlaneOverlaps, minExitGapM: minGapM === Infinity ? null : minGapM, maxExtentM, lateralCentroid, tolerance: TOL } };
}

/** Mean (y, z) of the given slots [m]. Thrust-line offset if all engines fire equally. */
export function lateralCentroidOf(slots) {
  if (slots.length === 0) return { y: 0, z: 0 };
  return {
    y: slots.reduce((sum, s) => sum + s.position.y, 0) / slots.length,
    z: slots.reduce((sum, s) => sum + s.position.z, 0) / slots.length,
  };
}

/* ───────────────────────────────────────────────────────────────── helpers & catalog */

export const getSlot = (layout, slotId) => layout.slots.find((s) => s.id === slotId);
export const slotsInGroup = (layout, groupId) => layout.slots.filter((s) => s.groupId === groupId);
export const slotsInThrottleGroup = (layout, throttleGroup) => layout.slots.filter((s) => s.throttleGroup === throttleGroup);
export const slotsInRing = (layout, ringIndex) => layout.slots.filter((s) => s.ringIndex === ringIndex);
export const gimbalSlots = (layout) => layout.slots.filter((s) => s.capabilities.gimbal);
export const fixedSlots = (layout) => layout.slots.filter((s) => !s.capabilities.gimbal);

const CATALOG = new Map();
for (const definition of LAYOUT_DEFINITIONS) {
  const layout = buildEngineLayout(definition);
  if (CATALOG.has(layout.id)) throw new RangeError(`duplicate layout id "${layout.id}"`);
  CATALOG.set(layout.id, layout);
}
const LIST = Object.freeze([...CATALOG.values()]);

/** The frozen layout for `id`, or undefined. */
export const getEngineLayout = (id) => (typeof id === 'string' ? CATALOG.get(id) : undefined);
export const hasEngineLayout = (id) => typeof id === 'string' && CATALOG.has(id);
export const listEngineLayoutIds = () => Object.freeze([...CATALOG.keys()]);
export const listEngineLayouts = () => LIST;
