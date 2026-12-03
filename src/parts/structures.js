// Structures (S06b): skirts, interstages, fairing halves, adapters, landing-leg sets.
//
// Everything is data-driven: a part definition (data/parts/*.json) says WHICH geometry
// (`geometry.type`), HOW it is built (`structure.construction`), its named subsystem masses and
// its calibration reference. This module branches on those data fields only, never on a part
// id or role string (PROTOCOL §2.4).
//
// Frames. Shell-like parts (cylinder, frustum, ogiveCylinder): z along the vehicle axis,
// z = 0 at the AFT end, +z forward. Leg sets: z = 0 at the attach plane, legs extend to -z.
// Mass properties are about the part's own centroid: { mass, centroidZ, inertia{Ixx,Iyy,Izz} }.
// Fractional-ring parts additionally carry exact mass-weighted radial moments for their
// sector COM. These are derived from the shell geometry and every mass layer, not part IDs.
//
// Layer 1 (physical): wall from the axial line load  N' = P / (2 pi r cos(alpha)),
//   t = max(minGauge, N' SF / (sigma_allow * knockdown)),  then a named stiffener multiplier.
//   sandwich: both faces share the load. The solved thickness is PER FACE SHEET (minGauge too);
//   areal mass = rho (2 t_face) + rho_core t_core, total thickness = 2 t_face + t_core.
//   lattice: longeron area from the same load; hoops/diagonals as ratios of it. Hoops and
//   diagonals are optional (count 0 = disabled); symmetry rules live in geometry.js lattice().
//   legSet:  tube wall from axial strut load. Column buckling is NOT modelled (no modulus in
//   the materials catalog); `sizing.qualificationGaps` says so on every part.
// Layer 2/3: see mass-layers.js. Layer 1 NEVER contains the calibration residual; the residual
// appears once in layer 3 and once in the mass properties (distributed pro-rata with the primary
// structure: same centroid, inertia scaled by the same factor).

import { defineSchema, resolveParams } from './schema.js';
import { getMaterial, resolveMaterialRef } from './materials.js';
import { combineMassProperties, cylinder, frustum, lattice, ogive } from '../math/geometry.js';
import { buildMassReport } from './mass-layers.js';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const QUALIFICATION_GAPS = Object.freeze([
  'no shell-buckling knockdown beyond the supplied stabilityKnockdown',
  'no joints, cut-outs or local load introduction',
  'no thermal, acoustic or dynamic load cases',
]);
const RESIDUAL_DISTRIBUTION = 'pro-rata with the primary structure: same centroid, inertia scaled by (primary + residual) / primary; applied once';
const LEG_GAPS = Object.freeze([...QUALIFICATION_GAPS, 'no column (Euler) buckling: catalog has no modulus', 'no hinge / lock sizing']);

// ---------------------------------------------------------------------------- material

function resolveStructureMaterial(materialId, allowableOverridePa, label) {
  const material = getMaterial(materialId);
  if (!material) throw new RangeError(`${label}: unknown material "${materialId}"`);
  const density = material.densityKgM3.value;
  if (!(density > 0)) throw new RangeError(`${label}: material "${materialId}" has no established density`);
  let allowablePa;
  let basis;
  if (allowableOverridePa !== undefined && allowableOverridePa !== null) {
    if (!(Number.isFinite(allowableOverridePa) && allowableOverridePa > 0)) {
      throw new RangeError(`${label}: allowableStressPa must be a finite number > 0, got ${allowableOverridePa}`);
    }
    allowablePa = allowableOverridePa;
    basis = 'explicit allowableStressPa supplied by the part data (engineering assumption, not a catalog value)';
  } else if (material.yieldStrengthPa.value > 0) {
    allowablePa = material.yieldStrengthPa.value;
    basis = `catalog yield strength (${material.yieldStrengthPa.condition}); NOT a design allowable`;
  } else {
    throw new RangeError(`${label}: material "${materialId}" has no established yield strength; supply structure.allowableStressPa in the part data`);
  }
  return { material, densityKgM3: density, allowablePa, basis };
}

