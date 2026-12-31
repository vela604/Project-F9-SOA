// Aero adapter (S11): vehicle/aero.js (S09) -> sim/core.js aero contract.
//
// core.js calls config.aero(context) once per tick with:
//   context.assembly       vehicle assembly (root frame; +Z toward the nose)
//   context.velocityBody   v_vehicle - v_air in BODY axes [m/s]
//   context.comRoot        COM in the root frame [m]
//   context.density, pressure, temperature, speedOfSound, viscosity, altitude
// and expects { forceBody, momentBody }: force [N] and moment ABOUT THE COM [N m], both in body axes.
//
// ZADS-5E (B6): optional `options.tierB` evaluator (from vehicle/aero-tier-b.js). When supplied
// and the body is booster-only (no upper stage / fairing in the assembly) the whole-vehicle Tier B
// table drives the wrench instead of the component panels; deflected grid-fin surfaces contribute
// their real physical delta force and moment computed from each fin's assembly pose and surface
// coefficients, and the Tier B validity record is propagated with the result.

import { computeVehicleAero } from '../vehicle/aero.js';

const zeros = () => ({ forceBody: new Float64Array(3), momentBody: new Float64Array(3) });

/** A single recoverable core: the F9 first stage, an FH centre core or one separated side booster. */
const BOOSTER_STAGE = /^(s1|core|s[lr]-b)$/;

function isBoosterOnlyAssembly(assembly) {
  if (!assembly || !assembly.nodes) return false;
  let only = null;
  for (const part of assembly.nodes.values()) {
    if (part.kind === 'fairing') return false;
    const stage = part.capabilities?.stage;
    if (stage) {
      if (!BOOSTER_STAGE.test(stage) || (only !== null && stage !== only)) return false;
      only = stage;
    }
    const id = part.id ?? '';
    if (id.startsWith('s2-') || id.includes('fairing')) return false;
  }
  return true;
}

const boosterShapeCache = new WeakMap();

/** Overall length and core radius of a booster assembly, cached per assembly revision. */
function boosterShape(assembly) {
  const hit = boosterShapeCache.get(assembly);
  if (hit && hit.revision === assembly.revision) return hit;
  let lengthM = 0;
  let radiusM = null;
  for (const part of assembly.nodes.values()) {
    const geometry = part.capabilities?.geometry;
    const tank = part.capabilities?.propellantTank?.tank;
    const p = geometry?.params ?? {};
    const extent = tank?.geometry?.overallLength ?? p.length
      ?? (Number.isFinite(p.cylinderLength) && Number.isFinite(p.ogiveLength) ? p.cylinderLength + p.ogiveLength : null);
    if (!Number.isFinite(extent) || geometry?.type === 'legSet' || part.kind === 'gridfin') continue;
    lengthM = Math.max(lengthM, assembly.transformOf(part.id).position[2] + extent);
    if (part.kind === 'skirt' && Number.isFinite(p.radius)) radiusM = p.radius;
  }
  const shape = { revision: assembly.revision, lengthM, radiusM };
  boosterShapeCache.set(assembly, shape);
  return shape;
}

/**
 * @param {object} [options]
 * @param {number} [options.referenceArea]  reference area for the optional CD/CL report [m^2]
 * @param {Object<string,number>|Function} [options.deflections]  surface deflection [rad], or a
 *        function(context) returning the object (actuators; S14)
 * @param {Object<string,number>|Function} [options.surfaceScales]  per-surface force scale, or a
 *        function(context) returning the object (grid-fin deploy fraction; M1-FIX-13)
 * @param {'bridge'|'refuse'} [options.gapPolicy='bridge']
 * @param {'clamp'|'refuse'} [options.domainPolicy='clamp']
 * @param {Function} [options.tierB]  optional createF9BoosterTierBAero() evaluator
 * @param {Function|number} [options.finsDeployed]  deployment fraction or context provider
 * @param {Function|number} [options.legsDeployed]  deployment fraction or context provider
 * @param {Function|number} [options.srpThrustN]     SRP thrust magnitude or context provider
 * @returns {(context:object) => {forceBody:Float64Array, momentBody:Float64Array}}
 */
