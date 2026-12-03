/**
 * Thermal models (S09, Plan §4.6): stagnation-point convective heating, a per-surface temperature node,
 * and material-limit reporting. Everything respects the materials.js contract: specific heat is SAMPLED
 * data with bounded temperature coverage, emissivity is a set of condition-specific observations (some are
 * proxies), and thermal limits distinguish melting, glass-transition and service-limit. Nothing unknown is
 * guessed: a missing or out-of-range property gives an explicit not-established result.
 *
 * ENERGY BALANCE (stepThermalNode)
 *   m = areal mass * area                           [kg]   (areal mass given, or thickness * established density)
 *   E = q_net * area * dt                           [J]    q_net = NET heat flux INTO the node, supplied by the caller
 *   T_next = T + E / (m * cp(T_mid))                       cp from the material's sampled curve, evaluated at the
 *                                                          predictor midpoint T_mid = T + 0.5 * E / (m * cp(T)); every
 *                                                          cp evaluation must lie inside the sampled range.
 *   FAILURE CONTRACT  A step never mutates its node (nodes are frozen). When a specific-heat value is not established
 *   (at T, at the predictor midpoint, or at the new temperature) the result is { ok:false, node (the SAME object),
 *   code, reason }. Invalid arguments throw ThermalError 'bad_node' | 'bad_input'; a step whose net loss would drive
 *   the temperature to or below zero throws 'nonphysical'. Either way the caller's node is untouched.
 *   A node stores only the material id and stepThermalNode re-resolves it from the catalog, so a node can be stepped
 *   only for a catalogued material (an unregistered material object can size a node but its step throws).
 *   Radiative cooling is NOT modelled: the emissivity data in materials.js is condition-specific and partly
 *   proxy, and the Stefan-Boltzmann constant is not defined in constants.js. A caller wanting radiation must pass
 *   a net flux it has justified. Conduction, ablation, phase change and surface-temperature gradients are not modelled:
 *   the node is lumped (one uniform temperature).
 *
 * STAGNATION HEATING (stagnationHeatFlux)
 *   Sutton-Graves form q = k sqrt(rho / Rn) V^3 (see STAGNATION_CORRELATIONS for the record and its limits).
 *   Valid only as a stagnation-point estimate on a blunt body of effective nose radius Rn in air; a surface
 *   gets it only by declaring `heating: { kind: 'stagnation-point', effectiveNoseRadius }` in aero-surfaces.js.
 *   Shadowing, incidence (whether the stagnation point faces the flow), wall-temperature correction, radiative
 *   heating and non-air gases are not modelled.
 */
import { createTable1D, interp1D } from '../math/interp.js';
import { DEFAULTS } from '../config/constants.js';
import { getMaterial } from './materials.js';
import { isAeroSurface } from './aero-surfaces.js';

const TOL_ABS = DEFAULTS.tolerance.absolute;

export class ThermalError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ThermalError';
    this.code = code;
  }
}
const fail = (code, message) => {
  throw new ThermalError(code, message);
};
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

// ------------------------------------------------------------------------ stagnation heating

/**
 * Correlation records (data, with provenance). k units: W/m^2 = k * sqrt(rho [kg/m^3] / Rn [m]) * V^3 [m/s]^3.
 */
