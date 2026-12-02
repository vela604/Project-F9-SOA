/**
 * Engine data records (S07). DATA ONLY: no behaviour, no branching on ids.
 * The model that reads these records lives in engines.js.
 *
 * Conventions
 *   - Every physically meaningful number is a provenance `quantity` (see provenance.js).
 *   - 'unknown' means NOT ESTABLISHED. It is never replaced by a guess. A legacy-repo value is
 *     kept only as kind 'legacy' (refused by default; the caller must opt in with
 *     acceptLegacy: true) and a few as 'estimate' where a stated basis supports them.
 *   - Source and condition differences are kept visible (e.g. Merlin 1D++ literature values vs
 *     the SpaceX page). Values from different versions or conditions are never silently mixed:
 *     the derivations below list their inputs explicitly.
 *   - Thrust follows F = mdot * Ve_vac - Pa * Ae (Plan 4.5). The records therefore store
 *     Ve_vac, Ae and max mass flow, NOT a constant sea-level thrust.
 *
 * Sources
 *   SPACEX_F9      https://www.spacex.com/vehicles/falcon-9/
 *   FALCON_UG      SpaceX Falcon User's Guide (2025-05-09), Table 2-1 and section 2.3
 *   JKSPE_2024     Merlin technical comparison paper (J. Korean Soc. Propulsion Eng., 2024)
 *   BYU_1512       BYU Merlin 1D exhaust / acoustic thesis, exit diameter 0.92 m
 *   STARSHIP_DIMS  community compilation spacecraft-models/starship dimensions.md (every number
 *                  there is tagged Published / Reported / Estimated by its authors; we keep that)
 *   NTRS_COLDGAS   NASA NTRS 19970034741, laboratory N2 cold-gas micro-thruster tests
 */

import { AIR, G0 } from '../config/constants.js';
import { PARTS_UNITS, derived, estimate, legacy, literature, published, toSI, unknown } from './provenance.js';

export const URL_SPACEX_F9 = 'https://www.spacex.com/vehicles/falcon-9/';
export const URL_FALCON_UG = 'https://www.spacex.com/assets/media/falcon-users-guide-2025-05-09.pdf';
export const URL_JKSPE_2024 = 'https://www.jkspe.org/media/sites/jkspe/2024-028-04/N0580280408/N0580280408.pdf';
export const URL_BYU_1512 = 'https://physics.byu.edu/docs/thesis/1512';
export const URL_STARSHIP = 'https://new.spacex.com/vehicles/starship';
export const URL_STARSHIP_DIMS = 'https://github.com/spacecraft-models/starship/blob/main/dimensions.md';
export const URL_NTRS_COLDGAS = 'https://ntrs.nasa.gov/api/citations/19970034741/downloads/19970034741.pdf';
export const URL_WIKI_MERLIN = 'https://en.wikipedia.org/wiki/SpaceX_Merlin';
export const URL_NASA_PROPULSION_2026 = 'https://www.nasa.gov/wp-content/uploads/2026/05/4-in-space-propulsion-chapter-2026-final.pdf';
export const LEGACY_SRC = 'OLDREPO js/componentLibrary.js:415-640 (legacy 2D repo; NOT re-verified)';

const SL_PRESSURE_PA = AIR.seaLevelPressure;
const QUARTER = (diameterM) => (Math.PI / 4) * diameterM * diameterM;

const legacyReason = 'Legacy 2D-repo assumption, not re-verified; the real value is not established. Refused unless acceptLegacy is set.';

/** time, throttle-rate and gimbal-rate data we could not establish, with the honest reason. */
const noPublishedTransient = (what) => `${what} is not published by the manufacturer sources reviewed (Falcon User's Guide 2025 and SpaceX pages give no value).`;

/* ═════════════════════════════════════════════════════════════════ Merlin 1D (sea level) */

