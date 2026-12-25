// ZADS-5H final core verification polish acceptance tests.
// Covers: F1 current-tick SRP thrust rewind determinism, F2 data-driven GNC separation pushers,
// F3 Jorgensen planform-scaled Tier B off-axis aero, F4 bit-exact FH 27-engine and double
// side-booster rewind, F5 strict hardwareOverrides + inferred wind profile mode, and F6 PGS
// ocean buoyancy/drag splashdown.
import { readFileSync } from 'node:fs';
import { test, assert } from '../harness.mjs';
import { createScenario } from '../../src/sim/scenarios.js';
import { stepSimulation } from '../../src/sim/core.js';
import { createSnapshot, restoreSnapshot } from '../../src/sim/snapshot.js';
import { hashState } from '../../src/sim/state.js';
import { createRunManifest } from '../../src/sim/manifest.js';
import { createF9BoosterTierBAero } from '../../src/vehicle/aero-tier-b.js';
import { windAt } from '../../src/world/wind.js';
import { earthRotationAngle, siteToEci, siteToEciVelocity } from '../../src/frames/frames.js';
import { TICKS } from '../../src/config/constants.js';
import { DEG } from '../../src/config/units.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';

const DATA = (() => {
  const vehicles = JSON.parse(readFileSync(new URL('../../data/vehicles/f9-vehicles.json', import.meta.url), 'utf8'));
  const structures = JSON.parse(readFileSync(new URL('../../data/parts/f9b5-structures.json', import.meta.url), 'utf8')).parts;
  return { vehicles, structures };
})();
const SITES = loadSitesFile();
const scenario = (id, extra = {}) => createScenario(id, { data: DATA, sites: SITES, ...extra });

const closeTo = (actual, expected, tol, message) => {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tol,
    `${message ?? 'value'}: expected ${expected} +/- ${tol}, got ${actual}`,
  );
};

const distance = (a, b) => Math.hypot(a.r[0] - b.r[0], a.r[1] - b.r[1], a.r[2] - b.r[2]);

const oneShotGnc = (commands) => {
  let calls = 0;
  return {
    id: 'zads5h-guidance',
    init() {},
    step() {
      calls += 1;
      return calls === 1 ? commands.map((command) => ({ ...command })) : [];
    },
    exportState() { return { calls }; },
    importState(snap) { if (snap && Number.isFinite(snap.calls)) calls = snap.calls; },
  };
};

// ---------------------------------------------------------------------------------------------
// F1: current-tick deterministic SRP thrust across same-session and fresh-session rewind.