function sizeThickness({ loadN, radius, cosAlpha, safetyFactor, allowablePa, knockdown, minGauge }) {
  const lineLoad = loadN / (2 * Math.PI * radius * cosAlpha);
  const required = (lineLoad * safetyFactor) / (allowablePa * knockdown);
  return required >= minGauge
    ? { thickness: required, governing: 'load', lineLoadNPerM: lineLoad }
    : { thickness: minGauge, governing: 'minGauge', lineLoadNPerM: lineLoad };
}

// ---------------------------------------------------------------------------- helpers

const scaleProps = (p, k) => ({
  mass: p.mass * k,
  centroidZ: p.centroidZ,
  volume: Number.isFinite(p.volume) ? p.volume * k : undefined,
  inertia: { Ixx: p.inertia.Ixx * k, Iyy: p.inertia.Ixx * k, Izz: p.inertia.Izz * k },
});

/** Mass spread as a thin ring (axisymmetric point masses): Izz = m r^2, Ixx = m r^2 / 2. */
const ringMass = (mass, radius, z) => ({
  mass,
  centroidZ: z,
  inertia: { Ixx: (mass * radius * radius) / 2, Iyy: (mass * radius * radius) / 2, Izz: mass * radius * radius },
});

function shellGeometry(type, v) {
  if (type === 'cylinder') {
    return { shapes: [cylinder({ radius: v.radius, length: v.length })], length: v.length, loadRadius: v.radius, meanRadius: v.radius, cosAlpha: 1 };
  }
  if (type === 'frustum') {
    const dr = Math.abs(v.aftRadius - v.forwardRadius);
    return {
      shapes: [frustum({ aftRadius: v.aftRadius, forwardRadius: v.forwardRadius, length: v.length })],
      length: v.length,
      loadRadius: Math.min(v.aftRadius, v.forwardRadius),
      meanRadius: (v.aftRadius + v.forwardRadius) / 2,
      cosAlpha: v.length / Math.hypot(v.length, dr),
    };
  }
  if (type === 'ogiveCylinder') {
    return {
      shapes: [cylinder({ radius: v.radius, length: v.cylinderLength }), ogive({ radius: v.radius, length: v.ogiveLength, z: v.cylinderLength })],
      length: v.cylinderLength + v.ogiveLength,
      loadRadius: v.radius,
      meanRadius: v.radius,
      cosAlpha: 1,
    };
  }
  throw new RangeError(`unsupported shell geometry type "${type}"`);
}

const ringFraction = (v) => (v.ringFraction === undefined ? 1 : v.ringFraction);

function subsystemItems(definitionItems, overridesKg, label) {
  const overrides = overridesKg ?? {};
  const known = new Set(definitionItems.map((item) => item.name));
  for (const key of Object.keys(overrides)) {
    if (!known.has(key)) throw new RangeError(`${label}: no subsystem named "${key}" (have: ${[...known].join(', ') || 'none'})`);
  }
  return definitionItems.map((item) => ({
    ...item,
    ...(overrides[item.name] !== undefined ? { massOverrideKg: overrides[item.name] } : {}),
  }));
}

// ---------------------------------------------------------------------------- shell parts

