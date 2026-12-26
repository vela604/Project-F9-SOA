/**
 * ZADS-6A: unified worker + inline view transport.
 *
 * Exposes one transport API over a real module Worker (or supplied MessagePort) and an
 * in-process loopback host. Both paths share the exact same fixed-layout frame packer,
 * 4-buffer recycle pool, topology epochs and 10 Hz telemetry builder.
 */

import { DT, SIM_HZ } from '../config/constants.js';
import { createInterpolatedFrame, interpolateFrameSnapshots } from './interpolate.js';
import { createViewWorkerHost } from './worker-host.js';

const MAX_TICKS_PER_FRAME = SIM_HZ * 2;
const MAX_FRAME_DT_S = 0.1;
const MAX_ACCUMULATOR_S = 0.25;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Convert a sites registry or raw sites data into a structured-cloneable message payload. */
function cloneableSitesOption(sites) {
  if (!sites) return sites;
  if (isObject(sites) && Array.isArray(sites.sites)) {
    if (typeof sites.get === 'function') {
      return {
        __viewSitesRegistry: true,
        sites: sites.sites,
        oceanAreas: Array.isArray(sites.oceanAreas) ? sites.oceanAreas : [],
      };
    }
    return {
      schema: Number.isInteger(sites.schema) ? sites.schema : 1,
      sites: sites.sites,
      oceanAreas: Array.isArray(sites.oceanAreas) ? sites.oceanAreas : [],
    };
  }
  return sites;
}

function createLoopback() {
  const makeSide = () => ({ listeners: new Set(), peer: null });
  const clientSide = makeSide();
  const hostSide = makeSide();
  clientSide.peer = hostSide;
  hostSide.peer = clientSide;
  const wrap = (side) => ({
    addEventListener(type, fn) {
      if (type === 'message' && typeof fn === 'function') side.listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'message') side.listeners.delete(fn);
    },
    start() {},
    close() { side.listeners.clear(); },
    postMessage(message) {
      for (const fn of [...side.peer.listeners]) fn({ data: message });
    },
  });
  return { client: wrap(clientSide), host: wrap(hostSide) };
}

/**
 * Create a simulation transport.
 * @param {{mode?: 'auto'|'inline'|'worker', workerUrl?: string|URL|null, port?: object|null, data?: object|null, sites?: object|null, doc?: object|null, gncFactory?: Function|null}} [options]
 */
