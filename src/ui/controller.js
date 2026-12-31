/**
 * S18 mission-control controller.
 *
 * The controller is the UI's only door into the simulation. It is pure JavaScript (no DOM) so the
 * S18 acceptance tests can drive the whole command deck on Node/Termux.
 *
 * Rules it upholds:
 *   - every manual flight action becomes a typed `session.bus` command with `source: 'manual'`;
 *   - panels never mutate `body.r`, `body.q`, engine state or tank masses directly;
 *   - cheats only go through `src/sim/cheat.js`, which logs `'cheat'` events and flips `cheated`.
 *
 * The controller never writes simulation state on a read path (`getUiState`, `getTanksSummary`).
 */

import { DT, SECONDS, SIM_HZ, TICKS } from '../config/constants.js';
import { stepSimulation } from '../sim/core.js';
import { measureBody } from '../sim/events.js';
import { SCENARIO_IDS, createScenario } from '../sim/scenarios.js';
import { fastForwardYielding } from '../sim/fastforward.js';
import { createSnapshot, deserializeSnapshot, restoreSnapshot, serializeSnapshot } from '../sim/snapshot.js';
import { cheatSetAttitude, cheatSetFuel, cheatSetOrbit, cheatTeleportToSite } from '../sim/cheat.js';
import { createWind } from '../world/wind.js';
import { computeOsculatingOrbit } from '../render/orbit-math.js';
import { UiError } from './panel-registry.js';
import {
  ensureTelemetryChannels,
  filterTimelineEvents,
  getBodiesSummary as summariseBodies,
  readEngineBasalSnapshot,
  readExtendedTelemetry,
  readLiveTelemetry,
} from './telemetry-store.js';

export const TIME_SCALES = Object.freeze([0.1, 0.25, 0.5, 1, 2, 5, 10, 25, 50, 100]);
export const MAX_FRAME_TICKS = 160;
export const DEFAULT_FRAME_BUDGET_MS = 8;
export const DEFAULT_STAGE_SEPARATION_IMPULSE_NS = 50000;
export const DEFAULT_FAIRING_SPLIT_IMPULSE_NS = 1500;
const WIND_MODES = Object.freeze(['none', 'steady', 'profile', 'stochastic']);

const fail = (code, message) => {
  throw new UiError(code, message);
};
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const norm = (v) => Math.hypot(v[0], v[1], v[2]);
const clamp = (x, lo, hi) => (x < lo ? lo : (x > hi ? hi : x));
const DEG = Math.PI / 180;
const nowMs = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());

/**
 * @param {object} [options]
 * @param {string} [options.scenarioId='pad-ready']
 * @param {string} [options.vehicleId='f9b5']
 * @param {object|null} [options.scenario]  prebuilt createScenario() result
 * @param {object|null} [options.data]      parsed vehicle data (needed for loadScenario)
 * @param {object|null} [options.sites]     site registry (needed for teleport/loadScenario)
 * @param {object|null} [options.renderEngine]
 */
