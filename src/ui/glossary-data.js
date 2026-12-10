/**
 * S19 aerospace glossary. Pure data + search; no DOM.
 */

export const GLOSSARY_ENTRIES = Object.freeze([
  Object.freeze({
    term: 'Max-Q',
    category: 'Aerodynamics',
    definition: 'Maximum dynamic pressure (q = ½ρv²) during ascent; the flight regime of peak aerodynamic structural load.',
  }),
  Object.freeze({
    term: 'MECO',
    category: 'Propulsion',
    definition: 'Main Engine Cutoff: commanded shutdown of the first-stage engines at the end of the boost phase.',
  }),
  Object.freeze({
    term: 'SECO',
    category: 'Propulsion',
    definition: 'Second Engine Cutoff: shutdown of the upper-stage engine at the target orbit or at propellant depletion.',
  }),
  Object.freeze({
    term: 'Apogee / Apoapsis',
    category: 'Orbital',
    definition: 'The farthest point of an orbit from the central body; for an ellipse it is the radius at true anomaly 180°.',
  }),
  Object.freeze({
    term: 'Perigee / Periapsis',
    category: 'Orbital',
    definition: 'The closest point of an orbit to the central body; for Earth orbits this is the perigee.',
  }),
  Object.freeze({
    term: 'Specific Impulse (Isp)',
    category: 'Propulsion',
    definition: 'Thrust per unit propellant weight flow, measured in seconds: Isp = F / (ṁ g₀).',
  }),
  Object.freeze({
    term: 'TWR (Thrust-to-Weight Ratio)',
    category: 'Performance',
    definition: 'Engine thrust divided by local weight; a TWR above one is required to leave the pad.',
  }),
  Object.freeze({
    term: 'Delta-V (Δv)',
    category: 'Performance',
    definition: 'Total velocity change a vehicle can produce, from the rocket equation Δv = Isp g₀ ln(m₀/m₁).',
  }),
  Object.freeze({
    term: 'Osculating Orbit',
    category: 'Orbital',
    definition: 'The instantaneous two-body Kepler orbit that matches a body’s current position and velocity.',
  }),
  Object.freeze({
    term: 'Floating Origin',
    category: 'Rendering',
    definition: 'Rendering technique that shifts the scene origin near the camera to preserve precision at large distances.',
  }),
  Object.freeze({
    term: 'ECI / ECEF / ENU',
    category: 'Frames',
    definition: 'Earth-centred inertial, Earth-centred Earth-fixed and local East-North-Up coordinate frames.',
  }),
  Object.freeze({
    term: 'Hoverslam / Suicide Burn',
    category: 'Guidance',
    definition: 'A powered landing where the engine lights at the last possible instant and thrusts continuously to zero velocity at the surface.',
  }),
  Object.freeze({
    term: 'Grid Fins',
    category: 'Vehicle',
    definition: 'Grid-pattern aerodynamic control surfaces that provide roll, pitch and yaw authority while descending through the atmosphere.',
  }),
  Object.freeze({
    term: 'RCS (Reaction Control System)',
    category: 'Vehicle',
    definition: 'Small thrusters used for attitude control, ullage settling and translation outside the atmosphere.',
  }),
  Object.freeze({
    term: 'Ullage',
    category: 'Propulsion',
    definition: 'The gas-filled volume above a propellant; settling or pressurising it ensures liquid, not gas, reaches the engine inlet.',
  }),
  Object.freeze({
    term: 'O/F Mixture Ratio',
    category: 'Propulsion',
    definition: 'Oxidiser mass flow divided by fuel mass flow; it sets combustion temperature and exhaust velocity.',
  }),
]);

/**
 * Case-insensitive substring search across term, category and definition.
 * An empty query returns every entry.
 */
export function searchGlossary(query) {
  const needle = String(query ?? '').trim().toLowerCase();
  if (needle.length === 0) return GLOSSARY_ENTRIES;
  return Object.freeze(GLOSSARY_ENTRIES.filter((entry) => (
    entry.term.toLowerCase().includes(needle)
    || entry.category.toLowerCase().includes(needle)
    || entry.definition.toLowerCase().includes(needle)
  )));
}