function buildShellPart(definition, v, options) {
  const label = `structure "${definition.id}"`;
  const spec = definition.structure;
  const type = definition.geometry.type;
  const { densityKgM3, allowablePa, basis, material } = resolveStructureMaterial(v.material, spec.allowableStressPa, label);
  const geo = shellGeometry(type, v);
  // ringFraction scales retained mass only; axialLoad is specified for the complete 360-degree ring.
  const fraction = ringFraction(v);
  const construction = spec.construction;
  let primaryProps;
  let radialMassMomentKgM = null;
  let radialMassAxialMomentKgM2 = null;
  let sizing;
  let physicalItems;

  if (construction === 'monocoque' || construction === 'sandwich') {
    const faceCount = construction === 'sandwich' ? 2 : 1;
    const solved = sizeThickness({
      loadN: v.axialLoad,
      radius: geo.loadRadius,
      cosAlpha: geo.cosAlpha,
      safetyFactor: v.safetyFactor,
      allowablePa: allowablePa * faceCount,
      knockdown: v.stabilityKnockdown,
      minGauge: v.minGauge,
    });
    const faceThickness = solved.thickness; // per face sheet (the single skin for a monocoque)
    const faceSheetCount = faceCount;
    const faceSheetsTotal = faceThickness * faceSheetCount;
    const coreThickness = construction === 'sandwich' ? v.coreThickness : 0;
    const coreDensity = construction === 'sandwich' ? v.coreDensity : 0;
    const faceArealMass = densityKgM3 * faceSheetsTotal;
    const coreArealMass = coreDensity * coreThickness;
    const arealMass = faceArealMass + coreArealMass;
    const totalThickness = faceSheetsTotal + coreThickness;
    const equivalentDensity = arealMass / totalThickness;
    const shellComponents = geo.shapes.map((shape) => shape.shellProperties({ thickness: totalThickness, density: equivalentDensity }));
    primaryProps = combineMassProperties(shellComponents);
    // Preserve the extra radial moments while combining the cylinder and ogive. They are
    // raw integrals, so component contributions add directly before any mass scaling.
    radialMassMomentKgM = shellComponents.reduce((sum, item) => sum + item.radialMassMomentKgM, 0);
    radialMassAxialMomentKgM2 = shellComponents.reduce((sum, item) => sum + item.radialMassAxialMomentKgM2, 0);
    sizing = construction === 'sandwich'
      ? {
        construction,
        faceSheetThicknessM: faceThickness,
        faceSheetCount,
        faceSheetsTotalThicknessM: faceSheetsTotal,
        coreThicknessM: coreThickness,
        totalThicknessM: totalThickness,
        faceSheetArealMassKgM2: faceArealMass,
        coreArealMassKgM2: coreArealMass,
        arealMassKgM2: arealMass,
        governing: solved.governing,
        lineLoadNPerM: solved.lineLoadNPerM,
      }
      : { construction, thicknessM: faceThickness, totalThicknessM: totalThickness, arealMassKgM2: arealMass, governing: solved.governing, lineLoadNPerM: solved.lineLoadNPerM };
    const skinKg = primaryProps.mass * (faceArealMass / arealMass);
    physicalItems = construction === 'sandwich'
      ? [
        { name: 'face sheets', massKg: skinKg, basis: `${faceSheetCount} x ${(faceThickness * 1e3).toFixed(2)} mm per sheet, ${solved.governing} governs; ${material.id}` },
        { name: 'core', massKg: primaryProps.mass - skinKg, basis: `${(coreThickness * 1e3).toFixed(1)} mm at ${coreDensity} kg/m^3` },
      ]
      : [{ name: 'skin', massKg: primaryProps.mass, basis: `t ${(faceThickness * 1e3).toFixed(2)} mm, ${solved.governing} governs; ${material.id}` }];
  } else if (construction === 'lattice') {
    if (type !== 'cylinder') throw new RangeError(`${label}: lattice construction needs a cylinder geometry, got "${type}"`);
    const requiredArea = (v.axialLoad * v.safetyFactor) / (allowablePa * v.stabilityKnockdown * v.longeronCount);
    const longeronArea = Math.max(requiredArea, v.minLongeronArea);
    const frame = lattice({
      radius: v.radius,
      length: v.length,
      longerons: { count: v.longeronCount, area: longeronArea },
      // count 0 disables a group (same rule in geometry.js); areas of disabled groups are not used.
      hoops: { count: v.hoopCount ?? 0, area: longeronArea * (v.hoopAreaRatio ?? 0) },
      diagonals: {
        count: v.diagonalCount ?? 0,
        area: longeronArea * (v.diagonalAreaRatio ?? 0),
        ...(v.diagonalSweepAngle !== undefined ? { sweepAngle: v.diagonalSweepAngle } : {}),
      },
    });
    primaryProps = frame.solidProperties(densityKgM3);
    sizing = { construction, longeronAreaM2: longeronArea, governing: requiredArea >= v.minLongeronArea ? 'load' : 'minGauge', members: frame.members.map((m) => ({ kind: m.kind, count: m.count, areaM2: m.area })) };
    physicalItems = frame.members.map((m) => ({ name: `${m.kind}s`, massKg: densityKgM3 * m.volume, basis: `${m.count} x ${(m.area * 1e4).toFixed(2)} cm^2; ${material.id}` }));
  } else {
    throw new RangeError(`${label}: unknown construction "${construction}"`);
  }

  // Layer 1 multiplier for stringers / frames (named, one number, source in the data file).
  const stiffenerFactor = v.stiffenerFactor;
  const extraKg = primaryProps.mass * (stiffenerFactor - 1);
  const physical = [...physicalItems];
  if (extraKg > 0) physical.push({ name: 'stiffeners / frames', massKg: extraKg, basis: `x${stiffenerFactor} multiplier on the shell (${spec.stiffenerSource ?? 'no source'})` });
  const residualKg = spec.calibration?.residualKg ?? 0;
  const shellMassKg = primaryProps.mass * stiffenerFactor * fraction + residualKg;
  if (!(shellMassKg > 0)) throw new RangeError(`${label}: residual ${residualKg} kg removes the whole shell`);
  // The residual is spread like the shell (same centroid, same inertia radius), so a
  // negative correction can never create a negative mass item.
  const shellScaled = scaleProps(primaryProps, shellMassKg / primaryProps.mass);
  // Stiffeners and the calibration residual are explicitly distributed pro-rata with the
  // shell, so their radial moments receive the exact same scale as its mass properties.
  const shellScale = shellMassKg / primaryProps.mass;
  if (radialMassMomentKgM !== null) radialMassMomentKgM *= shellScale;
  if (radialMassAxialMomentKgM2 !== null) radialMassAxialMomentKgM2 *= shellScale;
  sizing = { ...sizing, residualKg, residualDistribution: RESIDUAL_DISTRIBUTION };
  for (const item of physical) item.massKg *= fraction;

  const subsystems = subsystemItems(spec.subsystems ?? [], options.subsystemOverridesKg, label);
  const report = buildMassReport({
    id: definition.id,
    physical,
    subsystems,
    calibration: spec.calibration ? { ...spec.calibration, distribution: RESIDUAL_DISTRIBUTION } : null,
    massOverrideKg: options.massOverrideKg,
  });

  const items = [shellScaled];
  for (const item of report.layers.subsystems.items) {
    const source = subsystems.find((s) => s.name === item.name);
    const z = (source.at ?? 0.5) * geo.length;
    const radius = geo.meanRadius * (source.radiusFraction ?? 1);
    items.push(ringMass(item.massKg, radius, z));
    // Subsystems are part of the fairing half too. Include their actual overridden/model
    // masses and their own radial/axial locations in the sector descriptor.
    if (radialMassMomentKgM !== null) radialMassMomentKgM += item.massKg * radius;
    if (radialMassAxialMomentKgM2 !== null) radialMassAxialMomentKgM2 += item.massKg * radius * z;
  }
  return finalise(definition, v, report, items, {
    geometry: { type, length: geo.length, ringFraction: fraction }, material, allowablePa,
    allowableBasis: basis, sizing, gaps: QUALIFICATION_GAPS,
    radialMassMomentKgM, radialMassAxialMomentKgM2,
  });
}