export function createSimTransport({
  mode = 'auto',
  workerUrl = null,
  port = null,
  data = null,
  sites = null,
  doc = null,
  gncFactory = null,
} = {}) {
  if (!['auto', 'inline', 'worker'].includes(mode)) {
    throw new RangeError(`createSimTransport: mode must be 'auto', 'inline' or 'worker', got ${String(mode)}`);
  }

  const targetDoc = doc ?? (typeof globalThis.document !== 'undefined' ? globalThis.document : null);
  const defaultOut = createInterpolatedFrame();
  const listeners = new Set();
  const pending = new Map();
  let nextRequestId = 1;

  let resolvedMode = 'inline';
  let fallbackReason = null;
  let endpoint = null;
  let spawnedWorker = null;
  let loopback = null;
  let hostHandle = null;
  let disposed = false;

  let paused = false;
  let timeScale = 1;
  let alpha = 0;
  let accumulatorS = 0;
  let wasRunningBeforeHide = false;

  let prevFrame = null;
  let currFrame = null;
  let topology = null;
  let telemetry = null;
  let epoch = 0;
  let frameSeq = 0;
  let droppedFrames = 0;
  let inFlightStep = false;
  let controlledBodyId = null;

  const notify = (event) => {
    for (const fn of [...listeners]) {
      try { fn(event); } catch { /* listener errors must not break the transport */ }
    }
  };

  const postRaw = (message, transfer) => {
    if (disposed) throw new Error('createSimTransport: transport is disposed');
    if (!endpoint) throw new Error('createSimTransport: transport endpoint is not ready');
    if (transfer && transfer.length > 0) endpoint.postMessage(message, transfer);
    else endpoint.postMessage(message);
  };

  function handleFrameMessage(message) {
    const buffer = message.buffer;
    if (!(buffer instanceof ArrayBuffer)) return;
    if (prevFrame && prevFrame.buffer && !prevFrame.buffer.detached) {
      const recycle = prevFrame.buffer;
      try { postRaw({ type: 'recycle', buffer: recycle }, [recycle]); } catch { /* ignore recycle failure */ }
    }
    prevFrame = currFrame;
    currFrame = new Float64Array(buffer);
    if (Number.isFinite(message.seq)) frameSeq = message.seq;
    if (Number.isFinite(message.epoch)) epoch = message.epoch;
    notify({ type: 'frame', seq: message.seq, tick: message.tick, epoch: message.epoch });
  }

  function handleMessage(message) {
    if (!isObject(message) || typeof message.type !== 'string') return;
    switch (message.type) {
      case 'topology':
        topology = {
          layoutVersion: message.layoutVersion,
          epoch: message.epoch,
          epochReason: message.epochReason ?? 'topology',
          bodyIds: message.bodyIds,
          bodyRoles: message.bodyRoles,
          engineIds: message.engineIds,
          engineBodyIndices: message.engineBodyIndices,
          engineStages: message.engineStages,
          engineThrottleMin: message.engineThrottleMin,
          engineThrottleMax: message.engineThrottleMax,
        };
        if (Number.isFinite(message.epoch)) epoch = message.epoch;
        notify({ type: 'topology', topology });
        return;
      case 'frame':
        handleFrameMessage(message);
        return;
      case 'telemetry':
        telemetry = message.telemetry
          ? { ...message.telemetry, time: { ...message.telemetry.time, paused } }
          : message.telemetry;
        notify({ type: 'telemetry', telemetry });
        return;
      case 'fastForwardProgress':
        notify({ type: 'fastForward-progress', message });
        return;
      case 'error': {
        const entry = message.requestId !== null && message.requestId !== undefined
          ? pending.get(message.requestId)
          : null;
        if (entry) {
          pending.delete(message.requestId);
          const error = new Error(message.message ?? 'transport error');
          if (message.code) error.code = message.code;
          entry.reject(error);
        } else {
          notify({ type: 'error', error: message });
        }
        return;
      }
      default: {
        const requestId = message.requestId;
        if (requestId !== null && requestId !== undefined && pending.has(requestId)) {
          const entry = pending.get(requestId);
          pending.delete(requestId);
          entry.resolve(message);
        }
      }
    }
  }

  const onMessage = (event) => {
    const message = event && typeof event === 'object' && 'data' in event ? event.data : event;
    handleMessage(message);
  };

  function setupInline() {
    loopback = createLoopback();
    endpoint = loopback.client;
    hostHandle = createViewWorkerHost(loopback.host, { data, sites, gncFactory });
    resolvedMode = 'inline';
  }

  function spawnWorker() {
    if (port) return port;
    const WorkerCtor = globalThis.Worker;
    if (typeof WorkerCtor !== 'function') throw new Error('Worker is unavailable');
    const url = workerUrl ?? new URL('./worker-host.js', import.meta.url);
    const worker = new WorkerCtor(url, { type: 'module' });
    spawnedWorker = worker;
    return worker;
  }

  if (mode === 'inline') {
    setupInline();
  } else if (mode === 'worker') {
    endpoint = spawnWorker();
    resolvedMode = 'worker';
  } else if (port || typeof globalThis.Worker === 'function') {
    try {
      endpoint = spawnWorker();
      resolvedMode = 'worker';
    } catch (error) {
      setupInline();
      fallbackReason = error instanceof Error ? error.message : String(error);
    }
  } else {
    setupInline();
    fallbackReason = 'Worker unavailable';
  }

  if (typeof endpoint.addEventListener === 'function') {
    endpoint.addEventListener('message', onMessage);
    endpoint.start?.();
  } else if (typeof endpoint.on === 'function') {
    endpoint.on('message', onMessage);
  }

  function sendRequest(type, payload = {}) {
    if (disposed) return Promise.reject(new Error('createSimTransport: transport is disposed'));
    const requestId = nextRequestId;
    nextRequestId += 1;
    return new Promise((resolve, reject) => {
      pending.set(requestId, { resolve, reject });
      try {
        postRaw({ ...payload, type, requestId });
      } catch (error) {
        pending.delete(requestId);
        reject(error);
      }
    });
  }

  function dispatchStep(count) {
    return sendRequest('step', {
      count,
      emitFrame: true,
      emitTelemetry: false,
    }).then((done) => {
      if (Number.isFinite(done.epoch)) epoch = done.epoch;
      if (Number.isFinite(done.droppedFrames)) droppedFrames = done.droppedFrames;
      return done;
    });
  }

  async function init({
    scenarioId,
    vehicleId,
    data: initData,
    sites: initSites,
    manifest,
    options,
  } = {}) {
    prevFrame = null;
    currFrame = null;
    topology = null;
    telemetry = null;
    epoch = 0;
    frameSeq = 0;
    droppedFrames = 0;
    accumulatorS = 0;
    alpha = 0;
    inFlightStep = false;
    controlledBodyId = null;
    const payload = {};
    if (scenarioId !== undefined) payload.scenarioId = scenarioId;
    if (vehicleId !== undefined) payload.vehicleId = vehicleId;
    if (initData !== undefined) payload.data = initData;
    else if (data !== null && data !== undefined) payload.data = data;
    if (initSites !== undefined) payload.sites = cloneableSitesOption(initSites);
    else if (sites !== null && sites !== undefined) payload.sites = cloneableSitesOption(sites);
    if (manifest !== undefined) payload.manifest = manifest;
    if (options !== undefined) payload.options = options;
    const ready = await sendRequest('init', payload);
    if (Number.isFinite(ready.epoch)) epoch = ready.epoch;
    controlledBodyId = ready.bodyIds?.[0] ?? topology?.bodyIds?.[0] ?? null;
    return {
      mode: resolvedMode,
      tick: ready.tick,
      epoch,
      stateHash: ready.stateHash,
      fullStateHash: ready.fullStateHash,
      topology,
      telemetry,
    };
  }

  async function sendCommand(command) {
    const payload = command && command.bodyId === undefined && controlledBodyId
      ? { ...command, bodyId: controlledBodyId }
      : command;
    const ack = await sendRequest('command', { command: payload });
    return ack;
  }

  async function step(count = 1, opts = {}) {
    const done = await sendRequest('step', {
      count,
      emitFrame: opts.emitFrame !== false,
      emitTelemetry: opts.emitTelemetry === true,
    });
    if (Number.isFinite(done.epoch)) epoch = done.epoch;
    if (Number.isFinite(done.droppedFrames)) droppedFrames = done.droppedFrames;
    return {
      tick: done.tick,
      epoch: done.epoch,
      stateHash: done.stateHash,
      fullStateHash: done.fullStateHash,
      droppedFrames: done.droppedFrames,
    };
  }

  function advanceFrame(dtSeconds) {
    if (paused || targetDoc?.hidden === true) return 0;
    const raw = Number.isFinite(dtSeconds) ? dtSeconds : 0;
    const dt = Math.min(Math.max(0, raw), MAX_FRAME_DT_S);
    // Accumulate up to MAX_ACCUMULATOR_S * timeScale BEFORE checking inFlightStep so busy
    // worker frames preserve elapsed time instead of silently dropping ticks!
    const capS = MAX_ACCUMULATOR_S * Math.max(1, timeScale);
    accumulatorS = Math.min(capS, accumulatorS + dt * timeScale);
    if (resolvedMode === 'worker' && inFlightStep) {
      alpha = Math.min(1, (accumulatorS % DT) / DT);
      return 0;
    }
    const ticks = Math.min(MAX_TICKS_PER_FRAME, Math.floor((accumulatorS + 1e-12) / DT));
    if (ticks <= 0) {
      alpha = accumulatorS / DT;
      return 0;
    }
    accumulatorS = Math.max(0, accumulatorS - ticks * DT);
    alpha = Math.min(1, (accumulatorS % DT) / DT);

    if (resolvedMode === 'inline') {
      void dispatchStep(ticks).catch(() => {});
      return ticks;
    }
    inFlightStep = true;
    dispatchStep(ticks)
      .catch(() => {})
      .then(() => { inFlightStep = false; });
    return ticks;
  }

  function getInterpolatedFrame(out = defaultOut, alphaOverride = null) {
    if (!currFrame) return null;
    return interpolateFrameSnapshots(out, prevFrame, currFrame, alphaOverride ?? alpha);
  }

  function setFocus({ focusBodyId, controlledBodyId: nextCtrl } = {}) {
    const payload = { type: 'setFocus' };
    if (focusBodyId !== undefined) payload.focusBodyId = focusBodyId;
    if (nextCtrl !== undefined) {
      controlledBodyId = nextCtrl;
      payload.controlledBodyId = nextCtrl;
    }
    postRaw(payload);
  }

  function setPaused(nextPaused) {
    paused = Boolean(nextPaused);
    if (paused) {
      accumulatorS = 0;
      alpha = 0;
    }
    if (telemetry?.time) {
      telemetry = { ...telemetry, time: { ...telemetry.time, paused } };
    }
    try { postRaw({ type: 'setPaused', paused }); } catch { /* ignore if not ready */ }
    notify({ type: 'pause', paused });
  }

  function setTimeScale(scale) {
    if (!Number.isFinite(scale) || scale <= 0 || scale > 100) {
      throw new RangeError('setTimeScale: scale must be in (0, 100]');
    }
    postRaw({ type: 'setTimeScale', scale });
    timeScale = scale;
  }

  async function quicksave() {
    const result = await sendRequest('quicksave');
    return result.snapshotJson;
  }

  async function quickload(snapshotJson) {
    const result = await sendRequest('quickload', { snapshotJson });
    if (Number.isFinite(result.epoch)) epoch = result.epoch;
    return {
      tick: result.tick,
      epoch: result.epoch,
      stateHash: result.stateHash,
      fullStateHash: result.fullStateHash,
    };
  }

  async function fastForward({ maxTicks, chunkTicks } = {}) {
    const payload = {};
    if (maxTicks !== undefined) payload.maxTicks = maxTicks;
    if (chunkTicks !== undefined) payload.chunkTicks = chunkTicks;
    const done = await sendRequest('fastForward', payload);
    if (Number.isFinite(done.epoch)) epoch = done.epoch;
    if (Number.isFinite(done.droppedFrames)) droppedFrames = done.droppedFrames;
    return {
      tick: done.tick,
      epoch: done.epoch,
      stateHash: done.stateHash,
      fullStateHash: done.fullStateHash,
      cancelled: done.cancelled === true,
      ticksRun: done.ticksRun,
    };
  }

  function cancelFastForward() {
    try { postRaw({ type: 'cancel' }); } catch { /* ignore */ }
  }

  async function getHashes() {
    const result = await sendRequest('hash');
    return {
      tick: result.tick,
      epoch: result.epoch,
      stateHash: result.stateHash,
      fullStateHash: result.fullStateHash,
    };
  }

  function getLatestTelemetry() { return telemetry; }
  function getTopology() { return topology; }
  function getStats() {
    return {
      mode: resolvedMode,
      fallbackReason,
      epoch,
      frameSeq,
      droppedFrames,
      paused,
      timeScale,
      hasFrame: Boolean(currFrame),
    };
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') throw new TypeError('subscribe: listener must be a function');
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  const onVisibilityChange = () => {
    if (!targetDoc) return;
    if (targetDoc.hidden === true) {
      wasRunningBeforeHide = !paused;
      paused = true;
      accumulatorS = 0;
      alpha = 0;
      if (telemetry?.time) {
        telemetry = { ...telemetry, time: { ...telemetry.time, paused: true } };
      }
      try { postRaw({ type: 'setPaused', paused: true }); } catch { /* ignore if not ready */ }
      notify({ type: 'visibility-pause', wasRunning: wasRunningBeforeHide });
    } else {
      // Default guardrail: never catch up missed wall time; stay auto-paused on tab return.
      accumulatorS = 0;
      alpha = 0;
    }
  };
  if (targetDoc && typeof targetDoc.addEventListener === 'function') {
    targetDoc.addEventListener('visibilitychange', onVisibilityChange);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (targetDoc && typeof targetDoc.removeEventListener === 'function') {
      targetDoc.removeEventListener('visibilitychange', onVisibilityChange);
    }
    for (const [, entry] of pending) entry.reject(new Error('createSimTransport: transport is disposed'));
    pending.clear();
    listeners.clear();
    if (typeof endpoint?.removeEventListener === 'function') {
      try { endpoint.removeEventListener('message', onMessage); } catch { /* ignore */ }
    }
    if (typeof endpoint?.off === 'function') {
      try { endpoint.off('message', onMessage); } catch { /* ignore */ }
    }
    if (hostHandle) {
      try { hostHandle.stop(); } catch { /* ignore */ }
      hostHandle = null;
    }
    if (spawnedWorker && typeof spawnedWorker.terminate === 'function') {
      try { spawnedWorker.terminate(); } catch { /* ignore */ }
    } else if (loopback) {
      try { endpoint.close?.(); } catch { /* ignore */ }
    } else if (typeof endpoint?.close === 'function') {
      try { endpoint.close(); } catch { /* ignore */ }
    }
    prevFrame = null;
    currFrame = null;
  }

  return {
    get mode() { return resolvedMode; },
    get fallbackReason() { return fallbackReason; },
    get paused() { return paused; },
    get timeScale() { return timeScale; },
    get alpha() { return alpha; },
    init,
    sendCommand,
    step,
    advanceFrame,
    getInterpolatedFrame,
    getLatestTelemetry,
    getTopology,
    setFocus,
    setPaused,
    setTimeScale,
    quicksave,
    quickload,
    fastForward,
    cancelFastForward,
    getHashes,
    getStats,
    subscribe,
    dispose,
  };
}