export const STAGNATION_CORRELATIONS = Object.freeze({
  'sutton-graves-air': Object.freeze({
    id: 'sutton-graves-air',
    gas: 'air',
    form: 'q = k * sqrt(rho / Rn) * V^3',
    k: 1.7415e-4,
    kUnits: 'kg^0.5 m^-1 (inputs: rho kg/m^3, Rn m, V m/s; result W/m^2)',
    evidence: 'correlation',
    confidence: 'medium',
    source: Object.freeze({
      primary: 'Sutton, K. and Graves, R. A., NASA TR R-376 (1971), https://ntrs.nasa.gov/citations/19720003329',
      primaryReportRead: false,
      valueCheckedAgainst: 'arXiv:2611.16291 (Hayabusa2 capsule paper) Appendix I eq. I.2, which quotes k = 1.7415e-4 kg^0.5 m^-1 for the Sutton-Graves relation. '
        + 'The primary report itself was NOT read in S09; the form and k are confirmed only through that secondary citation.',
    }),
    alternatives: Object.freeze([
      Object.freeze({ name: 'Chapman', k: 1.63e-4, source: 'quoted in arXiv:2104.11831 eq. 5.6 (secondary)' }),
      Object.freeze({ name: 'Sutton-Graves (rounded)', k: 1.74e-4, source: 'quoted in arXiv:2104.11831 eq. 5.5 (secondary)' }),
      Object.freeze({ name: 'Detra-Hidalgo', kExpression: '1.45e-4 * V_kmps^0.15', source: 'quoted in arXiv:2104.11831 eq. 5.7 (secondary)' }),
      Object.freeze({ name: 'upper value used by that text', k: 1.83e-4, source: 'arXiv:2104.11831 eq. 5.4 (secondary)' }),
    ]),
    uncertainty: 'Not quantified for this use. Secondary literature gives constant-k values from 1.63e-4 to 1.83e-4 (-6.4 % / +5.1 % about 1.7415e-4) and a velocity-dependent alternative.',
    validity: Object.freeze({
      gas: 'air only',
      surface: 'stagnation point of a blunt body; Rn is the effective nose radius',
      speedRange: null,
      rangeStatus: 'speed and density validity bounds NOT verified from the primary report; callers must not rely on the formula outside the conditions it was fitted for',
      wallCondition: 'no wall-enthalpy or wall-temperature correction is applied; whether the original fit refers to a cold wall was not verified',
    }),
  }),
});

/**
 * Stagnation-point convective heat flux [W/m^2].
 * @param {{density:number, speed:number, noseRadius:number, correlationId?:string}} input
 *   density [kg/m^3] >= 0, speed [m/s] = air-relative speed >= 0, noseRadius [m] > 0.
 * @returns {{heatFluxWm2:number, correlationId:string, evidence:string, confidence:string, validityVerified:false, notes:string[]}}
 */
export function stagnationHeatFlux({ density, speed, noseRadius, correlationId = 'sutton-graves-air' } = {}) {
  const c = STAGNATION_CORRELATIONS[correlationId];
  if (!c || !Object.hasOwn(STAGNATION_CORRELATIONS, correlationId)) fail('unknown_correlation', `unknown stagnation correlation "${String(correlationId)}"`);
  if (!isNum(density) || density < 0) fail('bad_input', `density must be finite and >= 0 [kg/m^3], got ${density}`);
  if (!isNum(speed) || speed < 0) fail('bad_input', `speed must be finite and >= 0 [m/s], got ${speed}`);
  if (!isNum(noseRadius) || !(noseRadius > 0)) fail('bad_input', `noseRadius must be finite and > 0 [m], got ${noseRadius}`);
  const q = c.k * Math.sqrt(density / noseRadius) * speed ** 3;
  if (!Number.isFinite(q)) fail('bad_input', 'heat flux overflowed; inputs are outside any physical range');
  return {
    heatFluxWm2: q,
    correlationId,
    evidence: c.evidence,
    confidence: c.confidence,
    validityVerified: false,
    notes: [c.validity.rangeStatus, c.validity.wallCondition, 'no shadowing, incidence or radiative-heating treatment'],
  };
}

/**
 * Stagnation heating for an aero surface, only if the surface declares it (surface.heating).
 * @returns {{applicable:false, reason:string} | ({applicable:true, noseRadius:number, basis:string} & ReturnType<typeof stagnationHeatFlux>)}
 */