const merlinExitDiameter = literature(0.92, 'm', {
  confidence: 'medium',
  condition: 'Merlin 1D exhaust / nozzle exit diameter as used in the BYU analysis (sea-level nozzle, 16:1 class)',
  source: URL_BYU_1512,
  note: 'The Wikipedia Merlin infobox lists the same 0.92 m (secondary, not independent).',
});
const merlinExitArea = derived(QUARTER(toSI(merlinExitDiameter)), 'm2', {
  confidence: 'medium',
  condition: 'circular exit plane',
  source: URL_BYU_1512,
  derivation: { formula: 'Ae = pi/4 * d_exit^2', inputs: ['performance.exitDiameter'] },
});
const merlinIspVac = literature(311, 's', {
  confidence: 'medium',
  condition: 'vacuum; historical Merlin 1D++ (technical literature, NOT a current manufacturer datasheet)',
  source: URL_JKSPE_2024,
  note: 'Wikipedia flags the same 311 s as "needs update". The 2024 paper reports 311 s vac / 282 s sea level.',
});
const merlinFvacLit = literature(914, 'kN', {
  confidence: 'medium',
  condition: 'vacuum thrust, historical Merlin 1D++ (technical literature)',
  source: URL_JKSPE_2024,
  note: 'Differs from the 981 kN MVac figure: that is a different engine.',
});
const merlinVe = derived(toSI(merlinIspVac) * G0, 'm/s', {
  confidence: 'medium',
  condition: 'vacuum',
  source: URL_JKSPE_2024,
  derivation: { formula: 'Ve_vac = Isp_vac * g0', inputs: ['literature Isp_vac 311 s', 'g0 (src/config/constants.js)'] },
});
const merlinMdot = derived(toSI(merlinFvacLit) / toSI(merlinVe), 'kg/s', {
  confidence: 'medium',
  condition: '100 % throttle',
  source: URL_JKSPE_2024,
  derivation: { formula: 'mdot_max = F_vac / Ve_vac', inputs: ['literature F_vac 914 kN', 'derived Ve_vac'] },
  note: 'Deliberately built from the literature (F_vac, Isp_vac) pair and the BYU exit area so that the SpaceX sea-level 845 kN is an INDEPENDENT check, not an input.',
});
// Minimum throttle: SpaceX User's Guide Table 2-1 gives min sea-level thrust 108,300 lbf (max 190,000 lbf).
const merlinFminSl = published(108300, 'lbf', {
  confidence: 'high',
  condition: 'sea level, minimum throttle',
  source: URL_FALCON_UG,
  note: 'Table 2-1 "Throttle capability: 190,000 lbf to 108,300 lbf sea level".',
});
const merlinMinMassFlowFraction = (toSI(merlinFminSl) + SL_PRESSURE_PA * toSI(merlinExitArea))
  / (toSI(merlinMdot) * toSI(merlinVe));

