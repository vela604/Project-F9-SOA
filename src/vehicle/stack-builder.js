// Stack builder: vehicle DATA -> Assembly tree (Plan §7). S10.
//
// Nothing here knows a vehicle, part or engine id. A vehicle is described as data
// (data/vehicles/f9-vehicles.json): a STACK (array of items, aft -> forward, each item mounted on the
// previous item's `fwd` point), per-item ATTACHMENTS (radial children: legs, grid fins, fairing
// halves, side boosters; each is again a stack), optional engine layouts, and reusable TEMPLATES.
//
// ---- Frames -------------------------------------------------------------------------------
// Every part is built along +Z with z = 0 at its aft end (tanks and structures already are).
// Azimuth phi is measured about +Z from +X toward +Y. An engine layout (engine-layouts.js frame:
// x = axis toward the nose, slot at (axial, r cos phi, r sin phi)) maps into a part frame as
//     X = slot.y,  Y = slot.z,  Z = datumZ + slot.x            (a proper rotation)
// so layout phi = 0 (+y) lies on part +X.
//
// ---- Item schema (all optional unless stated) ----------------------------------------------
//   { id (req), name, stage, part (req), engines, attachments, fwdOverlapM }
//   part:  { structure: <definition id>, params?, options? }
//        | { tank: { material, propellant, component:'fuel'|'oxidizer', totalPropellantKg, fillFraction,
//                    barrelGuessM, params, ullage } }       barrel length is SOLVED from the load
//        | { body: { kind, shape:'cylinder'|'ring', massKg, radiusM, lengthM, rcsLayout?, gridFin? } }
//   engines:     { layout, datumZ, acceptLegacy? }  one engine part per layout slot
//   attachments: [{ point:{ name, z | zFraction, radius, azimuthDeg, faceOutward? },
//                    repeat?:{ azimuthsDeg:[..] }  ($k in strings = 1-based index),
//                    stack:[items] }]
//   use entries: { use:<template>, prefix?, stage?, extraAttachments? } expand a template ($p = prefix).
//   `stage` is a mass-accounting tag, inherited down the tree unless an item sets its own.

import { DEFAULTS } from '../config/constants.js';
import { createAssembly } from './assembly.js';
import { structureMassProperties } from './massprops.js';
import { buildStructure } from '../parts/structures.js';
import { createTank, createTankStateFromMasses, tankMassProperties } from '../parts/tanks.js';
import { getEngineLayout } from '../parts/engine-layouts.js';
import { getEngine, resolveEngine, engineDryMass } from '../parts/engines.js';
import { getPropellant } from '../parts/propellants.js';
import { buildRcsLayout } from '../parts/rcs.js';
import { RCS_LAYOUT_DEFINITIONS } from '../parts/rcs-data.js';
import { GRID_FIN_SPEC } from '../config/hardware-specs.js';
import {
  cylinderSurface,
  noseSurface,
  flareSurface,
  fairingHalfSurface,
  legSurface,
  gridFinSurface,
  baseDiscSurface,
} from '../parts/aero-surfaces.js';
import { createFeedSystem } from './feed.js';

export class StackBuilderError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'StackBuilderError';
    this.code = code;
  }
}
const fail = (code, message) => {
  throw new StackBuilderError(code, message);
};

const HALF_TURN_DEG = DEFAULTS.angles.fullTurnDeg / 2;
const deg2rad = (d) => (d * Math.PI) / HALF_TURN_DEG;
const SIZE_TOL = Math.sqrt(DEFAULTS.tolerance.relative);
const MAX_TEMPLATE_DEPTH = 8; // structural recursion guard, not a physical value
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const rotZ = (deg) => [Math.cos(deg2rad(deg) / 2), 0, 0, Math.sin(deg2rad(deg) / 2)];
const positive = (v, label) => {
  if (!(typeof v === 'number' && Number.isFinite(v) && v > 0)) fail('bad_value', `${label}: must be a finite number > 0, got ${v}`);
  return v;
};

// ---------------------------------------------------------------------------- template expansion

function substitute(value, token, replacement) {
  if (typeof value === 'string') return value.split(token).join(replacement);
  if (Array.isArray(value)) return value.map((v) => substitute(v, token, replacement));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, token, replacement)]));
  return value;
}

