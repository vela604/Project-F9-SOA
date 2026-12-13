// Aero adapter (S11): vehicle/aero.js (S09) -> sim/core.js aero contract.
//
// core.js calls config.aero(context) once per tick with:
//   context.assembly       vehicle assembly (root frame; +Z toward the nose)
//   context.velocityBody   v_vehicle - v_air in BODY axes [m/s]
//   context.comRoot        COM in the root frame [m]
//   context.density, pressure, temperature, speedOfSound, viscosity, altitude
// and expects { forceBody, momentBody }: force [N] and moment ABOUT THE COM [N m], both in body axes.
//
// computeVehicleAero already takes exactly the air-relative velocity in the body frame. Asking for
// momentReference = comRoot makes its summed moment about the COM, so this adapter adds no physics of
// its own: it only forwards the flow and renames the result. Options are forwarded too
// (referenceArea, deflections, gapPolicy, domainPolicy). `deflections` may be a plain object keyed by
// surface ("partId/surfaceId") or a function(context) returning one, so S14 actuators can drive
// surfaces without changing this adapter.

import { computeVehicleAero } from '../vehicle/aero.js';

const zeros = () => ({ forceBody: new Float64Array(3), momentBody: new Float64Array(3) });

/**
 * @param {object} [options]
 * @param {number} [options.referenceArea]  reference area for the optional CD/CL report [m^2]
 * @param {Object<string,number>|Function} [options.deflections]  surface deflection [rad], or a
 *        function(context) returning the object (actuators; S14)
 * @param {Object<string,number>|Function} [options.surfaceScales]  per-surface force scale, or a
 *        function(context) returning the object (grid-fin deploy fraction; M1-FIX-13)
 * @param {'bridge'|'refuse'} [options.gapPolicy='bridge']
 * @param {'clamp'|'refuse'} [options.domainPolicy='clamp']
 * @returns {(context:object) => {forceBody:Float64Array, momentBody:Float64Array}}
 */
export function createAeroBinding(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('createAeroBinding: options must be an object');
  }
  return function aero(context) {
    if (!context || !context.assembly) return zeros();
    const { referenceArea, deflections, gapPolicy, domainPolicy, surfaceScales } = options;
    const defs = typeof deflections === 'function' ? deflections(context) : deflections;
    const scales = typeof surfaceScales === 'function' ? surfaceScales(context) : surfaceScales;
    const result = computeVehicleAero(
      context.assembly,
      {
        velocity: context.velocityBody,
        density: context.density,
        speedOfSound: context.speedOfSound,
        viscosity: context.viscosity,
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
    return { forceBody: result.force, momentBody: result.moment };
  };
}