const MERLIN_1D = {
  id: 'merlin-1d',
  name: 'Merlin 1D (sea-level, Falcon 9 / Heavy first stage)',
  category: 'engine',
  kind: 'liquid-bipropellant',
  status: 'reference',
  description: 'LOX/RP-1 gas-generator engine, fixed 16:1-class nozzle. Performance is built from technical-literature vacuum values and the BYU exit area; the SpaceX 845 kN sea-level figure is used as an independent check.',
  propellant: 'LOX/RP-1',
  performance: {
    exitDiameter: merlinExitDiameter,
    exitArea: merlinExitArea,
    veVac: merlinVe,
    maxMassFlow: merlinMdot,
    mixtureRatio: unknown('-', 'Design O/F is not verified in this session; propellants.js carries an engine-specific reference value (Merlin EIA) that S08 must reconcile with this record.', { condition: 'overall-engine O/F by mass' }),
  },
  throttle: {
    min: derived(merlinMinMassFlowFraction, '-', {
      confidence: 'medium',
      condition: 'fraction of max mass flow; published sea-level minimum thrust inverted through the pressure-aware thrust equation at standard sea-level pressure',
      source: URL_FALCON_UG,
      derivation: {
        formula: 'f_min = (F_min_SL + Pa_SL * Ae) / (mdot_max * Ve_vac)',
        inputs: ['published F_min_SL 108,300 lbf (User\'s Guide Table 2-1)', 'Pa_SL = AIR.seaLevelPressure', 'performance.exitArea', 'performance.maxMassFlow', 'performance.veVac'],
      },
      note: 'In pure thrust terms this is 57 % of the sea-level rating (108,300/190,000 lbf); in mass-flow terms it is higher because the ambient-pressure loss is fixed.',
    }),
    max: derived(1, '-', {
      confidence: 'high',
      condition: 'fraction of max mass flow',
      source: 'definition: maxMassFlow is the 100 % throttle flow',
      derivation: { formula: 'throttle_max = 1 by definition of maxMassFlow', inputs: ['performance.maxMassFlow'] },
    }),
    rateUp: legacy(0.5, '1/s', { source: LEGACY_SRC, reason: legacyReason, condition: 'legacy maxThrottleRateFrac', note: noPublishedTransient('Throttle command rate') }),
    rateDown: legacy(0.5, '1/s', { source: LEGACY_SRC, reason: legacyReason, condition: 'legacy maxThrottleRateFrac (same value both directions)', note: noPublishedTransient('Throttle command rate') }),
  },
  transients: {
    startup: {
      duration: legacy(3, 's', { source: LEGACY_SRC, reason: legacyReason, condition: 'legacy startupDurationS; time for flow 0 -> 100 % at a constant ramp', note: noPublishedTransient('Startup duration') }),
      profile: 'linear',
    },
    shutdown: {
      duration: legacy(2, 's', { source: LEGACY_SRC, reason: legacyReason, condition: 'legacy shutdownDurationS; time for flow 100 % -> 0 at a constant ramp', note: noPublishedTransient('Shutdown duration') }),
      profile: 'linear',
    },
  },
  ignition: {
    counted: true,
    limit: unknown('-', 'The number of ignitions per engine is not published. The User\'s Guide only states "Restart capability: Yes" for the first stage (Table 2-1).', { condition: 'per engine, per mission' }),
    restartCapable: published(1, '-', { confidence: 'high', condition: '1 = yes; first-stage Merlin 1D', source: URL_FALCON_UG, note: 'Table 2-1 "Restart capability: Yes". Count is NOT published (see ignition.limit).' }),
  },
  dryMass: {
    model: 'twr',
    twr: literature(184, '-', {
      confidence: 'low',
      condition: 'Merlin 1D thrust-to-weight ratio; the reference thrust convention is not stated by the source. The model assumes sea-level thrust (see twrReference).',
      source: URL_WIKI_MERLIN,
      note: 'Secondary source (Wikipedia infobox).',
    }),
    twrReference: 'sea-level',
    reportedMass: literature(470, 'kg', {
      confidence: 'low',
      condition: 'Merlin 1D dry mass (Wikipedia infobox); used only as a cross-check of the TWR-derived mass',
      source: URL_WIKI_MERLIN,
    }),
  },
  gimbal: {
    capable: true,
    envelope: 'circular',
    envelopeBasis: 'assumed: the physical gimbal envelope shape is not published',
    maxAngle: legacy(8, 'deg', { source: LEGACY_SRC, reason: legacyReason, condition: 'legacy gimbalMaxDeg', note: 'The User\'s Guide says only "gimbaled engines"; no angle is published.' }),
    maxRate: legacy(40, 'deg/s', { source: LEGACY_SRC, reason: legacyReason, condition: 'legacy gimbalRateDegS', note: 'Not published.' }),
    maxAccel: legacy(200, 'deg/s2', { source: LEGACY_SRC, reason: legacyReason, condition: 'legacy gimbalAccelDegS2', note: 'Not published.' }),
  },
  references: [
    {
      id: 'sl-thrust-spacex',
      ambient: 'sea-level',
      throttle: 1,
      quantity: 'thrust',
      expected: published(845, 'kN', { confidence: 'high', condition: 'sea level, 100 % throttle', source: URL_FALCON_UG, note: 'Also on the SpaceX Falcon 9 page. User\'s Guide section 2.3: "up to 845 kN".' }),
      toleranceRel: 0.01,
      independent: true,
      note: 'Independent: the model inputs are the literature vacuum pair (914 kN, 311 s) and the BYU exit diameter.',
    },
    {
      id: 'vac-thrust-literature',
      ambient: 'vacuum',
      throttle: 1,
      quantity: 'thrust',
      expected: merlinFvacLit,
      toleranceRel: 0.01,
      independent: false,
      note: 'Input anchor: matches by construction (mdot = F_vac/Ve_vac).',
    },
    {
      id: 'sl-isp-literature',
      ambient: 'sea-level',
      throttle: 1,
      quantity: 'isp',
      expected: literature(282, 's', { confidence: 'medium', condition: 'sea level, historical Merlin 1D++', source: URL_JKSPE_2024 }),
      toleranceRel: 0.01,
      independent: true,
      knownDiscrepancy: true,
      note: 'The model gives about 288 s: the literature 282 s / 311 s / 914 kN / 845 kN set is not mutually consistent through F = mdot*Ve - Pa*Ae with the 0.92 m exit (the 282 s figure is probably rounded or measured under different conditions). Documented, NOT forced to pass.',
    },
  ],
  validationLimits: [
    'The SpaceX vacuum thrust of the sea-level Merlin 1D is not published on the pages reviewed; vacuum thrust is validated only against the historical literature value (914 kN), which is also an input.',
    'Sea-level Isp from the literature (282 s) disagrees with the thrust-based model by about 2 %; see references[sl-isp-literature].',
  ],
  notes: [
    'First-stage thrust vector control uses RP-1 as hydraulic fluid (User\'s Guide section 1.5): relevant to TVC rate limits, but no rate is published.',
    'Stage-total sea-level thrust is 9 x 845 kN = 7,605 kN in the User\'s Guide text and 7,686 kN in its Table 2-1: an inconsistency in the source, not used by this model.',
  ],
};

/* ═════════════════════════════════════════════════════════════════ Merlin Vacuum */