/** Expand `use` entries (recursively) into a flat list of plain items. */
export function expandItems(list, templates, depth = 0) {
  if (!Array.isArray(list)) fail('bad_stack', 'a stack must be an array of items');
  if (depth > MAX_TEMPLATE_DEPTH) fail('template_depth', 'templates nest too deeply (cycle?)');
  const out = [];
  for (const entry of list) {
    if (!isObject(entry)) fail('bad_stack', 'stack entries must be objects');
    if (entry.use === undefined) {
      out.push(entry);
      continue;
    }
    const template = templates?.[entry.use];
    if (!Array.isArray(template)) fail('unknown_template', `no template "${entry.use}"`);
    const body = substitute(template, '$p', entry.prefix ?? '');
    const items = expandItems(body, templates, depth + 1).map((item) => ({ ...item }));
    if (items.length === 0) fail('bad_stack', `template "${entry.use}" is empty`);
    if (entry.stage !== undefined) items[0].stage = entry.stage;
    if (entry.extraAttachments) items[0].attachments = [...(items[0].attachments ?? []), ...entry.extraAttachments];
    out.push(...items);
  }
  return out;
}

function expandRepeats(attachments) {
  const out = [];
  for (const att of attachments ?? []) {
    if (!att.repeat) {
      out.push(att);
      continue;
    }
    att.repeat.azimuthsDeg.forEach((azimuthDeg, index) => {
      const { repeat, ...rest } = att;
      const copy = substitute(rest, '$k', String(index + 1));
      out.push({ ...copy, point: { ...copy.point, azimuthDeg } });
    });
  }
  return out;
}

// ---------------------------------------------------------------------------- part factories

/** Solid cylinder or thin ring about its own COM, axis +Z, centroid at half the length. */
function bodyProperties({ massKg, radiusM, lengthM, shape }) {
  positive(massKg, 'body.massKg');
  positive(radiusM, 'body.radiusM');
  positive(lengthM, 'body.lengthM');
  const r2 = radiusM * radiusM;
  const axial = shape === 'ring' ? massKg * r2 : (massKg * r2) / 2;
  const transverse = shape === 'ring' ? (massKg * r2) / 2 + (massKg * lengthM * lengthM) / 12 : (massKg * (3 * r2 + lengthM * lengthM)) / 12;
  return { mass: massKg, centroidZ: lengthM / 2, inertia: { Ixx: transverse, Iyy: transverse, Izz: axial } };
}

function mixtureRatioOf(propellant) {
  const value = propellant.mixtureRatio?.value;
  if (!(typeof value === 'number' && Number.isFinite(value) && value > 0)) {
    fail('no_mixture_ratio', `propellant "${propellant.id}" has no usable mixture ratio (needed to split the stage load between tanks)`);
  }
  return value;
}

/** The only propellant-mass fields a tank holder may carry (same names createTankStateFromMasses reads). */
export const TANK_MASS_FIELDS = Object.freeze(['fuelMass', 'oxidizerMass']);

/**
 * Validate a caller-supplied { fuelMass?, oxidizerMass? } and return a frozen copy holding only the
 * fields that are present (undefined fields are dropped). Throws StackBuilderError otherwise.
 */
function normaliseTankMasses(masses, label) {
  if (!isObject(masses)) fail('bad_masses', `${label}: masses must be an object { fuelMass?, oxidizerMass? }`);
  const out = {};
  for (const key of Reflect.ownKeys(masses)) {
    if (!TANK_MASS_FIELDS.includes(key)) fail('bad_masses', `${label}: unexpected key ${String(key)}; allowed: ${TANK_MASS_FIELDS.join(', ')}`);
    const value = masses[key];
    if (value === undefined) continue;
    if (!(typeof value === 'number' && Number.isFinite(value) && value >= 0)) fail('bad_masses', `${label}.${key}: must be a finite number >= 0 [kg], got ${String(value)}`);
    out[key] = value;
  }
  if (Object.keys(out).length === 0) fail('bad_masses', `${label}: give at least one of ${TANK_MASS_FIELDS.join(', ')}`);
  return Object.freeze(out);
}

/**
 * Grid-fin surface frame: a -90 deg rotation about the part +Z (chord) axis.
 * Surface local +Y (span/hinge) then points along part +X (radially outward once the part is
 * mounted with rotZ(azimuth)), surface local +X (planar normal) along part -Y (tangential), and
 * local +Z stays the chord/forward axis. A fin thus hinges about the radial axis and its lift is
 * tangential, which is what generates roll and pitch/yaw control. `spec.gridFin.frame` overrides.
 */