export function surfaceStagnationHeating(surface, { density, speed, correlationId } = {}) {
  if (!isAeroSurface(surface)) fail('bad_surface', 'surfaceStagnationHeating: expected a surface from createAeroSurface()');
  const h = surface.heating;
  if (!h) {
    return { applicable: false, reason: 'surface declares no stagnation-point heating; the nose correlation is not applied to arbitrary surfaces' };
  }
  const r = stagnationHeatFlux({ density, speed, noseRadius: h.effectiveNoseRadius, correlationId });
  return { applicable: true, noseRadius: h.effectiveNoseRadius, basis: h.basis, ...r };
}

// ---------------------------------------------------------------------------------- materials

function resolveMaterial(materialOrId) {
  const m = typeof materialOrId === 'string' ? getMaterial(materialOrId) : materialOrId;
  if (!m || typeof m !== 'object') fail('unknown_material', `unknown material ${String(typeof materialOrId === 'string' ? materialOrId : materialOrId?.id)}`);
  return m;
}

/**
 * Specific heat [J/(kg K)] at temperature T [K] from the material's SAMPLED data. Established only inside the
 * sampled range (linear interpolation between samples); never extrapolated, never guessed.
 * @returns {{established:true, value:number, basis:string} | {established:false, reason:string}}
 */
export function specificHeatAt(materialOrId, temperatureK) {
  const m = resolveMaterial(materialOrId);
  if (!isNum(temperatureK) || !(temperatureK > 0)) fail('bad_input', `temperature must be finite and > 0 [K], got ${temperatureK}`);
  const samples = m.specificHeat?.samples;
  if (!Array.isArray(samples) || samples.length === 0) return { established: false, reason: `${m.id}: no specific-heat samples in the catalog` };
  const points = samples
    .filter((s) => isNum(s.temperatureK) && isNum(s.valueJPerKgK))
    .map((s) => ({ t: s.temperatureK, v: s.valueJPerKgK }))
    .sort((a, b) => a.t - b.t);
  if (points.length >= 2) {
    for (let i = 1; i < points.length; i += 1) {
      if (!(points[i].t > points[i - 1].t)) return { established: false, reason: `${m.id}: specific-heat samples do not have strictly increasing temperatures` };
    }
    const lo = points[0].t;
    const hi = points[points.length - 1].t;
    if (temperatureK < lo || temperatureK > hi) {
      return { established: false, reason: `${m.id}: ${temperatureK} K is outside the sampled specific-heat range ${lo}-${hi} K` };
    }
    const table = createTable1D(points.map((p) => p.t), points.map((p) => p.v));
    return { established: true, value: interp1D(table, temperatureK), basis: `linear interpolation of ${points.length} samples (${lo}-${hi} K)` };
  }
  if (points.length === 1) {
    const only = points[0];
    if (Math.abs(temperatureK - only.t) <= TOL_ABS * Math.max(1, only.t)) return { established: true, value: only.v, basis: `single sample at ${only.t} K` };
    return { established: false, reason: `${m.id}: only one specific-heat sample exists, at ${only.t} K` };
  }
  const range = samples.find((s) => Array.isArray(s.temperatureRangeK) && s.temperatureRangeK.length === 2 && isNum(s.valueJPerKgK)
    && temperatureK >= s.temperatureRangeK[0] && temperatureK <= s.temperatureRangeK[1]);
  if (range) return { established: true, value: range.valueJPerKgK, basis: `value stated for ${range.temperatureRangeK[0]}-${range.temperatureRangeK[1]} K` };
  return { established: false, reason: `${m.id}: no specific-heat sample covers ${temperatureK} K` };
}

const CONCEPTS = Object.freeze(['melting', 'glass-transition', 'service-limit']);

/**
 * Where a temperature stands against every catalogued limit of a material. Limits are reported per concept
 * (melting / glass-transition / service-limit) and never merged; a concept with no catalog entry is reported as
 * not established rather than assumed. `state` is 'below' or 'at-or-above'; `withinUncertainty` is set when the
 * temperature is inside a limit's stated uncertainty band.
 */