export function createMissionController({
  scenarioId = 'pad-ready',
  vehicleId = 'f9b5',
  scenario = null,
  data = null,
  sites = null,
  renderEngine = null,
} = {}) {
  if (scenario !== null && (!scenario.sim || !scenario.session)) {
    fail('bad_scenario', 'createMissionController: scenario must be a createScenario() result');
  }
  if (scenario === null && (!isObject(data) || !sites || typeof sites.get !== 'function')) {
    fail('missing_data', 'createMissionController: pass a prebuilt scenario or both data and sites');
  }

  let engine = renderEngine;
  let activeEphemeris = scenario?.ephemeris ?? renderEngine?.ephemeris ?? null;
  let activeScenario = scenario ?? createScenario(scenarioId, {
    data,
    sites,
    vehicleId,
    ephemeris: activeEphemeris ?? renderEngine?.ephemeris ?? undefined,
  });
  activeEphemeris = activeScenario.ephemeris ?? activeEphemeris;
  let sim = activeScenario.sim;
  let session = activeScenario.session;
  let feed = activeScenario.feed;
  let vehicle = activeScenario.vehicleId;
  let scenarioLabel = activeScenario.id;
  let scenarioData = activeScenario.data ?? data;
  let siteRegistry = activeScenario.sites ?? sites;
  let focusBodyId = activeScenario.body?.id ?? null;
  let focusSiteId = null;
  let controlledBodyId = activeScenario.body?.id ?? null;

  ensureTelemetryChannels(session, feed);

  let paused = true;
  let timeScale = 1;
  let frameAccumulatorS = 0;
  let effectiveSimRate = 0;
  let cheated = false;
  let fastForwarding = false;
  let ffCancelRequested = false;
  let ffProgress = null;
  let lastFrameError = null;
  let lastRejectedAck = null;
  let rejectedAckCount = 0;
  let windConfig = { mode: 'none', speedMps: 0, azimuthDeg: 0 };
  let atmoTempOffsetK = 0;
  let defaultSloshHook = sim.config.slosh ?? null;
  let sloshEnabled = Boolean(sim.config.slosh);
  let guidanceEngaged = false;
  let guidanceMeta = null;
  const listeners = new Set();
  const ackListeners = new Set();

  const activeBody = () => (
    (controlledBodyId && sim.state.bodies.get(controlledBodyId))
    ?? session.activeBody
    ?? activeScenario.body
    ?? sim.state.bodies.values().next().value
    ?? null
  );

  /**
   * Take control of a body. By default the camera follows too, so one tap switches the whole
   * cockpit (control, Flight Deck, telemetry, instruments and view). Pass `{ moveCamera: false }`
   * to peek at another body with the camera while keeping the controlled body unchanged.
   */
  function takeControl(bodyId, { moveCamera = true } = {}) {
    const body = resolveBody(bodyId);
    controlledBodyId = body.id;
    try {
      if (typeof session.setActiveBody === 'function') session.setActiveBody(body.id);
      else if ('activeBody' in session) session.activeBody = body;
    } catch {
      // Keep controller-level controlledBodyId authoritative if session.activeBody is getter-only.
    }
    if (moveCamera !== false) {
      setFocusBody(body.id);
    }
    notify('control');
    return Object.freeze({ controlledBodyId: body.id, focusBodyId });
  }

  function notify(reason = 'update') {
    for (const fn of listeners) fn({ reason, state: getUiState() });
  }

  function syncRender() {
    engine?.sync?.(sim, session);
  }

  function enqueue(command) {
    return session.bus.enqueue({ ...command, source: 'manual' });
  }

  function resolveBody(bodyId) {
    if (bodyId === undefined || bodyId === null) return activeBody();
    const body = sim.state.bodies.get(bodyId);
    if (!body) fail('unknown_body', `controller: no body "${String(bodyId)}"`);
    return body;
  }

  /** Engines across every live body, tagged with their owning body and stage. */
  function engineRecords() {
    const rows = [];
    for (const body of sim.state.bodies.values()) {
      if (!body.assembly) continue;
      for (const part of body.assembly.nodes.values()) {
        if (!part.capabilities?.resolvedEngine) continue;
        rows.push({ id: part.id, stage: part.capabilities.stage ?? null, bodyId: body.id });
      }
    }
    return rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  /**
   * The controlled body's active primary propulsion stage engines.
   * Stacked F9 -> 9 S1 Merlins, stacked FH -> 27 lower/booster Merlins, separated S2 -> 1 MVac,
   * separated booster -> that booster's 9 Merlins. The upper stage is never selected while it is
   * still stacked inside the interstage, because a lower-stage group always exists on that body.
   */
  function primaryStageEngines(body) {
    if (!body?.assembly) return [];
    const all = [];
    for (const part of body.assembly.nodes.values()) {
      if (!part.capabilities?.resolvedEngine) continue;
      all.push({ id: part.id, stage: part.capabilities.stage ?? null, bodyId: body.id });
    }
    all.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const lower = all.filter((row) => {
      const st = String(row.stage ?? '');
      return st !== '' && st !== 's2' && !st.startsWith('s2');
    });
    return lower.length > 0 ? lower : all;
  }

  function resolveEngines({ stage = null, engineId = null, bodyId = null } = {}) {
    let rows = engineRecords();
    if (engineId !== null && engineId !== undefined) {
      rows = rows.filter((row) => row.id === engineId);
    } else {
      const targetBody = resolveBody(bodyId);
      if (stage !== null && stage !== undefined) {
        const scoped = targetBody
          ? rows.filter((row) => row.bodyId === targetBody.id && row.stage === stage)
          : [];
        rows = scoped.length === 0 && bodyId == null
          ? rows.filter((row) => row.stage === stage)
          : scoped;
      } else {
        rows = primaryStageEngines(targetBody);
      }
    }
    if (rows.length === 0) fail('unknown_engine', `controller: no engine matches stage=${String(stage)} engineId=${String(engineId)}`);
    return rows;
  }

  /* ───────────────────────────────────────────────────────────────── command deck */

  function setThrottle(fraction, { stage = null, engineId = null } = {}) {
    if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) fail('bad_fraction', 'setThrottle: fraction must be in [0, 1]');
    const commands = [];
    for (const row of resolveEngines({ stage, engineId })) {
      commands.push(enqueue({ type: 'engine.throttle', bodyId: row.bodyId, engineId: row.id, fraction }));
    }
    return commands;
  }

  function ignite({ stage = null, engineId = null, throttle = 1 } = {}) {
    if (!Number.isFinite(throttle) || throttle < 0 || throttle > 1) fail('bad_throttle', 'ignite: throttle must be in [0, 1]');
    const commands = [];
    for (const row of resolveEngines({ stage, engineId })) {
      commands.push(enqueue({ type: 'engine.ignite', bodyId: row.bodyId, engineId: row.id, throttle }));
    }
    return commands;
  }

  function shutdown({ stage = null, engineId = null } = {}) {
    const commands = [];
    for (const row of resolveEngines({ stage, engineId })) {
      commands.push(enqueue({ type: 'engine.shutdown', bodyId: row.bodyId, engineId: row.id }));
    }
    return commands;
  }

  function setGimbal(pitchRad, yawRad, { stage = null, engineId = null } = {}) {
    if (!Number.isFinite(pitchRad) || !Number.isFinite(yawRad)) fail('bad_gimbal', 'setGimbal: pitch and yaw must be finite radians');
    const commands = [];
    for (const row of resolveEngines({ stage, engineId })) {
      commands.push(enqueue({ type: 'engine.gimbal', bodyId: row.bodyId, engineId: row.id, pitch: pitchRad, yaw: yawRad }));
    }
    return commands;
  }

  function releaseClamps(bodyId = null) {
    const body = resolveBody(bodyId);
    return enqueue({ type: 'clamp.release', bodyId: body.id });
  }

  function separateStage(stageId, { impulseNs = DEFAULT_STAGE_SEPARATION_IMPULSE_NS } = {}) {
    if (typeof stageId !== 'string' || stageId.length === 0) fail('bad_stage', 'separateStage: stageId must be a non-empty string');
    if (!Number.isFinite(impulseNs) || impulseNs < 0) fail('bad_impulse', 'separateStage: impulseNs must be >= 0');
    return enqueue({ type: 'stage.separate', bodyId: activeBody().id, stageId, impulseNs });
  }

  function splitFairing({ impulseNs = DEFAULT_FAIRING_SPLIT_IMPULSE_NS } = {}) {
    if (!Number.isFinite(impulseNs) || impulseNs < 0) fail('bad_impulse', 'splitFairing: impulseNs must be >= 0');
    return enqueue({ type: 'fairing.split', bodyId: activeBody().id, impulseNs });
  }

  function setLegsDeploy(deploy, bodyId = null) {
    if (typeof deploy !== 'boolean') fail('bad_deploy', 'setLegsDeploy: deploy must be a boolean');
    return enqueue({ type: 'legs.deploy', bodyId: resolveBody(bodyId).id, deploy });
  }

  function setFinsDeploy(deploy) {
    const value = Boolean(deploy);
    const body = activeBody();
    // ZADS-5D (A6): grid-fin deployment is a typed bus command, never a direct running-sim bypass.
    enqueue({ type: 'fin.deploy', bodyId: body.id, deploy: value });
    if (paused) {
      // Paused UI feedback only; a running simulation advances the actuator through the bus.
      session.finsDeployed = value;
      if (session.hardware?.getOrCreate) {
        session.hardware.getOrCreate(body).applyFinDeploy(value);
      }
    }
    if (!value) {
      setFinCollective({ rollRad: 0, pitchRad: 0, yawRad: 0 });
    }
    return { finsDeployed: value };
  }

  function setFinDeflection({ finId = null, angle = null, deflections = null, bodyId = null } = {}) {
    const body = resolveBody(bodyId);
    const payload = { type: 'fin.deflect', bodyId: body.id };
    if (deflections !== null) {
      if (!isObject(deflections)) fail('bad_deflections', 'setFinDeflection: deflections must be an object { finId: angle }');
      payload.deflections = { ...deflections };
    } else {
      if (typeof finId !== 'string' || !Number.isFinite(angle)) fail('bad_fin', 'setFinDeflection: pass { finId, angle } or { deflections }');
      payload.finId = finId;
      payload.angle = angle;
    }
    return enqueue(payload);
  }

  /** Four grid-fin keys for a body (stable order). */
  function finKeys(body) {
    const keys = [];
    if (!body.assembly) return keys;
    for (const part of body.assembly.nodes.values()) {
      const cap = part.capabilities?.aeroSurface;
      if (!cap) continue;
      const list = Array.isArray(cap) ? cap : [cap];
      for (const surface of list) {
        if (surface.kind === 'grid-fin' || surface.kind === 'gridFin') keys.push(`${part.id}/${surface.id}`);
      }
    }
    return keys.sort();
  }

  /**
   * Map a 3-axis stick onto the body's four grid fins.
   * fin i sits at azimuth i*90deg: delta = roll + pitch*cos(phi) + yaw*sin(phi).
   */
  function setFinCollective({ rollRad = 0, pitchRad = 0, yawRad = 0, bodyId = null } = {}) {
    if (![rollRad, pitchRad, yawRad].every(Number.isFinite)) fail('bad_fins', 'setFinCollective: roll/pitch/yaw must be finite radians');
    const body = resolveBody(bodyId);
    const keys = finKeys(body);
    if (keys.length === 0) fail('no_fins', 'setFinCollective: the body has no grid fins');
    const limit = 20 * DEG;
    const deflections = {};
    keys.forEach((key, index) => {
      const phi = (index / keys.length) * Math.PI * 2;
      deflections[key] = clamp(rollRad + pitchRad * Math.cos(phi) + yawRad * Math.sin(phi), -limit, limit);
    });
    return enqueue({ type: 'fin.deflect', bodyId: body.id, deflections });
  }

  function fireRcs(duties, bodyId = null) {
    if (!isObject(duties)) fail('bad_duties', 'fireRcs: duties must be an object { thrusterId: fraction }');
    return enqueue({ type: 'rcs.fire', bodyId: resolveBody(bodyId).id, duties: { ...duties } });
  }

  /* ───────────────────────────────────────────────────────────────── guidance */

  const makeFallbackNoopGnc = () => ({
    id: 'noop',
    init() {},
    onTopologyChange() {},
    step() { return []; },
    exportState() { return null; },
    importState() {},
  });

  function getGuidanceState() {
    const registry = session.gncRegistry;
    const activeBodies = [];
    const failedBodies = [];
    let activeId = guidanceMeta?.id ?? null;
    let activePhase = null;
    if (registry instanceof Map) {
      const ids = [...registry.keys()].sort();
      for (const id of ids) {
        const entry = registry.get(id);
        activeBodies.push(id);
        if (entry?.failed) failedBodies.push(id);
        if (activeId === null && typeof entry?.instance?.id === 'string') activeId = entry.instance.id;
      }
      const primary = registry.get(activeBody()?.id ?? '') ?? (ids.length > 0 ? registry.get(ids[0]) : null);
      if (primary?.instance) {
        const inst = primary.instance;
        const rawPhase = typeof inst.getPhase === 'function' ? inst.getPhase() : inst.phase;
        if (typeof rawPhase === 'string' && rawPhase.length > 0) activePhase = rawPhase;
        if (typeof inst.id === 'string' && inst.id.length > 0) activeId = inst.id;
      }
    }
    const engaged = Boolean(guidanceEngaged && activeBodies.length > 0);
    return Object.freeze({
      engaged,
      id: engaged ? activeId : null,
      phase: engaged ? activePhase : null,
      activeBodies: Object.freeze(activeBodies),
      failedBodies: Object.freeze(failedBodies),
    });
  }

  function engageGuidance({
    factory = null,
    instance = null,
    bodyId = null,
    periodTicks = 1,
    targetSiteId = null,
    sensorModel = null,
    config = {},
  } = {}) {
    if (factory !== null && typeof factory !== 'function') fail('bad_gnc', 'engageGuidance: factory must be a function');
    if (instance !== null && (!isObject(instance) || typeof instance.step !== 'function')) {
      fail('bad_gnc', 'engageGuidance: instance must implement step(observation)');
    }
    if (!Number.isSafeInteger(periodTicks) || periodTicks <= 0) {
      fail('bad_gnc', 'engageGuidance: periodTicks must be a positive integer');
    }
    if (typeof session.registerGnc !== 'function') {
      fail('unsupported_gnc', 'engageGuidance: session does not support registerGnc');
    }
    const target = resolveBody(bodyId);
    if (!target) fail('unknown_body', 'engageGuidance: no active body available');

    const gncOpts = {
      periodTicks,
      ...(typeof targetSiteId === 'string' ? { targetSiteId } : {}),
      ...(typeof sensorModel === 'function' ? { sensorModel } : {}),
      config: isObject(config) ? { ...config } : {},
    };

    const resolveInstance = (id, role, descriptor, primary = false) => {
      if (primary && instance) return instance;
      if (typeof factory === 'function') {
        const created = factory(id, role, descriptor, gncOpts.config);
        return created && typeof created.step === 'function' ? created : (created?.instance ?? makeFallbackNoopGnc());
      }
      return makeFallbackNoopGnc();
    };

    if (typeof session.setGncFactory === 'function') {
      session.setGncFactory((childId, role, descriptor) => ({
        instance: resolveInstance(childId, role, descriptor, false),
        options: gncOpts,
      }));
    }

    const descriptor = typeof session.effectorDescriptor === 'function'
      ? session.effectorDescriptor(target.id)
      : null;
    const primaryInst = resolveInstance(target.id, target.role ?? 'stack', descriptor, true);
    session.registerGnc(target.id, primaryInst, gncOpts);
    guidanceEngaged = true;
    guidanceMeta = { id: typeof primaryInst.id === 'string' ? primaryInst.id : 'gnc', periodTicks, targetSiteId };
    notify('guidance');
    return getGuidanceState();
  }

  function disengageGuidance() {
    session.setGncFactory?.(null);
    if (session.gncRegistry instanceof Map && typeof session.unregisterGnc === 'function') {
      for (const id of [...session.gncRegistry.keys()]) session.unregisterGnc(id);
    }
    guidanceEngaged = false;
    guidanceMeta = null;
    notify('guidance');
    return getGuidanceState();
  }

  /* ───────────────────────────────────────────────────────────────── fueling */

  function getTanksSummary() {
    if (!feed || typeof feed.snapshot !== 'function') return [];
    return feed.snapshot().tanks.map((tank) => {
      const fill = tank.fillFraction;
      const capacityMass = fill > 0 ? tank.totalMassKg / fill : 0;
      return {
        id: tank.id,
        stage: tank.domain,
        tankTypeId: tank.tankTypeId,
        propellantId: tank.propellantId,
        fuelMass: tank.fuelMassKg,
        oxidizerMass: tank.oxidizerMassKg,
        totalMass: tank.totalMassKg,
        propellantMassKg: tank.propellantMassKg,
        capacityMass,
        fillFraction: fill,
      };
    });
  }

  function setMasterFuel(fraction) {
    if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) fail('bad_fraction', 'setMasterFuel: fraction must be in [0, 1]');
    const commands = [];
    for (const tank of getTanksSummary()) {
      commands.push(enqueue({ type: 'fuel.load', tankId: tank.id, fraction }));
    }
    return commands;
  }

  function setTankFuel(tankId, fraction) {
    if (typeof tankId !== 'string' || tankId.length === 0) fail('bad_tank', 'setTankFuel: tankId must be a non-empty string');
    if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) fail('bad_fraction', 'setTankFuel: fraction must be in [0, 1]');
    return enqueue({ type: 'fuel.load', tankId, fraction });
  }

  /* ───────────────────────────────────────────────────────────────── environment */

  function buildWind() {
    const azimuthRad = windConfig.azimuthDeg * DEG;
    try {
      if (windConfig.mode === 'steady') {
        return createWind({ mode: 'steady', steady: { speed: windConfig.speedMps, from: azimuthRad } });
      }
      return createWind({ mode: windConfig.mode });
    } catch (error) {
      fail('bad_environment', `setEnvironment: ${error.message}`);
    }
  }

  function setEnvironment(patch = {}) {
    if (!isObject(patch)) fail('bad_environment', 'setEnvironment: patch must be an object');
    const normalised = { ...patch };
    if (patch.windMode !== undefined) normalised.mode = patch.windMode;
    if (patch.windSpeedMps !== undefined) normalised.speedMps = patch.windSpeedMps;
    if (patch.windAzimuthDeg !== undefined) normalised.azimuthDeg = patch.windAzimuthDeg;
    const next = { ...windConfig, ...normalised };
    if (!WIND_MODES.includes(next.mode)) fail('bad_environment', `setEnvironment: wind mode must be one of ${WIND_MODES.join(', ')}`);
    if (!Number.isFinite(next.speedMps) || next.speedMps < 0) fail('bad_environment', 'setEnvironment: windSpeedMps must be >= 0');
    if (!Number.isFinite(next.azimuthDeg)) fail('bad_environment', 'setEnvironment: windAzimuthDeg must be finite');
    if (patch.tempOffsetK !== undefined && !Number.isFinite(patch.tempOffsetK)) fail('bad_environment', 'setEnvironment: tempOffsetK must be finite');
    windConfig = { mode: next.mode, speedMps: next.speedMps, azimuthDeg: next.azimuthDeg };
    if (patch.tempOffsetK !== undefined) atmoTempOffsetK = patch.tempOffsetK;
    if (patch.sloshEnabled !== undefined) {
      sloshEnabled = Boolean(patch.sloshEnabled);
      sim.config.slosh = sloshEnabled ? defaultSloshHook : null;
    }
    sim.config.wind = buildWind();
    sim.config.deltaT = atmoTempOffsetK;
    notify('environment');
    return {
      mode: windConfig.mode,
      speedMps: windConfig.speedMps,
      azimuthDeg: windConfig.azimuthDeg,
      tempOffsetK: atmoTempOffsetK,
      sloshEnabled,
    };
  }

  /* ───────────────────────────────────────────────────────────────── time & snapshots */

  function play() { paused = false; notify('play'); return paused; }
  function pause() {
    paused = true;
    frameAccumulatorS = 0;
    effectiveSimRate = 0;
    notify('pause');
    return paused;
  }
  function togglePause() {
    paused = !paused;
    if (paused) {
      frameAccumulatorS = 0;
      effectiveSimRate = 0;
    }
    notify('pause');
    return paused;
  }

  function setTimeScale(scale) {
    if (!Number.isFinite(scale) || scale <= 0 || scale > 100) fail('bad_scale', 'setTimeScale: scale must be in (0, 100]');
    timeScale = scale;
    enqueue({ type: 'time.scale', scale });
    notify('time-scale');
    return scale;
  }

  function captureTickAcks() {
    const acks = session.lastCommandAcks;
    if (!Array.isArray(acks) || acks.length === 0) return false;
    let sawRejection = false;
    const batch = [];
    for (const ack of acks) {
      if (!ack) continue;
      const copy = { ...ack };
      batch.push(copy);
      if (copy.accepted === false) {
        lastRejectedAck = copy;
        rejectedAckCount += 1;
        sawRejection = true;
      }
    }
    if (batch.length > 0 && ackListeners.size > 0) {
      for (const fn of [...ackListeners]) {
        try { fn(batch); } catch { /* ignore listener errors */ }
      }
    }
    return sawRejection;
  }

  function stepOnce() {
    frameAccumulatorS = 0;
    effectiveSimRate = 0;
    stepSimulation(sim);
    captureTickAcks();
    syncRender();
    notify('step');
    return sim.state.tick;
  }

  function advanceFrame(wallDtSeconds, { sync = true, maxBudgetMs = DEFAULT_FRAME_BUDGET_MS } = {}) {
    if (paused) {
      effectiveSimRate = 0;
      return 0;
    }
    const rawDt = Number.isFinite(wallDtSeconds) && wallDtSeconds > 0 ? wallDtSeconds : 0;
    const dt = Math.min(rawDt, 0.25);
    if (dt <= 0) return 0;

    frameAccumulatorS += dt * timeScale;
    let ticks = 0;
    const startMs = nowMs();
    try {
      while (frameAccumulatorS + 1e-12 >= DT && ticks < MAX_FRAME_TICKS) {
        stepSimulation(sim);
        captureTickAcks();
        ticks += 1;
        frameAccumulatorS = Math.max(0, frameAccumulatorS - DT);
        if (maxBudgetMs > 0 && ticks >= 1 && (nowMs() - startMs) >= maxBudgetMs) {
          break;
        }
      }
    } catch (error) {
      // M1-FIX-1: an unexpected tick error must never freeze the browser silently. Pause the
      // controller, expose the error for the page overlay, then rethrow so the caller's rAF loop
      // can flash a readable banner instead of spinning on a dead simulation.
      paused = true;
      frameAccumulatorS = 0;
      effectiveSimRate = 0;
      lastFrameError = { message: String(error?.message ?? error), name: error?.name ?? 'Error', tick: sim.state.tick };
      notify('error');
      throw error;
    }
    // Spiral-of-death guard: if CPU budget or cap stopped us early, drop backlog while keeping
    // sub-tick fractional phase smooth.
    if (frameAccumulatorS >= DT) {
      frameAccumulatorS = frameAccumulatorS % DT;
    }
    effectiveSimRate = (ticks * DT) / dt;
    if (ticks > 0 && sync) syncRender();
    notify('frame');
    return ticks;
  }

  /** M1-FIX-1: the last unrecoverable frame error (null while healthy). */
  function getLastFrameError() {
    return lastFrameError ? { ...lastFrameError } : null;
  }

  /**
   * ZADS-6E: read-only fractional sub-tick accumulator in seconds, for render interpolation
   * (`r_render = body.r + body.v * accS`). Never mutates `sim.state`. Returns 0 while paused,
   * while time-warped, or if the simulation tick is not a clean non-negative integer.
   */
  function getRenderAlphaS() {
    if (paused || timeScale !== 1) return 0;
    const tick = sim?.state?.tick;
    if (!Number.isSafeInteger(tick) || tick < 0) return 0;
    const raw = Number.isFinite(frameAccumulatorS) ? frameAccumulatorS : 0;
    if (!(raw > 0)) return 0;
    return raw < DT ? raw : raw % DT;
  }

  async function runFastForward({
    seconds = 30,
    stopOnEvent = null,
    autoPlanetView = true,
    keepPlanetView = false,
    onProgress = null,
  } = {}) {
    if (fastForwarding) return { ticksRun: 0, stoppedBy: 'busy' };
    if (!Number.isFinite(seconds) || seconds <= 0) fail('bad_seconds', 'runFastForward: seconds must be > 0');
    if (onProgress !== null && typeof onProgress !== 'function') fail('bad_progress', 'runFastForward: onProgress must be a function');
    fastForwarding = true;
    ffCancelRequested = false;
    frameAccumulatorS = 0;
    effectiveSimRate = 0;
    const targetTicks = TICKS(seconds);
    const targetS = seconds;
    ffProgress = { elapsedS: 0, targetS, fraction: 0, ticksRun: 0 };
    let prevViewMode = null;
    let switchedToPlanet = false;
    if (autoPlanetView && engine && typeof engine.getViewMode === 'function'
      && engine.getViewMode() !== 'planet' && seconds >= 10) {
      prevViewMode = engine.getViewMode();
      engine.setViewMode('planet');
      switchedToPlanet = true;
      syncRender();
    }
    let lastRenderAt = 0;
    try {
      const result = await fastForwardYielding(session, {
        maxTicks: targetTicks,
        stopOnEvent,
        chunkTicks: TICKS(1),
        progressIntervalTicks: TICKS(1),
        shouldStop: () => ffCancelRequested,
        onProgress: (tick, ticksRun) => {
          engine?.planetView?.recordSample?.(sim);
          const elapsedS = Math.min(targetS, ticksRun / SIM_HZ);
          ffProgress = {
            elapsedS,
            targetS,
            fraction: targetTicks > 0 ? clamp(ticksRun / targetTicks, 0, 1) : 1,
            ticksRun,
          };
          const now = Date.now();
          if (now - lastRenderAt >= 100) {
            lastRenderAt = now;
            syncRender();
          }
          notify('fast-forward-progress');
          if (typeof onProgress === 'function') onProgress(ffProgress);
        },
      });
      if (result.stoppedBy === 'max_ticks') return { ...result, stoppedBy: 'ticks' };
      return result;
    } finally {
      fastForwarding = false;
      ffCancelRequested = false;
      frameAccumulatorS = 0;
      effectiveSimRate = 0;
      if (switchedToPlanet && !keepPlanetView && prevViewMode) {
        engine.setViewMode(prevViewMode);
      }
      syncRender();
      notify('fast-forward');
    }
  }

  function cancelFastForward() {
    ffCancelRequested = true;
    return true;
  }

  function quicksave() {
    return serializeSnapshot(createSnapshot(session, { scenarioId: scenarioLabel, vehicleId: vehicle, cheated }));
  }

  function quickload(jsonStr) {
    const snapshot = deserializeSnapshot(jsonStr);
    frameAccumulatorS = 0;
    effectiveSimRate = 0;
    lastRejectedAck = null;
    rejectedAckCount = 0;
    const restored = restoreSnapshot(session, snapshot, { sites: siteRegistry });
    if (session.gncRegistry instanceof Map && session.gncRegistry.size > 0) {
      guidanceEngaged = true;
      const first = session.gncRegistry.values().next().value;
      if (!guidanceMeta) {
        guidanceMeta = {
          id: typeof first?.instance?.id === 'string' ? first.instance.id : 'gnc',
          periodTicks: first?.periodTicks ?? 1,
          targetSiteId: first?.targetSiteId ?? null,
        };
      }
    } else {
      guidanceEngaged = false;
      guidanceMeta = null;
    }
    engine?.planetView?.clearTrails?.();
    syncRender();
    notify('quickload');
    return { tick: sim.state.tick, hash: restored.hash };
  }

  /* ───────────────────────────────────────────────────────────────── camera / view / quality */

  const withEngine = (fn) => (engine ? fn(engine) : null);

  function setCameraMode(mode) { return withEngine((e) => e.setCameraMode(mode)); }
  function setViewMode(mode) { return withEngine((e) => e.setViewMode(mode)); }
  function zoomBy(factor = 0.8) {
    return withEngine((e) => {
      if (typeof e.zoomBy === 'function') return e.zoomBy(factor);
      if (e.cameraRig && typeof e.cameraRig.setDistance === 'function') {
        return e.cameraRig.setDistance(e.cameraRig.distance * factor);
      }
      return null;
    });
  }
  function setLocalSolarHour(hour) {
    return withEngine((e) => (typeof e.setLocalSolarHour === 'function' ? e.setLocalSolarHour(hour) : null));
  }
  function getLocalSolarHour() {
    return withEngine((e) => (typeof e.getLocalSolarHour === 'function' ? e.getLocalSolarHour() : null));
  }
  function setOrbitVisible(visible) {
    return withEngine((e) => (typeof e.setOrbitVisible === 'function' ? e.setOrbitVisible(visible) : null));
  }
  function setTrailsVisible(visible) {
    return withEngine((e) => (typeof e.setTrailsVisible === 'function' ? e.setTrailsVisible(visible) : null));
  }
  function focusBody(bodyId) {
    return setFocusBody(bodyId);
  }
  function setSceneryOptions(patch) {
    return withEngine((e) => (typeof e.setSceneryOptions === 'function' ? e.setSceneryOptions(patch) : null));
  }
  function getSceneryOptions() {
    return withEngine((e) => (typeof e.getSceneryOptions === 'function' ? e.getSceneryOptions() : {})) ?? {};
  }
  function setFocusSite(siteId) {
    if (siteId === null || siteId === undefined || siteId === '') {
      focusSiteId = null;
      const result = withEngine((e) => (typeof e.setFocusSite === 'function' ? e.setFocusSite(null) : null));
      notify('focus');
      return result ?? null;
    }
    if (!siteRegistry?.has?.(siteId)) fail('unknown_site', `setFocusSite: no site "${String(siteId)}"`);
    const site = siteRegistry.get(siteId);
    focusSiteId = site.id;
    const result = withEngine((e) => (typeof e.setFocusSite === 'function' ? e.setFocusSite(site.id) : null));
    notify('focus');
    return result ?? focusSiteId;
  }
  function setFocusBody(bodyId) {
    focusSiteId = null;
    if (bodyId === null || bodyId === undefined) {
      focusBodyId = null;
      const result = withEngine((e) => {
        e.setFocusSite?.(null);
        return e.setFocusBody(null);
      });
      notify('focus');
      return result;
    }
    const body = resolveBody(bodyId);
    focusBodyId = body.id;
    const result = withEngine((e) => {
      e.setFocusSite?.(null);
      return e.setFocusBody(body.id);
    });
    notify('focus');
    return result;
  }
  function setQuality(preset) { return withEngine((e) => e.setQuality(preset)); }
  function setOverlays(flags) { return withEngine((e) => e.setOverlays(flags)); }

  /** Focus a live body and optionally choose its camera mode (used by the S19 body cards). */
  function followBody(bodyId, cameraMode = 'chase') {
    const body = resolveBody(bodyId);
    setFocusBody(body.id);
    if (cameraMode !== null && cameraMode !== undefined) setCameraMode(cameraMode);
    return Object.freeze({ bodyId: body.id, cameraMode: cameraMode ?? null });
  }

  /* ───────────────────────────────────────────────────────────────── cheats & scenarios */

  function cheatFuel(target) {
    cheatSetFuel(session, target);
    cheated = true;
    syncRender();
    notify('cheat');
    return getTanksSummary();
  }

  function cheatTeleport(siteId, options = {}) {
    if (!siteRegistry?.has?.(siteId)) fail('unknown_site', `cheatTeleport: no site "${String(siteId)}"`);
    const site = siteRegistry.get(siteId).frame;
    cheatTeleportToSite(session, activeBody(), site, options);
    cheated = true;
    syncRender();
    notify('cheat');
    return activeBody().id;
  }

  function cheatOrbit(options = {}) {
    cheatSetOrbit(session, activeBody(), options);
    cheated = true;
    syncRender();
    notify('cheat');
    return getUiState();
  }

  function cheatAttitude(q) {
    cheatSetAttitude(session, activeBody(), q);
    cheated = true;
    syncRender();
    notify('cheat');
    return activeBody().id;
  }

  function loadScenario(id, { vehicleId: nextVehicle = vehicle } = {}) {
    if (!SCENARIO_IDS.includes(id)) fail('unknown_scenario', `loadScenario: unknown scenario "${String(id)}"; expected ${SCENARIO_IDS.join(', ')}`);
    if (!scenarioData || !siteRegistry) fail('missing_data', 'loadScenario: controller was created without data/sites');
    activeScenario = createScenario(id, {
      data: scenarioData,
      sites: siteRegistry,
      vehicleId: nextVehicle,
      ephemeris: activeEphemeris ?? engine?.ephemeris ?? undefined,
    });
    activeEphemeris = activeScenario.ephemeris ?? activeEphemeris;
    sim = activeScenario.sim;
    session = activeScenario.session;
    feed = activeScenario.feed;
    vehicle = nextVehicle;
    scenarioLabel = id;
    scenarioData = activeScenario.data ?? scenarioData;
    siteRegistry = activeScenario.sites ?? siteRegistry;
    focusBodyId = activeScenario.body?.id ?? null;
    focusSiteId = null;
    controlledBodyId = activeScenario.body?.id ?? null;
    withEngine((e) => e.setFocusSite?.(null));
    defaultSloshHook = sim.config.slosh ?? null;
    ensureTelemetryChannels(session, feed);
    resetRuntimeState();
    engine?.planetView?.clearTrails?.();
    syncRender();
    notify('scenario');
    return getUiState();
  }

  function resetRuntimeState() {
    paused = true;
    timeScale = 1;
    frameAccumulatorS = 0;
    effectiveSimRate = 0;
    cheated = false;
    lastRejectedAck = null;
    rejectedAckCount = 0;
    windConfig = { mode: 'none', speedMps: 0, azimuthDeg: 0 };
    atmoTempOffsetK = 0;
    sloshEnabled = Boolean(sim.config.slosh);
    guidanceEngaged = false;
    guidanceMeta = null;
  }

  /* ───────────────────────────────────────────────────────────────── read-only UI state */

  const SITE_TARGET_ORDER = Object.freeze(['launchPad', 'landingZone', 'droneship', 'base', 'tower']);
  function uiSiteTargets() {
    const list = Array.isArray(siteRegistry?.sites) ? siteRegistry.sites : [];
    const rank = (type) => {
      const index = SITE_TARGET_ORDER.indexOf(type);
      return index < 0 ? SITE_TARGET_ORDER.length : index;
    };
    return list
      .map((site, order) => ({ site, order }))
      .sort((a, b) => (rank(a.site.type) - rank(b.site.type)) || (a.order - b.order))
      .map(({ site }) => Object.freeze({ id: site.id, name: site.name, type: site.type }));
  }

  function getUiState() {
    const body = activeBody();
    const bodyEngines = primaryStageEngines(body);
    let flowSum = 0;
    let running = 0;
    let commandedRunning = 0;
    let cmdThrottleSum = 0;
    for (const row of bodyEngines) {
      const state = session.engineState(row.id);
      if (state) {
        flowSum += state.massFlowFraction ?? 0;
        if (state.phase === 'starting' || state.phase === 'running') running += 1;
      }
      const c = session.controls?.get?.(row.id);
      if (c?.command?.run) {
        commandedRunning += 1;
        cmdThrottleSum += c.command.throttle ?? 0;
      }
    }
    const elements = body ? computeOsculatingOrbit(body.r, body.v) : null;
    const hardware = session.hardware?.get?.(body?.id ?? '');
    const propellantMassKg = feed && typeof feed.snapshot === 'function'
      ? feed.snapshot().tanks.reduce((sum, tank) => sum + tank.propellantMassKg, 0)
      : 0;
    let totalMassKg = 0;
    for (const candidate of sim.state.bodies.values()) totalMassKg += candidate.mass;
    const contactStat = body && typeof session.contactStatus === 'function' ? session.contactStatus(body.id) : null;
    const crashed = Boolean(contactStat?.crashLogged);
    let crashReason = null;
    if (crashed && body) {
      const evList = session.events?.log?.list?.() ?? [];
      for (let i = evList.length - 1; i >= 0; i -= 1) {
        const ev = evList[i];
        if (ev?.type === 'crash' && (!ev.data?.bodyId || ev.data.bodyId === body.id)) {
          crashReason = ev.data?.reason ?? ev.message ?? 'crash';
          break;
        }
      }
    }
    return {
      tick: sim.state.tick,
      timeS: SECONDS(sim.state.tick),
      paused,
      timeScale,
      effectiveSimRate,
      cheated,
      vehicleId: vehicle,
      scenarioId: scenarioLabel,
      activeBodyId: body?.id ?? null,
      controlledBodyId: body?.id ?? null,
      focusBodyId,
      focusSiteId,
      clampsEngaged: Boolean(body?.constraint),
      bodyIds: [...sim.state.bodies.keys()],
      siteTargets: uiSiteTargets(),
      altitudeM: body ? measureBody(sim, body).altitudeM : 0,
      speedMps: body ? norm(body.v) : 0,
      throttleAvg: bodyEngines.length > 0 ? flowSum / bodyEngines.length : 0,
      commandedThrottleAvg: bodyEngines.length > 0 ? cmdThrottleSum / bodyEngines.length : 0,
      controlledEngineCount: bodyEngines.length,
      controlledPrimaryStage: bodyEngines[0]?.stage ?? null,
      legsDeploy: hardware && typeof hardware.legDeployFraction === 'function' ? hardware.legDeployFraction(body) : 0,
      finsDeployed: Boolean(session.finsDeployed),
      enginesRunning: running,
      enginesCommandedRunning: commandedRunning,
      totalMassKg,
      propellantMassKg,
      crashed,
      crashReason,
      pendingCommands: session.bus?.pendingCount ?? 0,
      lastRejectedAck: lastRejectedAck ? { ...lastRejectedAck } : null,
      rejectedAckCount,
      cameraMode: engine?.getCameraMode?.() ?? null,
      viewMode: engine?.getViewMode?.() ?? null,
      orbitKind: elements?.valid ? elements.kind : (elements?.kind ?? null),
      apogeeM: elements?.apoapsis?.altitudeM ?? null,
      perigeeM: elements?.periapsis?.altitudeM ?? null,
      fastForwarding,
      fastForwardProgress: ffProgress ? { ...ffProgress } : null,
      guidance: getGuidanceState(),
    };
  }

  /* ───────────────────────────────────────────────────────────────── S19 telemetry surface */

  function getTelemetryChannels() {
    return session.recorder.channels;
  }

  function getTelemetryLatest() {
    const rows = session.recorder.rows;
    if (rows.length > 0) return rows[rows.length - 1];
    return readLiveTelemetry(session);
  }

  function getBodiesSummary() {
    return summariseBodies(sim, session, feed);
  }

  function getExtendedTelemetry() {
    return readExtendedTelemetry(sim, session, feed, siteRegistry, activeBody());
  }

  function getEngineBasalSnapshot() {
    return readEngineBasalSnapshot(sim, session, activeBody());
  }

  function getEvents(filter = {}) {
    return filterTimelineEvents(session.events.log.list(), filter);
  }

  function exportRecorderCSV(options = {}) {
    return session.recorder.exportCSV(options);
  }

  function exportRecorderJSON(options = {}) {
    return session.recorder.exportJSON(options);
  }

  function clearRecorder() {
    session.recorder.clear();
    notify('recorder-clear');
    return session.recorder;
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') fail('bad_listener', 'subscribe: listener must be a function');
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function onCommandAcks(fn) {
    if (typeof fn !== 'function') fail('bad_listener', 'onCommandAcks: listener must be a function');
    ackListeners.add(fn);
    return () => ackListeners.delete(fn);
  }

  function dispose() {
    listeners.clear();
    ackListeners.clear();
  }

  return {
    get sim() { return sim; },
    get session() { return session; },
    get feed() { return feed; },
    get body() { return activeBody(); },
    get scenario() { return activeScenario; },
    get vehicleId() { return vehicle; },
    get scenarioId() { return scenarioLabel; },
    get data() { return scenarioData; },
    get sites() { return siteRegistry; },
    get renderEngine() { return engine; },
    get paused() { return paused; },
    get timeScale() { return timeScale; },
    get cheated() { return cheated; },
    get accumulatorS() { return getRenderAlphaS(); },
    attachRenderEngine(next) {
      engine = next ?? null;
      if (!activeEphemeris && next?.ephemeris) activeEphemeris = next.ephemeris;
      syncRender();
      return engine;
    },
    subscribe,
    onCommandAcks,
    dispose,
    // command deck
    setThrottle,
    ignite,
    shutdown,
    setGimbal,
    releaseClamps,
    separateStage,
    splitFairing,
    setLegsDeploy,
    setFinsDeploy,
    setFinDeflection,
    setFinCollective,
    fireRcs,
    // guidance
    engageGuidance,
    disengageGuidance,
    getGuidanceState,
    // fueling
    getTanksSummary,
    setMasterFuel,
    setTankFuel,
    // environment
    setEnvironment,
    // time
    play,
    pause,
    togglePause,
    setTimeScale,
    stepOnce,
    advanceFrame,
    runFastForward,
    cancelFastForward,
    quicksave,
    quickload,
    // camera / quality
    setCameraMode,
    setViewMode,
    setFocusBody,
    setFocusSite,
    focusBody,
    followBody,
    zoomBy,
    setLocalSolarHour,
    getLocalSolarHour,
    setOrbitVisible,
    setTrailsVisible,
    setQuality,
    setOverlays,
    setSceneryOptions,
    getSceneryOptions,
    // telemetry / events / export
    getTelemetryChannels,
    getTelemetryLatest,
    getExtendedTelemetry,
    getEngineBasalSnapshot,
    getBodiesSummary,
    getEvents,
    takeControl,
    exportRecorderCSV,
    exportRecorderJSON,
    clearRecorder,
    // cheats
    cheatFuel,
    cheatTeleport,
    cheatOrbit,
    cheatAttitude,
    loadScenario,
    // read-only state
    getUiState,
    getLastFrameError,
    getRenderAlphaS,
  };
}
