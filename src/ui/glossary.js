// Glossary panel (S19, Plan §9.2). Short, plain-language definitions of the terms the simulator
// shows. It is display data, not a physics source: the authoritative model notes stay in the module
// headers and Plan.

export const GLOSSARY = Object.freeze([
  Object.freeze({ term: 'T+', definition: 'Mission time since liftoff; T− is time before liftoff.' }),
  Object.freeze({ term: 'Max Q', definition: 'The moment of highest aerodynamic pressure (dynamic pressure q = ½ρv²).' }),
  Object.freeze({ term: 'MECO', definition: 'Main Engine Cut-Off: the first stage shuts its engines down.' }),
  Object.freeze({ term: 'Staging', definition: 'Separating a spent stage so the next stage can burn without its mass.' }),
  Object.freeze({ term: 'Ullage', definition: 'The gas volume above the liquid in a tank. It shrinks as the tank fills.' }),
  Object.freeze({ term: 'Slosh', definition: 'Liquid motion inside a partly filled tank; an optional model, off by default.' }),
  Object.freeze({ term: 'Gimbal', definition: 'Tilting an engine nozzle to steer thrust through the centre of mass.' }),
  Object.freeze({ term: 'Grid fin', definition: 'A lattice control surface near the top of the booster; deflection adds a side force.' }),
  Object.freeze({ term: 'RCS', definition: 'Reaction Control System: small thrusters used for attitude and fine translation.' }),
  Object.freeze({ term: 'J2', definition: 'The Earth’s second zonal gravity harmonic; it makes orbits precess.' }),
  Object.freeze({ term: 'ECI', definition: 'Earth-Centred Inertial frame: the physics frame, fixed to the stars.' }),
  Object.freeze({ term: 'ECEF', definition: 'Earth-Centred Earth-Fixed frame: rotates with the Earth, so sites stay put.' }),
  Object.freeze({ term: 'ENU', definition: 'East–North–Up local frame at a site; used for launches, pads and cameras.' }),
  Object.freeze({ term: 'Osculating orbit', definition: 'The two-body ellipse or hyperbola that matches the current position and velocity.' }),
  Object.freeze({ term: 'TWR', definition: 'Thrust-to-weight ratio: thrust divided by weight at the current gravity.' }),
  Object.freeze({ term: 'Isp', definition: 'Specific impulse: thrust per unit propellant weight flow, in seconds.' }),
  Object.freeze({ term: 'Quicksave', definition: 'A full snapshot of the simulation state at a tick, restorable bit-identically.' }),
  Object.freeze({ term: 'Fast-forward', definition: 'Running the same fixed-tick core without rendering, so the result equals a live run.' }),
  Object.freeze({ term: 'Cheated run', definition: 'A run whose state was edited directly. It is flagged and never silently scored.' }),
  Object.freeze({ term: 'Floating origin', definition: 'Rendering relative to the focus body so a 70 m vehicle and a planet share one scene.' }),
]);

/** Case-insensitive search over term and definition, in file order. */
export function searchGlossary(query) {
  if (typeof query !== 'string') throw new TypeError('searchGlossary: query must be a string');
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return GLOSSARY;
  return Object.freeze(GLOSSARY.filter((entry) => `${entry.term} ${entry.definition}`.toLowerCase().includes(needle)));
}