test('ZADS-5H.1 SRP rewind determinism: tick-1 aero and hashes match reference', () => {
  const mk = () => scenario('landing-approach', { altitudeM: 30000, descentSpeedMps: -700 });
  const ignite = (sc) => {
    let n = 0;
    for (const [engineId, c] of sc.session.controls) {
      if (c.stage !== 's1') continue;
      sc.session.send({ type: 'engine.ignite', source: 'script', bodyId: sc.body.id, engineId, throttle: 1 });
      n += 1;
    }
    assert.equal(n, 9, 'booster-only landing-approach must expose 9 first-stage engines');
  };
  const shutdown = (sc) => {
    for (const [engineId] of sc.session.controls) {
      sc.session.send({ type: 'engine.shutdown', source: 'script', bodyId: sc.body.id, engineId });
    }
  };
  const burn = (sc, seconds) => {
    for (let i = 0; i < TICKS(seconds); i += 1) stepSimulation(sc.sim);
  };

  const sc = mk();
  ignite(sc);
  burn(sc, 2);
  const snap = createSnapshot(sc.session);

  shutdown(sc);
  burn(sc, 1);
  assert.notEqual(hashState(sc.sim.state), snap.hash, 'shutdown coast must move the state off the snapshot');

  const ref = mk();
  ignite(ref);
  burn(ref, 2);

  // Same-session rewind: restore the mid-burn snapshot after shutdown coast.
  restoreSnapshot(sc.session, snap, { sites: SITES });
  assert.equal(hashState(sc.sim.state), snap.hash, 'same-session restore must match snapshot stateHash');
  assert.equal(sc.session.fullStateHash(), snap.fullHash, 'same-session restore must match snapshot fullStateHash');

  stepSimulation(sc.sim);
  stepSimulation(ref.sim);
  const forceSc = Math.hypot(...sc.sim.lastAeroEci.get(sc.body.id));
  const forceRef = Math.hypot(...ref.sim.lastAeroEci.get(ref.body.id));
  assert.ok(forceSc > 1000, `restored SRP aero force must be non-trivial, got ${forceSc}`);
  closeTo(forceSc, forceRef, 1e-9, 'tick-1 aero force after same-session restore must match reference');
  assert.equal(hashState(sc.sim.state), hashState(ref.sim.state), 'tick-1 stateHash must match reference');
  assert.equal(sc.session.fullStateHash(), ref.session.fullStateHash(), 'tick-1 fullStateHash must match reference');

  for (let i = 0; i < TICKS(5); i += 1) {
    stepSimulation(sc.sim);
    stepSimulation(ref.sim);
    assert.equal(hashState(sc.sim.state), hashState(ref.sim.state), `same-session rewind stateHash diverged at tick ${i + 1}`);
    if ((i + 1) % TICKS(1) === 0) {
      assert.equal(sc.session.fullStateHash(), ref.session.fullStateHash(), `same-session rewind fullStateHash diverged at tick ${i + 1}`);
    }
  }

  // Fresh-session restore from the same snapshot against a twin mid-burn reference.
  const fresh = mk();
  const refFresh = mk();
  ignite(refFresh);
  burn(refFresh, 2);
  restoreSnapshot(fresh.session, snap, { sites: SITES });
  assert.equal(hashState(fresh.sim.state), snap.hash, 'fresh-session restore must match snapshot stateHash');
  assert.equal(fresh.session.fullStateHash(), snap.fullHash, 'fresh-session restore must match snapshot fullStateHash');

  stepSimulation(fresh.sim);
  stepSimulation(refFresh.sim);
  const freshForce = Math.hypot(...fresh.sim.lastAeroEci.get(fresh.body.id));
  const refFreshForce = Math.hypot(...refFresh.sim.lastAeroEci.get(refFresh.body.id));
  closeTo(freshForce, refFreshForce, 1e-9, 'tick-1 aero force after fresh-session restore must match reference');
  for (let i = 0; i < TICKS(5); i += 1) {
    stepSimulation(fresh.sim);
    stepSimulation(refFresh.sim);
    assert.equal(hashState(fresh.sim.state), hashState(refFresh.sim.state), `fresh-session rewind stateHash diverged at tick ${i + 1}`);
    if ((i + 1) % TICKS(1) === 0) {
      assert.equal(fresh.session.fullStateHash(), refFresh.session.fullStateHash(), `fresh-session rewind fullStateHash diverged at tick ${i + 1}`);
    }
  }
});

// ---------------------------------------------------------------------------------------------
// F2: GNC staging and fairing split consume data-driven separationPusher impulses.

test('ZADS-5H.2 GNC stage/fairing separation records data-driven pusher impulse', () => {
  const stageSc = scenario('staging-gate');
  stageSc.session.registerGnc(
    stageSc.body.id,
    oneShotGnc([{ type: 'stage.separate', stageId: 's1' }]),
    { periodTicks: 1 },
  );
  stepSimulation(stageSc.sim);
  const stageAck = stageSc.session.lastCommandAcks.find((ack) => ack.type === 'stage.separate');
  assert.equal(stageAck?.accepted, true, 'guidance stage.separate must be accepted');
  const stageEvents = stageSc.session.events.log.list({ type: 'separation' });
  assert.ok(stageEvents.length > 0, 'stage separation must record a separation event');
  assert.ok(
    stageEvents.every((ev) => ev.data?.impulseNs === 15000),
    `stage separation impulseNs must be 15000, got ${JSON.stringify(stageEvents.map((ev) => ev.data?.impulseNs))}`,
  );
  assert.equal(stageSc.sim.state.bodies.size, 2, 'stage separation must produce booster and upper-stage bodies');

  const [booster, upper] = [...stageSc.sim.state.bodies.values()];
  let previousDistance = distance(booster, upper);
  const initialDistance = previousDistance;
  for (let s = 0; s < 10; s += 1) {
    for (let i = 0; i < TICKS(1); i += 1) stepSimulation(stageSc.sim);
    const nextDistance = distance(booster, upper);
    assert.ok(
      nextDistance > previousDistance,
      `booster-to-upper COM distance must strictly increase at second ${s + 1}: ${previousDistance} -> ${nextDistance}`,
    );
    previousDistance = nextDistance;
  }
  assert.ok(previousDistance > initialDistance, 'pusher impulse must increase booster-to-upper COM distance over 10 s');

  const fairSc = scenario('staging-gate');
  fairSc.session.registerGnc(
    fairSc.body.id,
    oneShotGnc([{ type: 'fairing.split' }]),
    { periodTicks: 1 },
  );
  stepSimulation(fairSc.sim);
  const fairAck = fairSc.session.lastCommandAcks.find((ack) => ack.type === 'fairing.split');
  assert.equal(fairAck?.accepted, true, 'guidance fairing.split must be accepted');
  const fairEvents = fairSc.session.events.log.list({ type: 'fairing-split' });
  assert.equal(fairEvents.length, 2, 'fairing.split must detach both fairing halves');
  assert.ok(
    fairEvents.every((ev) => ev.data?.impulseNs === 1500),
    `fairing split impulseNs must be 1500, got ${JSON.stringify(fairEvents.map((ev) => ev.data?.impulseNs))}`,
  );
  assert.equal(fairSc.sim.state.bodies.size, 3, 'fairing split must produce parent plus two fairing bodies');
  const halves = [...fairSc.sim.state.bodies.values()].filter((body) => body.id !== fairSc.body.id);
  assert.equal(halves.length, 2, 'two fairing bodies must exist');
  const halfDistance = () => distance(halves[0], halves[1]);
  const initialHalfDistance = halfDistance();
  for (let i = 0; i < TICKS(5); i += 1) stepSimulation(fairSc.sim);
  const finalHalfDistance = halfDistance();
  assert.ok(
    finalHalfDistance > initialHalfDistance * 2,
    `fairing halves must move cleanly apart: ${initialHalfDistance} -> ${finalHalfDistance}`,
  );
});