export function thermalLimitReport(materialOrId, temperatureK) {
  const m = resolveMaterial(materialOrId);
  if (!isNum(temperatureK) || !(temperatureK > 0)) fail('bad_input', `temperature must be finite and > 0 [K], got ${temperatureK}`);
  const limits = (m.thermalLimits ?? []).map((l) => ({
    type: l.type,
    concept: l.concept,
    temperatureK: l.temperatureK,
    uncertaintyK: l.uncertaintyK ?? null,
    meaning: l.meaning,
    evidence: l.evidence,
    confidence: l.confidence,
    state: temperatureK >= l.temperatureK ? 'at-or-above' : 'below',
    withinUncertainty: isNum(l.uncertaintyK) ? Math.abs(temperatureK - l.temperatureK) <= l.uncertaintyK : null,
  }));
  const byConcept = {};
  for (const c of CONCEPTS) {
    const own = limits.filter((l) => l.concept === c);
    byConcept[c] = own.length === 0
      ? { established: false, exceeded: null, crossed: [] }
      : { established: true, exceeded: own.some((l) => l.state === 'at-or-above'), crossed: own.filter((l) => l.state === 'at-or-above').map((l) => l.type) };
  }
  const crossed = limits.filter((l) => l.state === 'at-or-above');
  return {
    materialId: m.id,
    temperatureK,
    limits,
    byConcept,
    notEstablished: (m.notEstablished ?? []).map((n) => ({ property: n.property, reason: n.reason })),
    summary: limits.length === 0 ? 'no limits established' : crossed.length === 0 ? 'below all catalogued limits' : `at or above: ${crossed.map((l) => `${l.type} (${l.concept})`).join(', ')}`,
  };
}

/**
 * The material's emissivity observations as catalogued, flagged proxy where applicable. This is a REPORT only:
 * no emissivity is selected and radiative cooling is not modelled (see header).
 */
export function emissivityReport(materialOrId) {
  const m = resolveMaterial(materialOrId);
  return {
    materialId: m.id,
    radiativeCoolingModelled: false,
    observations: (m.emissivityObservations ?? []).map((o) => ({
      value: o.value ?? null,
      range: o.range ? [...o.range] : null,
      uncertainty: o.uncertainty ?? null,
      temperatureK: o.temperatureK ?? null,
      temperatureRangeK: o.temperatureRangeK ? [...o.temperatureRangeK] : null,
      surfaceCondition: o.surfaceCondition,
      evidence: o.evidence,
      confidence: o.confidence,
      analogOf: o.analogOf ?? null,
      sourceUrl: o.sourceUrl ?? null,
      sourceNote: o.sourceNote ?? null,
      sourceAmbiguity: o.sourceAmbiguity ?? null,
      isProxy: o.evidence === 'proxy' || (o.analogOf !== null && o.analogOf !== undefined),
    })),
  };
}

// ---------------------------------------------------------------------------------- node

/**
 * Lumped thermal node for one surface/skin patch (immutable; stepThermalNode returns a new node).
 * @param {{materialId:string, areaM2:number, initialTemperatureK:number, arealMassKgM2?:number, thicknessM?:number}} spec
 *   Exactly one of arealMassKgM2 (effective thermal mass per area, may include substrate) or thicknessM (needs an
 *   established material density). Heat capacity is mass * specific heat; there is no default thickness.
 */