// ---------------------------------------------------------------------------- leg sets

function buildLegSet(definition, v, options) {
  const label = `structure "${definition.id}"`;
  const spec = definition.structure;
  const { densityKgM3, allowablePa, basis, material } = resolveStructureMaterial(v.material, spec.allowableStressPa, label);
  const n = v.legCount;
  const strutLoad = (v.landingLoad * v.safetyFactor) / (n * Math.cos(v.deployedTilt) * v.stabilityKnockdown);
  const requiredArea = strutLoad / allowablePa;
  const ro = v.outerDiameter / 2;
  const requiredWall = requiredArea / (Math.PI * v.outerDiameter);
  const wall = Math.max(requiredWall, v.minGauge);
  if (!(wall < ro)) throw new RangeError(`${label}: wall ${wall} m does not fit a tube of outer radius ${ro} m; use a larger outerDiameter`);
  const ri = ro - wall;
  const legMass = densityKgM3 * Math.PI * (ro * ro - ri * ri) * v.legLength;
  const s = Math.sin(v.stowedTilt);
  const c = Math.cos(v.stowedTilt);
  const iAxial = (legMass * (ro * ro + ri * ri)) / 2;
  const iPerp = (legMass * (3 * (ro * ro + ri * ri) + v.legLength * v.legLength)) / 12;
  const rc = v.attachRadius + (v.legLength / 2) * s;
  const residualKg = spec.calibration?.residualKg ?? 0;
  const tubeKg = n * legMass;
  if (!(tubeKg + residualKg > 0)) throw new RangeError(`${label}: residual ${residualKg} kg removes the whole leg set`);
  const tubeScale = (tubeKg + residualKg) / tubeKg; // residual spread like the tubes
  const tubes0 = {
    mass: tubeKg,
    centroidZ: -(v.legLength / 2) * c,
    inertia: {
      Ixx: n * (iPerp * (1 - (s * s) / 2) + (iAxial * s * s) / 2 + (legMass * rc * rc) / 2),
      Iyy: n * (iPerp * (1 - (s * s) / 2) + (iAxial * s * s) / 2 + (legMass * rc * rc) / 2),
      Izz: n * (iPerp * s * s + iAxial * c * c + legMass * rc * rc),
    },
  };
  // Residual applied ONCE to mass properties (pro-rata with the tubes); layer 1 keeps the pure tube mass.
  const tubes = { mass: tubes0.mass * tubeScale, centroidZ: tubes0.centroidZ, inertia: { Ixx: tubes0.inertia.Ixx * tubeScale, Iyy: tubes0.inertia.Iyy * tubeScale, Izz: tubes0.inertia.Izz * tubeScale } };

  const physical = [{ name: 'strut tubes', massKg: tubeKg, basis: `${n} x tube D ${(v.outerDiameter * 1e3).toFixed(0)} mm, wall ${(wall * 1e3).toFixed(2)} mm (${wall > requiredWall ? 'minGauge' : 'load'} governs); ${material.id}` }];
  const subsystems = subsystemItems(spec.subsystems ?? [], options.subsystemOverridesKg, label);
  const report = buildMassReport({ id: definition.id, physical, subsystems, calibration: spec.calibration ? { ...spec.calibration, distribution: RESIDUAL_DISTRIBUTION } : null, massOverrideKg: options.massOverrideKg });

  const items = [tubes];
  for (const item of report.layers.subsystems.items) {
    const source = subsystems.find((x) => x.name === item.name);
    const along = source.along ?? 0.5; // 0 = attach plane, 1 = foot
    items.push(ringMass(item.massKg, v.attachRadius + along * v.legLength * s, -along * v.legLength * c));
  }
  return finalise(definition, v, report, items, {
    geometry: { type: 'legSet', length: v.legLength * c, legCount: n },
    material,
    allowablePa,
    allowableBasis: basis,
    sizing: { construction: 'strut', residualKg, residualDistribution: RESIDUAL_DISTRIBUTION, strutLoadN: strutLoad, wallM: wall, governing: wall > requiredWall ? 'minGauge' : 'load', legMassKg: legMass },
    gaps: LEG_GAPS,
  });
}