// ---------------------------------------------------------------------------------------------
// F3: Jorgensen planform-scaled Tier B off-axis normal force/moment and energy dissipation.

test('ZADS-5H.3 Tier B off-axis scale matches Tier A band and never adds energy', () => {
  const tierB = createF9BoosterTierBAero();
  const qPa = 100000;

  const tailFirst = tierB({ mach: 5, alphaRad: Math.PI, qPa });
  const tailDragN = Math.hypot(...tailFirst.forceBody);
  assert.ok(tailDragN >= 1.0e6 && tailDragN <= 1.5e6, `Mach 5 tail-first drag must be 1.0-1.5 MN, got ${tailDragN}`);
  assert.ok(tailFirst.forceBody[2] > 0, 'tail-first axial drag must push along +body Z');
  assert.equal(tailFirst.forceBody[0], 0, 'tail-first flow must have zero lateral forceBody[0]');

  const broadside = tierB({ mach: 5, alphaRad: Math.PI / 2, qPa });
  assert.ok(
    Math.abs(broadside.forceBody[0]) >= 12e6,
    `Mach 5 90 deg normal force must be >= 12 MN, got ${broadside.forceBody[0]}`,
  );
  assert.ok(
    Math.abs(broadside.momentBody[1]) >= 100e6,
    `Mach 5 90 deg pitch moment must be >= 100 MN m, got ${broadside.momentBody[1]}`,
  );

  const alphasDeg = [0, 10, 30, 60, 90, 120, 150, 171, 180];
  for (const mach of [0.5, 1.05, 2.0, 5.0]) {
    const speed = mach * 300;
    for (const alphaDeg of alphasDeg) {
      const alpha = alphaDeg * DEG;
      const sinA = Math.sin(alpha);
      const cosA = Math.cos(alpha);
      const out = tierB({
        mach,
        alphaRad: alpha,
        qPa,
        velocityBody: Float64Array.of(sinA * speed, 0, cosA * speed),
      });
      for (let i = 0; i < 3; i += 1) {
        assert.ok(Number.isFinite(out.forceBody[i]), `forceBody[${i}] must be finite at M=${mach}, alpha=${alphaDeg}`);
        assert.ok(Number.isFinite(out.momentBody[i]), `momentBody[${i}] must be finite at M=${mach}, alpha=${alphaDeg}`);
      }
      const dot = out.forceBody[0] * sinA + out.forceBody[2] * cosA;
      assert.ok(
        -dot >= 0,
        `aero force must not add energy at M=${mach}, alpha=${alphaDeg}: -F.v_hat=${-dot}`,
      );
    }
  }
});

// ---------------------------------------------------------------------------------------------
// F4: bit-exact FH 27-engine rewind and double side-booster separation rewind.

