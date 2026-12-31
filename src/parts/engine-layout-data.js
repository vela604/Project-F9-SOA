/**
 * Engine layout DATA (S07). Consumed by engine-layouts.js (generic builder + validator).
 * Frame, slot and group semantics are documented there. No code here branches on an id.
 *
 * Honesty policy: only what is published is stamped 'published'. Pitch-circle radii and
 * azimuth origins are ESTIMATES (no manufacturer drawing was reviewed) and say so. The
 * builder validates every layout at import time (exit-circle overlap, hull fit, symmetry).
 *
 * Super Heavy (3/10/20): the outer-ring radius is DERIVED as the smallest pitch-circle radius at
 * which 20 exit circles of the engine record's exit diameter do not overlap. With the
 * published ~1.30 m Raptor exit diameter that radius is ~4.16 m, so the exit circles reach
 * ~4.81 m from the axis, i.e. ~0.31 m beyond the 4.5 m radius of the 9 m hull. This is a
 * real inconsistency in the public inputs (exit circles cannot all be coplanar inside the
 * skin), not a modelling choice; the layout declares the protrusion allowed and the
 * validator reports it as a 'hull_protrusion' warning. Needs a drawing to resolve.
 *
 * NOT included: Falcon Heavy (core-to-core offsets, not rings; needs a multi-body frame).
 */

import { RAPTOR_EXIT_DIAMETER_HISTORICAL_FAA, RAPTOR_VAC_EXIT_DIAMETER_HISTORICAL, URL_SPACEX_F9, URL_STARSHIP, URL_STARSHIP_DIMS } from './engine-data.js';
import { derived, estimate, toSI } from './provenance.js';

const ESTIMATE_SOURCE = 'Analyst estimate (S07), consistent with published engine count, hull diameter and engine exit diameter; no manufacturer drawing reviewed';
const ESTIMATE_REASON = 'Pitch-circle geometry is not published by the operator; value chosen to be consistent with the published engine count, hull diameter and engine exit diameter.';

const radiusEstimate = (value, note) => estimate(value, 'm', { source: ESTIMATE_SOURCE, confidence: 'low', condition: 'pitch-circle radius of the engine exit centres', reason: ESTIMATE_REASON, note });
const axialEstimate = (value, note) => estimate(value, 'm', { source: ESTIMATE_SOURCE, confidence: 'low', condition: 'engine exit plane relative to the layout datum', reason: 'Exit-plane stagger is not published.', note });
const azimuthEstimate = (value, note) => estimate(value, 'deg', { source: ESTIMATE_SOURCE, confidence: 'low', condition: 'azimuth origin about +x; mapping to vehicle features is S08/S10', reason: 'Azimuth origin is a modelling choice (phi = 0 along +y of the layout frame).', note });

const FALCON_HULL_RADIUS = derived(1.83, 'm', {
  confidence: 'medium',
  condition: 'Falcon 9 core diameter 3.66 m (published, rounded to 3.7 m on the SpaceX page)',
  source: URL_SPACEX_F9,
  derivation: { formula: 'r_hull = d_core / 2', inputs: ['published core diameter 3.66 m'] },
});
const STARSHIP_HULL_RADIUS = derived(4.5, 'm', {
  confidence: 'medium',
  condition: 'Starship diameter 9 m (published)',
  source: URL_STARSHIP,
  derivation: { formula: 'r_hull = d / 2', inputs: ['published vehicle diameter 9 m'] },
});

const ZERO_LENGTH = estimate(0, 'm', { source: 'Definition: slot on the vehicle axis', confidence: 'medium', condition: 'on the axis', reason: 'Centre slot lies on the vehicle axis by definition.', note: 'Definition, not a measurement.' });
const ZERO_AXIAL = axialEstimate(0, 'All exits assumed coplanar at the datum; real stagger not published.');
const ZERO_AZIMUTH = azimuthEstimate(0, 'Azimuth origin choice.');

