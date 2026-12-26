/**
 * ZADS-6A: pure-ESM view worker host (zero three, zero node builtins, no window top-level).
 *
 * Protocol (MessagePort-like endpoint; browser DedicatedWorkerGlobalScope or Node MessageChannel):
 *   hello -> helloAck
 *   init -> topology + frame + telemetry + ready
 *   command -> commandAck
 *   step -> [topology] + [frame] + [telemetry] + done
 *   recycle -> returns a frame buffer to the 4-buffer pool
 *   setFocus / setTimeScale
 *   quicksave -> quicksaveResult
 *   quickload -> [topology] + frame + telemetry + quickloadResult
 *   fastForward -> fastForwardProgress... + topology + frame + telemetry + done
 *   cancel / pollTelemetry -> telemetry + telemetryAck / hash -> hashResult / stop
 */

import { DEFAULTS, SIM_HZ } from '../config/constants.js';
import { createSitesRegistry } from '../world/sites.js';
import { createScenario } from '../sim/scenarios.js';
import { stepSimulation } from '../sim/core.js';
import { hashState } from '../sim/state.js';
import {
  createSnapshot,
  deserializeSnapshot,
  restoreSnapshot,
  serializeSnapshot,
} from '../sim/snapshot.js';
import {
  FRAME_BYTES,
  FRAME_FLOATS,
  FRAME_LAYOUT_VERSION,
  FRAME_POOL_SIZE,
  buildTelemetrySnapshot,
  buildTopologyMessage,
  collectTopology,
  createFramePool,
  packFrameSnapshot,
} from './snapshot-layout.js';

export const VIEW_WORKER_PROTOCOL_VERSION = 1;
/** 10 Hz telemetry at the 80 Hz fixed-tick simulation rate. */
export const TELEMETRY_STRIDE_TICKS = SIM_HZ / DEFAULTS.recorder.rateHz;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function windOptionFromManifest(manifest) {
  if (!manifest || !isObject(manifest.wind)) return undefined;
  const w = manifest.wind;
  return {
    mode: w.mode,
    seed: w.seed,
    gustScale: w.gustScale,
    baseSpeedMps: w.baseSpeedMps,
    directionRad: w.directionRad,
    steady: { speed: w.baseSpeedMps, from: w.directionRad },
    ...(w.profile ? { profile: w.profile } : {}),
    ...(w.gust ? { gust: w.gust } : {}),
    ...(w.shear ? { shear: w.shear } : {}),
  };
}

function wrapBuiltSites(sites, oceanAreas) {
  const siteList = Object.freeze(sites);
  const oceanList = Object.freeze(oceanAreas ?? []);
  const siteById = new Map(siteList.map((entry) => [entry.id, entry]));
  const oceanById = new Map(oceanList.map((entry) => [entry.id, entry]));
  return Object.freeze({
    sites: siteList,
    oceanAreas: oceanList,
    get(id) {
      const site = siteById.get(id);
      if (!site) throw new RangeError(`sites: ${String(id)}: unknown site id`);
      return site;
    },
    has(id) { return siteById.has(id); },
    getOcean(id) {
      const area = oceanById.get(id);
      if (!area) throw new RangeError(`sites: ${String(id)}: unknown ocean area id`);
      return area;
    },
    byType(type) { return siteList.filter((entry) => entry.type === type); },
    forVehicle(vehicleId, type) {
      return siteList.filter((entry) => entry.compatibleVehicles.includes(vehicleId) && (type === undefined || entry.type === type));
    },
    oceanAreaAt() { return null; },
  });
}

function resolveSites(sites) {
  if (!sites) return null;
  if (isObject(sites) && sites.__viewSitesRegistry === true && Array.isArray(sites.sites)) {
    return wrapBuiltSites(sites.sites, sites.oceanAreas);
  }
  if (typeof sites.get === 'function' && typeof sites.has === 'function') return sites;
  if (Array.isArray(sites)) return createSitesRegistry({ schema: 1, sites });
  if (isObject(sites) && Array.isArray(sites.sites)) {
    return createSitesRegistry({
      schema: Number.isInteger(sites.schema) ? sites.schema : 1,
      sites: sites.sites,
      oceanAreas: Array.isArray(sites.oceanAreas) ? sites.oceanAreas : [],
    });
  }
  return sites;
}