test('ZADS-5H.4 FH 27-engine and double side-booster rewind is bit-exact', () => {
  const igniteAndBurn = (sc) => {
    sc.session.releaseClamps();
    const fhStages = new Set(['core', 'sl-b', 'sr-b']);
    let ignited = 0;
    for (const [engineId, c] of sc.session.controls) {
      if (!fhStages.has(c.stage)) continue;
      sc.session.send({ type: 'engine.ignite', source: 'script', bodyId: sc.body.id, engineId, throttle: 1 });
      ignited += 1;
    }
    assert.equal(ignited, 27, 'Falcon Heavy must ignite all 27 liftoff engines');
    const massBefore = sc.body.mass;
    for (let i = 0; i < TICKS(20); i += 1) stepSimulation(sc.sim);
    assert.ok(sc.body.mass < massBefore, 'FH propellant mass must drop during the 20 s burn');
  };

  const sc = scenario('pad-ready', { vehicleId: 'fh' });
  const ref = scenario('pad-ready', { vehicleId: 'fh' });
  igniteAndBurn(sc);
  igniteAndBurn(ref);
  assert.equal(sc.sim.state.tick, 1600);
  assert.equal(hashState(sc.sim.state), hashState(ref.sim.state), 'identical FH burns must match stateHash');
  assert.equal(sc.session.fullStateHash(), ref.session.fullStateHash(), 'identical FH burns must match fullStateHash');

  const snap = createSnapshot(sc.session);
  const sepLeft = sc.session.separateStage('sl-b', { impulseNs: 0 });
  assert.equal(sepLeft.detached.length, 1, 'sl-b separation must detach one side booster');
  const sepRight = sc.session.separateStage('sr-b', { impulseNs: 0 });
  assert.equal(sepRight.detached.length, 1, 'sr-b separation must detach one side booster');
  assert.equal(sc.sim.state.bodies.size, 3, 'double side-booster separation must yield 3 bodies');

  restoreSnapshot(sc.session, snap, { sites: SITES });
  assert.equal(sc.sim.state.bodies.size, 1, 'rewind must reattach both side boosters');
  assert.equal(hashState(sc.sim.state), snap.hash, 'rewound FH stateHash must match snapshot');
  assert.equal(sc.session.fullStateHash(), snap.fullHash, 'rewound FH fullStateHash must match snapshot');

  for (let i = 0; i < TICKS(5); i += 1) {
    stepSimulation(sc.sim);
    stepSimulation(ref.sim);
    assert.equal(hashState(sc.sim.state), hashState(ref.sim.state), `FH rewind stateHash diverged at tick ${i + 1}`);
    if ((i + 1) % TICKS(1) === 0) {
      assert.equal(sc.session.fullStateHash(), ref.session.fullStateHash(), `FH rewind fullStateHash diverged at tick ${i + 1}`);
    }
  }
});

// ---------------------------------------------------------------------------------------------
// F5: strict hardwareOverrides validation and auto-inferred wind profile mode.

test('ZADS-5H.5 hardwareOverrides strict rejection and inferred wind profile mode', () => {
  assert.throws(
    () => createRunManifest({ hardwareOverrides: { gridFinDeflect: { maxRate: 0.01 } } }),
    (err) => err instanceof RangeError && err.message.includes('unknown hardwareOverrides group "gridFinDeflect"'),
    'flat hardwareOverrides group must throw RangeError in strict manifest validation',
  );
  assert.throws(
    () => createRunManifest({ hardwareOverrides: { ACTUATOR_SPECS: { gridFinDeflect: { bogusKey: 1 } } } }),
    (err) => err instanceof RangeError && err.message.includes('unknown hardwareOverrides key'),
    'unknown nested hardwareOverrides key must throw RangeError',
  );
  assert.throws(
    () => createRunManifest({ hardwareOverrides: { ACTUATOR_SPECS: { gridFinDeflect: { maxRate: NaN } } } }),
    (err) => err instanceof RangeError && err.message.includes('finite number'),
    'non-finite hardwareOverrides leaf must throw RangeError',
  );

  const calm = scenario('pad-ready');
  const profile = scenario('pad-ready', {
    wind: { profile: { altitudes: [0, 10000], speeds: [30, 30], fromDeg: [270, 270] } },
  });
  assert.equal(calm.manifest.wind.mode, 'calm');
  assert.equal(profile.manifest.wind.mode, 'profile', 'present wind.profile must infer mode profile');
  assert.notEqual(profile.manifest.hash, calm.manifest.hash, 'inferred profile wind must change manifest hash');

  const calmWind = new Float64Array(3);
  const profileWind = new Float64Array(3);
  windAt(calmWind, calm.sim.config.wind, 5000, 0);
  windAt(profileWind, profile.sim.config.wind, 5000, 0);
  closeTo(calmWind[0], 0, 1e-15, 'calm wind east component');
  closeTo(calmWind[1], 0, 1e-15, 'calm wind north component');
  const windDelta = Math.hypot(profileWind[0] - calmWind[0], profileWind[1] - calmWind[1]);
  assert.ok(windDelta > 1, `profile wind must produce non-zero difference vs calm, got ${windDelta}`);
  closeTo(profileWind[0], 30, 1e-9, 'westerly (from 270 deg) profile wind must blow east at 30 m/s');
  closeTo(profileWind[1], 0, 1e-9, 'westerly profile wind must have zero north component');
});

