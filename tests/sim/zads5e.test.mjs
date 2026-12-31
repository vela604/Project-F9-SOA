// ZADS-5E Core Overhaul Batch 5 acceptance tests.
// Covers: ECEF-native 3D surface model + swept CCD + Mechazilla channels, force-capped
// implicit-elastic PGS contact solver, full-topology cross-staging snapshots, Tier B Mach 0.3-5
// aero + SRP, GNC boundary / integrated IMU / observation / multi-body isolation / runBatch,
// and the MessagePort-native simulation worker.
import { MessageChannel } from 'node:worker_threads';
import { test, assert } from '../harness.mjs';
import * as quat from '../../src/math/quat.js';
import {
  earthRotationAngle,
  siteToEci,
  siteToEciVelocity,
  siteToEcef,
  siteToEcefVector,
  eciToSite,
  eciToEcef,
  ecefToGeodetic,
} from '../../src/frames/frames.js';
import {
  CONTACT_CHANNELS,
  MAX_SUPPORT_CONTACTS,
  createGroundState,
  createLandingTargetBuffer,
  createSupportQueryBuffer,
  getLandingTarget,
  querySupport,
  setSiteMotion,
} from '../../src/world/surface-model.js';
import { createScenario } from '../../src/sim/scenarios.js';
import { createSimulation, stepSimulation } from '../../src/sim/core.js';
import { DT } from '../../src/config/constants.js';
import {
  SnapshotError,
  createSnapshot,
  deserializeSnapshot,
  restoreSnapshot,
  serializeSnapshot,
} from '../../src/sim/snapshot.js';
import { CONTACT_DEFAULTS, solveContactPgs } from '../../src/sim/contact.js';
import {
  TIER_B_PROVENANCE,
  createF9BoosterTierBAero,
  srpDragFactor,
} from '../../src/vehicle/aero-tier-b.js';
import { createAeroBinding } from '../../src/sim/aero-binding.js';
import { computeVehicleAero } from '../../src/vehicle/aero.js';
import {
  OBSERVATION_SCHEMA_VERSION,
  buildObservation,
} from '../../src/sim/observation.js';
import { GNC_INTERFACE_VERSION, createNoopGnc } from '../../src/gnc/noop.js';
import { createPrng, createSensorModel } from '../../src/sensors/models.js';
import {
  BODY_STRIDE,
  WORKER_PROTOCOL_VERSION,
  createSimWorkerHost,
  interpolateWorkerFrame,
} from '../../src/sim/worker.js';
import { createRunManifest } from '../../src/sim/manifest.js';
import { runBatch } from '../../src/sim/runner-node.js';
import { hashState } from '../../src/sim/state.js';
import { engineThrust } from '../../src/parts/engines.js';
import { loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { loadSitesFile } from '../../src/sim/runner-node.js';

const DATA = loadVehicleData();
const SITES = loadSitesFile();
const scenario = (id, extra = {}) => createScenario(id, { data: DATA, sites: SITES, ...extra });

const closeTo = (actual, expected, tol, message) => {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tol,
    `${message ?? 'value'}: expected ${expected} +/- ${tol}, got ${actual}`,
  );
};

const deepHasFrozen = (value, seen = new Set()) => {
  if (value === null || typeof value !== 'object' || seen.has(value)) return true;
  seen.add(value);
  if (!Object.isFrozen(value)) return false;
  for (const key of Object.keys(value)) {
    if (!deepHasFrozen(value[key], seen)) return false;
  }
  return true;
};