// ---------------------------------------------------------------------------- common tail

function finalise(definition, v, report, items, extra) {
  const nonNegativeItems = items.filter((item) => item.mass > 0);
  const layered = combineMassProperties(nonNegativeItems.map((item) => ({ ...item, inertia: { ...item.inertia, Iyy: item.inertia.Ixx } })));
  // A part-level massOverrideKg keeps the layered shape (centroid, inertia radius) and rescales it.
  const k = layered.mass > 0 ? report.totalKg / layered.mass : 0;
  const properties = Object.freeze({
    mass: report.totalKg,
    centroidZ: layered.centroidZ,
    inertia: Object.freeze({ Ixx: layered.inertia.Ixx * k, Iyy: layered.inertia.Ixx * k, Izz: layered.inertia.Izz * k }),
  });
  // A part-level mass override uniformly rescales the complete layered shape, so it cancels
  // from these ratios. The denominator is the pre-override layered mass; centroidZ is also
  // unchanged by that uniform scale.
  const sectorMoments = extra.radialMassMomentKgM !== null && extra.radialMassMomentKgM !== undefined
    && layered.mass > 0
    ? Object.freeze({
      meanRadius: extra.radialMassMomentKgM / layered.mass,
      radialZMoment: (extra.radialMassAxialMomentKgM2 - layered.centroidZ * extra.radialMassMomentKgM) / layered.mass,
    })
    : null;
  const part = {
    id: definition.id,
    name: definition.name,
    kind: definition.kind,
    params: v,
    geometry: Object.freeze(extra.geometry),
    material: extra.material,
    allowable: Object.freeze({ stressPa: extra.allowablePa, basis: extra.allowableBasis }),
    sizing: Object.freeze({ ...extra.sizing, qualificationGaps: extra.gaps }),
    properties,
    ...(sectorMoments ? { sectorMoments } : {}),
    capabilities: definition.capabilities ?? {},
    report,
    massReport() {
      return report;
    },
  };
  return Object.freeze(part);
}

