/**
 * ZADS-5E (B8): MessagePort-native simulation worker (pure ESM, zero Node builtins).
 *
 * Runs identically in a browser DedicatedWorkerGlobalScope and in Node via MessageChannel.
 * The protocol is intentionally tiny and deterministic:
 *   hello -> helloAck
 *   init -> ready
 *   command -> commandAck
 *   step -> optional transferable frame -> done
 *   recycle -> returns a ping-pong frame buffer to the worker
 *   fastForward -> done (asynchronous chunks, cancellable with cancel)
 *   stop -> stops active work and detaches
 *
 * Frame buffers use BODY_STRIDE = 14 doubles per body (r[3], v[3], q[4], w[3], mass[1]) for
 * both the previous and current tick packed into one transferable buffer: [prev..., curr...].
 */

import { SIM_HZ } from '../config/constants.js';
import * as quat from '../math/quat.js';
import { earthRotationAngle } from '../frames/frames.js';
import { createSitesRegistry } from '../world/sites.js';
import { createScenario } from './scenarios.js';
import { stepSimulation } from './core.js';
import { hashState } from './state.js';

export const WORKER_PROTOCOL_VERSION = 1;
export const BODY_STRIDE = 14;

const F64_BYTES = Float64Array.BYTES_PER_ELEMENT;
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

