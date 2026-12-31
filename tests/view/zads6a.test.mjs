// ZADS-6A acceptance tests: src/view worker bridge, fixed-layout frame snapshots, 10 Hz telemetry,
// epoch-safe interpolation, unified worker/inline transport and browser boot wiring.
import { MessageChannel } from 'node:worker_threads';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, assert } from '../harness.mjs';
import { SECONDS, SIM_HZ } from '../../src/config/constants.js';
import { createScenario } from '../../src/sim/scenarios.js';
import { stepSimulation } from '../../src/sim/core.js';
import { hashState } from '../../src/sim/state.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';
import { loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { findImports } from '../../tools/check-boundaries.mjs';
import {
  FRAME_BYTES,
  FRAME_FLOATS,
  MAX_ENGINES,
  OFFSETS,
  buildTelemetrySnapshot,
  createFramePool,
  packFrameSnapshot,
} from '../../src/view/snapshot-layout.js';
import {
  createInterpolatedFrame,
  interpolateFrameSnapshots,
  nlerpHemisphere,
  wrapDeltaAngle,
} from '../../src/view/interpolate.js';
import {
  TELEMETRY_STRIDE_TICKS,
  VIEW_WORKER_PROTOCOL_VERSION,
  createViewWorkerHost,
} from '../../src/view/worker-host.js';
import { createSimTransport } from '../../src/view/transport.js';

const DATA = loadVehicleData();
const SITES = loadSitesFile();
const here = fileURLToPath(new URL('../../', import.meta.url));

const finiteOrNull = (value) => value === null || (typeof value === 'number' && Number.isFinite(value));
const closeTo = (actual, expected, tol, label) => {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tol,
    `${label ?? 'value'}: expected ${expected} +/- ${tol}, got ${actual}`,
  );
};