/**
 * Create a view worker host over any MessagePort-like endpoint.
 * @returns {{ stop: Function, readonly session: object|null, readonly sim: object|null, readonly scenario: object|null }}
 */
export function createViewWorkerHost(port, { data = null, sites = null, gncFactory = null } = {}) {
  if (!port || typeof port.postMessage !== 'function') {
    throw new TypeError('createViewWorkerHost: pass a MessagePort or worker scope');
  }
  if (gncFactory !== null && typeof gncFactory !== 'function') {
    throw new TypeError('createViewWorkerHost: gncFactory must be a function or null');
  }

  let scenario = null;
  let session = null;
  let sim = null;
  let scenarioId = 'pad-ready';
  let vehicleId = 'f9b5';
  let activeSites = resolveSites(sites);
  let pool = createFramePool(FRAME_POOL_SIZE);
  let topology = null;
  let epoch = 0;
  let frameSeq = 0;
  let droppedFrames = 0;
  let timeScale = 1;
  let focusBodyId = null;
  let controlledBodyId = null;
  let lastTelemetryTick = -Infinity;
  let lastEventSeq = -1;
  let lastAckSeq = -1;
  let ackOutbox = [];
  let epochReason = 'init'; // 'init' | 'topology' | 'restore'
  let paused = false;
  let activeFastForward = null;
  let stopped = false;

  const post = (message, transfer) => {
    if (stopped) return;
    if (transfer && transfer.length > 0) port.postMessage(message, transfer);
    else port.postMessage(message);
  };

  function resetRuntimeState() {
    pool = createFramePool(FRAME_POOL_SIZE);
    topology = null;
    epoch = 0;
    frameSeq = 0;
    droppedFrames = 0;
    timeScale = 1;
    focusBodyId = null;
    controlledBodyId = null;
    lastTelemetryTick = -Infinity;
    lastEventSeq = -1;
    lastAckSeq = -1;
    ackOutbox = [];
    epochReason = 'init';
    paused = false;
  }

  function collectTickAcks() {
    const acks = Array.isArray(session?.lastCommandAcks) ? session.lastCommandAcks : null;
    if (!acks || acks.length === 0) return;
    for (const ack of acks) {
      if (isObject(ack)) ackOutbox.push({ ...ack });
    }
  }

  function stepOneTick() {
    stepSimulation(sim);
    collectTickAcks();
  }

  function syncTopology({ forceIncrement = false, reason = 'topology' } = {}) {
    if (!session) return null;
    const next = collectTopology(session);
    if (forceIncrement || !topology || next.key !== topology.key) {
      epoch += 1;
      epochReason = reason;
      topology = next;
      post(buildTopologyMessage(session, epoch, { epochReason }));
    }
    return topology;
  }

  function emitFrame() {
    if (!session || !topology) return;
    if (pool.length === 0) {
      droppedFrames += 1;
      return;
    }
    const buffer = pool.pop();
    if (!(buffer instanceof ArrayBuffer) || buffer.detached || buffer.byteLength !== FRAME_BYTES) {
      droppedFrames += 1;
      return;
    }
    const seq = ++frameSeq;
    packFrameSnapshot(new Float64Array(buffer), session, {
      seq,
      epoch,
      warp: timeScale,
      focusBodyId,
      topology,
    });
    post({
      type: 'frame',
      seq,
      tick: sim.state.tick,
      epoch,
      buffer,
    }, [buffer]);
  }

  function hasNewRejection() {
    for (let i = 0; i < ackOutbox.length; i += 1) {
      const ack = ackOutbox[i];
      if (ack && ack.accepted === false) return true;
    }
    return false;
  }

  function emitTelemetry({ force = false, includeHashes = false } = {}) {
    if (!session) return null;
    const due = (sim.state.tick - lastTelemetryTick) >= TELEMETRY_STRIDE_TICKS;
    if (!force && !due && !hasNewRejection()) return null;
    const flushedAcks = ackOutbox.length > 0 ? ackOutbox : null;
    const snapshot = buildTelemetrySnapshot(session, {
      epoch,
      epochReason,
      warp: timeScale,
      paused,
      focusBodyId,
      controlledBodyId,
      lastEventSeq,
      lastAckSeq,
      pendingAcks: flushedAcks,
      includeHashes,
    });
    ackOutbox = [];
    lastEventSeq = snapshot.logs.lastEventSeq;
    lastAckSeq = snapshot.logs.lastAckSeq;
    lastTelemetryTick = sim.state.tick;
    post({ type: 'telemetry', telemetry: snapshot });
    return snapshot;
  }

  function attachGnc() {
    if (typeof gncFactory !== 'function' || !session) return;
    session.setGncFactory(gncFactory);
    const bodyId = scenario.body.id;
    const created = gncFactory(bodyId, scenario.body.role ?? 'booster', session.effectorDescriptor(bodyId));
    const instance = created && typeof created.step === 'function' ? created : created?.instance;
    if (instance && typeof instance.step === 'function') {
      session.registerGnc(bodyId, instance, created?.options ?? created?.opts ?? {});
    }
  }

  function initScenario(msg) {
    const initData = msg.data ?? data;
    const initSites = resolveSites(msg.sites ?? sites);
    if (!initData) throw new Error('view worker init: vehicle data is required');
    if (!initSites) throw new Error('view worker init: sites registry or raw sites data is required');
    const manifest = isObject(msg.manifest) ? msg.manifest : null;
    const supplied = isObject(msg.options) ? msg.options : {};
    scenarioId = msg.scenarioId ?? manifest?.scenarioId ?? supplied.scenarioId ?? 'pad-ready';
    vehicleId = msg.vehicleId ?? manifest?.vehicleId ?? supplied.vehicleId ?? 'f9b5';
    const fromManifest = manifest ? {
      theta0: manifest.theta0,
      ...(Number.isFinite(manifest.epochJd) ? { jd0: manifest.epochJd } : {}),
      wind: windOptionFromManifest(manifest),
      deltaT: manifest.deltaT,
      j2: manifest.j2,
      dispersions: manifest.dispersions,
      hardwareOverrides: manifest.hardwareSpecs,
      faults: manifest.faults,
      assumptions: manifest.assumptions,
    } : {};
    const options = {
      ...fromManifest,
      ...supplied,
      data: initData,
      sites: initSites,
      vehicleId,
    };
    scenario = createScenario(scenarioId, options);
    session = scenario.session;
    sim = scenario.sim;
    activeSites = initSites;
    resetRuntimeState();
    const initialBodyId = scenario.body?.id ?? sim.state.bodies.keys().next().value ?? null;
    focusBodyId = initialBodyId;
    controlledBodyId = initialBodyId;
    attachGnc();
    syncTopology({ forceIncrement: true, reason: 'init' });
    emitFrame();
    emitTelemetry({ force: true });
    return {
      type: 'ready',
      requestId: msg.requestId ?? null,
      tick: sim.state.tick,
      epoch,
      manifestHash: scenario.manifest?.hash ?? manifest?.hash ?? null,
      stateHash: hashState(sim.state),
      fullStateHash: session.fullStateHash(),
      bodyIds: [...sim.state.bodies.keys()],
    };
  }

  function handleStep(msg) {
    if (!session) throw new Error('view worker step: not initialized');
    const count = msg.count === undefined ? 1 : msg.count;
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new RangeError('view worker step: count must be a non-negative integer');
    }
    for (let i = 0; i < count; i += 1) stepOneTick();
    syncTopology();
    if (msg.emitFrame !== false) emitFrame();
    if (msg.emitTelemetry === true) emitTelemetry({ force: true });
    else emitTelemetry();
    return {
      type: 'done',
      requestId: msg.requestId ?? null,
      tick: sim.state.tick,
      epoch,
      stateHash: hashState(sim.state),
      fullStateHash: session.fullStateHash(),
      droppedFrames,
    };
  }

  function handleCommand(msg) {
    if (!session) throw new Error('view worker command: not initialized');
    if (!isObject(msg.command)) throw new TypeError('view worker command: command must be an object');
    const command = msg.command;
    const acceptsBody = command.type !== 'time.scale';
    const stamped = {
      ...command,
      ...(command.bodyId === undefined && controlledBodyId && acceptsBody
        ? { bodyId: controlledBodyId }
        : {}),
      tick: Number.isSafeInteger(command.tick) ? command.tick : sim.state.tick,
    };
    const normalized = session.bus.enqueue(stamped);
    return {
      type: 'commandAck',
      requestId: msg.requestId ?? null,
      accepted: true,
      seq: normalized.seq,
      tick: normalized.tick,
      commandType: normalized.type,
    };
  }

  function handleSetTimeScale(msg) {
    if (!session) throw new Error('view worker setTimeScale: not initialized');
    const scale = msg.scale;
    session.bus.enqueue({ type: 'time.scale', source: 'manual', scale });
    timeScale = scale;
  }

  function handleQuicksave(msg) {
    if (!session) throw new Error('view worker quicksave: not initialized');
    const snapshotJson = serializeSnapshot(createSnapshot(session, { scenarioId, vehicleId }));
    return { type: 'quicksaveResult', requestId: msg.requestId ?? null, snapshotJson };
  }

  function handleQuickload(msg) {
    if (!session) throw new Error('view worker quickload: not initialized');
    restoreSnapshot(session, deserializeSnapshot(msg.snapshotJson), { sites: activeSites });
    lastEventSeq = -1;
    lastAckSeq = -1;
    lastTelemetryTick = -Infinity;
    ackOutbox = [];
    if (!controlledBodyId || !sim.state.bodies.has(controlledBodyId)) {
      controlledBodyId = session.activeBody?.id ?? sim.state.bodies.keys().next().value ?? null;
    }
    if (!focusBodyId || !sim.state.bodies.has(focusBodyId)) {
      focusBodyId = controlledBodyId;
    }
    syncTopology({ forceIncrement: true, reason: 'restore' });
    emitFrame();
    emitTelemetry({ force: true });
    return {
      type: 'quickloadResult',
      requestId: msg.requestId ?? null,
      tick: sim.state.tick,
      epoch,
      stateHash: hashState(sim.state),
      fullStateHash: session.fullStateHash(),
    };
  }

  function clearFastForward(run) {
    if (!run) return;
    if (run.channel) {
      try { run.channel.port1.close(); run.channel.port2.close(); } catch { /* ignore */ }
      run.channel = null;
    }
    if (run.timer !== null) {
      clearTimeout(run.timer);
      run.timer = null;
    }
  }

  function beginFastForward(msg) {
    if (!session) throw new Error('view worker fastForward: not initialized');
    const maxTicks = msg.maxTicks === undefined ? SIM_HZ : msg.maxTicks;
    const chunkTicks = msg.chunkTicks === undefined ? SIM_HZ : msg.chunkTicks;
    if (!Number.isSafeInteger(maxTicks) || maxTicks < 0) {
      throw new RangeError('view worker fastForward: maxTicks must be a non-negative integer');
    }
    if (!Number.isSafeInteger(chunkTicks) || chunkTicks < 1) {
      throw new RangeError('view worker fastForward: chunkTicks must be a positive integer');
    }
    if (activeFastForward) activeFastForward.cancelled = true;
    const run = {
      cancelled: false,
      requestId: msg.requestId ?? null,
      channel: null,
      timer: null,
      maxTicks,
      startTick: sim.state.tick,
    };
    activeFastForward = run;
    let remaining = maxTicks;

    const finish = () => {
      clearFastForward(run);
      if (activeFastForward === run) activeFastForward = null;
      if (stopped) return;
      const cancelled = run.cancelled === true;
      syncTopology();
      emitFrame();
      emitTelemetry({ force: true });
      post({
        type: 'done',
        requestId: run.requestId,
        tick: sim.state.tick,
        epoch,
        stateHash: hashState(sim.state),
        fullStateHash: session.fullStateHash(),
        cancelled,
        ticksRun: sim.state.tick - run.startTick,
        droppedFrames,
      });
    };

    const schedule = (fn) => {
      if (typeof globalThis.MessageChannel === 'function') {
        if (!run.channel) {
          const channel = new globalThis.MessageChannel();
          run.channel = channel;
          channel.port1.addEventListener('message', () => fn());
          channel.port1.start?.();
        }
        run.channel.port2.postMessage(0);
      } else {
        run.timer = setTimeout(() => { run.timer = null; fn(); }, 0);
      }
    };

    const runChunk = () => {
      if (run.cancelled || stopped) { finish(); return; }
      if (remaining <= 0 || sim.state.tick - run.startTick >= run.maxTicks) { finish(); return; }
      const n = Math.min(chunkTicks, remaining);
      for (let i = 0; i < n; i += 1) stepOneTick();
      remaining -= n;
      post({
        type: 'fastForwardProgress',
        requestId: run.requestId,
        tick: sim.state.tick,
        ticksRun: sim.state.tick - run.startTick,
        maxTicks: run.maxTicks,
      });
      if (!run.cancelled) schedule(runChunk);
      else finish();
    };
    schedule(runChunk);
  }

  function recycleBuffer(buffer) {
    if (!(buffer instanceof ArrayBuffer) || buffer.detached) return;
    if (buffer.byteLength !== FRAME_BYTES) return;
    if (pool.length >= FRAME_POOL_SIZE) return;
    if (pool.includes(buffer)) return;
    pool.push(buffer);
  }

  function shutdownHost() {
    stopped = true;
    if (activeFastForward) {
      const run = activeFastForward;
      activeFastForward = null;
      run.cancelled = true;
      clearFastForward(run);
    }
    try { port.removeEventListener?.('message', onMessage); } catch { /* ignore */ }
    try { port.off?.('message', onMessage); } catch { /* ignore */ }
    try { port.close?.(); } catch { /* ignore */ }
  }

  const onMessage = (event) => {
    const msg = event && typeof event === 'object' && 'data' in event ? event.data : event;
    if (!isObject(msg) || typeof msg.type !== 'string') return;
    try {
      switch (msg.type) {
        case 'hello':
          post({
            type: 'helloAck',
            protocolVersion: VIEW_WORKER_PROTOCOL_VERSION,
            frameFloats: FRAME_FLOATS,
            frameBytes: FRAME_BYTES,
            poolSize: FRAME_POOL_SIZE,
          });
          break;
        case 'init':
          post(initScenario(msg));
          break;
        case 'command':
          post(handleCommand(msg));
          break;
        case 'step':
          post(handleStep(msg));
          break;
        case 'recycle':
          recycleBuffer(msg.buffer);
          break;
        case 'setFocus':
          if (Object.prototype.hasOwnProperty.call(msg, 'focusBodyId')) {
            focusBodyId = typeof msg.focusBodyId === 'string' ? msg.focusBodyId : null;
          }
          if (Object.prototype.hasOwnProperty.call(msg, 'controlledBodyId')) {
            controlledBodyId = typeof msg.controlledBodyId === 'string' ? msg.controlledBodyId : null;
          }
          break;
        case 'setTimeScale':
          handleSetTimeScale(msg);
          break;
        case 'setPaused':
          paused = Boolean(msg.paused);
          if (session) emitTelemetry({ force: true });
          break;
        case 'quicksave':
          post(handleQuicksave(msg));
          break;
        case 'quickload':
          post(handleQuickload(msg));
          break;
        case 'fastForward':
          beginFastForward(msg);
          break;
        case 'cancel':
          if (activeFastForward) activeFastForward.cancelled = true;
          break;
        case 'pollTelemetry':
          emitTelemetry({ force: true, includeHashes: msg.includeHashes === true });
          post({ type: 'telemetryAck', requestId: msg.requestId ?? null });
          break;
        case 'hash':
          if (!session) throw new Error('view worker hash: not initialized');
          post({
            type: 'hashResult',
            requestId: msg.requestId ?? null,
            tick: sim.state.tick,
            epoch,
            stateHash: hashState(sim.state),
            fullStateHash: session.fullStateHash(),
          });
          break;
        case 'stop':
          shutdownHost();
          break;
        default:
          throw new Error(`view worker: unknown message type "${msg.type}"`);
      }
    } catch (error) {
      post({
        type: 'error',
        requestType: msg.type,
        requestId: msg.requestId ?? null,
        code: error?.code ?? 'view_worker_error',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };

  if (typeof port.addEventListener === 'function') {
    port.addEventListener('message', onMessage);
    port.start?.();
  } else if (typeof port.on === 'function') {
    port.on('message', onMessage);
  }

  return {
    get session() { return session; },
    get sim() { return sim; },
    get scenario() { return scenario; },
    get topology() { return topology; },
    get epoch() { return epoch; },
    stop() { shutdownHost(); },
  };
}

// Auto-attach in a browser DedicatedWorkerGlobalScope (not Node, not the main window).
if (typeof self !== 'undefined' && typeof self.postMessage === 'function' && typeof window === 'undefined') {
  createViewWorkerHost(self);
}