const GRIDFIN_RADIAL_HINGE_QUAT = Object.freeze([Math.SQRT1_2, 0, 0, -Math.SQRT1_2]);

/**
 * S16: strip a built structure down to the primitive type and its resolved, render-relevant
 * parameters (numbers and material name only). Frozen so the part's capability map stays immutable.
 */
function renderGeometry(geometry, params) {
  if (!geometry || typeof geometry.type !== 'string') return undefined;
  const clean = {};
  for (const [key, value] of Object.entries(params)) {
    if (typeof value === 'number' && Number.isFinite(value)) clean[key] = value;
    else if (typeof value === 'string') clean[key] = value;
  }
  return Object.freeze({
    type: geometry.type,
    length: Number.isFinite(geometry.length) ? geometry.length : null,
    ringFraction: Number.isFinite(geometry.ringFraction) ? geometry.ringFraction : (Number.isFinite(clean.ringFraction) ? clean.ringFraction : 1),
    params: Object.freeze(clean),
  });
}

/**
 * Derive the aerodynamic surface(s) of a structure part from its built geometry.
 * Returns a surface, an array of surfaces, or undefined.
 *
 * G12: the geometry is ALWAYS derived. Whether the surface is active or latent is the caller's
 * decision: `item.aero === false` means "shrouded for now" (the part sits inside an interstage or a
 * fairing), so the surface is stored as `capabilities.shroudedAeroSurface` and only becomes an
 * active `capabilities.aeroSurface` when the shroud leaves (src/sim/separation.js).
 */
function structureAeroSurface(built) {
  const p = built.params;
  const type = built.geometry?.type;
  if (type === 'cylinder') {
    const wall = cylinderSurface({ id: 'wall', radius: p.radius, length: p.length });
    if (built.kind === 'skirt') {
      return [
        wall,
        baseDiscSurface({ id: 'aft-base', radius: p.radius, facing: 'aft' }),
      ];
    }
    return wall;
  }
  if (type === 'frustum') {
    return flareSurface({ id: 'wall', aftRadius: p.aftRadius, forwardRadius: p.forwardRadius, length: p.length });
  }
  if (type === 'ogiveCylinder') {
    const f = p.ringFraction ?? built.geometry?.ringFraction ?? 1;
    if (f < 1) {
      return fairingHalfSurface({ id: 'shell', radius: p.radius, cylinderLength: p.cylinderLength, ogiveLength: p.ogiveLength, sectorFraction: f });
    }
    return [
      cylinderSurface({ id: 'wall', radius: p.radius, length: p.cylinderLength }),
      noseSurface({
        id: 'ogive',
        radius: p.radius,
        length: p.ogiveLength,
        shape: 'tangent-ogive',
        frame: { position: [0, 0, p.cylinderLength], orientation: [1, 0, 0, 0] },
      }),
    ];
  }
  if (type === 'legSet') {
    const len = p.legLength * Math.cos(p.stowedTilt);
    const n = p.legCount;
    // G11: one planar leg per strut, spaced uniformly about +Z. A single aggregate plate made the
    // pitch (XZ) and yaw (YZ) aerodynamics differ; four symmetric legs make the stack 4-fold
    // symmetric so both planes see the same drag and normal force.
    return Array.from({ length: n }, (_, k) => {
      const deg = (k * DEFAULTS.angles.fullTurnDeg) / n;
      const phi = deg2rad(deg);
      return legSurface({
        id: `leg-${k + 1}`,
        length: len,
        width: p.outerDiameter,
        frame: {
          position: [p.attachRadius * Math.cos(phi), p.attachRadius * Math.sin(phi), -len],
          orientation: rotZ(deg),
        },
      });
    });
  }
  return undefined;
}