const mvacExitDiameter = literature(3.3, 'm', {
  confidence: 'low',
  condition: 'Merlin Vacuum nozzle exit diameter (secondary source; also carried by the legacy repo)',
  source: URL_WIKI_MERLIN,
  note: 'Not confirmed by a manufacturer document reviewed here.',
});
const mvacExitArea = derived(QUARTER(toSI(mvacExitDiameter)), 'm2', {
  confidence: 'low',
  condition: 'circular exit plane',
  source: URL_WIKI_MERLIN,
  derivation: { formula: 'Ae = pi/4 * d_exit^2', inputs: ['performance.exitDiameter'] },
});
const mvacFvac = published(981, 'kN', {
  confidence: 'high',
  condition: 'vacuum, 100 % throttle',
  source: URL_FALCON_UG,
  note: 'User\'s Guide Table 2-1 and the SpaceX Falcon 9 page: 981 kN (220,500 lbf).',
});
const mvacIspVac = literature(348, 's', {
  confidence: 'medium',
  condition: 'vacuum; previous SpaceX specification tables as mirrored by secondary sites; NOT on the current SpaceX page',
  source: URL_SPACEX_F9,
  note: 'Plan section 7 lists about 348 s. Not re-verified against a current manufacturer document.',
});
const mvacVe = derived(toSI(mvacIspVac) * G0, 'm/s', {
  confidence: 'medium',
  condition: 'vacuum',
  source: URL_SPACEX_F9,
  derivation: { formula: 'Ve_vac = Isp_vac * g0', inputs: ['literature Isp_vac 348 s', 'g0 (src/config/constants.js)'] },
});
const mvacMdot = derived(toSI(mvacFvac) / toSI(mvacVe), 'kg/s', {
  confidence: 'medium',
  condition: '100 % throttle',
  source: URL_FALCON_UG,
  derivation: { formula: 'mdot_max = F_vac / Ve_vac', inputs: ['published F_vac 981 kN', 'derived Ve_vac'] },
});
const mvacFmin = published(140679, 'lbf', {
  confidence: 'high',
  condition: 'vacuum, minimum throttle',
  source: URL_FALCON_UG,
  note: 'Table 2-1 "Throttle capability: 220,500 lbf to 140,679 lbf".',
});
const mvacFmax = published(220500, 'lbf', { confidence: 'high', condition: 'vacuum, maximum', source: URL_FALCON_UG });

const MERLIN_VACUUM = {
  id: 'merlin-vacuum',
  name: 'Merlin Vacuum (MVac, Falcon second stage)',
  category: 'engine',
  kind: 'liquid-bipropellant',
  status: 'reference',
  description: 'Vacuum-optimised Merlin with a fixed 165:1 nozzle and dual redundant TEA-TEB igniters. Meaningful only at (near-)vacuum ambient pressure: the ideal pressure-aware equation does not model nozzle flow separation.',
  propellant: 'LOX/RP-1',
  performance: {
    exitDiameter: mvacExitDiameter,
    exitArea: mvacExitArea,
    expansionRatio: published(165, '-', { confidence: 'high', condition: 'fixed, non-deploying nozzle', source: URL_FALCON_UG, note: 'User\'s Guide section 2.3 "fixed 165:1 expansion nozzle".' }),
    veVac: mvacVe,
    maxMassFlow: mvacMdot,
    mixtureRatio: unknown('-', 'Design O/F is not verified in this session; S08 must reconcile with propellants.js.', { condition: 'overall-engine O/F by mass' }),
  },
  throttle: {
    min: derived(toSI(mvacFmin) / toSI(mvacFmax), '-', {
      confidence: 'high',
      condition: 'fraction of max mass flow; in vacuum thrust is proportional to mass flow',
      source: URL_FALCON_UG,
      derivation: { formula: 'f_min = F_min_vac / F_max_vac', inputs: ['published 140,679 lbf', 'published 220,500 lbf'] },
    }),
    max: derived(1, '-', { confidence: 'high', condition: 'fraction of max mass flow', source: 'definition: maxMassFlow is the 100 % throttle flow', derivation: { formula: 'throttle_max = 1 by definition of maxMassFlow', inputs: ['performance.maxMassFlow'] } }),
    rateUp: legacy(0.5, '1/s', { source: LEGACY_SRC, reason: legacyReason, condition: 'legacy maxThrottleRateFrac', note: noPublishedTransient('Throttle command rate') }),
    rateDown: legacy(0.5, '1/s', { source: LEGACY_SRC, reason: legacyReason, condition: 'legacy maxThrottleRateFrac', note: noPublishedTransient('Throttle command rate') }),
  },
  transients: {
    startup: {
      duration: legacy(3, 's', { source: LEGACY_SRC, reason: legacyReason, condition: 'legacy startupDurationS', note: noPublishedTransient('Startup duration') }),
      profile: 'linear',
    },
    shutdown: {
      duration: legacy(2, 's', { source: LEGACY_SRC, reason: legacyReason, condition: 'legacy shutdownDurationS', note: noPublishedTransient('Shutdown duration') }),
      profile: 'linear',
    },
  },
  ignition: {
    counted: true,
    limit: unknown('-', 'The number of restarts is not published. The User\'s Guide states restart capability and dual redundant TEA-TEB igniters, and the SpaceX page says "restarted multiple times".', { condition: 'per engine, per mission' }),
    restartCapable: published(1, '-', { confidence: 'high', condition: '1 = yes; MVac', source: URL_FALCON_UG, note: 'Table 2-1 "Restart capability: Yes"; section 2.3 dual redundant TEA-TEB igniters.' }),
  },
  dryMass: {
    model: 'twr',
    twr: legacy(160, '-', { source: LEGACY_SRC, reason: legacyReason, condition: 'legacy twr', note: 'No MVac mass or TWR was verified from a manufacturer source in this session.' }),
    twrReference: 'vacuum',
  },
  gimbal: {
    capable: true,
    envelope: 'circular',
    envelopeBasis: 'assumed: the physical gimbal envelope shape is not published',
    maxAngle: legacy(8, 'deg', { source: LEGACY_SRC, reason: legacyReason, condition: 'legacy gimbalMaxDeg', note: 'The User\'s Guide says "gimbaled engine"; no angle is published.' }),
    maxRate: legacy(40, 'deg/s', { source: LEGACY_SRC, reason: legacyReason, condition: 'legacy gimbalRateDegS', note: 'Not published.' }),
    maxAccel: legacy(200, 'deg/s2', { source: LEGACY_SRC, reason: legacyReason, condition: 'legacy gimbalAccelDegS2', note: 'Not published.' }),
  },
  references: [
    {
      id: 'vac-thrust-spacex',
      ambient: 'vacuum',
      throttle: 1,
      quantity: 'thrust',
      expected: mvacFvac,
      toleranceRel: 0.01,
      independent: false,
      note: 'Input anchor: mdot is derived from this thrust and the 348 s Isp, so the match is by construction. The independent part is only the Isp.',
    },
  ],
  validationLimits: [
    'No manufacturer sea-level thrust exists for MVac (it is not designed for sea-level operation); NO sea-level comparison is claimed or fabricated.',
    'Isp 348 s and the 3.3 m exit diameter are secondary-source values; the sea-level figure produced by the ideal equation is NOT physical (flow separation) and must not be used.',
  ],
  notes: [
    'GN2 attitude-control thrusters on the second stage are a separate system (see cold-gas-n2-reference) and are unrelated to the pneumatic stage-separation pushers (helium-driven; section 2.3).',
  ],
};