// ---------------------------------------------------------------------------------------------
// F6: PGS ocean contact applies buoyancy/drag instead of a solid-floor bounce.

test('ZADS-5H.6 PGS ocean splashdown applies buoyancy/drag without elastic floor bounce', () => {
  const sc = scenario('landing-approach', {
    siteId: 'droneship-atlantic',
    altitudeM: 12,
    descentSpeedMps: -15,
    contact: { solver: 'pgs' },
  });
  const ds = SITES.get('droneship-atlantic');
  const theta = earthRotationAngle(sc.sim.state.tick, sc.sim.state.theta0);
  const enu = [200, 0, ds.frame.alt + 12];
  const r = siteToEci(new Float64Array(3), ds.frame, enu, theta);
  const v = siteToEciVelocity(new Float64Array(3), ds.frame, [0, 0, -15], enu, theta);
  sc.body.r.set(r);
  sc.body.v.set(v);
  sc.body.w.fill(0);

  const lat = ds.frame.lat;
  const lon = ds.frame.lon + theta;
  const up = [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)];
  const radialSpeed = () => sc.body.v[0] * up[0] + sc.body.v[1] * up[1] + sc.body.v[2] * up[2];
  const initialRadial = radialSpeed();

  let firstOceanSummary = null;
  let firstContactRadial = null;
  let maxUpwardMps = 0;
  let maxForceN = 0;
  for (let i = 0; i < TICKS(3); i += 1) {
    stepSimulation(sc.sim);
    const summary = sc.session.contactSummary(sc.body.id);
    const vRad = radialSpeed();
    if (summary?.oceanContact) {
      if (!firstOceanSummary) {
        firstOceanSummary = summary;
        firstContactRadial = vRad;
      }
      maxForceN = Math.max(maxForceN, Math.hypot(...summary.forceBody));
      if (vRad > maxUpwardMps) maxUpwardMps = vRad;
      for (let k = 0; k < 3; k += 1) {
        assert.ok(Number.isFinite(summary.forceBody[k]), 'ocean force body components must be finite');
        assert.ok(Number.isFinite(summary.torqueBody[k]), 'ocean torque body components must be finite');
        assert.ok(Number.isFinite(summary.dvBody[k]), 'ocean dv body components must be finite');
      }
      assert.ok(
        Number.isFinite(sc.body.r[0]) && Number.isFinite(sc.body.r[1]) && Number.isFinite(sc.body.r[2]),
        'body position must remain finite in ocean contact',
      );
    }
  }

  assert.ok(firstOceanSummary, 'PGS contact solver must report oceanContact === true');
  assert.equal(firstOceanSummary.oceanContact, true, 'ocean contact summary must expose oceanContact true');
  assert.equal(firstOceanSummary.surface?.kind, 'ocean', 'ocean contact surface must be kind ocean');
  assert.ok(
    firstOceanSummary.contacts.length > 0 && firstOceanSummary.contacts.every((c) => c.surface === 'ocean'),
    'all ocean contacts must stay out of the solid PGS constraint list',
  );
  assert.ok(maxForceN > 0 && Number.isFinite(maxForceN), `ocean buoyancy/drag must be finite non-zero, got ${maxForceN}`);
  assert.ok(
    firstContactRadial > initialRadial + 1,
    `water drag/buoyancy must decelerate the descent on first contact: ${initialRadial} -> ${firstContactRadial}`,
  );
  assert.ok(
    maxUpwardMps < 2,
    `ocean contact must not produce a concrete-floor elastic bounce; got upward ${maxUpwardMps} m/s`,
  );

  const splashEvents = sc.session.events.log.list({ type: 'splashdown' });
  assert.equal(splashEvents.length, 1, 'splashdown event must be logged exactly once');
  assert.equal(sc.session.contactStatus(sc.body.id)?.splashdownLogged, true);
  assert.equal(sc.session.contactStatus(sc.body.id)?.crashLogged, false, 'ocean splashdown must not be crash-logged');
  assert.equal(sc.session.events.log.has('crash'), false, 'ocean splashdown must not log a solid-surface crash');
});