function structurePart(item, spec, ctx) {
  const definition = ctx.structures.get(spec.structure);
  if (!definition) fail('unknown_structure', `item "${item.id}": no structure definition "${spec.structure}"`);
  const built = buildStructure(definition, spec.params ?? {}, spec.options ?? {});
  const p = built.params;
  const extent = Number.isFinite(p.length) ? p.length : Number.isFinite(p.cylinderLength) && Number.isFinite(p.ogiveLength) ? p.cylinderLength + p.ogiveLength : null;
  const capabilities = { ...built.capabilities, structureReport: built.report };
  // S16: keep the resolved geometry primitive and its numeric parameters so the render layer can
  // build a data-driven mesh without re-reading data files or branching on vehicle ids.
  capabilities.geometry = renderGeometry(built.geometry, p);
  // Store original geometry params for legSet structures so S14 hardware can access them
  if (built.geometry?.type === 'legSet') capabilities.legParams = built.params;
  const aeroSurface = structureAeroSurface(built);
  if (aeroSurface !== undefined) {
    // G12: a shrouded structure keeps its geometry, latent, until the shroud separates.
    if (item.aero === false) capabilities.shroudedAeroSurface = aeroSurface;
    else capabilities.aeroSurface = aeroSurface;
  }
  // ZADS-5D (Batch 4): a structure part may carry a dedicated GN2 cold-gas RCS system. Its dry
  // mass and live tank contents are modelled as a dynamic mass provider so hardware GN2 burn
  // updates assembly mass properties through part.invalidateMass().
  const rcsSystem = spec.rcsSystem ?? item.rcsSystem;
  let rcsTankState = null;
  if (rcsSystem !== undefined) {
    if (!isObject(rcsSystem)) fail('bad_rcs', `item "${item.id}": rcsSystem must be an object`);
    if (typeof rcsSystem.layoutId !== 'string' || !RCS_LAYOUT_DEFINITIONS.some((d) => d.id === rcsSystem.layoutId)) {
      fail('unknown_rcs', `item "${item.id}": no RCS layout "${String(rcsSystem.layoutId)}"`);
    }
    if (!(typeof rcsSystem.stationZ === 'number' && Number.isFinite(rcsSystem.stationZ))) {
      fail('bad_value', `item "${item.id}".rcsSystem.stationZ: must be a finite number`);
    }
    if (!(typeof rcsSystem.dryMassKg === 'number' && Number.isFinite(rcsSystem.dryMassKg) && rcsSystem.dryMassKg >= 0)) {
      fail('bad_value', `item "${item.id}".rcsSystem.dryMassKg: must be a finite number >= 0`);
    }
    if (!(typeof rcsSystem.gasMassKg === 'number' && Number.isFinite(rcsSystem.gasMassKg) && rcsSystem.gasMassKg >= 0)) {
      fail('bad_value', `item "${item.id}".rcsSystem.gasMassKg: must be a finite number >= 0`);
    }
    if (rcsSystem.thrustScale !== undefined && !(typeof rcsSystem.thrustScale === 'number' && Number.isFinite(rcsSystem.thrustScale) && rcsSystem.thrustScale > 0)) {
      fail('bad_value', `item "${item.id}".rcsSystem.thrustScale: must be a finite number > 0`);
    }
    rcsTankState = { dryMassKg: rcsSystem.dryMassKg, capacityKg: rcsSystem.gasMassKg, massKg: rcsSystem.gasMassKg };
    capabilities.rcsSystem = {
      layoutId: rcsSystem.layoutId,
      stationZ: rcsSystem.stationZ,
      dryMassKg: rcsSystem.dryMassKg,
      capacityKg: rcsSystem.gasMassKg,
      gasMassKg: rcsSystem.gasMassKg,
      ...(rcsSystem.thrustScale !== undefined ? { thrustScale: rcsSystem.thrustScale } : {}),
      ...(typeof rcsSystem.basis === 'string' ? { basis: rcsSystem.basis } : {}),
      tank: rcsTankState,
    };
  }
  const separationPusher = spec.separationPusher ?? item.separationPusher;
  if (separationPusher !== undefined) capabilities.separationPusher = separationPusher;
  const baseProps = structureMassProperties(built);
  let massProperties = baseProps;
  if (rcsTankState) {
    const rcsRadius = Number.isFinite(p.radius) ? p.radius : (Number.isFinite(p.outerRadius) ? p.outerRadius : 1);
    massProperties = () => {
      const rcsMass = rcsTankState.dryMassKg + rcsTankState.massKg;
      if (!(rcsMass > 0)) return baseProps;
      const baseIxx = baseProps.inertia.Ixx;
      const baseIyy = baseProps.inertia.Iyy ?? baseIxx;
      const baseIzz = baseProps.inertia.Izz;
      const rcsIxx = 0.5 * rcsMass * rcsRadius * rcsRadius;
      const rcsIzz = rcsMass * rcsRadius * rcsRadius;
      return {
        mass: baseProps.mass + rcsMass,
        centroidZ: baseProps.centroidZ,
        inertia: { Ixx: baseIxx + rcsIxx, Iyy: baseIyy + rcsIxx, Izz: baseIzz + rcsIzz },
      };
    };
  }
  return {
    kind: built.kind,
    massProperties,
    capabilities,
    extent,
    shapesHeight: extent !== null,
  };
}