/* ═════════════════════════════════════════════════════════════════ Raptor 3 (sea level) */

const raptorSlThrust = literature(280, 'tf', {
  confidence: 'low',
  condition: 'Raptor 3 sea-level engine "in testing"; the sea-level vs vacuum condition is NOT stated by the source',
  source: URL_STARSHIP_DIMS,
  note: 'Compilation tags it Published (SpaceX, Aug 2024); also gives about 250 tf nominal as flown on V3 (Reported). Not re-verified on the SpaceX page.',
});
const raptorSlIsp = literature(350, 's', {
  confidence: 'low',
  condition: 'vacuum (the compilation reads SpaceX\'s unlabeled 350 s as the vacuum value)',
  source: URL_STARSHIP_DIMS,
});
const raptorSlVe = derived(toSI(raptorSlIsp) * G0, 'm/s', {
  confidence: 'low',
  condition: 'vacuum',
  source: URL_STARSHIP_DIMS,
  derivation: { formula: 'Ve_vac = Isp_vac * g0', inputs: ['literature Isp_vac 350 s', 'g0 (src/config/constants.js)'] },
});
const raptorSlExitDiameter = literature(1.3, 'm', { confidence: 'medium', condition: 'nozzle exit (Reported); Booster 20 photos measure 1.33 +/- 0.1 m (Estimated)', source: URL_STARSHIP_DIMS });
const raptorSlExitArea = derived(QUARTER(toSI(raptorSlExitDiameter)), 'm2', {
  confidence: 'low',
  condition: 'circular exit plane, 1.3 m (Reported); Booster 20 measures 1.33 +/- 0.1 m (Estimated)',
  source: URL_STARSHIP_DIMS,
  derivation: { formula: 'Ae = pi/4 * d_exit^2', inputs: ['performance.exitDiameter'] },
});
const raptorSlMdotIfVac = toSI(raptorSlThrust) / toSI(raptorSlVe);
const raptorSlMdotIfSl = (toSI(raptorSlThrust) + SL_PRESSURE_PA * toSI(raptorSlExitArea)) / toSI(raptorSlVe);