function createMessageClient(port) {
  const pending = [];
  const waiters = [];
  const onMessage = (event) => {
    const message = event.data;
    const index = waiters.findIndex((w) => w.pred(message));
    if (index >= 0) {
      const waiter = waiters.splice(index, 1)[0];
      clearTimeout(waiter.timer);
      waiter.resolve(message);
      return;
    }
    pending.push(message);
  };
  if (typeof port.addEventListener === 'function') {
    port.addEventListener('message', onMessage);
    port.start?.();
  } else {
    port.on('message', onMessage);
  }
  return {
    pending,
    wait(pred, label = 'message', timeoutMs = 10000) {
      const index = pending.findIndex(pred);
      if (index >= 0) {
        const [message] = pending.splice(index, 1);
        return Promise.resolve(message);
      }
      return new Promise((resolve, reject) => {
        const waiter = {
          pred,
          resolve,
          timer: setTimeout(() => {
            const wi = waiters.indexOf(waiter);
            if (wi >= 0) waiters.splice(wi, 1);
            reject(new Error(
              `worker timeout waiting for ${label}; queued=[${pending.map((m) => m.type).join(', ')}]`,
            ));
          }, timeoutMs),
        };
        waiters.push(waiter);
      });
    },
    dispose() {
      for (const waiter of waiters.splice(0)) clearTimeout(waiter.timer);
      try { port.removeEventListener?.('message', onMessage); } catch { /* ignore */ }
      try { port.off?.('message', onMessage); } catch { /* ignore */ }
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Gate 1: 3D surface model, supportAltM / catchAltM split, swept CCD and Mechazilla channels.

test('ZADS-5E.1 surface model split, swept CCD, Mechazilla channels and moving deck velocity', () => {
  const launchF9 = SITES.get('launch-f9-fl');
  assert.equal(launchF9.supportAltM, 0, 'Strongback pad support plane must be flush at 0 m');
  assert.equal(launchF9.catchAltM, null, 'Strongback pad has no catch altitude');
  assert.equal(launchF9.contactAltM, 4.5, 'legacy contactAltM stays intact');
  assert.equal(launchF9.contactElevationM, 9.5, 'legacy contactElevationM stays intact');

  const lz = SITES.get('lz-fl-1');
  assert.equal(lz.supportAltM, 0.5, 'landing-zone support plane is 0.5 m');
  assert.equal(lz.catchAltM, null);

  const ds = SITES.get('droneship-atlantic');
  assert.equal(ds.supportAltM, 6, 'droneship deck support plane is 6 m');
  assert.equal(ds.catchAltM, null);

  const tx = SITES.get('launch-starship-tx');
  assert.equal(tx.supportAltM, 0, 'Mechazilla apron support plane is 0 m');
  assert.equal(tx.catchAltM, 82, 'Mechazilla catch-rails sit at 82 m');
  assert.equal(tx.contactAltM, 82, 'legacy Mechazilla contactAltM stays intact');

  const groundState = createGroundState(SITES);
  const buf = createSupportQueryBuffer();
  assert.equal(buf.count, 0);
  assert.equal(buf.contacts.length, MAX_SUPPORT_CONTACTS, 'support query buffer pre-allocates 16 contacts');
  assert.equal(CONTACT_CHANNELS.HULL | CONTACT_CHANNELS.LEG | CONTACT_CHANNELS.CATCH_PIN, CONTACT_CHANNELS.ALL);

  // Swept CCD: 100 m/s plunge across the 6 m ASDS deck (1.25 m per 80 Hz tick) must not tunnel.
  const curr = siteToEcef(new Float64Array(3), ds.frame, Float64Array.of(0, 0, 5.25));
  const prev = siteToEcef(new Float64Array(3), ds.frame, Float64Array.of(0, 0, 6.5));
  querySupport(buf, SITES, groundState, curr, CONTACT_CHANNELS.HULL, prev);
  assert.ok(buf.count >= 1, 'swept CCD must catch the deck crossing');
  const deckHit = buf.contacts[0];
  assert.equal(deckHit.hit, true);
  assert.equal(deckHit.kind, 'droneship');
  assert.equal(deckHit.siteId, 'droneship-atlantic');
  assert.equal(deckHit.primitive, 'deck-obb');
  closeTo(deckHit.penetrationM, 0.75, 1e-6, 'deck penetration at current point');
  const dsUpEcef = siteToEcefVector(new Float64Array(3), ds.frame, Float64Array.of(0, 0, 1));
  closeTo(
    deckHit.normalEcef[0] * dsUpEcef[0] + deckHit.normalEcef[1] * dsUpEcef[1] + deckHit.normalEcef[2] * dsUpEcef[2],
    1,
    1e-9,
    'flat deck normal points along site up',
  );

  // Mechazilla: open catch slot lets the hull pass, solid arms and catch rails still collide.
  const heading = tx.heading;
  const sh = Math.sin(heading);
  const ch = Math.cos(heading);
  const armEcef = (along, across, z) => {
    const enu = Float64Array.of(along * sh + across * ch, along * ch - across * sh, z);
    return siteToEcef(new Float64Array(3), tx.frame, enu);
  };

  querySupport(buf, SITES, groundState, armEcef(0, 0, 82), CONTACT_CHANNELS.HULL);
  assert.equal(buf.count, 0, 'HULL must pass freely through Mechazilla open slot');
  querySupport(buf, SITES, groundState, armEcef(0, 0, 81), CONTACT_CHANNELS.ALL);
  assert.equal(buf.count, 0, 'open slot must not be hit by any channel');

  querySupport(buf, SITES, groundState, armEcef(0, 10.1, 81), CONTACT_CHANNELS.HULL);
  assert.ok(buf.count > 0, 'HULL must collide with solid chopstick arm box');
  assert.equal(buf.contacts[0].kind, 'launchPad');
  assert.equal(buf.contacts[0].primitive, 'arm-box');
  assert.equal(buf.contacts[0].siteId, 'launch-starship-tx');

  querySupport(buf, SITES, groundState, armEcef(0, 8.7, 81), CONTACT_CHANNELS.CATCH_PIN);
  assert.ok(buf.count > 0, 'CATCH_PIN must engage the inner catch-rail ledge');
  assert.equal(buf.contacts[0].kind, 'launchPad');
  assert.equal(buf.contacts[0].primitive, 'catch-rail');

  querySupport(buf, SITES, groundState, armEcef(0, 8.7, 81), CONTACT_CHANNELS.HULL);
  assert.equal(buf.count, 0, 'HULL must not collide with the catch-rail-only channel');

  // Moving deck: support velocity equals v_cm + omega x r, expressed in ECEF.
  const moving = createGroundState(SITES);
  const motion = {
    enuOffset: [2, -1, 0],
    velocityEnu: [1.5, -0.5, 0.3],
    omegaEnu: [0.01, -0.02, 0.03],
  };
  setSiteMotion(moving, 'droneship-atlantic', motion);
  const enuPoint = [3, -2, 5.5];
  const movingPointEcef = siteToEcef(new Float64Array(3), ds.frame, enuPoint);
  querySupport(buf, SITES, moving, movingPointEcef, CONTACT_CHANNELS.HULL);
  assert.ok(buf.count > 0, 'moving deck point must be supported');
  const rLocal = [
    enuPoint[0] - motion.enuOffset[0],
    enuPoint[1] - motion.enuOffset[1],
    enuPoint[2] - motion.enuOffset[2],
  ];
  const w = motion.omegaEnu;
  const v = motion.velocityEnu;
  const vExpectEnu = [
    v[0] + (w[1] * rLocal[2] - w[2] * rLocal[1]),
    v[1] + (w[2] * rLocal[0] - w[0] * rLocal[2]),
    v[2] + (w[0] * rLocal[1] - w[1] * rLocal[0]),
  ];
  const vExpectEcef = siteToEcefVector(new Float64Array(3), ds.frame, vExpectEnu);
  for (let i = 0; i < 3; i += 1) {
    closeTo(buf.contacts[0].velocityEcef[i], vExpectEcef[i], 1e-9, `deck velocity component ${i}`);
  }
  const vCmEcef = siteToEcefVector(new Float64Array(3), ds.frame, v);
  const offsetFromCm = Math.hypot(
    vCmEcef[0] - vExpectEcef[0],
    vCmEcef[1] - vExpectEcef[1],
    vCmEcef[2] - vExpectEcef[2],
  );
  assert.ok(offsetFromCm > 1e-4, 'rotational omega x r contribution must be present');

  const target = createLandingTargetBuffer();
  getLandingTarget(target, SITES, moving, 'droneship-atlantic');
  assert.equal(target.valid, true);
  assert.equal(target.siteId, 'droneship-atlantic');
  assert.equal(target.kind, 'droneship');
  assert.equal(target.supportAltM, 6);
  assert.equal(target.catchAltM, null);
  assert.ok(target.halfExtents[0] > 0 && target.halfExtents[1] > 0, 'landing target carries half extents');
});

// ---------------------------------------------------------------------------------------------
// Gate 2: force-capped implicit-elastic PGS solver.

function createPgsRig({ siteId = 'droneship-atlantic', tiltDeg = 0, penetrationM = 0, vDown = 0 } = {}) {
  const sc = scenario('landing-approach', { siteId, altitudeM: 0, contact: { solver: 'pgs' } });
  const { sim, body, session } = sc;
  const ctrl = session.hardware.get(body.id);
  ctrl.applyLegDeploy(true);
  for (let i = 0; i < 400; i += 1) ctrl.step(body);
  assert.equal(ctrl.legsLocked(body), true, 'legs must lock before PGS placement');
  body.w.fill(0);

  const groundState = createGroundState(SITES);
  sim.state.groundState = groundState;
  const tilt = (tiltDeg * Math.PI) / 180;
  const qRel = tilt !== 0
    ? quat.normalize(new Float64Array(4), Float64Array.of(Math.cos(tilt / 2), Math.sin(tilt / 2), 0, 0))
    : new Float64Array([1, 0, 0, 0]);
  if (tilt !== 0) setSiteMotion(groundState, siteId, { qRel: Array.from(qRel) });

  const site = SITES.get(siteId);
  const theta = earthRotationAngle(sim.state.tick, sim.state.theta0);
  if (tilt !== 0) {
    const q = quat.multiply(new Float64Array(4), body.q, qRel);
    body.q.set(quat.normalize(new Float64Array(4), q));
  }

  const up = quat.rotate(new Float64Array(3), qRel, Float64Array.of(0, 0, 1));
  const footClearance = CONTACT_DEFAULTS.footClearance;
  const rootEnu = [
    up[0] * (footClearance - penetrationM),
    up[1] * (footClearance - penetrationM),
    site.supportAltM + up[2] * (footClearance - penetrationM),
  ];
  const rootEci = siteToEci(new Float64Array(3), site.frame, rootEnu, theta);
  const armEci = quat.rotate(new Float64Array(3), body.q, body.comRoot);
  const r = Float64Array.of(rootEci[0] + armEci[0], rootEci[1] + armEci[1], rootEci[2] + armEci[2]);
  const comEnu = eciToSite(new Float64Array(3), site.frame, r, theta);
  body.r.set(r);
  body.v.set(siteToEciVelocity(new Float64Array(3), site.frame, Float64Array.of(0, 0, -vDown), comEnu, theta));
  body.cache = null;
  return { sc, sim, body, session, ctrl, groundState, site, theta };
}

test('ZADS-5E.2 PGS holds a 3 deg tilted deck with zero creep and crushes high-energy impacts', () => {
  // 60 s rest on a 3 deg tilted ASDS deck: stick anchors and implicit PGS keep zero creep.
  const tiltRig = createPgsRig({ tiltDeg: 3 });
  const startCom = eciToSite(new Float64Array(3), tiltRig.site.frame, tiltRig.body.r, tiltRig.theta);
  // PGS shares load over four legs non-uniquely, so one foot can read unloaded on a single tick:
  // sample the last second, and require every strut to stay compressed.
  let maxFeet = 0;
  for (let i = 0; i < 4800; i += 1) {
    stepSimulation(tiltRig.sim);
    if (i >= 4720) maxFeet = Math.max(maxFeet, tiltRig.session.contactSummary(tiltRig.body.id).legsInContact);
  }
  const endTheta = earthRotationAngle(tiltRig.sim.state.tick, tiltRig.sim.state.theta0);
  const endCom = eciToSite(new Float64Array(3), tiltRig.site.frame, tiltRig.body.r, endTheta);
  const drift = Math.hypot(endCom[0] - startCom[0], endCom[1] - startCom[1], endCom[2] - startCom[2]);
  assert.ok(drift < 0.05, `3 deg tilted-deck creep must stay below 0.05 m, got ${drift}`);
  const summary = tiltRig.session.contactSummary(tiltRig.body.id);
  assert.ok(summary, 'PGS summary must be stored by the session');
  assert.equal(maxFeet, 4, 'all four feet stay in contact');
  assert.ok(summary.legStruts.every((strut) => strut.strokeM > 0), 'every leg strut carries load');
  assert.ok(summary.motion.rateRadS < 0.02, `settled rate must be < 0.02 rad/s, got ${summary.motion.rateRadS}`);
  assert.ok(summary.motion.speedMps < 0.05, `settled speed must be < 0.05 m/s, got ${summary.motion.speedMps}`);
  assert.equal(summary.legStruts.every((strut) => strut.plasticSetM === 0), true, 'resting legs stay elastic');
  assert.equal(tiltRig.session.contactStatus(tiltRig.body.id).settled, true, 'contact tracker must report settled');
  assert.equal(tiltRig.session.events.log.has('landed'), true, 'settled booster must log landed');

  // High-energy impact: cap per-leg normal force at F_crush, crush permanently, no rebound.
  const impactRig = createPgsRig({ penetrationM: 0.5, vDown: 5 });
  let maxLegForceN = 0;
  let maxPlasticM = 0;
  let maxUpwardNormalSpeed = -Infinity;
  for (let i = 0; i < 80; i += 1) {
    stepSimulation(impactRig.sim);
    const s = impactRig.session.contactSummary(impactRig.body.id);
    if (!s) continue;
    maxLegForceN = Math.max(maxLegForceN, s.maxLegForceN);
    maxUpwardNormalSpeed = Math.max(maxUpwardNormalSpeed, s.motion.normalSpeedMps);
    for (const strut of s.legStruts) maxPlasticM = Math.max(maxPlasticM, strut.plasticSetM);
  }
  assert.ok(maxLegForceN <= 650000 * 1.01, `leg force must clamp to 650 kN, got ${maxLegForceN}`);
  assert.ok(maxLegForceN >= 650000 * 0.99, `impact must reach the crush cap, got ${maxLegForceN}`);
  assert.ok(maxPlasticM > 0.2, `impact must accumulate permanent plastic stroke, got ${maxPlasticM}`);
  assert.ok(maxUpwardNormalSpeed < 0.05, `crushed legs must not rebound elastically, got ${maxUpwardNormalSpeed}`);
  const finalImpact = impactRig.session.contactSummary(impactRig.body.id);
  assert.equal(finalImpact.legsInContact, 4, 'all feet remain on the deck after crush');
  assert.ok(finalImpact.motion.speedMps < 0.05, 'crushed booster comes to rest without rebound');

  // Direct solver API sanity: createContactSolverState/export/import is available via solveContactPgs.
  const direct = scenario('landing-approach', { siteId: 'lz-fl-1', altitudeM: 0 });
  direct.sim.state.groundState = createGroundState(SITES);
  const directResult = solveContactPgs(direct.sim, direct.body, SITES, { legDeployFraction: 0 });
  assert.ok(Number.isFinite(directResult.maxLegForceN));
  assert.ok(Array.isArray(directResult.contacts));
  assert.ok(directResult.motion && Number.isFinite(directResult.motion.rateRadS));

  // HOTFIX FIX 4: bottoming a leg strut at legMaxStrokeM flags the strut failed.
  const bottomRig = createPgsRig({ penetrationM: 1.5, vDown: 5 });
  stepSimulation(bottomRig.sim);
  const bottomSummary = bottomRig.session.contactSummary(bottomRig.body.id);
  assert.ok(bottomSummary, 'bottoming rig must produce a PGS summary');
  assert.ok(bottomSummary.legStruts.some((s) => s.strokeM >= 1.2), 'bottoming rig must exceed legMaxStrokeM');
  for (const strut of bottomSummary.legStruts) {
    if (strut.strokeM >= 1.2) assert.equal(strut.failed, true, 'bottomed leg strut must be marked failed');
  }
  assert.equal(bottomSummary.legStruts.some((s) => s.failed === true), true, 'bottoming must set failed on at least one leg strut');

  // HOTFIX FIX 3: PGS contactSolverState survives snapshot save/restore and is hashed.
  const pgsSnap = createSnapshot(impactRig.session, { label: 'pgs-solver-state' });
  assert.ok(pgsSnap.session.contactSolver, 'snapshot session state must include contactSolver');
  assert.ok(pgsSnap.session.contactSolver.bodies[impactRig.body.id], 'contactSolver snapshot must contain the booster struts');
  assert.ok(
    pgsSnap.session.contactSolver.bodies[impactRig.body.id].legStruts.some((s) => s.strokeM > 0),
    'contactSolver snapshot must retain crushed strut stroke',
  );
  const restoredPgs = scenario('landing-approach', {
    siteId: 'droneship-atlantic',
    altitudeM: 0,
    contact: { solver: 'pgs' },
  });
  restoreSnapshot(restoredPgs.session, pgsSnap, { sites: SITES });
  assert.ok(restoredPgs.sim.contactSolverState, 'restore must recreate contactSolverState when absent');
  assert.deepEqual(
    restoredPgs.sim.contactSolverState.exportState(),
    impactRig.sim.contactSolverState.exportState(),
    'contactSolverState must round-trip through snapshots exactly',
  );
  assert.equal(restoredPgs.session.fullStateHash(), pgsSnap.fullHash, 'restored PGS solver state must match snapshot fullHash');
});

// ---------------------------------------------------------------------------------------------
// Gate 3: full-topology cross-staging snapshots.

test('ZADS-5E.3 cross-staging snapshots reconcile both directions and reject foreign topology', () => {
  const scA = scenario('mid-ascent');
  const pre = createSnapshot(scA.session, { label: 'pre-staging' });
  assert.equal(pre.sim.bodies.length, 1);
  assert.equal(pre.manifestHash, scA.sim.manifest?.hash ?? null);
  assert.equal(typeof pre.fullHash, 'string');
  assert.equal(pre.fullHash.length, 16);

  const sep = scA.session.separateStage('s1');
  assert.equal(sep.detached.length, 1, 'mid-ascent S1 separation must detach S2');
  assert.equal(scA.sim.state.bodies.size, 2);
  const post = createSnapshot(scA.session, { label: 'post-staging' });
  assert.equal(post.sim.bodies.length, 2);
  assert.equal(post.detachedAttachments.length, 1);
  const record = post.detachedAttachments[0];
  assert.equal(typeof record.childBodyId, 'string');
  assert.equal(typeof record.parentBodyId, 'string');
  assert.equal(typeof record.rootPartId, 'string');
  assert.ok(record.attachment && typeof record.attachment.parentId === 'string');

  // Post-staging snapshot -> fresh pre-staging session: creates the child body, then run 800 ticks.
  const scB = scenario('mid-ascent');
  assert.equal(scB.sim.state.bodies.size, 1);
  restoreSnapshot(scB.session, post, { sites: SITES });
  assert.equal(scB.sim.state.bodies.size, 2, 'post snapshot must provision the separated child body');
  assert.equal(scB.session.fullStateHash(), post.fullHash, 'restored post snapshot must hash-match immediately');
  assert.equal(scB.session.detachedAttachments.size, 1);

  for (let i = 0; i < 800; i += 1) {
    stepSimulation(scA.sim);
    stepSimulation(scB.sim);
  }
  assert.equal(scA.sim.state.tick, scB.sim.state.tick);
  assert.equal(hashState(scA.sim.state), hashState(scB.sim.state), 'post snapshot and original must match after 800 ticks');
  assert.equal(scA.session.fullStateHash(), scB.session.fullStateHash(), 'fullStateHash must match over 800 ticks (post -> fresh pre)');

  // Pre-staging snapshot -> post-staging session: reattaches S2 and restores one body.
  const scC = scenario('mid-ascent');
  assert.equal(scC.session.fullStateHash(), pre.fullHash, 'fresh pre-staging scenario must match the pre snapshot');
  const scD = scenario('mid-ascent');
  scD.session.separateStage('s1');
  assert.equal(scD.sim.state.bodies.size, 2);
  restoreSnapshot(scD.session, pre, { sites: SITES });
  assert.equal(scD.sim.state.bodies.size, 1, 'pre snapshot must reattach the separated child body');
  assert.equal(scD.session.detachedAttachments.size, 0, 'reattachment must clear the detachment record');
  assert.equal(scD.session.fullStateHash(), pre.fullHash, 'rewound session must hash-match the pre snapshot');

  for (let i = 0; i < 800; i += 1) {
    stepSimulation(scC.sim);
    stepSimulation(scD.sim);
  }
  assert.equal(scD.session.fullStateHash(), scC.session.fullStateHash(), 'fullStateHash must match after 800 ticks (pre -> post rewind)');

  // HOTFIX FIX 3: rewinding a post-staging session with an active child GNC clears the child
  // GNC and IMU cleanly, and stepping afterwards must not touch orphaned child GNC entries.
  const rewindGnc = scenario('mid-ascent');
  const preGncSnap = createSnapshot(rewindGnc.session, { label: 'pre-staging-gnc' });
  const rewindSep = rewindGnc.session.separateStage('s1');
  const rewindChildId = rewindSep.detached[0].child.id;
  let rewindChildCalls = 0;
  rewindGnc.session.registerGnc(rewindChildId, {
    id: 'child-rewind',
    init() {},
    step() { rewindChildCalls += 1; return []; },
    exportState() { return { calls: rewindChildCalls }; },
    importState() {},
  }, { periodTicks: 1 });
  for (let i = 0; i < 5; i += 1) stepSimulation(rewindGnc.sim);
  assert.equal(rewindGnc.session.gncStatus(rewindChildId).registered, true, 'child GNC must be active before rewind');
  restoreSnapshot(rewindGnc.session, preGncSnap, { sites: SITES });
  assert.equal(rewindGnc.sim.state.bodies.size, 1, 'pre-staging rewind must reattach the child body');
  assert.equal(rewindGnc.session.gncStatus(rewindChildId).registered, false, 'rewind must delete the child GNC registry entry');
  assert.equal(rewindGnc.sim.lastImu.has(rewindChildId), false, 'rewind must delete the child IMU record');
  const tickAfterRewind = rewindGnc.sim.state.tick;
  for (let i = 0; i < 10; i += 1) stepSimulation(rewindGnc.sim);
  assert.equal(rewindGnc.sim.state.tick, tickAfterRewind + 10, 'rewound session must keep stepping after child GNC cleanup');
  assert.equal(rewindChildCalls, 5, 'removed child GNC must not execute after rewind');

  // Foreign / corrupted snapshot: throws topology_mismatch with ZERO live mutation.
  const live = scD;
  const hashBefore = live.session.fullStateHash();
  const stateHashBefore = hashState(live.sim.state);
  const tickBefore = live.sim.state.tick;
  const bodiesBefore = live.sim.state.bodies.size;
  const detachedBefore = live.session.detachedAttachments.size;

  const foreign = deserializeSnapshot(serializeSnapshot(pre));
  const foreignBody = foreign.sim.bodies[0];
  const foreignPartId = 'foreign-vehicle-part';
  if (foreignBody.rootPartId === foreignBody.partIds[0]) foreignBody.rootPartId = foreignPartId;
  foreignBody.partIds[0] = foreignPartId;
  let error = null;
  try {
    restoreSnapshot(live.session, foreign, { sites: SITES });
  } catch (err) {
    error = err;
  }
  assert.ok(error, 'foreign-part snapshot must throw');
  assert.ok(error instanceof SnapshotError, 'foreign-part snapshot must throw SnapshotError');
  assert.equal(error.code, 'topology_mismatch');
  assert.equal(live.session.fullStateHash(), hashBefore, 'failed foreign restore must not mutate fullStateHash');
  assert.equal(hashState(live.sim.state), stateHashBefore, 'failed foreign restore must not mutate state hash');
  assert.equal(live.sim.state.tick, tickBefore, 'failed foreign restore must not mutate tick');
  assert.equal(live.sim.state.bodies.size, bodiesBefore, 'failed foreign restore must not mutate bodies');
  assert.equal(live.session.detachedAttachments.size, detachedBefore, 'failed foreign restore must not mutate detachment records');

  // Structurally corrupted snapshot (missing part) also rejects before mutation.
  const corrupt = deserializeSnapshot(serializeSnapshot(pre));
  corrupt.sim.bodies[0].partIds = [];
  error = null;
  try {
    restoreSnapshot(live.session, corrupt, { sites: SITES });
  } catch (err) {
    error = err;
  }
  assert.ok(error instanceof SnapshotError);
  assert.equal(error.code, 'topology_mismatch');
  assert.equal(live.session.fullStateHash(), hashBefore, 'corrupt snapshot must leave live fullStateHash untouched');

  // Hash mismatch rolls back after application attempt.
  const tampered = deserializeSnapshot(serializeSnapshot(pre));
  tampered.hash = (tampered.hash[0] === '0' ? '1' : '0') + tampered.hash.slice(1);
  error = null;
  try {
    restoreSnapshot(live.session, tampered, { sites: SITES });
  } catch (err) {
    error = err;
  }
  assert.ok(error instanceof SnapshotError);
  assert.equal(error.code, 'hash_mismatch');
  assert.equal(live.session.fullStateHash(), hashBefore, 'hash_mismatch rollback must leave fullStateHash untouched');
  assert.equal(hashState(live.sim.state), stateHashBefore, 'hash_mismatch rollback must leave state hash untouched');
});

// ---------------------------------------------------------------------------------------------
// Gate 4: Tier B whole-vehicle aero + SRP.

test('ZADS-5E.4 Tier B aero stays inside the ballistic band and SRP attenuates drag', () => {
  assert.equal(Object.isFrozen(TIER_B_PROVENANCE), true, 'TIER_B_PROVENANCE must be frozen');
  assert.equal(Object.isFrozen(TIER_B_PROVENANCE.sources[0]), true, 'nested provenance sources must be frozen');
  assert.equal(TIER_B_PROVENANCE.evidence, 'correlation');
  assert.equal(TIER_B_PROVENANCE.confidence, 'low');
  assert.equal(TIER_B_PROVENANCE.uncertaintyRel, 0.25);
  assert.ok(TIER_B_PROVENANCE.sources.some((s) => s.url === 'https://zenodo.org/records/7027367'));

  const tierB = createF9BoosterTierBAero();
  for (const mach of [0.5, 0.9, 1.05, 2.0, 3.5]) {
    const out = tierB({ mach, alphaRad: Math.PI, qPa: 40000, finsDeployed: 0, legsDeployed: 0, srpThrustN: 0 });
    const ca = Math.abs(out.ca);
    assert.ok(ca >= 0.90 && ca <= 1.55, `|CA(M=${mach}, 180deg)|=${ca} must stay in 0.90-1.55`);
    assert.equal(out.validity.allInDomain, true, `M=${mach} must be in domain`);
    assert.equal(out.validity.provenance, TIER_B_PROVENANCE);
    assert.equal(out.forceBody.length, 3);
    assert.equal(out.momentBody.length, 3);
    assert.ok(Number.isFinite(out.forceBody[2]) && Number.isFinite(out.momentBody[1]));
  }

  assert.ok(srpDragFactor(3.0, 2.0) < 0.6, `srpDragFactor(3, 2) must be < 0.6, got ${srpDragFactor(3.0, 2.0)}`);
  closeTo(srpDragFactor(3.0, 0), 1, 1e-12, 'SRP factor with zero thrust');
  closeTo(srpDragFactor(1.0, 2.0), 1, 1e-12, 'SRP factor below Mach 1.2');
  assert.equal(srpDragFactor(3.0, 2.0) < srpDragFactor(3.0, 0.1), true, 'stronger SRP attenuates more drag');

  const aboveDomain = tierB({ mach: 30, alphaRad: Math.PI, qPa: 40000 });
  assert.equal(aboveDomain.validity.allInDomain, false, 'Mach 30 must be flagged out of domain');
  assert.ok(aboveDomain.validity.outOfDomain.includes('mach_above_25'));
  assert.equal(aboveDomain.validity.allWithinEvidence, false);

  // HOTFIX FIX 1: negative alpha must fold to |alpha|, not a tail-first 174.3 deg flow.
  const negAlpha = tierB({ mach: 2.0, alphaRad: -0.1, qPa: 20000 });
  const posAlpha = tierB({ mach: 2.0, alphaRad: 0.1, qPa: 20000 });
  for (let i = 0; i < 3; i += 1) {
    closeTo(negAlpha.forceBody[i], posAlpha.forceBody[i], 1e-12, `negative-alpha force[${i}] must match +alpha`);
    closeTo(negAlpha.momentBody[i], posAlpha.momentBody[i], 1e-12, `negative-alpha moment[${i}] must match +alpha`);
  }
  assert.ok(negAlpha.forceBody[2] < 0, 'negative alpha at -0.1 rad must stay nose-first');
  closeTo(negAlpha.ca, posAlpha.ca, 1e-15, 'negative-alpha CA must match positive alpha');
  const tailFirst = tierB({ mach: 2.0, alphaRad: Math.PI - 0.1, qPa: 20000 });
  assert.ok(negAlpha.forceBody[2] !== tailFirst.forceBody[2], 'negative alpha must not alias the tail-first branch');

  // HOTFIX FIX 1: velocityBody resolves the lateral flow plane in 3D.
  const lateral = tierB({
    mach: 2.0,
    alphaRad: Math.PI / 2,
    qPa: 20000,
    velocityBody: Float64Array.of(3, 4, 0),
  });
  closeTo(lateral.forceBody[1] / lateral.forceBody[0], 4 / 3, 1e-12, 'lateral drag must follow the velocity unit vector');
  // ZADS-5G re-baseline: restoring tail-first moment sign is M = (r_cp - r_com) x F with
  // u=[0.6, 0.8]: M_x = +uy * M_mag (old: -0.8*pitchMag), M_y = -ux * M_mag (old: +0.6*pitchMag).
  const pitchMag = -lateral.momentBody[1] / 0.6;
  closeTo(lateral.momentBody[0], 0.8 * pitchMag, 1e-9, 'pitching moment X must be orthogonal to the lateral plane');
  closeTo(lateral.momentBody[1], -0.6 * pitchMag, 1e-9, 'pitching moment Y must be orthogonal to the lateral plane');
  closeTo(lateral.momentBody[2], 0, 1e-12, 'Tier B has no roll moment without fin deflection');

  // Optional Tier B binding: booster-only assembly uses table wrench + physical grid-fin moments + validity.
  const boost = scenario('landing-approach');
  const baseAero = createAeroBinding({ tierB });
  const finKey = 'gridfin-1/surface';
  const finAero = createAeroBinding({ tierB, deflections: { [finKey]: 0.2 }, finsDeployed: 1 });
  const ctx = {
    assembly: boost.body.assembly,
    velocityBody: Float64Array.of(0, 0, -60),
    density: 0.4,
    speedOfSound: 300,
    comRoot: boost.body.comRoot,
  };
  const baseResult = baseAero(ctx);
  const finResult = finAero(ctx);
  assert.equal(baseResult.model, 'tier-b');
  assert.ok(baseResult.validity && Array.isArray(baseResult.validity.outOfDomain));
  const baseMomentMag = Math.hypot(...baseResult.momentBody);
  const finMomentMag = Math.hypot(...finResult.momentBody);
  assert.ok(finMomentMag > baseMomentMag + 1e-6, 'deployed grid-fin deflection must add steering moment');

  // The binding's fin delta must match computeVehicleAero on the real grid-fin surfaces at their
  // assembly poses (no string-hash steering hack).
  const neutralFinAero = createAeroBinding({ tierB, finsDeployed: 1 });
  const neutralFinResult = neutralFinAero(ctx);
  const finNodes = new Map();
  const gridFinKeys = [];
  for (const part of boost.body.assembly.nodes.values()) {
    const cap = part.capabilities?.aeroSurface;
    if (!cap) continue;
    const list = Array.isArray(cap) ? cap : [cap];
    const surfaces = list.filter((surface) => surface?.kind === 'grid-fin');
    if (surfaces.length === 0) continue;
    finNodes.set(part.id, part);
    for (const surface of surfaces) gridFinKeys.push(`${part.id}/${surface.id}`);
  }
  assert.equal(gridFinKeys.includes(finKey), true, 'f9b5 must expose the real gridfin-1/surface key');
  const finProxy = {
    nodes: finNodes,
    transformOf: (partId) => boost.body.assembly.transformOf(partId),
  };
  const flow = {
    velocity: ctx.velocityBody,
    density: ctx.density,
    speedOfSound: ctx.speedOfSound,
  };
  const deflectedDefs = Object.fromEntries(gridFinKeys.map((key) => [key, key === finKey ? 0.2 : 0]));
  const neutralDefs = Object.fromEntries(gridFinKeys.map((key) => [key, 0]));
  const directDeflected = computeVehicleAero(finProxy, flow, {
    momentReference: ctx.comRoot,
    deflections: deflectedDefs,
  });
  const directNeutral = computeVehicleAero(finProxy, flow, {
    momentReference: ctx.comRoot,
    deflections: neutralDefs,
  });
  for (let i = 0; i < 3; i += 1) {
    closeTo(
      finResult.forceBody[i] - neutralFinResult.forceBody[i],
      directDeflected.force[i] - directNeutral.force[i],
      1e-6,
      `binding physical fin delta force[${i}] must match computeVehicleAero`,
    );
    closeTo(
      finResult.momentBody[i] - neutralFinResult.momentBody[i],
      directDeflected.moment[i] - directNeutral.moment[i],
      1e-6,
      `binding physical fin delta moment[${i}] must match computeVehicleAero`,
    );
  }
  for (const key of gridFinKeys) {
    const oneFin = createAeroBinding({ tierB, deflections: { [key]: 0.2 }, finsDeployed: 1 })(ctx);
    assert.ok(
      Math.hypot(...oneFin.momentBody) > baseMomentMag + 1e-6,
      `deflecting ${key} must produce a nonzero physical moment`,
    );
  }
});

// ---------------------------------------------------------------------------------------------
// Gate 5: GNC boundary, pad IMU, observations, multi-body isolation and runBatch.

test('ZADS-5E.5 GNC boundary, pad 1g IMU, frozen observations, multi-body isolation and runBatch', () => {
  // No-op GNC leaves both hashes bit-identical to a session without GNC.
  const plain = scenario('pad-ready');
  const noopSc = scenario('pad-ready');
  assert.equal(GNC_INTERFACE_VERSION, 1);
  const noop = createNoopGnc();
  assert.equal(noop.exportState(), null);
  assert.equal(noop.step().length, 0);
  noopSc.session.registerGnc(noopSc.body.id, noop);
  assert.equal(hashState(noopSc.sim.state), hashState(plain.sim.state), 'noop GNC must not change state hash at tick 0');
  assert.equal(noopSc.session.fullStateHash(), plain.session.fullStateHash(), 'noop GNC must not change full state hash at tick 0');
  for (let i = 0; i < 20; i += 1) {
    stepSimulation(plain.sim);
    stepSimulation(noopSc.sim);
  }
  assert.equal(hashState(noopSc.sim.state), hashState(plain.sim.state), 'noop GNC state hash must match after stepping');
  assert.equal(noopSc.session.fullStateHash(), plain.session.fullStateHash(), 'noop GNC fullStateHash must match after stepping');

  // Pad hold reads ~1 g along +Z; release transitions cleanly to free-fall / thrust.
  const pad = scenario('pad-ready');
  const padObs = buildObservation(pad.session, pad.body.id);
  assert.equal(padObs.schema, OBSERVATION_SCHEMA_VERSION);
  closeTo(padObs.imu.specificForceBody[2], 9.792, 0.05, 'pad IMU must read ~1 g along +Z');
  closeTo(padObs.imu.specificForceBody[0], 0, 1e-3, 'pad IMU X axis');
  closeTo(padObs.imu.specificForceBody[1], 0, 1e-3, 'pad IMU Y axis');
  assert.equal(padObs.imu.valid, true);
  assert.equal(padObs.thermal.modelled, false, 'thermal model must be explicitly unmodelled');
  assert.equal(deepHasFrozen(padObs), true, 'observation must be deeply frozen');
  assert.throws(() => { padObs.tick = -1; }, TypeError);
  assert.throws(() => { padObs.imu.specificForceBody[2] = 0; }, TypeError);

  const off = scenario('pad-ready');
  off.session.send({ type: 'clamp.release', source: 'script', bodyId: off.body.id });
  stepSimulation(off.sim);
  const offObs = buildObservation(off.session, off.body.id);
  assert.ok(Math.hypot(...offObs.imu.specificForceBody) < 0.05, 'engines-off release starts in free fall (~0 g)');

  const on = scenario('pad-ready');
  on.session.send({ type: 'engine.ignite', source: 'script', bodyId: on.body.id, engineId: 'skirt-eng-centre-01', throttle: 1 });
  for (let i = 0; i < 100; i += 1) stepSimulation(on.sim);
  const heldObs = buildObservation(on.session, on.body.id);
  closeTo(heldObs.imu.specificForceBody[2], 9.792, 0.05, 'clamped burning booster still reads pad-hold ~1 g');
  on.session.send({ type: 'clamp.release', source: 'script', bodyId: on.body.id });
  stepSimulation(on.sim);
  const thrustObs = buildObservation(on.session, on.body.id);
  let thrustN = 0;
  for (const [partId, c] of on.session.controls) {
    const fraction = (c.state.massFlowFraction ?? 0) * (on.sim.engineDelivery.get(partId) ?? 1);
    if (fraction > 0) {
      thrustN += engineThrust(c.engine, { massFlowFraction: fraction, ambientPressurePa: thrustObs.airData.pressurePa }).thrustN;
    }
  }
  const expectedThrustAccel = thrustN / on.body.mass;
  assert.ok(expectedThrustAccel > 0.1, 'engine must be producing thrust after release');
  closeTo(thrustObs.imu.specificForceBody[2], expectedThrustAccel, 0.02, 'released thrusting IMU must read F_thrust/m');

  // Observation: radar altimeter measures from lowest contact point (deployed feet), target present.
  const land = scenario('landing-approach');
  const landCtrl = land.session.hardware.get(land.body.id);
  landCtrl.applyLegDeploy(true);
  for (let i = 0; i < 400; i += 1) landCtrl.step(land.body);
  const landSite = SITES.get('lz-fl-1');
  const landTheta = earthRotationAngle(land.sim.state.tick, land.sim.state.theta0);
  const landObs = buildObservation(land.session, land.body.id, { targetSiteId: 'lz-fl-1' });
  assert.equal(landObs.altimeter.legsDeployed, true);
  assert.equal(landObs.altimeter.footClearanceM, CONTACT_DEFAULTS.footClearance);
  const lowLocal = Float64Array.of(-land.body.comRoot[0], -land.body.comRoot[1], -CONTACT_DEFAULTS.footClearance - land.body.comRoot[2]);
  const lowOffsetEci = quat.rotate(new Float64Array(3), land.body.q, lowLocal);
  const lowEci = Float64Array.of(land.body.r[0] + lowOffsetEci[0], land.body.r[1] + lowOffsetEci[1], land.body.r[2] + lowOffsetEci[2]);
  const lowEcef = eciToEcef(new Float64Array(3), lowEci, landTheta);
  const lowLla = ecefToGeodetic(new Float64Array(3), lowEcef);
  const expectedRadar = Math.max(0, lowLla[2] - (landSite.frame.alt + landSite.supportAltM));
  for (let i = 0; i < 3; i += 1) {
    closeTo(landObs.altimeter.lowestPointEcef[i], lowEcef[i], 1e-6, `lowest contact point ${i}`);
  }
  closeTo(landObs.altimeter.radarAltM, expectedRadar, 1e-6, 'radar altimeter from lowest contact point');
  const comLla = ecefToGeodetic(new Float64Array(3), eciToEcef(new Float64Array(3), land.body.r, landTheta));
  const comRadar = comLla[2] - (landSite.frame.alt + landSite.supportAltM);
  assert.ok(comRadar - landObs.altimeter.radarAltM > 10, 'altimeter must not be measured from COM');

  // HOTFIX FIX 5: moving-deck vertical offset is included in altimeter.radarAltM.
  const deckSc = scenario('landing-approach', { siteId: 'droneship-atlantic', altitudeM: 100 });
  const flatGround = createGroundState(SITES);
  const heavedGround = createGroundState(SITES);
  setSiteMotion(heavedGround, 'droneship-atlantic', { enuOffset: [0, 0, 3] });
  const deckObsFlat = buildObservation(deckSc.session, deckSc.body.id, { sites: SITES, groundState: flatGround });
  const deckObsHeaved = buildObservation(deckSc.session, deckSc.body.id, { sites: SITES, groundState: heavedGround });
  assert.equal(deckObsFlat.altimeter.siteId, 'droneship-atlantic');
  closeTo(
    deckObsFlat.altimeter.radarAltM - deckObsHeaved.altimeter.radarAltM,
    3,
    1e-6,
    'heaved deck vertical offset must enter radarAltM',
  );

  assert.equal(landObs.target?.valid, true, 'landing target must be populated');
  assert.equal(landObs.target.siteId, 'lz-fl-1');
  assert.equal(landObs.target.supportAltM, 0.5);
  assert.equal(landObs.target.catchAltM, null);
  assert.ok(landObs.target.distanceM > 100);
  assert.ok(Array.isArray(landObs.target.halfExtents));
  assert.equal(deepHasFrozen(landObs), true);

  const descriptor = land.session.effectorDescriptor(land.body.id);
  assert.equal(Object.isFrozen(descriptor), true);
  assert.equal(descriptor.schema, 1);
  assert.equal(descriptor.bodyId, land.body.id);
  assert.ok(Array.isArray(descriptor.engines) && descriptor.engines.length > 0);
  assert.ok(Array.isArray(descriptor.stages) && descriptor.stages.includes('s1'));
  assert.equal(descriptor.legs.deployFraction, 1);
  assert.equal(descriptor.legs.locked, true);
  for (const engine of descriptor.engines) {
    assert.equal(Array.isArray(engine.position), true, `engine ${engine.partId} position must be a plain array`);
    assert.equal(engine.position.length, 3, `engine ${engine.partId} position length`);
    assert.equal(Array.isArray(engine.matrix), true, `engine ${engine.partId} matrix must be a plain array`);
    assert.equal(engine.matrix.length, 9, `engine ${engine.partId} matrix length`);
    assert.equal(Number.isFinite(engine.gimbalRateRadS), true, `engine ${engine.partId} gimbalRateRadS must be finite`);
  }
  assert.equal(descriptor.fins.length, 4, 'booster descriptor must include all four grid fins');
  for (const fin of descriptor.fins) {
    assert.equal(Array.isArray(fin.position) && fin.position.length === 3, true, `fin ${fin.id} position`);
    assert.equal(Number.isFinite(fin.azimuthRad), true, `fin ${fin.id} azimuthRad must be finite`);
    closeTo(fin.azimuthRad, Math.atan2(fin.position[1], fin.position[0]), 1e-12, `fin ${fin.id} azimuth`);
  }
  assert.ok(descriptor.rcs, 'booster descriptor must include RCS geometry');
  assert.equal(Number.isFinite(descriptor.rcs.stationZ), true, 'RCS stationZ must be finite');
  assert.equal(Array.isArray(descriptor.rcs.thrusters), true, 'RCS thrusters must be an array');
  assert.equal(descriptor.rcs.thrusters.length, descriptor.rcs.thrusterCount, 'RCS thruster geometry count');
  assert.ok(descriptor.rcs.thrusters.length > 0, 'RCS descriptor must expose thrusters');
  for (const thruster of descriptor.rcs.thrusters) {
    assert.equal(typeof thruster.id, 'string');
    assert.equal(Array.isArray(thruster.position) && thruster.position.length === 3, true, `RCS ${thruster.id} position`);
    assert.equal(Array.isArray(thruster.direction) && thruster.direction.length === 3, true, `RCS ${thruster.id} direction`);
    assert.ok([...thruster.position, ...thruster.direction].every(Number.isFinite), `RCS ${thruster.id} geometry must be finite`);
    closeTo(Math.hypot(...thruster.direction), 1, 1e-12, `RCS ${thruster.id} unit direction`);
  }
  assert.equal(descriptor.legs.attachRadius, 1.83);
  assert.equal(descriptor.legs.legLength, 7.5);
  assert.equal(descriptor.legs.deployedTilt, 1.16);
  assert.equal(descriptor.legs.footClearance, CONTACT_DEFAULTS.footClearance);

  // Sensor models: deterministic seeded noise; ideal mode only labels nav.source.
  const prngA = createPrng(42);
  const prngB = createPrng(42);
  assert.equal(prngA.next(), prngB.next());
  assert.equal(prngA.split('imu').next(), prngB.split('imu').next());
  const sensorOpts = { targetSiteId: 'lz-fl-1' };
  const idealModel = createSensorModel({ mode: 'ideal', seed: 7 });
  const idealObs = buildObservation(land.session, land.body.id, { ...sensorOpts, sensorModel: idealModel });
  assert.equal(idealObs.nav.source, 'ideal');
  assert.equal(deepHasFrozen(idealObs), true);
  const estimatedOpts = { mode: 'estimated', seed: 42, imuAccelSigma: 0.2, navPosSigma: 0.5 };
  const estimatedA = buildObservation(land.session, land.body.id, { ...sensorOpts, sensorModel: createSensorModel(estimatedOpts) });
  const estimatedB = buildObservation(land.session, land.body.id, { ...sensorOpts, sensorModel: createSensorModel(estimatedOpts) });
  assert.equal(estimatedA.nav.source, 'estimated');
  assert.deepEqual(estimatedA, estimatedB, 'sensor model must be deterministic for a fixed seed');
  assert.notDeepEqual(estimatedA.nav.positionEci, landObs.nav.positionEci, 'estimated sensor noise must perturb navigation');

  // HOTFIX FIX 2: dvBody / dthetaBody are integrated from the perturbed rates over samples * DT.
  const scaleOpts = { mode: 'estimated', seed: 42, imuAccelSigma: 0.2, imuGyroSigma: 0.01 };
  const scaledObs = buildObservation(land.session, land.body.id, {
    ...sensorOpts,
    sensorModel: createSensorModel(scaleOpts),
  });
  const scalePeriodS = (Number.isFinite(scaledObs.imu.samples) && scaledObs.imu.samples > 0 ? scaledObs.imu.samples : 1) * DT;
  for (let i = 0; i < 3; i += 1) {
    closeTo(scaledObs.imu.dvBody[i], scaledObs.imu.specificForceBody[i] * scalePeriodS, 1e-12, `dvBody[${i}] scaling`);
    closeTo(scaledObs.imu.dthetaBody[i], scaledObs.imu.gyroBody[i] * scalePeriodS, 1e-12, `dthetaBody[${i}] scaling`);
  }
  const syntheticScale = createSensorModel(scaleOpts)({
    imu: {
      samples: 4,
      dvBody: [0, 0, 0],
      dthetaBody: [0, 0, 0],
      specificForceBody: [1, 2, 3],
      gyroBody: [0.1, 0.2, 0.3],
    },
    nav: { source: 'ideal', positionEci: [0, 0, 0], velocityEci: [0, 0, 0] },
  }, 'synthetic-imu-scale');
  const syntheticPeriodS = 4 * DT;
  for (let i = 0; i < 3; i += 1) {
    closeTo(
      syntheticScale.imu.dvBody[i],
      syntheticScale.imu.specificForceBody[i] * syntheticPeriodS,
      1e-12,
      `synthetic dvBody[${i}] must equal specificForceBody * samples * DT`,
    );
    closeTo(
      syntheticScale.imu.dthetaBody[i],
      syntheticScale.imu.gyroBody[i] * syntheticPeriodS,
      1e-12,
      `synthetic dthetaBody[${i}] must equal gyroBody * samples * DT`,
    );
  }

  // Multi-body separation rig: periods, cross-body rejection, exception isolation.
  const multi = scenario('mid-ascent');
  const sepResult = multi.session.separateStage('s1');
  const parentId = multi.body.id;
  const childId = sepResult.detached[0].child.id;
  assert.equal(multi.sim.state.bodies.size, 2);
  assert.notEqual(parentId, childId);

  const parentCalls = { count: 0 };
  const childCalls = { count: 0 };
  const parentGnc = {
    id: 'parent-cross-body',
    init() {},
    step() {
      parentCalls.count += 1;
      return [{ type: 'engine.ignite', bodyId: childId, engineId: 's2-skirt-eng-main-01', throttle: 1 }];
    },
    exportState() { return { calls: parentCalls.count }; },
    importState() {},
  };
  const periodChildGnc = {
    id: 'child-periodic',
    init() {},
    step() {
      childCalls.count += 1;
      return [];
    },
    exportState() { return { calls: childCalls.count }; },
    importState() {},
  };
  multi.session.registerGnc(parentId, parentGnc, { periodTicks: 1 });
  multi.session.registerGnc(childId, periodChildGnc, { periodTicks: 4 });
  stepSimulation(multi.sim);
  const rejected = multi.session.commandAcks(parentId).find((ack) => ack.reason === 'cross_body_guidance_forbidden');
  assert.ok(rejected, 'cross-body rejection ack must be delivered to the issuing parent body');
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.bodyId, parentId);
  assert.equal(rejected.targetBodyId, childId);
  assert.equal(multi.session.commandAcks(childId).some((ack) => ack.reason === 'cross_body_guidance_forbidden'), false);
  assert.equal(multi.session.bus.pendingCount, 0, 'cross-body command must never enter the bus');
  assert.equal(multi.session.controls.get('s2-skirt-eng-main-01').command.run, false, 'target engine must stay uncommanded');
  assert.ok(
    multi.session.events.log.list().some((ev) => ev.data?.kind === 'cross_body_guidance_forbidden'),
    'cross-body rejection must be logged as a warning anomaly',
  );

  // Period scheduling: run fresh separated rig for 13 steps.
  const periodic = scenario('mid-ascent');
  const periodicSep = periodic.session.separateStage('s1');
  const periodicParent = periodic.body.id;
  const periodicChild = periodicSep.detached[0].child.id;
  const tickStart = periodic.sim.state.tick;
  let pCalls = 0;
  let cCalls = 0;
  periodic.session.registerGnc(periodicParent, {
    id: 'p1', init() {}, step() { pCalls += 1; return []; }, exportState() { return { pCalls }; }, importState() {},
  }, { periodTicks: 1 });
  periodic.session.registerGnc(periodicChild, {
    id: 'c4', init() {}, step() { cCalls += 1; return []; }, exportState() { return { cCalls }; }, importState() {},
  }, { periodTicks: 4 });
  for (let i = 0; i < 13; i += 1) stepSimulation(periodic.sim);
  assert.equal(pCalls, 13, 'periodTicks 1 GNC must run every tick');
  assert.equal(cCalls, 4, `periodTicks 4 GNC must run once per four ticks from tick ${tickStart}`);

  // Exception isolation: one throwing GNC must not stop the other body's GNC.
  const isolated = scenario('mid-ascent');
  const isolatedSep = isolated.session.separateStage('s1');
  const isolatedParent = isolated.body.id;
  const isolatedChild = isolatedSep.detached[0].child.id;
  let healthyCalls = 0;
  isolated.session.registerGnc(isolatedParent, {
    id: 'thrower',
    init() {},
    step() { throw new Error('boom-gnc'); },
    exportState() { return null; },
    importState() {},
  });
  isolated.session.registerGnc(isolatedChild, {
    id: 'healthy',
    init() {},
    step() { healthyCalls += 1; return []; },
    exportState() { return { healthyCalls }; },
    importState() {},
  });
  for (let i = 0; i < 5; i += 1) stepSimulation(isolated.sim);
  const failedStatus = isolated.session.gncStatus(isolatedParent);
  assert.equal(failedStatus.registered, true);
  assert.equal(failedStatus.failed, true, 'throwing GNC must be marked failed');
  assert.ok(String(failedStatus.lastError).includes('boom-gnc'));
  assert.equal(isolated.session.gncStatus(isolatedChild).failed, false);
  assert.equal(healthyCalls, 5, 'other body GNC must keep running after a peer throws');
  assert.ok(
    isolated.session.events.log.list().some((ev) => ev.data?.kind === 'gnc_error' && ev.data?.bodyId === isolatedParent),
    'GNC exception must log a gnc_error anomaly',
  );

  // Registration insertion order must not affect the full-state hash.
  const runWithOrder = (order) => {
    const sc = scenario('mid-ascent');
    const result = sc.session.separateStage('s1');
    const pId = sc.body.id;
    const cId = result.detached[0].child.id;
    const makeGnc = (tag) => {
      const inst = {
        id: `order-${tag}`,
        calls: 0,
        init() {},
        step() {
          inst.calls += 1;
          if (tag === 'parent' && inst.calls === 2) {
            return [{ type: 'engine.gimbal', engineId: 'skirt-eng-centre-01', pitch: 0.05, yaw: -0.02 }];
          }
          if (tag === 'child' && inst.calls === 2) {
            return [{ type: 'engine.gimbal', engineId: 's2-skirt-eng-main-01', pitch: 0.02, yaw: 0.03 }];
          }
          return [];
        },
        exportState() { return { calls: inst.calls }; },
        importState(snap) { if (snap && Number.isFinite(snap.calls)) inst.calls = snap.calls; },
      };
      return inst;
    };
    const pGnc = makeGnc('parent');
    const cGnc = makeGnc('child');
    const registrations = order === 'parent-first'
      ? [[pId, pGnc, { periodTicks: 1 }], [cId, cGnc, { periodTicks: 4 }]]
      : [[cId, cGnc, { periodTicks: 4 }], [pId, pGnc, { periodTicks: 1 }]];
    for (const [id, gnc, opts] of registrations) sc.session.registerGnc(id, gnc, opts);
    for (let i = 0; i < 40; i += 1) stepSimulation(sc.sim);
    return { sc, pGnc, cGnc };
  };
  const orderA = runWithOrder('parent-first');
  const orderB = runWithOrder('child-first');
  assert.equal(orderA.pGnc.calls, orderB.pGnc.calls);
  assert.equal(orderA.cGnc.calls, orderB.cGnc.calls);
  assert.equal(orderA.sc.session.fullStateHash(), orderB.sc.session.fullStateHash(), 'reversing registerGnc order must not change fullStateHash');

  // runBatch: deterministic per seed, different seeds differ under stochastic wind.
  const manifest = createRunManifest({
    scenarioId: 'pad-ready',
    vehicleId: 'f9b5',
    sites: SITES,
    theta0: 0.2,
    wind: { mode: 'stochastic', seed: 5, baseSpeedMps: 3, directionRad: 1 },
  });
  const batchReplayA = runBatch({ manifest, seeds: [5], maxTicks: 80, data: DATA, sites: SITES });
  const batchReplayB = runBatch({ manifest, seeds: [5], maxTicks: 80, data: DATA, sites: SITES });
  assert.equal(batchReplayA.length, 1);
  assert.equal(Object.isFrozen(batchReplayA), true, 'runBatch result must be frozen');
  assert.equal(Object.isFrozen(batchReplayA[0]), true, 'runBatch entry must be frozen');
  assert.equal(batchReplayA[0].tick, 80);
  assert.equal(batchReplayA[0].outcome, 'completed');
  assert.equal(batchReplayA[0].fullStateHash, batchReplayB[0].fullStateHash, 'same seed must reproduce fullStateHash bit-for-bit');
  assert.equal(batchReplayA[0].stateHash, batchReplayB[0].stateHash, 'same seed must reproduce stateHash bit-for-bit');

  const batchSeeds = runBatch({ manifest, seeds: [5, 6], maxTicks: 40, data: DATA, sites: SITES });
  assert.equal(batchSeeds.length, 2);
  assert.equal(batchSeeds[0].tick, 40);
  assert.equal(batchSeeds[1].tick, 40);
  assert.notEqual(
    batchSeeds[0].fullStateHash,
    batchSeeds[1].fullStateHash,
    'different seeds must produce different fullStateHash under stochastic wind',
  );
});

// ---------------------------------------------------------------------------------------------
// Gate 6: MessagePort-native simulation worker determinism.

test('ZADS-5E.6 port worker matches sync and runBatch, recycles/drops buffers and interpolates', async () => {
  const manifest = createRunManifest({
    scenarioId: 'pad-ready',
    vehicleId: 'f9b5',
    sites: SITES,
    theta0: 0.2,
    wind: { mode: 'stochastic', seed: 5, baseSpeedMps: 3, directionRad: 1 },
  });
  const gncFactory = () => {
    const gnc = {
      id: 'batch-gnc',
      state: { n: 0 },
      init() {},
      onTopologyChange() {},
      step() { gnc.state.n += 1; return []; },
      exportState() { return { n: gnc.state.n }; },
      importState(snap) { gnc.state.n = snap?.n ?? 0; },
    };
    return gnc;
  };
  const TARGET_TICK = 25;
  const cmd = { type: 'engine.ignite', source: 'script', bodyId: 'f9b5', engineId: 'skirt-eng-centre-01', throttle: 1 };

  const { port1, port2 } = new MessageChannel();
  const host = createSimWorkerHost(port2, { gncFactory, data: DATA, sites: SITES });
  const client = createMessageClient(port1);
  try {
    port1.postMessage({ type: 'hello', protocolVersion: 1 });
    const hello = await client.wait((m) => m.type === 'helloAck', 'helloAck');
    assert.equal(WORKER_PROTOCOL_VERSION, 1);
    assert.equal(hello.protocolVersion, WORKER_PROTOCOL_VERSION);

    port1.postMessage({ type: 'init', scenarioId: 'pad-ready', vehicleId: 'f9b5', manifest });
    const ready = await client.wait((m) => m.type === 'ready', 'ready');
    assert.equal(ready.protocolVersion, WORKER_PROTOCOL_VERSION);
    assert.deepEqual(ready.bodyIds, ['f9b5']);
    assert.equal(typeof ready.manifestHash, 'string');
    // ZADS-5G re-baseline: a built scenario manifest now always carries the real vehicleHash,
    // so it differs from a run manifest created without one until the sync comparison below.
    assert.match(ready.manifestHash, /^[0-9a-f]{16}$/, 'worker scenario manifest hash must be a 16-hex digest');

    port1.postMessage({ type: 'command', command: cmd });
    const ack = await client.wait((m) => m.type === 'commandAck', 'commandAck');
    assert.equal(ack.accepted, true);
    assert.equal(ack.tick, 0, 'worker must tick-stamp command at tick 0');
    assert.equal(ack.commandType, 'engine.ignite');
    assert.equal(typeof ack.seq, 'number');

    // Step 1: frame arrives with transferable ping-pong buffer, then done.
    port1.postMessage({ type: 'step', count: 1 });
    const frame1 = await client.wait((m) => m.type === 'frame', 'frame1');
    const done1 = await client.wait((m) => m.type === 'done', 'done1');
    assert.equal(frame1.tick, 1);
    assert.equal(done1.tick, 1);
    assert.equal(frame1.bodyCount, 1);
    assert.equal(frame1.bodyIds[0], 'f9b5');
    assert.equal(frame1.currTheta > frame1.prevTheta, true, 'worker frame theta must advance');
    closeTo(
      frame1.currTheta - frame1.prevTheta,
      earthRotationAngle(1, manifest.theta0) - earthRotationAngle(0, manifest.theta0),
      1e-12,
      'worker frame theta delta must match Earth rotation per tick',
    );
    assert.equal(frame1.buffer instanceof ArrayBuffer, true);
    assert.equal(frame1.buffer.byteLength, 2 * BODY_STRIDE * Float64Array.BYTES_PER_ELEMENT);

    // Interpolation: r/v/w/mass lerp, q slerp, theta lerp from frame metadata.
    const frameData = new Float64Array(frame1.buffer);
    const half = BODY_STRIDE;
    const qPrev = Float64Array.from(frameData.subarray(6, 10));
    const qCurr = Float64Array.from(frameData.subarray(half + 6, half + 10));
    const outMid = {};
    interpolateWorkerFrame(outMid, frame1, 0, 0.5);
    for (let k = 0; k < 3; k += 1) {
      closeTo(outMid.r[k], (frameData[k] + frameData[half + k]) / 2, 1e-9, `lerp r[${k}]`);
      closeTo(outMid.v[k], (frameData[3 + k] + frameData[half + 3 + k]) / 2, 1e-9, `lerp v[${k}]`);
      closeTo(outMid.w[k], (frameData[10 + k] + frameData[half + 10 + k]) / 2, 1e-9, `lerp w[${k}]`);
    }
    closeTo(outMid.mass, (frameData[13] + frameData[half + 13]) / 2, 1e-9, 'lerp mass');
    const qExpected = quat.slerp(new Float64Array(4), qPrev, qCurr, 0.5);
    for (let k = 0; k < 4; k += 1) closeTo(outMid.q[k], qExpected[k], 1e-9, `slerp q[${k}]`);
    closeTo(
      outMid.theta,
      frame1.prevTheta + 0.5 * (frame1.currTheta - frame1.prevTheta),
      1e-15,
      'interpolated theta',
    );
    const outStart = {};
    const outEnd = {};
    interpolateWorkerFrame(outStart, frame1, 0, 0);
    interpolateWorkerFrame(outEnd, frame1, 0, 1);
    for (let k = 0; k < 3; k += 1) {
      closeTo(outStart.r[k], frameData[k], 1e-9, `alpha=0 r[${k}]`);
      closeTo(outEnd.r[k], frameData[half + k], 1e-9, `alpha=1 r[${k}]`);
    }
    for (let k = 0; k < 4; k += 1) {
      closeTo(outStart.q[k], qPrev[k], 1e-9, `alpha=0 q[${k}]`);
      closeTo(outEnd.q[k], qCurr[k], 1e-9, `alpha=1 q[${k}]`);
    }
    closeTo(outStart.theta, frame1.prevTheta, 1e-15, 'alpha=0 theta');
    closeTo(outEnd.theta, frame1.currTheta, 1e-15, 'alpha=1 theta');

    // Buffer pool has one buffer left: step 2 emits a frame; without recycling frame1, step 3
    // still emits done but drops its frame cleanly instead of blocking.
    port1.postMessage({ type: 'step', count: 1 });
    const frame2 = await client.wait((m) => m.type === 'frame', 'frame2');
    const done2 = await client.wait((m) => m.type === 'done', 'done2');
    assert.equal(frame2.tick, 2);
    assert.equal(done2.tick, 2);
    assert.equal(frame2.buffer.byteLength, frame1.buffer.byteLength);

    port1.postMessage({ type: 'step', count: 1 });
    const done3 = await client.wait((m) => m.type === 'done', 'done3');
    assert.equal(done3.tick, 3);
    assert.equal(
      client.pending.some((m) => m.type === 'frame' && m.tick === 3),
      false,
      'unrecycled pool must drop the frame non-blockingly',
    );

    // Recycle frame1's buffer and verify frames resume with that buffer.
    port1.postMessage({ type: 'recycle', buffer: frame1.buffer }, [frame1.buffer]);
    assert.equal(frame1.buffer.byteLength, 0, 'recycling must transfer the buffer');
    port1.postMessage({ type: 'step', count: 1 });
    const frame4 = await client.wait((m) => m.type === 'frame', 'frame4');
    const done4 = await client.wait((m) => m.type === 'done', 'done4');
    assert.equal(frame4.tick, 4);
    assert.equal(done4.tick, 4);
    assert.equal(frame4.buffer.byteLength, 2 * BODY_STRIDE * Float64Array.BYTES_PER_ELEMENT);

    // Fast-forward to TARGET_TICK with GNC inside the worker.
    port1.postMessage({ type: 'fastForward', maxTicks: TARGET_TICK - 4, chunkTicks: 5 });
    const ffDone = await client.wait((m) => m.type === 'done' && m.ticksRun !== undefined, 'fastForward done');
    assert.equal(ffDone.tick, TARGET_TICK);
    assert.equal(ffDone.ticksRun, TARGET_TICK - 4);
    assert.equal(ffDone.cancelled, false);

    // Synchronous reference with the same manifest, GNC factory and command.
    const syncWind = {
      mode: manifest.wind.mode,
      seed: 5,
      gustScale: manifest.wind.gustScale,
      baseSpeedMps: manifest.wind.baseSpeedMps,
      directionRad: manifest.wind.directionRad,
      steady: { speed: manifest.wind.baseSpeedMps, from: manifest.wind.directionRad },
    };
    const sync = createScenario('pad-ready', {
      data: DATA,
      sites: SITES,
      vehicleId: 'f9b5',
      theta0: manifest.theta0,
      wind: syncWind,
      deltaT: manifest.deltaT,
      j2: manifest.j2,
      hardwareOverrides: manifest.hardwareSpecs,
      faults: manifest.faults,
      assumptions: manifest.assumptions,
    });
    sync.session.setGncFactory(gncFactory);
    const syncCreated = gncFactory(sync.body.id, sync.body.role ?? 'booster', sync.session.effectorDescriptor(sync.body.id));
    sync.session.registerGnc(sync.body.id, syncCreated, syncCreated.options ?? syncCreated.opts ?? {});
    assert.equal(ready.manifestHash, sync.manifest.hash, 'worker scenario manifest hash must match the sync scenario manifest');
    assert.equal(ready.stateHash, hashState(sync.sim.state), 'worker initial stateHash must match sync');
    assert.equal(ready.fullStateHash, sync.session.fullStateHash(), 'worker initial fullStateHash must match sync');
    sync.session.send(cmd);
    for (let i = 0; i < TARGET_TICK; i += 1) stepSimulation(sync.sim);
    assert.equal(sync.sim.state.tick, TARGET_TICK);
    assert.equal(ffDone.fullStateHash, sync.session.fullStateHash(), 'worker fullStateHash must match synchronous stepSimulation');
    assert.equal(ffDone.stateHash, hashState(sync.sim.state), 'worker stateHash must match synchronous stepSimulation');

    // runBatch with the same manifest / GNC / command must produce the exact same digest.
    let sentCmd = false;
    const batch = runBatch({
      manifest,
      seeds: [5],
      maxTicks: TARGET_TICK,
      gncFactory,
      data: DATA,
      sites: SITES,
      stopWhen(session) {
        if (!sentCmd && session.sim.state.tick === 0) {
          session.send(cmd);
          sentCmd = true;
        }
        return false;
      },
    });
    assert.equal(batch.length, 1);
    assert.equal(batch[0].tick, TARGET_TICK);
    assert.equal(batch[0].manifestHash, ready.manifestHash);
    assert.equal(batch[0].fullStateHash, ffDone.fullStateHash, 'runBatch fullStateHash must match worker');
    assert.equal(batch[0].stateHash, ffDone.stateHash, 'runBatch stateHash must match worker');
  } finally {
    client.dispose();
    host.stop();
    try { port1.close(); } catch { /* ignore */ }
    try { port2.close(); } catch { /* ignore */ }
  }
});