export function createAeroBinding(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('createAeroBinding: options must be an object');
  }
  const resolve = (value, context) => (typeof value === 'function' ? value(context) : value);
  const aeroScale = Number.isFinite(options.aeroScale) ? options.aeroScale : 1;

  return function aero(context) {
    if (!context || !context.assembly) return zeros();
    const { referenceArea, deflections, gapPolicy, domainPolicy, surfaceScales, tierB } = options;
    const defs = typeof deflections === 'function' ? deflections(context) : deflections;
    const scales = typeof surfaceScales === 'function' ? surfaceScales(context) : surfaceScales;

    if (typeof tierB === 'function' && isBoosterOnlyAssembly(context.assembly)) {
      const v = context.velocityBody;
      const speed = Math.hypot(v[0], v[1], v[2]);
      const sound = context.speedOfSound;
      const density = context.density;
      const mach = Number.isFinite(sound) && sound > 0 ? speed / sound : 0;
      const qPa = 0.5 * density * speed * speed;
      let alphaRad = 0;
      if (speed > 1e-9) {
        const vz = Math.max(-1, Math.min(1, v[2] / speed));
        // Velocity direction relative to body +Z: alpha = 0 when moving toward +Z, pi when -Z.
        alphaRad = Math.acos(vz);
      }
      const finsDeployed = resolve(options.finsDeployed, context) ?? 0;
      const legsDeployed = resolve(options.legsDeployed, context) ?? 0;
      const srpThrustN = resolve(options.srpThrustN, context) ?? 0;
      const shape = typeof context.assembly.transformOf === 'function' ? boosterShape(context.assembly) : null;
      const tb = tierB({
        mach, alphaRad, qPa, finsDeployed, legsDeployed, srpThrustN, velocityBody: v, density,
        omegaBody: context.omegaBody ?? null,
        comRootZ: context.comRoot?.[2] ?? null,
        lengthM: shape?.lengthM || null,
        radiusM: shape?.radiusM ?? null,
      });
      const forceBody = new Float64Array(3);
      const momentBody = new Float64Array(3);
      if (Number.isFinite(tb?.forceBody?.[0] + tb?.forceBody?.[1] + tb?.forceBody?.[2])) forceBody.set(tb.forceBody);
      if (Number.isFinite(tb?.momentBody?.[0] + tb?.momentBody?.[1] + tb?.momentBody?.[2])) momentBody.set(tb.momentBody);

      // Grid-fin steering: evaluate the real grid-fin surfaces at their assembly poses and add
      // the physical delta between deflected and zero-deflection fin aerodynamics.
      const finNodes = new Map();
      const finKeys = [];
      for (const part of context.assembly.nodes.values()) {
        const cap = part.capabilities?.aeroSurface;
        if (!cap) continue;
        const list = Array.isArray(cap) ? cap : [cap];
        const finSurfaces = list.filter((surface) => surface?.kind === 'grid-fin');
        if (finSurfaces.length === 0) continue;
        finNodes.set(part.id, part);
        for (const surface of finSurfaces) finKeys.push(`${part.id}/${surface.id}`);
      }
      if (finNodes.size > 0 && defs && typeof defs === 'object') {
        const finDeflections = {};
        const zeroFinDeflections = {};
        let anyFinDeflection = false;
        for (const key of finKeys) {
          const angle = defs[key];
          const value = Number.isFinite(angle) ? angle : 0;
          finDeflections[key] = value;
          zeroFinDeflections[key] = 0;
          if (value !== 0) anyFinDeflection = true;
        }
        if (anyFinDeflection && speed > 1e-9 && Number.isFinite(density) && density >= 0
            && Number.isFinite(sound) && sound > 0) {
          const finAssembly = {
            nodes: finNodes,
            transformOf: (partId) => context.assembly.transformOf(partId),
          };
          const finScales = {};
          if (scales && typeof scales === 'object') {
            for (const key of finKeys) {
              if (Number.isFinite(scales[key])) finScales[key] = Math.max(0, scales[key]);
            }
          }
          const flow = {
            velocity: v,
            density,
            speedOfSound: sound,
            ...(context.omegaBody ? { omega: context.omegaBody } : {}),
            ...(context.viscosity !== undefined ? { viscosity: context.viscosity } : {}),
          };
          const common = {
            momentReference: context.comRoot ?? [0, 0, 0],
            ...(referenceArea !== undefined ? { referenceArea } : {}),
            ...(Object.keys(finScales).length > 0 ? { surfaceScales: finScales } : {}),
            ...(gapPolicy !== undefined ? { gapPolicy } : {}),
            ...(domainPolicy !== undefined ? { domainPolicy } : {}),
          };
          const deflected = computeVehicleAero(finAssembly, flow, { ...common, deflections: finDeflections });
          const neutral = computeVehicleAero(finAssembly, flow, { ...common, deflections: zeroFinDeflections });
          for (let i = 0; i < 3; i += 1) {
            forceBody[i] += deflected.force[i] - neutral.force[i];
            momentBody[i] += deflected.moment[i] - neutral.moment[i];
          }
        }
      }
      if (aeroScale !== 1) {
        for (let i = 0; i < 3; i += 1) {
          forceBody[i] *= aeroScale;
          momentBody[i] *= aeroScale;
        }
      }
      return {
        forceBody,
        momentBody,
        validity: tb?.validity,
        status: 'tier-b',
        model: 'tier-b',
      };
    }

    const result = computeVehicleAero(
      context.assembly,
      {
        velocity: context.velocityBody,
        density: context.density,
        speedOfSound: context.speedOfSound,
        viscosity: context.viscosity,
        ...(context.omegaBody ? { omega: context.omegaBody } : {}),
      },
      {
        momentReference: context.comRoot,
        ...(referenceArea !== undefined ? { referenceArea } : {}),
        ...(defs !== undefined ? { deflections: defs } : {}),
        ...(scales !== undefined ? { surfaceScales: scales } : {}),
        ...(gapPolicy !== undefined ? { gapPolicy } : {}),
        ...(domainPolicy !== undefined ? { domainPolicy } : {}),
      },
    );
    const forceBody = new Float64Array(3);
    const momentBody = new Float64Array(3);
    for (let i = 0; i < 3; i += 1) {
      forceBody[i] = result.force[i] * aeroScale;
      momentBody[i] = result.moment[i] * aeroScale;
    }
    return {
      forceBody,
      momentBody,
      validity: result.validity,
      status: result.status,
      flow: result.flow,
    };
  };
}