function tankPart(item, spec, ctx) {
  const propellant = getPropellant(spec.propellant);
  if (!propellant) fail('unknown_propellant', `item "${item.id}": no propellant "${spec.propellant}"`);
  const share = spec.component === 'fuel' ? 1 / (1 + mixtureRatioOf(propellant)) : mixtureRatioOf(propellant) / (1 + mixtureRatioOf(propellant));
  if (spec.component !== 'fuel' && spec.component !== 'oxidizer') fail('bad_value', `item "${item.id}": tank.component must be "fuel" or "oxidizer"`);
  const massKg = positive(spec.totalPropellantKg, `item "${item.id}".totalPropellantKg`) * share;
  const density = propellant[spec.component]?.densityKgM3?.value;
  if (!(density > 0)) fail('no_density', `item "${item.id}": propellant "${spec.propellant}" has no liquid ${spec.component} density`);
  const fill = spec.fillFraction;
  if (!(fill > 0 && fill <= 1)) fail('bad_value', `item "${item.id}": fillFraction must be in (0, 1]`);
  const neededVolume = massKg / density / fill;

  const make = (barrelLength) => createTank({
    id: item.id,
    name: item.name,
    params: { ...spec.params, barrelLength },
    material: spec.material,
    propellant: spec.propellant,
    contents: [{ component: spec.component, volumeShare: 1 }],
    ullage: spec.ullage,
    defaultFillFraction: fill,
  });
  // Available volume depends weakly on barrel length when hydrostatic head enters wall
  // sizing, so solve the load-volume balance with a short secant iteration.
  const l0 = positive(spec.barrelGuessM, `item "${item.id}".barrelGuessM`);
  let x0 = l0;
  let x1 = 2 * l0;
  const residual = (barrelLength) => make(barrelLength).capacity.availableVolume - neededVolume;
  let f0 = residual(x0);
  let f1 = residual(x1);
  let length = x1;
  for (let iter = 0; iter < 6; iter += 1) {
    if (Math.abs(f0) <= SIZE_TOL * neededVolume) { length = x0; break; }
    if (Math.abs(f1) <= SIZE_TOL * neededVolume) { length = x1; break; }
    if (!(f1 !== f0)) break;
    const x2 = x1 - (f1 * (x1 - x0)) / (f1 - f0);
    if (!(x2 >= 0)) { length = x2; break; }
    const f2 = residual(x2);
    x0 = x1;
    f0 = f1;
    x1 = x2;
    f1 = f2;
    length = x2;
    if (Math.abs(f2) <= SIZE_TOL * neededVolume) break;
  }
  if (!(length >= 0)) fail('tank_too_small', `item "${item.id}": the domes alone exceed the volume needed for ${massKg} kg`);
  const tank = make(length);
  if (Math.abs(tank.capacity.availableVolume - neededVolume) > SIZE_TOL * neededVolume) {
    fail('tank_sizing', `item "${item.id}": barrel sizing did not converge (${tank.capacity.availableVolume} vs ${neededVolume} m^3)`);
  }
  const extent = tank.geometry.overallLength; // exact external envelope, z = 0 at the aft end
  if (!(typeof extent === 'number' && Number.isFinite(extent) && extent > 0)) {
    fail('tank_extent', `item "${item.id}": tank.geometry.overallLength must be a finite number > 0, got ${extent}`);
  }
  const holder = { tank, masses: normaliseTankMasses({ [`${spec.component}Mass`]: massKg }, `item "${item.id}"`), state: null };
  holder.state = createTankStateFromMasses(tank, holder.masses);
  if (spec.sloshBaffles !== undefined) holder.baffles = spec.sloshBaffles;
  const capabilities = { propellantTank: holder };
  // G12: same rule as structures — the tank wall geometry always exists; `aero: false` only makes
  // it latent while the tank is shrouded.
  const wallSurface = cylinderSurface({ id: 'wall', radius: tank.params.outerRadius, length: tank.geometry.overallLength });
  if (item.aero === false) capabilities.shroudedAeroSurface = wallSurface;
  else capabilities.aeroSurface = wallSurface;
  return {
    kind: 'tank',
    massProperties: () => tankMassProperties(tank, holder.state),
    capabilities,
    extent,
    shapesHeight: true,
  };
}