const FALCON_9_OCTAWEB = {
  id: 'falcon9-octaweb',
  name: 'Falcon 9 first stage, Octaweb (1 centre + 8 outer)',
  description: 'Nine Merlin 1D engines: one on the axis and eight on one pitch circle at 45 deg spacing.',
  datum: 'Engine exit plane (all exits assumed coplanar)',
  hullRadius: FALCON_HULL_RADIUS,
  groups: [
    {
      id: 'centre', ring: 'centre', ringIndex: 0, engineId: 'merlin-1d', gimbal: true, throttleGroup: 'centre', count: 1,
      radius: ZERO_LENGTH, axialOffset: ZERO_AXIAL,
      azimuths: { mode: 'uniform', start: ZERO_AZIMUTH },
      symmetry: {},
      capabilityBasis: 'ASSUMED all nine engines gimbal; per-engine TVC allocation is not verified against a published source.',
    },
    {
      id: 'outer', ring: 'outer', ringIndex: 1, engineId: 'merlin-1d', gimbal: true, throttleGroup: 'outer', count: 8,
      radius: radiusEstimate(1.3, 'Bounds: neighbour exit circles need r >= 0.92 / (2 sin 22.5 deg) = 1.20 m; hull fit needs r <= 1.83 - 0.46 = 1.37 m.'),
      axialOffset: ZERO_AXIAL,
      azimuths: { mode: 'uniform', start: ZERO_AZIMUTH },
      symmetry: { rotationalOrder: 8, mirrorAzimuthDeg: 0 },
      capabilityBasis: 'ASSUMED all nine engines gimbal; per-engine TVC allocation is not verified against a published source.',
    },
  ],
  expect: { totalSlots: 9, groups: { centre: 1, outer: 8 } },
  constraints: { fitsWithinHull: true },
  notes: ['Radius and azimuth origin are estimates. Engine count (9) and the 1 + 8 arrangement are published.'],
};

const FALCON_9_SECOND_STAGE = {
  id: 'falcon9-second-stage',
  name: 'Falcon 9 second stage (1 Merlin Vacuum)',
  description: 'One Merlin Vacuum engine on the vehicle axis.',
  datum: 'Engine exit plane',
  hullRadius: FALCON_HULL_RADIUS,
  groups: [
    {
      id: 'main', ring: 'centre', ringIndex: 0, engineId: 'merlin-vacuum', gimbal: true, throttleGroup: 'main', count: 1,
      radius: ZERO_LENGTH, axialOffset: ZERO_AXIAL,
      azimuths: { mode: 'uniform', start: ZERO_AZIMUTH },
      symmetry: {},
      capabilityBasis: 'Merlin Vacuum is a gimbaled engine (engine-data.js).',
    },
  ],
  expect: { totalSlots: 1, groups: { main: 1 } },
  constraints: { fitsWithinHull: true },
  notes: ['Engine count is published. The 3.3 m nozzle exit diameter is a low-confidence secondary value; it fits inside the 3.66 m hull (extent 1.65 m < 1.83 m).'],
};

const STARSHIP_SHIP = {
  id: 'starship-ship-6',
  name: 'Starship upper stage (3 Raptor + 3 Raptor Vacuum)',
  description: 'Three gimbaled sea-level Raptors on an inner ring and three fixed Raptor Vacuum engines on an outer ring, interleaved at 60 deg.',
  datum: 'Engine exit plane (all exits assumed coplanar)',
  hullRadius: STARSHIP_HULL_RADIUS,
  groups: [
    {
      id: 'sea-level', ring: 'inner', ringIndex: 0, engineId: 'raptor-3', exitDiameter: RAPTOR_EXIT_DIAMETER_HISTORICAL_FAA, gimbal: true, throttleGroup: 'sea-level', count: 3,
      radius: radiusEstimate(0.9, 'Bound: neighbour exit circles need r >= 1.3 / (2 sin 60 deg) = 0.75 m.'),
      axialOffset: ZERO_AXIAL,
      azimuths: { mode: 'uniform', start: azimuthEstimate(90, 'Azimuth origin choice; 3-fold symmetric.') },
      symmetry: { rotationalOrder: 3 },
      capabilityBasis: 'Raptor sea-level engines gimbal (engine-data.js, about +/- 15 deg reported).',
    },
    {
      id: 'vacuum', ring: 'outer', ringIndex: 1, engineId: 'raptor-3-vacuum', exitDiameter: RAPTOR_VAC_EXIT_DIAMETER_HISTORICAL, gimbal: false, throttleGroup: 'vacuum', count: 3,
      radius: radiusEstimate(2.3, 'Bounds: needs r >= 2.4 / (2 sin 60 deg) = 1.39 m; clearance to the inner ring needs about 2.2 m; hull fit needs r <= 4.5 - 1.2 = 3.3 m.'),
      axialOffset: ZERO_AXIAL,
      azimuths: { mode: 'uniform', start: azimuthEstimate(30, 'Interleaved 60 deg from the sea-level ring.') },
      symmetry: { rotationalOrder: 3 },
      capabilityBasis: 'Raptor Vacuum is fixed (engine-data.js, Reported).',
    },
  ],
  expect: { totalSlots: 6, groups: { 'sea-level': 3, vacuum: 3 } },
  constraints: { fitsWithinHull: true },
  notes: [
    'Engine count and the gimbal / fixed split are reported (see engine-data.js sources). Ring radii are estimates.',
    `Dimension source: ${URL_STARSHIP_DIMS}`,
  ],
};

/* ── Super Heavy 3 / 10 / 20 ─────────────────────────────────────────────────────────── */