function resolveSites(sites) {
  if (!sites) return null;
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

function writeVector(out, key, x, y, z) {
  const target = out[key];
  if (target && (Array.isArray(target) || ArrayBuffer.isView(target)) && target.length >= 3) {
    target[0] = x; target[1] = y; target[2] = z;
  } else {
    out[key] = Float64Array.of(x, y, z);
  }
}

/**
 * Interpolate one body between the previous and current halves of a worker frame buffer.
 * `r`, `v`, `w` and `mass` are linearly interpolated; `q` uses spherical linear interpolation;
 * `theta = prevTheta + alpha * (currTheta - prevTheta)` when the frame carries theta metadata.
 * Accepts either a frame message `{ buffer, prevTheta, currTheta }` or a raw ArrayBuffer/view.
 */
export function interpolateWorkerFrame(out, frameBuffer, bodyIndex, alpha) {
  if (!out || typeof out !== 'object') throw new TypeError('interpolateWorkerFrame: out must be an object');
  if (!Number.isSafeInteger(bodyIndex) || bodyIndex < 0) throw new RangeError('interpolateWorkerFrame: invalid bodyIndex');
  const a = Number.isFinite(alpha) ? Math.max(0, Math.min(1, alpha)) : 0;

  let source = frameBuffer;
  let prevTheta;
  let currTheta;
  let declaredBodyCount = null;
  if (isObject(frameBuffer) && !Array.isArray(frameBuffer) && !ArrayBuffer.isView(frameBuffer) && !(frameBuffer instanceof ArrayBuffer)) {
    if (frameBuffer.buffer !== undefined) {
      source = frameBuffer.buffer;
      if (Number.isFinite(frameBuffer.prevTheta)) prevTheta = frameBuffer.prevTheta;
      if (Number.isFinite(frameBuffer.currTheta)) currTheta = frameBuffer.currTheta;
      if (Number.isSafeInteger(frameBuffer.bodyCount) && frameBuffer.bodyCount >= 0) declaredBodyCount = frameBuffer.bodyCount;
    }
  }
  if (prevTheta === undefined && frameBuffer && Number.isFinite(frameBuffer.prevTheta)) prevTheta = frameBuffer.prevTheta;
  if (currTheta === undefined && frameBuffer && Number.isFinite(frameBuffer.currTheta)) currTheta = frameBuffer.currTheta;
  if (prevTheta === undefined && Number.isFinite(out.prevTheta)) prevTheta = out.prevTheta;
  if (currTheta === undefined && Number.isFinite(out.currTheta)) currTheta = out.currTheta;

  let data = source;
  if (source instanceof ArrayBuffer) data = new Float64Array(source);
  else if (ArrayBuffer.isView(source)) data = new Float64Array(source.buffer, source.byteOffset, Math.floor(source.byteLength / F64_BYTES));
  else throw new TypeError('interpolateWorkerFrame: frameBuffer must be an ArrayBuffer, view or frame message');

  const bodyCount = declaredBodyCount !== null
    ? declaredBodyCount
    : Math.floor(Math.floor(data.length / 2) / BODY_STRIDE);
  const half = bodyCount * BODY_STRIDE;
  if (data.length < 2 * half) throw new RangeError('interpolateWorkerFrame: frame buffer is too small for its bodies');
  if (bodyIndex >= bodyCount) throw new RangeError(`interpolateWorkerFrame: bodyIndex ${bodyIndex} out of range (${bodyCount} bodies)`);
  const p = bodyIndex * BODY_STRIDE;
  const c = half + p;
  const l = (offset) => data[p + offset] + (data[c + offset] - data[p + offset]) * a;

  writeVector(out, 'r', l(0), l(1), l(2));
  writeVector(out, 'v', l(3), l(4), l(5));
  const qPrev = data.subarray(p + 6, p + 10);
  const qCurr = data.subarray(c + 6, c + 10);
  const qOut = new Float64Array(4);
  quat.slerp(qOut, qPrev, qCurr, a);
  if (out.q && (Array.isArray(out.q) || ArrayBuffer.isView(out.q)) && out.q.length >= 4) {
    out.q[0] = qOut[0]; out.q[1] = qOut[1]; out.q[2] = qOut[2]; out.q[3] = qOut[3];
  } else {
    out.q = qOut;
  }
  writeVector(out, 'w', l(10), l(11), l(12));
  out.mass = l(13);
  if (prevTheta !== undefined && currTheta !== undefined) {
    out.theta = prevTheta + a * (currTheta - prevTheta);
  }
  return out;
}

/**
 * Create a simulation worker host over any MessagePort-like endpoint (Node MessagePort or a
 * browser DedicatedWorkerGlobalScope). Returns a small handle with `stop()` and `session`.
 */
export function createSimWorkerHost(port, { gncFactory = null, data = null, sites = null } = {}) {
  if (!port || typeof port.postMessage !== 'function') throw new TypeError('createSimWorkerHost: pass a MessagePort or worker scope');
  if (gncFactory !== null && typeof gncFactory !== 'function') throw new TypeError('createSimWorkerHost: gncFactory must be a function or null');

  let scenario = null;
  let session = null;
  let sim = null;
  let pool = [];
  let bufferBytes = 0;
  let bufferBodyCapacity = 0;
  let topologyKey = '';
  let topologyEpochId = 0;
  let activeFastForward = null;
  let stopped = false;
  let attaching = true;

  const post = (message, transfer) => {
    if (stopped) return;
    if (transfer && transfer.length > 0) port.postMessage(message, transfer);
    else port.postMessage(message);
  };

  function resetBuffers(bodyCount) {
    const count = Math.max(1, bodyCount);
    if (count !== bufferBodyCapacity) {
      const bytes = 2 * count * BODY_STRIDE * F64_BYTES;
      bufferBodyCapacity = count;
      bufferBytes = bytes;
      pool = [new ArrayBuffer(bytes), new ArrayBuffer(bytes)];
    }
  }

  function topologyNow() {
    const ids = [...sim.state.bodies.keys()];
    const key = ids.join('\u0000');
    if (key !== topologyKey) {
      if (topologyKey !== '') topologyEpochId += 1;
      topologyKey = key;
    }
    return ids;
  }

  function snapshotBody(body) {
    return {
      r: Float64Array.from(body.r),
      v: Float64Array.from(body.v),
      q: Float64Array.from(body.q),
      w: Float64Array.from(body.w),
      mass: body.mass,
    };
  }

  function emitStepFrame(prevById, prevTheta, currTheta) {
    const ids = topologyNow();
    const bodyCount = ids.length;
    resetBuffers(bodyCount);
    const minBytes = 2 * bodyCount * BODY_STRIDE * F64_BYTES;
    let buffer = null;
    while (pool.length > 0) {
      const candidate = pool.pop();
      if (candidate && !candidate.detached && candidate.byteLength === minBytes) { buffer = candidate; break; }
    }
    if (!buffer) return; // Pool empty: drop frame cleanly.
    const data = new Float64Array(buffer);
    const half = bodyCount * BODY_STRIDE;
    for (let i = 0; i < bodyCount; i += 1) {
      const id = ids[i];
      const body = sim.state.bodies.get(id);
      const prev = prevById.get(id) ?? snapshotBody(body);
      const p = i * BODY_STRIDE;
      const c = half + p;
      for (let k = 0; k < 3; k += 1) { data[p + k] = prev.r[k]; data[c + k] = body.r[k]; }
      for (let k = 0; k < 3; k += 1) { data[p + 3 + k] = prev.v[k]; data[c + 3 + k] = body.v[k]; }
      for (let k = 0; k < 4; k += 1) { data[p + 6 + k] = prev.q[k]; data[c + 6 + k] = body.q[k]; }
      for (let k = 0; k < 3; k += 1) { data[p + 10 + k] = prev.w[k]; data[c + 10 + k] = body.w[k]; }
      data[p + 13] = prev.mass;
      data[c + 13] = body.mass;
    }
    post({
      type: 'frame',
      tick: sim.state.tick,
      prevTheta,
      currTheta,
      topologyEpochId,
      bodyIds: ids,
      bodyCount,
      stateHash: hashState(sim.state),
      fullStateHash: session.fullStateHash(),
      buffer,
    }, [buffer]);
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
    if (!initData) throw new Error('worker init: vehicle data is required');
    if (!initSites) throw new Error('worker init: sites registry or raw sites data is required');
    const manifest = isObject(msg.manifest) ? msg.manifest : null;
    const supplied = isObject(msg.options) ? msg.options : {};
    const scenarioId = msg.scenarioId ?? manifest?.scenarioId ?? supplied.scenarioId ?? 'pad-ready';
    const vehicleId = msg.vehicleId ?? manifest?.vehicleId ?? supplied.vehicleId ?? 'f9b5';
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
    pool = [];
    bufferBytes = 0;
    bufferBodyCapacity = 0;
    topologyKey = '';
    topologyEpochId = 0;
    resetBuffers(sim.state.bodies.size);
    topologyNow();
    attachGnc();
    return {
      type: 'ready',
      manifestHash: scenario.manifest?.hash ?? manifest?.hash ?? null,
      stateHash: hashState(sim.state),
      fullStateHash: session.fullStateHash(),
      bodyIds: [...sim.state.bodies.keys()],
      protocolVersion: WORKER_PROTOCOL_VERSION,
    };
  }

  function handleStep(msg) {
    if (!session) throw new Error('worker step: not initialized');
    const count = msg.count === undefined ? 1 : msg.count;
    if (!Number.isSafeInteger(count) || count < 0) throw new RangeError('worker step: count must be a non-negative integer');
    if (count === 0) {
      post({ type: 'done', tick: sim.state.tick, stateHash: hashState(sim.state), fullStateHash: session.fullStateHash() });
      return;
    }
    for (let i = 0; i < count - 1; i += 1) stepSimulation(sim);
    const prevById = new Map();
    for (const [id, body] of sim.state.bodies) prevById.set(id, snapshotBody(body));
    const prevTheta = earthRotationAngle(sim.state.tick, sim.state.theta0);
    stepSimulation(sim);
    const currTheta = earthRotationAngle(sim.state.tick, sim.state.theta0);
    emitStepFrame(prevById, prevTheta, currTheta);
    post({ type: 'done', tick: sim.state.tick, stateHash: hashState(sim.state), fullStateHash: session.fullStateHash() });
  }


  function beginFastForward(msg) {
    if (!session) throw new Error('worker fastForward: not initialized');
    const maxTicks = msg.maxTicks === undefined ? SIM_HZ : msg.maxTicks;
    const chunkTicks = msg.chunkTicks === undefined ? SIM_HZ : msg.chunkTicks;
    if (!Number.isSafeInteger(maxTicks) || maxTicks < 0) throw new RangeError('worker fastForward: maxTicks must be a non-negative integer');
    if (!Number.isSafeInteger(chunkTicks) || chunkTicks < 1) throw new RangeError('worker fastForward: chunkTicks must be a positive integer');
    if (activeFastForward) activeFastForward.cancelled = true;
    const run = { cancelled: false, token: Symbol('fastForward'), channel: null, timer: null };
    activeFastForward = run;
    const startTick = sim.state.tick;
    let remaining = maxTicks;

    const finish = () => {
      if (run.channel) { try { run.channel.port1.close(); run.channel.port2.close(); } catch { /* ignore */ } run.channel = null; }
      if (run.timer !== null) { clearTimeout(run.timer); run.timer = null; }
      if (activeFastForward === run) activeFastForward = null;
      const cancelled = run.cancelled === true;
      post({
        type: 'done',
        tick: sim.state.tick,
        stateHash: hashState(sim.state),
        fullStateHash: session.fullStateHash(),
        cancelled,
        ticksRun: sim.state.tick - startTick,
      });
    };

    const schedule = (fn) => {
      if (typeof globalThis.MessageChannel === 'function') {
        if (!run.channel) {
          const channel = new MessageChannel();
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
      if (remaining <= 0 || sim.state.tick - startTick >= maxTicks) { finish(); return; }
      const n = Math.min(chunkTicks, remaining);
      for (let i = 0; i < n; i += 1) stepSimulation(sim);
      remaining -= n;
      if (!run.cancelled) schedule(runChunk);
      else finish();
    };
    schedule(runChunk);
  }

  const onMessage = (event) => {
    const msg = event && typeof event === 'object' && 'data' in event ? event.data : event;
    if (!isObject(msg) || typeof msg.type !== 'string') return;
    try {
      switch (msg.type) {
        case 'hello':
          post({ type: 'helloAck', protocolVersion: WORKER_PROTOCOL_VERSION });
          break;
        case 'init':
          post(initScenario(msg));
          break;
        case 'command': {
          if (!session) throw new Error('worker command: not initialized');
          const command = isObject(msg.command) ? msg.command : {};
          const stamped = { ...command, tick: sim.state.tick };
          const normalized = session.bus.enqueue(stamped);
          post({ type: 'commandAck', accepted: true, seq: normalized.seq, tick: normalized.tick, commandType: normalized.type });
          break;
        }
        case 'step':
          handleStep(msg);
          break;
        case 'recycle': {
          const buffer = msg.buffer;
          const expectedBytes = 2 * Math.max(1, sim?.state.bodies.size ?? 1) * BODY_STRIDE * F64_BYTES;
          if (buffer instanceof ArrayBuffer && !buffer.detached && buffer.byteLength === expectedBytes) {
            if (!pool.includes(buffer) && pool.length < 2) pool.push(buffer);
          }
          break;
        }
        case 'fastForward':
          beginFastForward(msg);
          break;
        case 'cancel':
          if (activeFastForward) activeFastForward.cancelled = true;
          break;
        case 'stop':
          if (activeFastForward) activeFastForward.cancelled = true;
          stopped = true;
          break;
        default:
          throw new Error(`worker: unknown message type "${msg.type}"`);
      }
    } catch (error) {
      post({
        type: 'error',
        requestType: msg.type,
        code: error?.code ?? 'worker_error',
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

  const handle = {
    get session() { return session; },
    get sim() { return sim; },
    get scenario() { return scenario; },
    stop() {
      stopped = true;
      if (activeFastForward) {
        const run = activeFastForward;
        activeFastForward = null;
        run.cancelled = true;
        if (run.timer !== null) clearTimeout(run.timer);
        if (run.channel) {
          try { run.channel.port1.close(); run.channel.port2.close(); } catch { /* ignore */ }
        }
      }
      try { port.removeEventListener?.('message', onMessage); port.off?.('message', onMessage); } catch { /* ignore */ }
      try { port.close?.(); } catch { /* ignore */ }
    },
  };
  return handle;
}

// Auto-attach in a browser DedicatedWorkerGlobalScope (not Node, not the main window).
if (typeof self !== 'undefined' && typeof self.postMessage === 'function' && typeof window === 'undefined') {
  createSimWorkerHost(self);
}