function bodyPart(item, spec) {
  const capabilities = {};
  if (spec.rcsLayout !== undefined) {
    const definition = RCS_LAYOUT_DEFINITIONS.find((d) => d.id === spec.rcsLayout);
    if (!definition) fail('unknown_rcs', `item "${item.id}": no RCS layout "${spec.rcsLayout}"`);
    capabilities.rcsLayout = buildRcsLayout(definition);
  }
  if (spec.gridFin !== undefined) {
    const defaultFrame = { position: [0, 0, 0], orientation: GRIDFIN_RADIAL_HINGE_QUAT };
    const gridSpec = spec.gridFin.mode === 'lattice' && spec.gridFin.frontalArea === undefined
      ? { ...spec.gridFin, frontalArea: GRID_FIN_SPEC.spanM * GRID_FIN_SPEC.widthM }
      : spec.gridFin;
    const finSurface = gridFinSurface({ id: 'surface', frame: defaultFrame, ...gridSpec });
    if (item.aero === false) capabilities.shroudedAeroSurface = finSurface;
    else capabilities.aeroSurface = finSurface;
  } else if (spec.shape === 'cylinder') {
    // G12: a cylindrical body (e.g. the reference payload) has a hull surface even while it is
    // enclosed by a fairing; `aero: false` keeps it latent until the fairing halves leave.
    const wallSurface = cylinderSurface({ id: 'wall', radius: spec.radiusM, length: spec.lengthM });
    if (item.aero === false) capabilities.shroudedAeroSurface = wallSurface;
    else capabilities.aeroSurface = wallSurface;
    // S16: render geometry for generic cylindrical bodies.
    capabilities.geometry = Object.freeze({
      type: 'cylinder',
      length: spec.lengthM,
      ringFraction: 1,
      params: Object.freeze({ radius: spec.radiusM, length: spec.lengthM }),
    });
  }
  return { kind: spec.kind, massProperties: bodyProperties(spec), capabilities, extent: spec.lengthM, shapesHeight: false };
}

function buildPart(item, ctx) {
  const part = item.part;
  if (!isObject(part)) fail('bad_item', `item "${item.id}": part must be an object`);
  if (part.structure !== undefined) return structurePart(item, part, ctx);
  if (part.tank !== undefined) return tankPart(item, part.tank, ctx);
  if (part.body !== undefined) return bodyPart(item, part.body);
  return fail('bad_item', `item "${item.id}": part needs one of structure | tank | body`);
}

function engineChildren(item, e, stage, ctx) {
  const layout = getEngineLayout(e.layout);
  if (!layout) fail('unknown_layout', `item "${item.id}": no engine layout "${e.layout}"`);
  const overrides = {};
  if (e.ignitionLimit !== undefined) {
    if (!Number.isInteger(e.ignitionLimit) || e.ignitionLimit < 0) {
      fail('bad_value', `item "${item.id}".engines.ignitionLimit: must be an integer >= 0`);
    }
    overrides['ignition.limit'] = e.ignitionLimit;
  }
  return layout.slots.map((slot) => {
    const resolved = resolveEngine(slot.engineId, { acceptLegacy: e.acceptLegacy === true, overrides });
    const envelope = ctx.envelopes[slot.engineId];
    if (!isObject(envelope)) fail('no_envelope', `item "${item.id}": engineEnvelopes has no entry for "${slot.engineId}"`);
    const massKg = engineDryMass(resolved).massKg;
    const props = bodyProperties({ massKg, radiusM: envelope.radiusM, lengthM: envelope.lengthM, shape: 'cylinder' });
    return {
      pointName: `eng-${slot.id}`,
      point: { position: [slot.position.y, slot.position.z, e.datumZ + slot.position.x] },
      spec: {
        id: `${item.id}-eng-${slot.id}`,
        kind: 'engine',
        name: `${slot.engineId} ${slot.id}`,
        capabilities: { thruster: getEngine(slot.engineId), resolvedEngine: resolved, engineSlot: slot, layoutId: layout.id, stage },
        // Exit plane is the part origin; the COM sits centroidFraction of the length above it.
        massProperties: { ...props, centroidZ: envelope.centroidFraction * envelope.lengthM },
      },
    };
  });
}

// ---------------------------------------------------------------------------- building