// The V3 engine record does not establish an exit diameter, so layouts pin the HISTORICAL FAA value as an explicit, labelled geometry assumption (equivalence with V3 is not established).
const RAPTOR_EXIT_D_M = toSI(RAPTOR_EXIT_DIAMETER_HISTORICAL_FAA);
const minRingRadius = (count) => RAPTOR_EXIT_D_M / (2 * Math.sin(Math.PI / count));
const SH_ENGINES_PUBLISHED = 'Ring counts 3 / 10 / 20 and the gimbal split (inner 13 gimbal, outer 20 fixed) are published (Wikipedia Super Heavy; Everyday Astronaut).';

const SUPER_HEAVY = {
  id: 'super-heavy-33',
  name: 'Super Heavy booster (33 Raptor: 3 centre + 10 inner + 20 outer)',
  description: 'Three concentric rings. The 13 inner engines gimbal (landing burn uses these); the 20 outer engines are fixed.',
  datum: 'Engine exit plane (all exits assumed coplanar)',
  hullRadius: STARSHIP_HULL_RADIUS,
  groups: [
    {
      id: 'centre', ring: 'centre', ringIndex: 0, engineId: 'raptor-3', exitDiameter: RAPTOR_EXIT_DIAMETER_HISTORICAL_FAA, gimbal: true, throttleGroup: 'centre', count: 3,
      radius: radiusEstimate(0.8, `Lower bound from non-overlap: ${minRingRadius(3).toFixed(3)} m (exit diameter / (2 sin(pi/3))); 0.8 m chosen just above it. ${SH_ENGINES_PUBLISHED}`),
      axialOffset: ZERO_AXIAL,
      azimuths: { mode: 'uniform', start: azimuthEstimate(90, 'Azimuth origin choice; 3-fold symmetric.') },
      symmetry: { rotationalOrder: 3, mirrorAzimuthDeg: 90 },
      capabilityBasis: 'Published: the three central engines gimbal.',
    },
    {
      id: 'inner', ring: 'inner', ringIndex: 1, engineId: 'raptor-3', exitDiameter: RAPTOR_EXIT_DIAMETER_HISTORICAL_FAA, gimbal: true, throttleGroup: 'inner', count: 10,
      radius: radiusEstimate(2.4, `Lower bound from non-overlap: ${minRingRadius(10).toFixed(3)} m. The 13-engine mounting puck is reported 5-6 m across (secondary source), so 2.4 m is plausible. ${SH_ENGINES_PUBLISHED}`),
      axialOffset: ZERO_AXIAL,
      azimuths: { mode: 'uniform', start: ZERO_AZIMUTH },
      symmetry: { rotationalOrder: 10, mirrorAzimuthDeg: 0 },
      capabilityBasis: 'Published: the ten inner-ring engines gimbal.',
    },
    {
      id: 'outer', ring: 'outer', ringIndex: 2, engineId: 'raptor-3', exitDiameter: RAPTOR_EXIT_DIAMETER_HISTORICAL_FAA, gimbal: false, throttleGroup: 'outer', count: 20,
      radius: derived(minRingRadius(20), 'm', {
        confidence: 'low',
        condition: 'smallest non-overlapping pitch-circle radius for 20 exit circles (lip-to-lip contact)',
        source: URL_STARSHIP_DIMS,
        derivation: { formula: 'r = d_exit / (2 sin(pi / 20))', inputs: ['RAPTOR_EXIT_DIAMETER_HISTORICAL_FAA (51.226 in, FAA EA Appendix G; V3 equivalence NOT established)', 'count = 20'] },
        note: 'A lower bound, not a measured radius. It puts the exit circles beyond the 9 m skin (see file header); the true value needs a SpaceX drawing.',
      }),
      axialOffset: ZERO_AXIAL,
      azimuths: { mode: 'uniform', start: ZERO_AZIMUTH },
      symmetry: { rotationalOrder: 20, mirrorAzimuthDeg: 0 },
      capabilityBasis: 'Published: the twenty outer-ring engines are fixed (no gimbal actuators).',
    },
  ],
  expect: { totalSlots: 33, groups: { centre: 3, inner: 10, outer: 20 } },
  constraints: { fitsWithinHull: false },
  notes: [
    SH_ENGINES_PUBLISHED,
    'Exit circles of the outer ring protrude ~0.31 m beyond the 4.5 m hull radius when the published ~1.30 m exit diameter is used (FAA Starship EA Appendix G lists 51.226 in = 1.301 m, a HISTORICAL value whose equivalence with the V3 nozzle is not established; the V3 engine record has no exit diameter). Unresolved input inconsistency, see STATE.',
  ],
};

export const LAYOUT_DEFINITIONS = Object.freeze([FALCON_9_OCTAWEB, FALCON_9_SECOND_STAGE, SUPER_HEAVY, STARSHIP_SHIP]);
