/**
 * RCS (reaction control) DATA (S07). Consumed by rcs.js.
 *
 * Honesty policy: SpaceX publishes only that the Falcon 9 second stage has a GN2
 * attitude-control system for pointing and roll (Falcon User's Guide section 2.3). Thruster
 * count, positions, thrust, mass flow and exhaust velocity are NOT published. The layout
 * below is therefore a GENERIC REFERENCE geometry for exercising the model (4 clusters,
 * 3 thrusters each) and the thruster is the laboratory N2 reference engine of engine-data.js.
 * Every geometric number is a labelled estimate; vehicle-scale thrust is not established.
 *
 * Pneumatic stage-separation pushers are ACTUATORS (actuators.js, kind 'pusher'), never
 * thrusters: they are not in the engine catalog and rcs.js refuses them as thruster engines.
 * The pusher record's limits are unknown here and are stored as such.
 */

import { URL_FALCON_UG } from './engine-data.js';
import { derived, estimate, unknown } from './provenance.js';

const SOURCE = 'Analyst estimate (S07): generic reference geometry; Falcon 9 RCS geometry is not published';
const REASON = 'Falcon 9 RCS thruster positions are not published; generic reference value.';

const radius = (value) => estimate(value, 'm', { source: SOURCE, confidence: 'low', condition: 'thruster pitch-circle radius', reason: REASON });
const axial = (value) => estimate(value, 'm', { source: SOURCE, confidence: 'low', condition: 'thruster station relative to the layout datum', reason: REASON });
const azimuth = (value) => estimate(value, 'deg', { source: SOURCE, confidence: 'low', condition: 'cluster azimuth about +x', reason: 'Azimuth origin is a modelling choice.' });

const HULL_RADIUS = derived(1.83, 'm', {
  confidence: 'medium',
  condition: 'Falcon 9 core diameter 3.66 m (published)',
  source: URL_FALCON_UG,
  derivation: { formula: 'r_hull = d_core / 2', inputs: ['published core diameter 3.66 m'] },
});

/** Local thruster directions: components of the FORCE ON THE VEHICLE along (axial +x, radial outward, tangential +phi). */
const CLUSTER_THRUSTERS = Object.freeze([
  { suffix: 'ccw', direction: { axial: 0, radial: 0, tangential: 1 } },
  { suffix: 'cw', direction: { axial: 0, radial: 0, tangential: -1 } },
  { suffix: 'out', direction: { axial: 0, radial: 1, tangential: 0 } },
]);

const clusterAzimuths = [0, 90, 180, 270];

const GENERIC_GN2_ACS = {
  id: 'generic-gn2-acs-reference',
  name: 'Generic GN2 attitude-control reference cluster (NOT Falcon 9 hardware)',
  description: 'Four clusters at 90 deg spacing; each has a CCW and a CW tangential thruster (roll) and one radial-outward thruster (pitch/yaw force). Cold-gas laboratory reference engine.',
  datum: 'ACS thruster plane (all thrusters coplanar)',
  hullRadius: HULL_RADIUS,
  clusters: clusterAzimuths.map((az, i) => ({
    id: `c${i + 1}`,
    engineId: 'cold-gas-n2-reference',
    radius: radius(1.83),
    axialOffset: axial(0),
    azimuth: azimuth(az),
    thrusters: CLUSTER_THRUSTERS,
  })),
  expect: { totalThrusters: 12 },
  notes: [
    'GENERIC reference: Falcon 9 RCS count, positions and thrust are not published (Falcon User\'s Guide section 2.3 mentions only a GN2 system for pointing and roll).',
    'Thruster engine is the laboratory N2 reference (0.1 N); vehicle-scale thrust is not established. Use `overrides` when a real number is known.',
  ],
};

const boosterClusters = () => clusterAzimuths.map((az, i) => ({
  id: `c${i + 1}`,
  engineId: 'cold-gas-n2-reference',
  radius: radius(1.83),
  axialOffset: axial(0),
  azimuth: azimuth(az),
  thrusters: CLUSTER_THRUSTERS,
}));

const F9_BOOSTER_COLD_GAS = {
  id: 'f9-booster-cold-gas',
  name: 'Falcon 9 dedicated GN2 cold-gas ACS (dedicated tank, assumed geometry)',
  description: 'Four clusters at 90 deg spacing; each has a CCW and a CW tangential thruster (roll) and one radial-outward thruster (pitch/yaw force). Used with the dedicated GN2 tank declared by vehicle rcsSystem data; thruster sizing comes from DEFAULT_BOOSTER_RCS_OVERRIDES (or thrustScale).',
  datum: 'ACS thruster plane (all thrusters coplanar)',
  hullRadius: HULL_RADIUS,
  clusters: boosterClusters(),
  expect: { totalThrusters: 12 },
  notes: [
    'Analyst estimate: Falcon 9 cold-gas thruster count, positions and thrust are not published (Falcon User\'s Guide section 2.3 mentions only a GN2 attitude-control system).',
    'Vehicle-scale thrust is supplied through hardware overrides (design assumption: ~2 kN/thruster, Isp ~70 s, separate from main He pressurant COPVs).',
  ],
};

export const RCS_LAYOUT_DEFINITIONS = Object.freeze([GENERIC_GN2_ACS, F9_BOOSTER_COLD_GAS]);

/**
 * Pneumatic stage-separation pusher (actuator record, kind 'pusher'). Limits are NOT
 * established: defineSeparationPusher(record) refuses them (not_established) until real
 * numbers are supplied. Helium-preloaded per the Falcon User's Guide section 2.3.
 */
export const SEPARATION_PUSHER_RECORD = Object.freeze({
  id: 'separation-pusher-reference',
  name: 'Pneumatic stage-separation pusher (limits not established)',
  kind: 'pusher',
  domain: 'length',
  source: URL_FALCON_UG,
  note: 'Helium-preloaded pushers are mentioned in the User\'s Guide; stroke, rate and acceleration are not published.',
  min: unknown('m', 'Pusher stroke start is not published.', { condition: 'not established' }),
  max: unknown('m', 'Pusher stroke is not published.', { condition: 'not established' }),
  maxRate: unknown('m/s', 'Pusher extension speed is not published.', { condition: 'not established' }),
  maxAccel: unknown('m/s2', 'Pusher acceleration is not published.', { condition: 'not established' }),
});