function createPortClient(port) {
  const messages = [];
  const waiters = [];
  const onMessage = (event) => {
    const message = event.data;
    const index = waiters.findIndex((waiter) => waiter.pred(message));
    if (index >= 0) {
      const waiter = waiters.splice(index, 1)[0];
      clearTimeout(waiter.timer);
      waiter.resolve(message);
      return;
    }
    messages.push(message);
  };
  if (typeof port.addEventListener === 'function') {
    port.addEventListener('message', onMessage);
    port.start?.();
  } else {
    port.on('message', onMessage);
  }
  return {
    messages,
    wait(pred, label = 'message', timeoutMs = 10000) {
      const index = messages.findIndex(pred);
      if (index >= 0) return Promise.resolve(messages.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = {
          pred,
          resolve,
          timer: setTimeout(() => {
            const wi = waiters.indexOf(waiter);
            if (wi >= 0) waiters.splice(wi, 1);
            reject(new Error(`port timeout waiting for ${label}; buffered=[${messages.map((m) => m.type).join(', ')}]`));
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
// Test 1: worker vs inline bit-exact hash parity across the full lifecycle.

test('ZADS-6A.1 worker and inline transports stay bit-exact across ignite, staging, save and load', async () => {
  assert.equal(VIEW_WORKER_PROTOCOL_VERSION, 1);
  assert.equal(TELEMETRY_STRIDE_TICKS, SIM_HZ / 10);
  assert.equal(FRAME_FLOATS, 208);
  assert.equal(FRAME_BYTES, 1664);
  assert.equal(createFramePool().length, 4);

  const checkpoint = (result, label) => ({
    label,
    tick: result.tick,
    epoch: result.epoch,
    stateHash: result.stateHash,
    fullStateHash: result.fullStateHash,
  });

  async function runMode(mode) {
    let transport;
    let host = null;
    let channel = null;
    if (mode === 'worker') {
      channel = new MessageChannel();
      host = createViewWorkerHost(channel.port2);
      transport = createSimTransport({ mode: 'worker', port: channel.port1 });
    } else {
      transport = createSimTransport({ mode: 'inline' });
    }
    const checkpoints = [];
    try {
      const ready = await transport.init({
        scenarioId: 'pad-ready',
        vehicleId: 'f9b5',
        data: DATA,
        sites: SITES,
      });
      assert.equal(transport.mode, mode);
      checkpoints.push(checkpoint(ready, 'init'));
      let tick = ready.tick;

      const send = async (command) => {
        const ack = await transport.sendCommand({ ...command, tick });
        assert.equal(ack.accepted, true, `${mode}: command ${command.type} accepted`);
        assert.equal(ack.commandType, command.type);
        return ack;
      };

      await send({ type: 'engine.ignite', source: 'script', bodyId: 'f9b5', engineId: 'skirt-eng-centre-01', throttle: 1 });
      await send({ type: 'clamp.release', source: 'script', bodyId: 'f9b5' });
      await send({ type: 'engine.gimbal', source: 'script', bodyId: 'f9b5', engineId: 'skirt-eng-outer-01', pitch: 0.02, yaw: -0.01 });

      const after80 = await transport.step(80);
      tick = after80.tick;
      assert.equal(tick, 80);
      checkpoints.push(checkpoint(after80, 'after80'));

      await send({ type: 'stage.separate', source: 'script', bodyId: 'f9b5', stageId: 's1' });
      const afterSep = await transport.step(40);
      tick = afterSep.tick;
      assert.equal(tick, 120);
      checkpoints.push(checkpoint(afterSep, 'afterSep40'));

      const snapshotJson = await transport.quicksave();
      assert.equal(typeof snapshotJson, 'string');
      assert.ok(snapshotJson.length > 100, `${mode}: quicksave returns snapshot JSON`);
      const saveHashes = await transport.getHashes();
      checkpoints.push(checkpoint(saveHashes, 'afterQuicksave'));

      const afterSave = await transport.step(40);
      tick = afterSave.tick;
      assert.equal(tick, 160);
      checkpoints.push(checkpoint(afterSave, 'afterSave40'));

      const loaded = await transport.quickload(snapshotJson);
      tick = loaded.tick;
      assert.equal(tick, 120);
      checkpoints.push(checkpoint(loaded, 'afterQuickload'));

      const afterLoad = await transport.step(40);
      assert.equal(afterLoad.tick, 160);
      checkpoints.push(checkpoint(afterLoad, 'afterLoad40'));

      return { checkpoints, snapshotJson };
    } finally {
      transport.dispose();
      host?.stop();
      try { channel?.port1.close(); channel?.port2.close(); } catch { /* ignore */ }
    }
  }

  const inline = await runMode('inline');
  const worker = await runMode('worker');

  assert.deepEqual(worker.checkpoints, inline.checkpoints, 'worker vs inline checkpoints must be 100% identical');
  assert.equal(worker.snapshotJson, inline.snapshotJson, 'quicksave JSON is identical between worker and inline');
  assert.ok(inline.checkpoints.length === 7);
  const labels = inline.checkpoints.map((c) => c.label);
  assert.deepEqual(labels, ['init', 'after80', 'afterSep40', 'afterQuicksave', 'afterSave40', 'afterQuickload', 'afterLoad40']);
  for (const cp of inline.checkpoints) {
    assert.match(cp.stateHash, /^[0-9a-f]{16}$/);
    assert.match(cp.fullStateHash, /^[0-9a-f]{16}$/);
  }
  assert.ok(inline.checkpoints[2].epoch > inline.checkpoints[0].epoch, 'staging advances the topology epoch');
  assert.ok(inline.checkpoints[5].epoch > inline.checkpoints[4].epoch, 'quickload forces a fresh topology epoch');
});

// ---------------------------------------------------------------------------------------------
// Test 2: 4-buffer pool, drop-on-stall and recycle recovery.

test('ZADS-6A.2 worker host drops frames when the 4-buffer pool stalls and resumes after recycle', async () => {
  const { port1, port2 } = new MessageChannel();
  const host = createViewWorkerHost(port2, { data: DATA, sites: SITES });
  const client = createPortClient(port1);
  try {
    port1.postMessage({ type: 'init', scenarioId: 'pad-ready', vehicleId: 'f9b5' });
    const ready = await client.wait((m) => m.type === 'ready', 'ready');
    assert.equal(ready.epoch, 1);

    let lastDone = null;
    for (let i = 1; i <= 10; i += 1) {
      port1.postMessage({ type: 'step', requestId: i, count: 1 });
      lastDone = await client.wait((m) => m.type === 'done' && m.requestId === i, `done ${i}`);
    }
    const frames = client.messages.filter((m) => m.type === 'frame');
    assert.equal(frames.length, 4, 'exactly the 4 pool buffers produce frames');
    assert.ok(lastDone.droppedFrames >= 6, `dropped frames accumulate (${lastDone.droppedFrames})`);
    assert.equal(client.messages.filter((m) => m.type === 'error').length, 0, 'no worker errors on stall');

    // Recycle two buffers received from the host.
    for (const frame of frames.slice(0, 2)) {
      port1.postMessage({ type: 'recycle', buffer: frame.buffer }, [frame.buffer]);
    }
    for (let i = 11; i <= 12; i += 1) {
      port1.postMessage({ type: 'step', requestId: i, count: 1 });
      await client.wait((m) => m.type === 'done' && m.requestId === i, `done ${i}`);
    }
    const framesAfter = client.messages.filter((m) => m.type === 'frame');
    assert.equal(framesAfter.length - frames.length, 2, 'recycled buffers immediately resume frame delivery');
    assert.equal(client.messages.filter((m) => m.type === 'error').length, 0);
  } finally {
    host.stop();
    client.dispose();
    try { port1.close(); port2.close(); } catch { /* ignore */ }
  }
});

// ---------------------------------------------------------------------------------------------
// Test 3: epoch-safe interpolation, hemisphere nlerp and wrap-safe theta.

test('ZADS-6A.3 interpolation is epoch-safe with hemisphere nlerp and wrap-safe theta', () => {
  // Antipodal quaternions represent the same rotation: nlerp must keep unit length.
  const q0 = Float64Array.of(1, 0, 0, 0);
  const q1 = Float64Array.of(-1, 0, 0, 0);
  const qOut = new Float64Array(4);
  for (const alpha of [0, 0.25, 0.5, 0.75, 1]) {
    nlerpHemisphere(qOut, q0, q1, alpha);
    closeTo(Math.hypot(qOut[0], qOut[1], qOut[2], qOut[3]), 1, 1e-12, `nlerp unit length @${alpha}`);
    closeTo(Math.abs(qOut[0]), 1, 1e-12, `nlerp w @${alpha}`);
  }

  const delta = wrapDeltaAngle(6.27, 0.02);
  assert.ok(delta > 0 && Math.abs(delta - 0.033185307179586) < 1e-6, `shortest wrap arc ${delta}`);
  closeTo(wrapDeltaAngle(0.02, 6.27), -delta, 1e-12, 'wrap delta antisymmetry');

  const makeFrame = (epoch, { theta, rx, qw }) => {
    const frame = new Float64Array(FRAME_FLOATS);
    frame[OFFSETS.LAYOUT_VERSION] = 1;
    frame[OFFSETS.EPOCH] = epoch;
    frame[OFFSETS.THETA] = theta;
    frame[OFFSETS.BODY_COUNT] = 1;
    frame[OFFSETS.BODIES + 0] = rx;
    frame[OFFSETS.BODIES + 6] = qw;
    frame[OFFSETS.BODIES + 9] = 1 - qw;
    frame[OFFSETS.ALT] = 1000;
    frame[OFFSETS.ENGINES + 0] = 0.25;
    return frame;
  };

  const out = createInterpolatedFrame();
  const prev = makeFrame(3, { theta: 6.27, rx: 0, qw: 1 });
  const curr = makeFrame(3, { theta: 0.02, rx: 10, qw: 0 });
  interpolateFrameSnapshots(out, prev, curr, 0.5);
  assert.equal(out.snapped, false);
  closeTo(out.bodies[0].r[0], 5, 1e-12, 'linear position blend');
  closeTo(out.theta, prev[OFFSETS.THETA] + 0.5 * delta, 1e-12, 'theta blends across 2pi on shortest arc');
  closeTo(out.bodies[0].q[0], Math.SQRT1_2, 1e-12, 'quaternion midpoint normalized');
  closeTo(out.bodies[0].q[3], Math.SQRT1_2, 1e-12, 'quaternion midpoint z');
  closeTo(out.scalars.alt, 1000, 1e-12, 'static scalar');
  closeTo(out.engines[0].throttle, 0.25, 1e-12, 'engine throttle copied');

  // Epoch change must snap to the exact current frame, never blend across staging/rewind.
  const nextEpoch = makeFrame(4, { theta: 0.02, rx: 10, qw: 1 });
  interpolateFrameSnapshots(out, prev, nextEpoch, 0.5);
  assert.equal(out.snapped, true);
  closeTo(out.bodies[0].r[0], 10, 1e-15, 'snapped position is exact current');
  closeTo(out.bodies[0].q[0], 1, 1e-15, 'snapped attitude is exact current');
  closeTo(out.theta, 0.02, 1e-15, 'snapped theta is exact current');

  // Frame packing smoke: zero out a frame and read back deterministic fields.
  const sc = createScenario('pad-ready', { data: DATA, sites: SITES });
  const packed = new Float64Array(FRAME_FLOATS);
  packFrameSnapshot(packed, sc.session, { seq: 7, epoch: 2, warp: 3 });
  assert.equal(packed[OFFSETS.LAYOUT_VERSION], 1);
  assert.equal(packed[OFFSETS.SEQ], 7);
  assert.equal(packed[OFFSETS.EPOCH], 2);
  assert.equal(packed[OFFSETS.WARP], 3);
  assert.equal(packed[OFFSETS.BODY_COUNT], 1);
  assert.equal(packed[OFFSETS.FOCUS_INDEX], 0);
  assert.ok(Number.isFinite(packed[OFFSETS.ALT]));
  assert.ok(Number.isFinite(packed[OFFSETS.P_AMB]));
  for (let i = 0; i < MAX_ENGINES; i += 1) {
    assert.ok(Number.isFinite(packed[OFFSETS.ENGINES + i * 3]));
  }
});

// ---------------------------------------------------------------------------------------------
// Test 4: 10 Hz telemetry shape, structured-cloneable output, incremental logs and rejected acks.

test('ZADS-6A.4 telemetry snapshot exposes all sections, incremental events and rejected acks', () => {
  const sc = createScenario('pad-ready', { data: DATA, sites: SITES });
  const session = sc.session;
  const sim = sc.sim;

  assert.equal(typeof buildTelemetrySnapshot, 'function');
  session.send({
    type: 'engine.ignite',
    source: 'script',
    tick: sim.state.tick,
    bodyId: sc.body.id,
    engineId: 'ghost-engine',
    throttle: 1,
  });
  stepSimulation(sim);

  const first = buildTelemetrySnapshot(session, {
    epoch: 1,
    warp: 2,
    paused: true,
    focusBodyId: sc.body.id,
    controlledBodyId: sc.body.id,
    lastEventSeq: -1,
    lastAckSeq: -1,
    includeHashes: true,
  });

  for (const key of ['time', 'flight', 'resources', 'hardware', 'status', 'logs', 'hashes']) {
    assert.ok(Object.hasOwn(first, key), `telemetry snapshot has ${key}`);
  }
  assert.equal(first.time.tick, sim.state.tick);
  assert.equal(first.time.epoch, 1);
  assert.equal(first.time.met, SECONDS(sim.state.tick));
  assert.equal(first.time.focusBodyId, sc.body.id);
  assert.equal(first.time.controlledBodyId, sc.body.id);
  assert.equal(first.time.stage, 's1');
  assert.equal(first.time.warp, 2);
  assert.equal(first.time.paused, true);

  for (const key of ['alt', 'vVert', 'vHoriz', 'speedInertial', 'mach', 'qPa', 'gLoad', 'pitch', 'yaw', 'roll']) {
    assert.ok(Object.hasOwn(first.flight, key), `flight.${key}`);
    assert.ok(finiteOrNull(first.flight[key]), `flight.${key} finite or null`);
  }
  assert.equal(first.flight.rates.length, 3);
  assert.ok(first.flight.rates.every(finiteOrNull));
  assert.ok(first.flight.alt > 0, 'pad altitude is a real number');

  assert.ok(first.resources.loxKg > 0, 'LOX resource summed from tanks');
  assert.ok(first.resources.rp1Kg > 0, 'RP-1 resource summed from tanks');
  assert.ok(finiteOrNull(first.resources.gn2Kg), 'GN2 resource number or null');

  assert.ok(Array.isArray(first.hardware.engines));
  assert.ok(first.hardware.engines.length >= 10, 'engine list covers controlled F9 engines');
  for (const engine of first.hardware.engines) {
    for (const key of ['id', 'bodyId', 'stage', 'state', 'throttle', 'commandedThrottle', 'run', 'gimbal', 'ignitionsLeft']) {
      assert.ok(Object.hasOwn(engine, key), `engine.${key}`);
    }
    assert.equal(engine.gimbal.length, 2);
    assert.ok(engine.gimbal.every(finiteOrNull));
  }
  assert.equal(typeof first.hardware.rcs.active, 'boolean');
  assert.ok(finiteOrNull(first.hardware.rcs.gn2Kg));
  assert.equal(typeof first.hardware.legs.deployFrac, 'number');
  assert.equal(typeof first.hardware.fins.deployed, 'boolean');
  assert.ok(Array.isArray(first.hardware.fins.angles));

  assert.equal(first.status.clampsEngaged, true);
  assert.equal(first.status.crashed, false);
  assert.equal(first.status.crashReason, null);

  assert.ok(Array.isArray(first.logs.commandAcks));
  assert.ok(first.logs.commandAcks.some((ack) => ack.accepted === false), 'rejected command ack surfaced');
  assert.ok(Array.isArray(first.logs.events) && first.logs.events.length >= 1, 'events included on first poll');
  assert.equal(first.logs.lastEventSeq, session.events.log.length - 1);
  assert.ok(Number.isInteger(first.logs.lastAckSeq) && first.logs.lastAckSeq >= 0);
  assert.match(first.hashes.stateHash, /^[0-9a-f]{16}$/);
  assert.equal(first.hashes.stateHash, hashState(sim.state));
  assert.equal(first.hashes.fullStateHash, session.fullStateHash());

  // Structured-cloneable (usable directly over postMessage).
  const cloned = structuredClone(first);
  assert.equal(cloned.time.tick, first.time.tick);
  assert.equal(cloned.logs.events.length, first.logs.events.length);
  assert.equal(cloned.hashes.fullStateHash, first.hashes.fullStateHash);

  // Strictly incremental: second poll carries no duplicate events or acks and empty hashes.
  const second = buildTelemetrySnapshot(session, {
    epoch: 1,
    lastEventSeq: first.logs.lastEventSeq,
    lastAckSeq: first.logs.lastAckSeq,
  });
  assert.equal(second.logs.events.length, 0, 'no duplicate events across polls');
  assert.equal(second.logs.commandAcks.length, 0, 'no duplicate acks across polls');
  assert.equal(second.hashes, null, 'hashes omitted by default');

  // New events after more ticks appear without repeating earlier ones.
  const seen = new Set(first.logs.events.map((ev) => `${ev.tick}:${ev.type}:${ev.message ?? ''}`));
  for (let i = 0; i < 40; i += 1) stepSimulation(sim);
  const third = buildTelemetrySnapshot(session, {
    epoch: 1,
    lastEventSeq: second.logs.lastEventSeq,
    lastAckSeq: second.logs.lastAckSeq,
  });
  for (const ev of third.logs.events) {
    const key = `${ev.tick}:${ev.type}:${ev.message ?? ''}`;
    assert.ok(!seen.has(key), `incremental event must be new: ${key}`);
    seen.add(key);
  }
  assert.equal(third.logs.lastEventSeq, session.events.log.length - 1);
});

// ---------------------------------------------------------------------------------------------
// Test 5: tab-hidden auto-pause and no wall-time catch-up.

test('ZADS-6A.5 tab hidden auto-pauses the inline transport and rejects catch-up', async () => {
  const doc = {
    hidden: false,
    listeners: new Map(),
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    },
    fire(type) {
      for (const fn of [...(this.listeners.get(type) ?? [])]) fn({ type });
    },
  };
  const transport = createSimTransport({ mode: 'inline', doc, data: DATA, sites: SITES });
  try {
    await transport.init({ scenarioId: 'pad-ready', vehicleId: 'f9b5' });
    transport.setPaused(false);
    assert.equal(transport.paused, false);
    const ran = transport.advanceFrame(0.05);
    assert.ok(ran > 0, 'unpaused inline transport advances');
    const tickBefore = transport.getStats().epoch;
    assert.ok(tickBefore >= 1);

    doc.hidden = true;
    doc.fire('visibilitychange');
    assert.equal(transport.paused, true, 'hidden tab pauses transport');
    assert.equal(transport.advanceFrame(5.0), 0, 'hidden tab cannot advance or catch up');

    doc.hidden = false;
    doc.fire('visibilitychange');
    assert.equal(transport.paused, true, 'returns paused by default (guardrail)');
    assert.equal(transport.advanceFrame(1.0), 0, 'no wall-time catch-up on tab return');
    assert.equal(doc.listeners.get('visibilitychange')?.size, 1, 'one visibility listener attached');
  } finally {
    transport.dispose();
  }
  assert.equal(doc.listeners.get('visibilitychange')?.size, 0, 'dispose removes visibility listener');
});

// ---------------------------------------------------------------------------------------------
// Test 6: pure-ESM worker import graph and browser page wiring.

test('ZADS-6A.6 worker import graph is pure ESM and both browser pages wire transport + auto-pause', () => {
  const rootFile = path.join(here, 'src/view/worker-host.js');
  const seen = new Set();
  const queue = [rootFile];
  let scanned = 0;
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    scanned += 1;
    for (const { specifier, line } of findImports(source)) {
      assert.ok(specifier !== null, `${file}:${line} must use a literal import`);
      assert.ok(!specifier.startsWith('node:'), `${file}:${line} must not import node builtin ${specifier}`);
      assert.ok(specifier.startsWith('.'), `${file}:${line} must be relative, got ${specifier}`);
      const target = path.resolve(path.dirname(file), specifier);
      assert.ok(existsSync(target), `${file}:${line} import target exists: ${specifier}`);
      if (target.endsWith('.js') || target.endsWith('.mjs')) queue.push(target);
    }
  }
  assert.ok(scanned >= 8, `scanned worker graph (${scanned} modules)`);
  assert.ok(seen.has(path.join(here, 'src/view/worker-host.js')));
  assert.ok(seen.has(path.join(here, 'src/view/snapshot-layout.js')));

  for (const page of ['web/sim/sim-main.js', 'web/legacy/sim-minimal.html']) {
    const source = readFileSync(path.join(here, page), 'utf8');
    assert.ok(!source.includes("import { createSimTransport } from '../src/view/transport.js'"), `${page} must not import the idle createSimTransport`);
    assert.ok(!source.includes('createSimTransport('), `${page} must not create an idle view transport`);
    assert.ok(!source.includes('viewTransport.init('), `${page} must not initialize an idle duplicate transport`);
    assert.ok(!source.includes('viewTransport'), `${page} must not expose viewTransport`);
    assert.ok(!source.includes('viewReady'), `${page} must not expose viewReady`);
    assert.ok(source.includes('visibilitychange'), `${page} handles visibilitychange`);
    assert.match(
      source,
      /document\.addEventListener\('visibilitychange',\s*\(\)\s*=>\s*\{[\s\S]*?if\s*\(\s*document\.hidden\s*&&\s*!controller\.paused\s*\)\s*\{?[\s\S]*?controller\.pause\(\)/,
      `${page} auto-pauses controller when the tab is hidden`,
    );
  }
});

// ---------------------------------------------------------------------------------------------
// ZADS-6B Step 0 F1: accepted acks are not lost across telemetry strides.

test('ZADS-6A.7 F1: all 40 accepted acks arrive across 10 Hz telemetry emissions', async () => {
  const transport = createSimTransport({ mode: 'inline', data: DATA, sites: SITES });
  const collectedAcks = [];
  transport.subscribe((event) => {
    if (event.type !== 'telemetry') return;
    collectedAcks.push(...event.telemetry.logs.commandAcks);
  });
  try {
    await transport.init({ scenarioId: 'pad-ready', vehicleId: 'f9b5' });
    for (let i = 0; i < 40; i += 1) {
      const ack = await transport.sendCommand({
        type: 'engine.gimbal',
        source: 'script',
        engineId: 'skirt-eng-centre-01',
        pitch: 0.001 * (i % 5),
        yaw: -0.001 * (i % 3),
      });
      assert.equal(ack.accepted, true);
      await transport.step(1);
    }
    const accepted = collectedAcks.filter((ack) => ack.accepted === true);
    const seqs = new Set(accepted.map((ack) => ack.seq));
    assert.equal(accepted.length, 40, 'exactly 40 accepted acks delivered');
    assert.equal(seqs.size, 40, 'all 40 unique ack sequences arrive (0 lost)');
    assert.equal(transport.getLatestTelemetry().logs.lastAckSeq, 40);
  } finally {
    transport.dispose();
  }
});

// ---------------------------------------------------------------------------------------------
// ZADS-6B Step 0 F2: quickload resets ack/event cursors and outbox.

test('ZADS-6A.8 F2: quickload resets cursors so all 8 post-rewind rejections arrive', async () => {
  const transport = createSimTransport({ mode: 'inline', data: DATA, sites: SITES });
  const telemetryEvents = [];
  transport.subscribe((event) => {
    if (event.type === 'telemetry') telemetryEvents.push(event.telemetry);
  });
  try {
    await transport.init({ scenarioId: 'pad-ready', vehicleId: 'f9b5' });
    const snapshotJson = await transport.quicksave();
    for (let i = 0; i < 16; i += 1) {
      const ack = await transport.sendCommand({
        type: 'engine.gimbal',
        source: 'script',
        bodyId: 'f9b5',
        engineId: 'skirt-eng-centre-01',
        pitch: 0.001,
        yaw: -0.001,
      });
      assert.equal(ack.accepted, true);
      await transport.step(1);
    }
    assert.equal(transport.getLatestTelemetry().logs.lastAckSeq, 16, 'pre-rewind cursor advanced');

    const loaded = await transport.quickload(snapshotJson);
    assert.equal(loaded.tick, 0);
    assert.equal(transport.getLatestTelemetry().time.epochReason, 'restore');
    telemetryEvents.length = 0;

    for (let i = 0; i < 8; i += 1) {
      await transport.sendCommand({
        type: 'engine.ignite',
        source: 'script',
        bodyId: 'f9b5',
        engineId: 'ghost-engine',
        throttle: 1,
      });
      await transport.step(1);
    }
    const rejected = telemetryEvents.flatMap((telemetry) => telemetry.logs.commandAcks)
      .filter((ack) => ack.accepted === false);
    assert.equal(rejected.length, 8, 'all 8 post-quickload rejections delivered');
    assert.equal(new Set(rejected.map((ack) => ack.seq)).size, 8, 'no duplicate seqs');
    assert.ok(rejected.every((ack) => ack.reason === 'unknown_engine'));
    assert.equal(transport.getLatestTelemetry().time.epochReason, 'restore');
  } finally {
    transport.dispose();
  }
});

// ---------------------------------------------------------------------------------------------
// ZADS-6B Step 0 F3: telemetry carries the real paused state.

test('ZADS-6A.9 F3: transport pause and resume stamp time.paused on telemetry', async () => {
  const transport = createSimTransport({ mode: 'inline', data: DATA, sites: SITES });
  try {
    await transport.init({ scenarioId: 'pad-ready', vehicleId: 'f9b5' });
    transport.setPaused(true);
    assert.equal(transport.paused, true);
    assert.equal(transport.getLatestTelemetry().time.paused, true);
    await transport.step(1, { emitTelemetry: true });
    assert.equal(transport.getLatestTelemetry().time.paused, true);
    assert.equal(transport.advanceFrame(0.016), 0, 'paused transport does not advance');

    transport.setPaused(false);
    assert.equal(transport.paused, false);
    assert.equal(transport.getLatestTelemetry().time.paused, false);
    await transport.step(1, { emitTelemetry: true });
    assert.equal(transport.getLatestTelemetry().time.paused, false);
  } finally {
    transport.dispose();
  }
});

// ---------------------------------------------------------------------------------------------
// ZADS-6B Step 0 F4: busy worker preserves accumulated time up to the 0.25 s cap.

test('ZADS-6A.10 F4: slow worker preserves accumulated ticks instead of dropping them', async () => {
  const listeners = new Set();
  const stepMessages = [];
  let autoStep = false;
  const emit = (data) => {
    for (const fn of [...listeners]) fn({ data });
  };
  const port = {
    addEventListener(type, fn) { if (type === 'message') listeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'message') listeners.delete(fn); },
    start() {},
    close() { listeners.clear(); },
    postMessage(message) {
      if (message?.type === 'init') {
        emit({
          type: 'topology',
          layoutVersion: 1,
          epoch: 1,
          epochReason: 'init',
          bodyIds: ['b1'],
          bodyRoles: ['stack'],
          engineIds: [],
          engineBodyIndices: [],
          engineStages: [],
          engineThrottleMin: [],
          engineThrottleMax: [],
        });
        emit({
          type: 'ready',
          requestId: message.requestId,
          tick: 0,
          epoch: 1,
          bodyIds: ['b1'],
          stateHash: '0000000000000000',
          fullStateHash: '0000000000000000',
        });
        return;
      }
      if (message?.type === 'step') {
        stepMessages.push(message);
        if (autoStep) {
          emit({
            type: 'done',
            requestId: message.requestId,
            tick: message.count,
            epoch: 1,
            stateHash: '0000000000000000',
            fullStateHash: '0000000000000000',
            droppedFrames: 0,
          });
        }
      }
    },
  };
  const transport = createSimTransport({ mode: 'worker', port });
  try {
    await transport.init({ scenarioId: 'pad-ready', vehicleId: 'f9b5' });
    assert.equal(transport.mode, 'worker');

    assert.equal(transport.advanceFrame(0.016), 1, 'first 16 ms frame dispatches one tick');
    assert.equal(stepMessages.length, 1);
    assert.equal(stepMessages[0].count, 1);

    for (let i = 0; i < 30; i += 1) {
      assert.equal(transport.advanceFrame(0.016), 0, 'busy worker returns 0 without dropping time');
    }
    assert.equal(stepMessages.length, 1, 'no second step dispatched while in flight');

    // Complete the first step and let the promise chain clear inFlightStep.
    const first = stepMessages[0];
    emit({
      type: 'done',
      requestId: first.requestId,
      tick: 1,
      epoch: 1,
      stateHash: '0000000000000000',
      fullStateHash: '0000000000000000',
      droppedFrames: 0,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    autoStep = true;
    const recovered = transport.advanceFrame(0.016);
    assert.equal(recovered, 20, '0.25 s cap = 20 ticks at 80 Hz preserved while busy');
    assert.equal(stepMessages.length, 2, 'recovered ticks dispatched once worker is free');
    assert.equal(stepMessages[1].count, 20, 'recovered step carries all 20 preserved ticks');
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    transport.dispose();
  }
});

// ---------------------------------------------------------------------------------------------
// ZADS-6B Step 1 + F5: local ENU attitude, capacity, phase, bodies roster and pinned control.

test('ZADS-6A.11 F5 + Step 1: local ENU attitude, capacities, bodies[] and pinned controlledBodyId', async () => {
  const transport = createSimTransport({ mode: 'inline', data: DATA, sites: SITES });
  try {
    await transport.init({ scenarioId: 'pad-ready', vehicleId: 'f9b5' });
    const pad = transport.getLatestTelemetry();
    closeTo(pad.flight.pitchLocalRad, Math.PI / 2, 0.05, 'pad local pitch is +90 deg');
    closeTo(pad.flight.headingRad, 0, 0.05, 'pad heading 0');
    closeTo(pad.flight.rollLocalRad, 0, 0.05, 'pad roll 0');
    assert.equal(pad.flight.phase, 'pad');
    assert.ok(pad.resources.loxCapKg > 0, 'exact LOX capacity > 0');
    assert.ok(pad.resources.rp1CapKg > 0, 'exact RP-1 capacity > 0');
    assert.ok(pad.resources.loxCapKg >= pad.resources.loxKg, 'capacity covers current load');
    assert.ok(pad.resources.rp1CapKg >= pad.resources.rp1Kg, 'capacity covers current load');
    assert.equal(pad.time.epochReason, 'init');
    assert.equal(pad.bodies.length, 1);
    assert.equal(pad.bodies[0].id, 'f9b5');

    const topo = transport.getTopology();
    assert.equal(topo.engineThrottleMin.length, topo.engineIds.length);
    assert.equal(topo.engineThrottleMax.length, topo.engineIds.length);
    assert.ok(topo.engineThrottleMin.every((v) => typeof v === 'number' && Number.isFinite(v)));
    assert.ok(topo.engineThrottleMax.every((v) => typeof v === 'number' && Number.isFinite(v)));
    assert.equal(topo.epochReason, 'init');
    for (const engine of pad.hardware.engines) {
      assert.ok(Number.isFinite(engine.throttleMin), 'engine.throttleMin present');
      assert.ok(Number.isFinite(engine.throttleMax), 'engine.throttleMax present');
    }

    await transport.sendCommand({ type: 'engine.ignite', source: 'script', bodyId: 'f9b5', engineId: 'skirt-eng-centre-01', throttle: 1 });
    await transport.sendCommand({ type: 'clamp.release', source: 'script', bodyId: 'f9b5' });
    await transport.step(80);
    await transport.sendCommand({ type: 'stage.separate', source: 'script', bodyId: 'f9b5', stageId: 's1' });
    await transport.step(40, { emitTelemetry: true });

    const sep = transport.getLatestTelemetry();
    assert.equal(sep.bodies.length, 2, 'two live bodies after staging');
    assert.deepEqual(
      sep.bodies.map((b) => b.id).sort(),
      transport.getTopology().bodyIds.slice().sort(),
      'bodies roster matches topology',
    );
    assert.equal(sep.time.epochReason, 'topology');
    assert.ok(sep.bodies.every((b) => finiteOrNull(b.alt) && finiteOrNull(b.vVert) && finiteOrNull(b.speed)));
    assert.ok(sep.bodies.every((b) => typeof b.controllable === 'boolean' && typeof b.crashed === 'boolean'));

    const other = sep.bodies.find((body) => body.id !== 'f9b5').id;
    transport.setFocus({ focusBodyId: other });
    const stampedAck = await transport.sendCommand({
      type: 'engine.gimbal',
      source: 'script',
      engineId: 'skirt-eng-centre-01',
      pitch: 0.01,
      yaw: 0,
    });
    assert.equal(stampedAck.accepted, true, 'F5 bodyId stamped from pinned controlledBodyId');
    await transport.step(8, { emitTelemetry: true });
    const focused = transport.getLatestTelemetry();
    assert.equal(focused.time.focusBodyId, other, 'Lens follows setFocus');
    assert.equal(focused.time.controlledBodyId, 'f9b5', 'control stays pinned to active vehicle');
  } finally {
    transport.dispose();
  }
});