function pointFor(point, extent, owner) {
  const radius = point.radius ?? 0;
  const azimuth = point.azimuthDeg ?? 0;
  let z = point.z;
  if (z === undefined) {
    if (point.zFraction === undefined || extent === null) fail('bad_point', `point "${point.name}" of "${owner}" needs z, or zFraction on a part with a known length`);
    z = point.zFraction * extent;
  }
  const phi = deg2rad(azimuth);
  return { position: [radius * Math.cos(phi), radius * Math.sin(phi), z], orientation: point.faceOutward === false ? [1, 0, 0, 0] : rotZ(azimuth) };
}

/**
 * Build the assembly of one vehicle.
 * @param {object} data   parsed data/vehicles/f9-vehicles.json
 * @param {string} vehicleId
 * @param {{structureDefinitions: object[]}} options  structure part definitions (e.g. data/parts/f9b5-structures.json `parts`)
 * @returns {{assembly, info:{id,name,heightM,parts:{id,kind,stage}[],burns:object[]}}}
 */
export function buildVehicle(data, vehicleId, { structureDefinitions = [] } = {}) {
  const vehicle = data.vehicles?.find((v) => v.id === vehicleId);
  if (!vehicle) fail('unknown_vehicle', `no vehicle "${vehicleId}"`);
  const ctx = {
    structures: new Map([...structureDefinitions, ...(data.structureDefinitions ?? [])].map((d) => [d.id, d])),
    envelopes: data.engineEnvelopes ?? {},
    templates: data.templates ?? {},
  };
  const parts = [];
  const heightParts = [];
  let assembly = null;

  const place = (items, anchor, inheritedStage) => {
    let prev = anchor;
    let stage = inheritedStage;
    for (const item of expandItems(items, ctx.templates)) {
      if (typeof item.id !== 'string') fail('bad_item', 'every item needs an id');
      stage = item.stage ?? stage;
      if (typeof stage !== 'string') fail('no_stage', `item "${item.id}" has no stage tag (set one on the first item of the stack)`);
      const built = buildPart(item, ctx);
      const attachments = expandRepeats(item.attachments);
      const engines = item.engines ? engineChildren(item, item.engines, stage, ctx) : [];

      const attach = {};
      // `fwdOverlapM`: the next item nests this far inside this one (S2 skirt inside the interstage).
      if (built.extent !== null) attach.fwd = { position: [0, 0, built.extent - (item.fwdOverlapM ?? 0)] };
      for (const att of attachments) attach[att.point.name] = pointFor(att.point, built.extent, item.id);
      for (const eng of engines) attach[eng.pointName] = eng.point;
      const spec = {
        id: item.id,
        kind: built.kind,
        name: item.name,
        capabilities: { ...built.capabilities, stage },
        attach,
        massProperties: built.massProperties,
      };
      if (prev === null) assembly = createAssembly({ root: spec });
      else assembly.attach(prev.partId, prev.point, spec);

      parts.push({ id: item.id, kind: built.kind, stage });
      if (built.shapesHeight) heightParts.push({ id: item.id, extent: built.extent });
      for (const eng of engines) {
        assembly.attach(item.id, eng.pointName, eng.spec);
        parts.push({ id: eng.spec.id, kind: 'engine', stage });
      }
      for (const att of attachments) place(att.stack, { partId: item.id, point: att.point.name }, stage);
      prev = { partId: item.id, point: 'fwd' };
    }
  };
  place(vehicle.stack, null, undefined);

  const verdict = assembly.validate();
  if (!verdict.ok) fail('invalid_assembly', verdict.errors.map((e) => e.message).join('; '));

  let top = -Infinity;
  let bottom = Infinity;
  for (const { id, extent } of heightParts) {
    const pose = assembly.transformOf(id);
    const axis = pose.matrix[8]; // z component of the part's +Z axis in the assembly frame
    top = Math.max(top, pose.position[2] + Math.max(0, extent * axis));
    bottom = Math.min(bottom, pose.position[2] + Math.min(0, extent * axis));
  }
  return {
    assembly,
    info: { id: vehicle.id, name: vehicle.name, heightM: top - bottom, parts, burns: vehicle.burns ?? [], targets: vehicle.targets ?? [] },
  };
}