// ---------------------------------------------------------------------------- public API

const SHELL_TYPES = new Set(['cylinder', 'frustum', 'ogiveCylinder']);

/**
 * Build one structure from a registered (or plain) definition and parameter values.
 * @param {object} definition  { id, name, kind, params (schema), geometry:{type}, structure:{...} }
 * @param {object} [input]     parameter values (SI numbers or { value, unit })
 * @param {{massOverrideKg?:number, subsystemOverridesKg?:Record<string,number>}} [options]
 */
export function buildStructure(definition, input = {}, options = {}) {
  if (!isObject(definition) || !isObject(definition.geometry) || !isObject(definition.structure)) {
    throw new TypeError('buildStructure: pass a part definition with `geometry` and `structure` objects');
  }
  // A registry hands over a defined schema; a plain JSON definition carries the raw spec.
  const schema = Array.isArray(definition.params?.keys) ? definition.params : defineSchema(definition.params, { subject: `structure "${definition.id}" schema` });
  // resolveRef makes `ref` params (material ids) real: an unknown id is a ValidationError.
  const values = resolveParams(schema, input, {
    subject: `structure "${definition.id}" parameters`,
    resolveRef: resolveMaterialRef,
  });
  const type = definition.geometry.type;
  if (type === 'legSet') return buildLegSet(definition, values, options);
  if (SHELL_TYPES.has(type)) return buildShellPart(definition, values, options);
  throw new RangeError(`structure "${definition.id}": unsupported geometry type "${type}"`);
}

/** Register every structure definition of a parsed data file ({ parts: [...] }) in a registry. */
export function registerStructureParts(registry, data) {
  if (!isObject(data) || !Array.isArray(data.parts)) throw new TypeError('registerStructureParts: data must be { parts: [...] }');
  return data.parts.map((definition) => registry.register(definition));
}

/** Per-part mass report (the 3 layers). */
export function massReport(part) {
  if (!part || typeof part.massReport !== 'function') throw new TypeError('massReport: pass a part built by buildStructure()');
  return part.massReport();
}