const RAPTOR_3 = {
  id: 'raptor-3',
  name: 'Raptor 3 (sea-level)',
  category: 'engine',
  kind: 'liquid-bipropellant',
  status: 'reference',
  description: 'Full-flow staged-combustion LOX/CH4 engine. Used gimballed (Super Heavy centre and inner ring, Ship centre) and fixed (Super Heavy outer ring): gimbal is a per-slot capability in the layout, this record gives the envelope when the slot allows it.',
  propellant: 'LOX/CH4',
  performance: {
    exitDiameter: raptorSlExitDiameter,
    exitArea: raptorSlExitArea,
    veVac: raptorSlVe,
    maxMassFlow: estimate(raptorSlMdotIfVac, 'kg/s', {
      confidence: 'low',
      condition: '100 % throttle',
      source: URL_STARSHIP_DIMS,
      uncertainty: { range: [raptorSlMdotIfVac, raptorSlMdotIfSl], meaning: 'estimated-spread: ambiguity of whether 280 tf is a vacuum or a sea-level thrust' },
      note: 'ESTIMATE = 280 tf / (350 s * g0), i.e. 280 tf is read as VACUUM thrust, consistent with how the compilation derives about 333 s sea-level Isp. If 280 tf were the sea-level thrust the flow would be the upper bound of the range.',
    }),
    mixtureRatio: literature(3.6, '-', { confidence: 'low', condition: 'oxygen to methane by mass, about; not tied to a version (Reported)', source: URL_STARSHIP_DIMS }),
  },
  throttle: {
    min: literature(0.4, '-', { confidence: 'low', condition: '"40 % to 100 %" (Reported, not tied to a version); read as a fraction of max flow', source: URL_STARSHIP_DIMS }),
    max: derived(1, '-', { confidence: 'high', condition: 'fraction of max mass flow', source: 'definition: maxMassFlow is the 100 % throttle flow', derivation: { formula: 'throttle_max = 1 by definition of maxMassFlow', inputs: ['performance.maxMassFlow'] } }),
    rateUp: unknown('1/s', noPublishedTransient('Raptor throttle command rate'), { condition: 'command rate limit' }),
    rateDown: unknown('1/s', noPublishedTransient('Raptor throttle command rate'), { condition: 'command rate limit' }),
  },
  transients: {
    startup: { duration: unknown('s', noPublishedTransient('Raptor startup duration'), { condition: '0 -> 100 % flow' }), profile: 'linear' },
    shutdown: { duration: unknown('s', noPublishedTransient('Raptor shutdown duration'), { condition: '100 % -> 0 flow' }), profile: 'linear' },
  },
  ignition: {
    counted: true,
    limit: unknown('-', 'No ignition count is published. The compilation reports that all Raptor 3 engines on the booster can relight (Reported), without a number.', { condition: 'per engine' }),
    restartCapable: literature(1, '-', { confidence: 'low', condition: '1 = yes; V3 booster Raptor 3 (Reported)', source: URL_STARSHIP_DIMS }),
  },
  dryMass: {
    model: 'measured',
    mass: literature(1525, 'kg', { confidence: 'medium', condition: 'Raptor 3 engine only (Published by SpaceX per the compilation)', source: URL_STARSHIP_DIMS, note: 'Mass with vehicle-side commodities and hardware is 1,720 kg (same source); not used here to avoid double counting.' }),
  },
  gimbal: {
    capable: true,
    envelope: 'circular',
    envelopeBasis: 'assumed: only a single +/- angle is reported',
    maxAngle: literature(15, 'deg', { confidence: 'low', condition: 'about +/- 15 deg on both axes (Reported, Everyday Astronaut via the compilation)', source: URL_STARSHIP_DIMS }),
    maxRate: unknown('deg/s', 'Electric TVC actuator rate is not published.', { condition: 'gimbal rate limit' }),
    maxAccel: unknown('deg/s2', 'Electric TVC actuator acceleration is not published.', { condition: 'gimbal acceleration limit' }),
  },
  references: [],
  validationLimits: [
    'No sea-level or vacuum thrust comparison is made: the source does not say which ambient condition 280 tf refers to, so a "within 1 %" pass would be fabricated. Mass flow is an ESTIMATE bracketed by the two readings.',
  ],
  notes: [
    'About 250 tf nominal thrust as flown on V3 is Reported (not Published); the 280 tf test figure is used because it is the higher-confidence published number.',
  ],
};

/* ═════════════════════════════════════════════════════════════════ Raptor 3 Vacuum */

const rvacThrust = literature(306, 'tf', {
  confidence: 'low',
  condition: 'Raptor 3 Vacuum thrust (vacuum engine)',
  source: URL_STARSHIP_DIMS,
  note: 'Compilation tags it Published (April 2024 presentation); about 275 tf nominal on V3 (Reported). Not re-verified on the SpaceX page.',
});
const rvacExitDiameter = literature(2.4, 'm', { confidence: 'low', condition: '2018 design figure (Reported); a 2025 photo gives about 2.3 +/- 0.2 m (Estimated)', source: URL_STARSHIP_DIMS });
const rvacIsp = literature(380, 's', { confidence: 'low', condition: 'about, vacuum (Reported)', source: URL_STARSHIP_DIMS });
const rvacVe = derived(toSI(rvacIsp) * G0, 'm/s', {
  confidence: 'low',
  condition: 'vacuum',
  source: URL_STARSHIP_DIMS,
  derivation: { formula: 'Ve_vac = Isp_vac * g0', inputs: ['literature Isp_vac 380 s', 'g0 (src/config/constants.js)'] },
});