/**
 * Build a FeedSystem for a built vehicle (S08b <-> S10 integration).
 *
 * Every tank part is registered in its stage domain with the propellant it already holds; every
 * liquid-bipropellant engine is registered in its stage domain and routed to that stage's fuel and
 * oxidizer tanks. Engines whose record does not establish an O/F are registered with the
 * propellant catalog's overall-engine reference (`{ source: 'propellant-reference' }`).
 *
 * The tank holder (`part.capabilities.propellantTank`) and the feed share ONE source of truth:
 *   - `part.massSource` reads the feed's live state (so assembly mass properties never go stale),
 *   - every `feed.tick()` refreshes `holder.state` and `holder.masses`.
 * @returns {object} the validated FeedSystem (its `tick` is wrapped to sync the holders)
 */
export function createVehicleFeed(assembly, info, { crossfeed = false } = {}) {
  if (!assembly || typeof assembly.get !== 'function' || typeof assembly.invalidateMass !== 'function') {
    fail('bad_assembly', 'createVehicleFeed: expected an Assembly');
  }
  if (!isObject(info) || !Array.isArray(info.parts)) fail('bad_info', 'createVehicleFeed: info.parts is required');
  const feed = createFeedSystem({ crossfeed });
  const tanksByStage = new Map();
  const syncers = [];

  const stageOf = (part, entry, what) => {
    const stage = part.capabilities?.stage ?? entry.stage;
    if (typeof stage !== 'string' || stage.length === 0) fail('no_stage', `${what} "${part.id}" has no stage tag`);
    return stage;
  };

  for (const entry of info.parts) {
    const part = assembly.get(entry.id);
    const holder = part.capabilities?.propellantTank;
    if (!holder) continue;
    const stage = stageOf(part, entry, 'tank');
    feed.addTank({ id: part.id, tank: holder.tank, domain: stage, ...holder.masses });
    const components = holder.tank.contents.map((c) => c.component);
    if (!tanksByStage.has(stage)) tanksByStage.set(stage, []);
    tanksByStage.get(stage).push({ id: part.id, components });
    // The holder keeps only the fields the vehicle data established (e.g. fuelMass); mirror them.
    const keys = Object.keys(holder.masses);
    const sync = () => {
      const live = feed.getTankState(part.id);
      holder.state = live;
      holder.masses = Object.freeze(Object.fromEntries(keys.map((key) => [key, live[key]])));
    };
    syncers.push(sync);
    const feedSource = feed.massSource(part.id);
    part.massSource = () => {
      sync();
      return feedSource();
    };
    part.invalidateMass();
    feed.bindMassTarget(part.id, { assembly, partId: part.id });
  }

  for (const entry of info.parts) {
    const part = assembly.get(entry.id);
    const engine = part.capabilities?.resolvedEngine;
    if (!engine || engine.kind !== 'liquid-bipropellant') continue;
    const stage = stageOf(part, entry, 'engine');
    feed.addEngine({
      id: part.id,
      engine,
      domain: stage,
      ...(engine.mixtureRatio === null ? { mixtureRatio: { source: 'propellant-reference' } } : {}),
    });
    for (const tank of tanksByStage.get(stage) ?? []) {
      for (const component of tank.components) feed.addRoute({ tankId: tank.id, engineId: part.id, component });
    }
  }

  const verdict = feed.validate();
  if (!verdict.ok) fail('invalid_feed', `createVehicleFeed: ${verdict.errors.map((e) => e.message).join('; ')}`);

  const syncAll = () => {
    for (const sync of syncers) sync();
  };
  // Every mutating feed entry point refreshes the vehicle holders, so assembly mass properties and
  // summariseVehicle() can never read a stale propellant mass between ticks.
  for (const name of ['tick', 'loadTank', 'setTankMasses', 'loadMaster']) {
    if (typeof feed[name] !== 'function') continue;
    const base = feed[name].bind(feed);
    feed[name] = (...args) => {
      const result = base(...args);
      syncAll();
      return result;
    };
  }
  return feed;
}

/**
 * Change the propellant masses of one tank part and invalidate the mass caches.
 * @param {string} partId
 * @param {{fuelMass?:number, oxidizerMass?:number}} masses
 */
export function setTankMasses(assembly, partId, masses) {
  const part = assembly.get(partId);
  const holder = part.capabilities.propellantTank;
  if (!holder) fail('not_a_tank', `part "${partId}" is not a propellant tank`);
  // Atomic: build and validate the new state first (it throws on invalid or over-capacity masses),
  // publish masses and state together only afterwards, then invalidate the mass caches.
  const proposed = normaliseTankMasses(masses, `setTankMasses("${partId}")`);
  const state = createTankStateFromMasses(holder.tank, proposed);
  holder.masses = proposed;
  holder.state = state;
  part.invalidateMass();
}