export function createThermalNode(spec) {
  if (!spec || typeof spec !== 'object') fail('bad_spec', 'thermal node spec must be an object');
  const m = resolveMaterial(spec.materialId);
  if (!isNum(spec.areaM2) || !(spec.areaM2 > 0)) fail('bad_spec', `areaM2 must be finite and > 0 [m^2], got ${spec.areaM2}`);
  if (!isNum(spec.initialTemperatureK) || !(spec.initialTemperatureK > 0)) fail('bad_spec', `initialTemperatureK must be finite and > 0 [K], got ${spec.initialTemperatureK}`);
  const hasAreal = spec.arealMassKgM2 !== undefined;
  const hasThick = spec.thicknessM !== undefined;
  if (hasAreal === hasThick) fail('bad_spec', 'give exactly one of arealMassKgM2 or thicknessM');
  let areal;
  if (hasAreal) {
    if (!isNum(spec.arealMassKgM2) || !(spec.arealMassKgM2 > 0)) fail('bad_spec', `arealMassKgM2 must be finite and > 0 [kg/m^2], got ${spec.arealMassKgM2}`);
    areal = spec.arealMassKgM2;
  } else {
    if (!isNum(spec.thicknessM) || !(spec.thicknessM > 0)) fail('bad_spec', `thicknessM must be finite and > 0 [m], got ${spec.thicknessM}`);
    const rho = m.densityKgM3?.value;
    if (!isNum(rho) || !(rho > 0)) fail('density_not_established', `${m.id}: density is not established in the catalog; give arealMassKgM2 instead`);
    areal = rho * spec.thicknessM;
  }
  return Object.freeze({
    materialId: m.id,
    areaM2: spec.areaM2,
    arealMassKgM2: areal,
    massKg: areal * spec.areaM2,
    temperatureK: spec.initialTemperatureK,
    absorbedEnergyJ: 0,
  });
}

/**
 * Advance a node by dt [s] under a net heat flux [W/m^2] into the node (negative = net loss).
 * @returns {{ok:true, node:object, cpJPerKgK:number, cpBasis:string, limits:object} | {ok:false, node:object, code:string, reason:string}}
 *   On ok:false the node is returned UNCHANGED (never advanced on guessed properties).
 */
export function stepThermalNode(node, { heatFluxWm2, dtS } = {}) {
  if (!node || typeof node !== 'object' || typeof node.materialId !== 'string' || !isNum(node.temperatureK) || !(node.temperatureK > 0)
    || !isNum(node.massKg) || !(node.massKg > 0) || !isNum(node.areaM2) || !(node.areaM2 > 0) || !isNum(node.absorbedEnergyJ)) {
    fail('bad_node', 'not a thermal node from createThermalNode()');
  }
  if (!isNum(heatFluxWm2)) fail('bad_input', `heatFluxWm2 must be finite [W/m^2], got ${heatFluxWm2}`);
  if (!isNum(dtS) || !(dtS > 0)) fail('bad_input', `dtS must be finite and > 0 [s], got ${dtS}`);
  const energy = heatFluxWm2 * node.areaM2 * dtS;
  if (!isNum(energy)) fail('bad_input', 'heat flux x area x dt overflowed; inputs are outside any physical range');
  const t0 = node.temperatureK;
  const cp0 = specificHeatAt(node.materialId, t0);
  if (!cp0.established) return { ok: false, node, code: 'specific_heat_not_established', reason: cp0.reason };
  const tPredict = t0 + (0.5 * energy) / (node.massKg * cp0.value);
  if (!(tPredict > 0)) fail('nonphysical', `predicted temperature ${tPredict} K is not positive; the net loss exceeds the node's heat content`);
  const cpMid = specificHeatAt(node.materialId, tPredict);
  if (!cpMid.established) return { ok: false, node, code: 'specific_heat_not_established', reason: `at the predictor midpoint: ${cpMid.reason}` };
  const t1 = t0 + energy / (node.massKg * cpMid.value);
  if (!(t1 > 0)) fail('nonphysical', `temperature ${t1} K is not positive; the net loss exceeds the node's heat content`);
  const cpEnd = specificHeatAt(node.materialId, t1);
  if (!cpEnd.established) return { ok: false, node, code: 'specific_heat_not_established', reason: `at the new temperature: ${cpEnd.reason}` };
  const next = Object.freeze({ ...node, temperatureK: t1, absorbedEnergyJ: node.absorbedEnergyJ + energy });
  return { ok: true, node: next, cpJPerKgK: cpMid.value, cpBasis: cpMid.basis, limits: thermalLimitReport(node.materialId, t1) };
}