const RAPTOR_3_VACUUM = {
  id: 'raptor-3-vacuum',
  name: 'Raptor 3 Vacuum (RVac)',
  category: 'engine',
  kind: 'liquid-bipropellant',
  status: 'reference',
  description: 'Vacuum-nozzle Raptor, fixed (no gimbal). Like MVac, meaningful only near vacuum: nozzle flow separation is not modelled.',
  propellant: 'LOX/CH4',
  performance: {
    exitDiameter: rvacExitDiameter,
    exitArea: derived(QUARTER(toSI(rvacExitDiameter)), 'm2', { confidence: 'low', condition: 'circular exit plane', source: URL_STARSHIP_DIMS, derivation: { formula: 'Ae = pi/4 * d_exit^2', inputs: ['performance.exitDiameter'] } }),
    veVac: rvacVe,
    maxMassFlow: derived(toSI(rvacThrust) / toSI(rvacVe), 'kg/s', {
      confidence: 'low',
      condition: '100 % throttle',
      source: URL_STARSHIP_DIMS,
      derivation: { formula: 'mdot_max = F_vac / Ve_vac', inputs: ['literature F_vac 306 tf', 'derived Ve_vac'] },
    }),
    mixtureRatio: unknown('-', 'Same chamber as the sea-level engine (Reported) but not separately published.', { condition: 'overall-engine O/F by mass' }),
  },
  throttle: {
    min: unknown('-', 'No RVac-specific throttle range is published.', { condition: 'fraction of max mass flow' }),
    max: derived(1, '-', { confidence: 'high', condition: 'fraction of max mass flow', source: 'definition: maxMassFlow is the 100 % throttle flow', derivation: { formula: 'throttle_max = 1 by definition of maxMassFlow', inputs: ['performance.maxMassFlow'] } }),
    rateUp: unknown('1/s', noPublishedTransient('RVac throttle command rate'), { condition: 'command rate limit' }),
    rateDown: unknown('1/s', noPublishedTransient('RVac throttle command rate'), { condition: 'command rate limit' }),
  },
  transients: {
    startup: { duration: unknown('s', noPublishedTransient('RVac startup duration'), { condition: '0 -> 100 % flow' }), profile: 'linear' },
    shutdown: { duration: unknown('s', noPublishedTransient('RVac shutdown duration'), { condition: '100 % -> 0 flow' }), profile: 'linear' },
  },
  ignition: {
    counted: true,
    limit: unknown('-', 'No ignition count is published.', { condition: 'per engine' }),
    restartCapable: unknown('-', 'Relight capability of the RVac is not stated in the sources reviewed (only the booster engines are reported as relighting).', { condition: '1 = yes' }),
  },
  dryMass: {
    model: 'unknown',
    reason: 'RVac mass is not published (the compilation lists "Not published").',
  },
  gimbal: {
    capable: false,
    envelope: 'circular',
    envelopeBasis: 'not applicable: fixed engine (Reported)',
    maxAngle: unknown('deg', 'Fixed engine: no gimbal envelope.', { condition: 'not applicable' }),
    maxRate: unknown('deg/s', 'Fixed engine: no gimbal.', { condition: 'not applicable' }),
    maxAccel: unknown('deg/s2', 'Fixed engine: no gimbal.', { condition: 'not applicable' }),
  },
  references: [
    {
      id: 'vac-thrust-compilation',
      ambient: 'vacuum',
      throttle: 1,
      quantity: 'thrust',
      expected: rvacThrust,
      toleranceRel: 0.01,
      independent: false,
      note: 'Input anchor (mdot derived from this thrust and the Isp): match by construction, secondary-source confidence only.',
    },
  ],
  validationLimits: [
    'No sea-level comparison (vacuum engine). Thrust and Isp are secondary-source (compilation) values; mass is not published.',
  ],
  notes: [],
};

/* ═════════════════════════════════════════════════════════════════ Cold-gas N2 reference */

const labIsp = literature(74, 's', {
  confidence: 'low',
  condition: 'laboratory N2 cold-gas micro-thruster, no heater, at 100 mN thrust',
  source: URL_NTRS_COLDGAS,
  note: 'NASA NTRS 19970034741: "cold gas performance of 74 s at 100 mN thrust"; tested mass-flow range 0.020-0.158 g/s. A small lab thruster, NOT a Falcon 9 RCS thruster.',
});
const labThrust = literature(0.1, 'N', { confidence: 'low', condition: 'laboratory reference test point', source: URL_NTRS_COLDGAS });
const labVe = derived(toSI(labIsp) * G0, 'm/s', {
  confidence: 'low',
  condition: 'laboratory, ambient condition of the test not verified here',
  source: URL_NTRS_COLDGAS,
  derivation: { formula: 'Ve = Isp * g0', inputs: ['literature Isp 74 s', 'g0 (src/config/constants.js)'] },
});

const COLD_GAS_N2_REFERENCE = {
  id: 'cold-gas-n2-reference',
  name: 'Generic N2 cold-gas thruster (laboratory reference model)',
  category: 'engine',
  kind: 'cold-gas',
  status: 'reference',
  description: 'GENERIC reference model from a laboratory N2 cold-gas thruster. It is NOT Falcon 9 RCS hardware: SpaceX publishes that the second stage has a GN2 attitude-control system for pointing and roll (User\'s Guide section 2.3) but no thrust, mass flow or exhaust velocity. Vehicle-scale thrust is not established. Conceptually separate from the pneumatic stage-separation pushers.',
  propellant: 'N2 (cold gas)',
  performance: {
    exitDiameter: unknown('m', 'Nozzle exit size of the laboratory thruster is not captured here.', { condition: 'not established' }),
    exitArea: unknown('m2', 'Nozzle exit area is not established; thrust at vacuum (Pa = 0) does not need it, thrust at Pa > 0 is refused.', { condition: 'not established' }),
    veVac: labVe,
    maxMassFlow: derived(toSI(labThrust) / toSI(labVe), 'kg/s', {
      confidence: 'low',
      condition: 'laboratory reference point (100 mN), not a vehicle-scale value',
      source: URL_NTRS_COLDGAS,
      derivation: { formula: 'mdot = F / Ve', inputs: ['literature F 0.1 N', 'derived Ve'] },
      note: 'Consistent with the tested 0.020-0.158 g/s range. Real vehicle thrusters would scale this; scaling is not established.',
    }),
    mixtureRatio: estimate(0, '-', { confidence: 'high', condition: 'single-component propellant: no oxidizer', source: 'definition: cold gas has no O/F', note: 'Cold gas has no mixture ratio; 0 means "no oxidizer flow".' }),
  },
  throttle: {
    min: estimate(0, '-', { confidence: 'low', condition: 'fraction of max flow', source: 'modelling choice', note: 'Valve thruster modelled as continuously commandable (PWM-equivalent) from 0; no minimum flow or minimum impulse bit is published.' }),
    max: derived(1, '-', { confidence: 'high', condition: 'fraction of max mass flow', source: 'definition: maxMassFlow is the 100 % throttle flow', derivation: { formula: 'throttle_max = 1 by definition of maxMassFlow', inputs: ['performance.maxMassFlow'] } }),
    rateUp: unknown('1/s', 'Valve response is not established for the reference model.', { condition: 'command rate limit' }),
    rateDown: unknown('1/s', 'Valve response is not established for the reference model.', { condition: 'command rate limit' }),
  },
  transients: {
    startup: { duration: unknown('s', 'Valve opening / flow build-up time is not established.', { condition: '0 -> 100 % flow' }), profile: 'linear' },
    shutdown: { duration: unknown('s', 'Valve closing / flow decay time is not established.', { condition: '100 % -> 0 flow' }), profile: 'linear' },
  },
  ignition: {
    counted: false,
    limit: unknown('-', 'Not applicable: a cold-gas thruster has no ignition.', { condition: 'not applicable' }),
    restartCapable: estimate(1, '-', { confidence: 'high', condition: '1 = yes', source: 'definition', note: 'No ignition process; can be actuated repeatedly until the gas is exhausted.' }),
  },
  dryMass: { model: 'unknown', reason: 'Thruster mass is not established for the reference model.' },
  gimbal: {
    capable: false,
    envelope: 'circular',
    envelopeBasis: 'not applicable: fixed thruster',
    maxAngle: unknown('deg', 'Fixed thruster.', { condition: 'not applicable' }),
    maxRate: unknown('deg/s', 'Fixed thruster.', { condition: 'not applicable' }),
    maxAccel: unknown('deg/s2', 'Fixed thruster.', { condition: 'not applicable' }),
  },
  references: [
    {
      id: 'lab-reference-thrust',
      ambient: 'vacuum',
      throttle: 1,
      quantity: 'thrust',
      expected: labThrust,
      toleranceRel: 0.01,
      independent: false,
      note: 'Anchor of the reference model (mdot derived from it).',
    },
  ],
  validationLimits: [
    'Reference model only. No Falcon 9 RCS performance exists in the sources reviewed; the NASA In-Space Propulsion chapter (2026) cold-gas table was not extracted in this session, so only the NTRS laboratory point is used.',
  ],
  notes: [
    'Pneumatic stage-separation pushers (helium-preloaded, User\'s Guide section 2.3) are actuators (see actuators.js), never thrusters.',
  ],
};

export const ENGINE_DEFINITIONS = Object.freeze([
  MERLIN_1D,
  MERLIN_VACUUM,
  RAPTOR_3,
  RAPTOR_3_VACUUM,
  COLD_GAS_N2_REFERENCE,
]);

export { PARTS_UNITS };
