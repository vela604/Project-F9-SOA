// ZADS-6B Batch 1: FlightPort adapter contract over the S18 mission controller.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, assert } from '../harness.mjs';
import { createScenario } from '../../src/sim/scenarios.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';
import { loadVehicleData } from '../vehicle/vehicle-data.mjs';
import { createMissionController } from '../../src/ui/controller.js';
import { createControllerFlightPort } from '../../src/ui/zads6b/flight-port.js';
import { buildTelemetrySnapshot } from '../../src/view/snapshot-layout.js';
import { findImports } from '../../tools/check-boundaries.mjs';

const DATA = loadVehicleData();
const SITES = loadSitesFile();
const ROOT = fileURLToPath(new URL('../../', import.meta.url));

function makeController(id = 'pad-ready') {
  const scenario = createScenario(id, { data: DATA, sites: SITES });
  return createMissionController({ scenario, data: DATA, sites: SITES });
}

function walkFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const abs = path.join(dir, entry);
    const stat = statSync(abs);
    if (stat.isDirectory()) out.push(...walkFiles(abs));
    else if (stat.isFile() && /\.(?:mjs|js)$/.test(entry)) out.push(abs);
  }
  return out;
}

test('ZADS-6B FlightPort returns canonical TelemetrySnapshot and delivers accepted + rejected acks by seq', () => {
  const controller = makeController();
  const port = createControllerFlightPort(controller);
  const ackBatches = [];
  const notifications = [];
  const offAcks = port.onAcks((batch) => ackBatches.push(...batch.map((ack) => ({ ...ack }))));
  const offSub = port.subscribe((event) => notifications.push(event));
  try {
    const sent = [];
    for (let i = 0; i < 3; i += 1) {
      const result = port.send({
        type: 'engine.gimbal',
        engineId: 'skirt-eng-centre-01',
        pitch: 0.002 * (i + 1),
        yaw: -0.001 * i,
      });
      assert.equal(result.type, 'engine.gimbal');
      assert.ok(Number.isSafeInteger(result.seq));
      assert.ok(Number.isSafeInteger(result.tick));
      sent.push(result.seq);
      port.stepOnce();
    }
    for (let i = 0; i < 2; i += 1) {
      const result = port.send({
        type: 'engine.ignite',
        engineId: 'ghost-engine',
        throttle: 1,
      });
      sent.push(result.seq);
      port.stepOnce();
    }

    const allSent = [...new Set(sent)].sort((a, b) => a - b);
    assert.equal(allSent.length, 5, 'five unique command sequence numbers');

    const first = port.telemetry({ includeHashes: true });
    assert.deepEqual(
      Object.keys(first).sort(),
      ['bodies', 'flight', 'hardware', 'hashes', 'logs', 'resources', 'status', 'time'],
      'top-level TelemetrySnapshot keys match the canonical contract',
    );
    assert.equal(first.time.tick, 5);
    assert.equal(first.time.controlledBodyId, 'f9b5');
    assert.equal(first.logs.commandAcks.length, 5, 'all five acks emitted in one telemetry frame');
    assert.equal(first.logs.commandAcks.filter((ack) => ack.accepted === true).length, 3);
    assert.equal(first.logs.commandAcks.filter((ack) => ack.accepted === false).length, 2);
    assert.deepEqual(
      first.logs.commandAcks.map((ack) => ack.seq).sort((a, b) => a - b),
      allSent,
      'telemetry acks carry every command seq',
    );
    assert.equal(first.logs.lastAckSeq, Math.max(...allSent));
    assert.deepEqual(
      ackBatches.map((ack) => ack.seq).sort((a, b) => a - b),
      allSent,
      'onAcks delivered accepted and rejected acks by seq',
    );
    assert.equal(new Set(ackBatches.map((ack) => ack.seq)).size, 5, 'no duplicate ack delivery');
    assert.ok(notifications.length > 0, 'port.subscribe receives controller updates');
    assert.ok(first.hashes && typeof first.hashes.stateHash === 'string');

    // Exact match against a freshly-built canonical snapshot with identical cursors and options.
    const second = port.telemetry();
    const canonical = buildTelemetrySnapshot(controller.session, {
      epoch: first.time.epoch,
      epochReason: first.time.epochReason,
      warp: controller.timeScale,
      paused: controller.paused,
      focusBodyId: first.time.focusBodyId,
      controlledBodyId: first.time.controlledBodyId,
      lastEventSeq: first.logs.lastEventSeq,
      lastAckSeq: first.logs.lastAckSeq,
      pendingAcks: [],
      includeHashes: false,
    });
    assert.deepEqual(second, canonical, 'FlightPort telemetry matches buildTelemetrySnapshot exactly');

    const topo = port.topology();
    assert.equal(topo.epochReason, first.time.epochReason);
    assert.equal(topo.engineThrottleMin.length, topo.engineIds.length);
    assert.equal(topo.engineThrottleMax.length, topo.engineIds.length);
  } finally {
    offAcks();
    offSub();
    port.dispose();
    controller.dispose();
  }
});

test('ZADS-6B FlightPort setLens site/body never changes controlledBodyId', () => {
  const controller = makeController();
  const port = createControllerFlightPort(controller);
  try {
    assert.deepEqual(port.lens(), { kind: 'body', id: 'f9b5' });
    const siteIds = port.sites().map((site) => site.id);
    assert.ok(siteIds.includes('lz-fl-1'), 'site targets include lz-fl-1');

    port.send({ type: 'engine.ignite', engineId: 'skirt-eng-centre-01', throttle: 1 });
    port.send({ type: 'clamp.release' });
    for (let i = 0; i < 80; i += 1) port.stepOnce();
    port.send({ type: 'stage.separate', stageId: 's1' });
    for (let i = 0; i < 40; i += 1) port.stepOnce();

    const staged = port.telemetry();
    assert.equal(staged.bodies.length, 2, 'staging produced two live bodies');
    const childBody = staged.bodies.find((body) => body.id !== 'f9b5').id;
    assert.equal(controller.getUiState().controlledBodyId, 'f9b5');

    port.setLens({ kind: 'site', id: 'lz-fl-1' });
    assert.deepEqual(port.lens(), { kind: 'site', id: 'lz-fl-1' });
    assert.equal(controller.getUiState().controlledBodyId, 'f9b5', 'site lens leaves control pinned');
    const siteSnap = port.telemetry();
    assert.equal(controller.getUiState().focusSiteId, 'lz-fl-1');
    assert.equal(siteSnap.time.controlledBodyId, 'f9b5');

    port.setLens({ kind: 'body', id: childBody });
    assert.deepEqual(port.lens(), { kind: 'body', id: childBody });
    assert.equal(controller.getUiState().controlledBodyId, 'f9b5', 'body lens never steals control');
    assert.equal(controller.getUiState().focusBodyId, childBody);
    const bodySnap = port.telemetry();
    assert.equal(bodySnap.time.focusBodyId, childBody);
    assert.equal(bodySnap.time.controlledBodyId, 'f9b5');
  } finally {
    port.dispose();
    controller.dispose();
  }
});

test('ZADS-6B FlightPort save/load restores across staging, prunes future checkpoints and keeps acks clean', () => {
  const controller = makeController();
  const port = createControllerFlightPort(controller, { maxCheckpoints: 3 });
  const ackBatches = [];
  const offAcks = port.onAcks((batch) => ackBatches.push(...batch.map((ack) => ({ ...ack }))));
  try {
    const cp1 = port.save('liftoff');
    assert.equal(cp1.id, 'cp-1');
    assert.equal(cp1.label, 'liftoff');
    assert.equal(cp1.tick, 0);

    port.send({ type: 'engine.ignite', engineId: 'skirt-eng-centre-01', throttle: 1 });
    port.send({ type: 'clamp.release' });
    for (let i = 0; i < 80; i += 1) port.stepOnce();
    const cp2 = port.save('after-80');
    assert.equal(cp2.id, 'cp-2');
    assert.equal(cp2.tick, 80);

    port.send({ type: 'stage.separate', stageId: 's1' });
    for (let i = 0; i < 40; i += 1) port.stepOnce();
    const cp3 = port.save('after-stage');
    assert.equal(cp3.id, 'cp-3');
    assert.equal(port.telemetry().bodies.length, 2, 'staged before restoring');
    assert.equal(port.telemetry().time.epochReason, 'topology');

    const list = port.listCheckpoints();
    assert.equal(list.length, 3);
    assert.ok(Object.isFrozen(list), 'checkpoint metadata array is frozen');
    assert.ok(list.every((entry) => Object.isFrozen(entry)), 'each checkpoint metadata row is frozen');
    assert.deepEqual(list.map((entry) => entry.id), ['cp-1', 'cp-2', 'cp-3']);
    assert.ok(list.every((entry) => !('snapshotJson' in entry)), 'raw snapshot blobs are hidden');

    const loaded = port.load(cp1.id);
    assert.equal(loaded.tick, 0);
    assert.equal(loaded.epochReason, 'restore');
    assert.equal(loaded.epoch, port.telemetry().time.epoch);
    assert.equal(port.topology().epochReason, 'restore');
    assert.equal(port.topology().bodyIds.length, 1, 'staging was undone by restore');
    const restored = port.telemetry();
    assert.equal(restored.bodies.length, 1);
    assert.equal(restored.time.tick, 0);
    assert.equal(restored.time.epochReason, 'restore');
    assert.deepEqual(port.listCheckpoints().map((entry) => entry.id), ['cp-1'], 'future checkpoints pruned');

    // Post-restore event/ack cursors must be clean: both an accepted and a rejected ack arrive.
    ackBatches.length = 0;
    port.send({ type: 'engine.gimbal', engineId: 'skirt-eng-centre-01', pitch: 0.01, yaw: 0 });
    port.stepOnce();
    port.send({ type: 'engine.ignite', engineId: 'ghost-engine', throttle: 1 });
    port.stepOnce();

    const afterLoad = port.telemetry();
    assert.equal(afterLoad.logs.commandAcks.length, 2, 'post-restore accepted and rejected acks delivered');
    assert.equal(afterLoad.logs.commandAcks.filter((ack) => ack.accepted === true).length, 1);
    assert.equal(afterLoad.logs.commandAcks.filter((ack) => ack.accepted === false).length, 1);
    assert.equal(new Set(afterLoad.logs.commandAcks.map((ack) => ack.seq)).size, 2);
    assert.deepEqual(
      ackBatches.map((ack) => ack.seq).sort((a, b) => a - b),
      afterLoad.logs.commandAcks.map((ack) => ack.seq).sort((a, b) => a - b),
      'onAcks and telemetry agree after restore',
    );
    assert.equal(afterLoad.time.epochReason, 'restore');
    assert.ok(Array.isArray(afterLoad.logs.events), 'events log readable after restore');
  } finally {
    offAcks();
    port.dispose();
    controller.dispose();
  }
});

test('ZADS-6B strict isolation: src/ui/zads6b/ never imports src/sim/', () => {
  const widgetDir = path.join(ROOT, 'src', 'ui', 'zads6b');
  const files = walkFiles(widgetDir);
  assert.ok(files.length > 0, 'src/ui/zads6b contains source files');
  const simRoot = path.join(ROOT, 'src', 'sim') + path.sep;
  const allowedRoots = [
    path.join(ROOT, 'src', 'ui', 'zads6b') + path.sep,
    path.join(ROOT, 'src', 'view') + path.sep,
  ];
  const allowedSharedHelpers = new Set([
    path.join(ROOT, 'src', 'ui', 'compass-tape.js'),
    path.join(ROOT, 'src', 'ui', 'target-indicator.js'),
    path.join(ROOT, 'src', 'ui', 'panels', 'dom.js'),
  ]);
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const imports = findImports(source);
    for (const entry of imports) {
      assert.ok(entry.specifier !== null, `${path.relative(ROOT, file)}:${entry.line} must use a literal import`);
      assert.ok(entry.specifier.startsWith('.'), `${path.relative(ROOT, file)}:${entry.line} must import relatively`);
      const resolved = path.resolve(path.dirname(file), entry.specifier);
      assert.ok(
        !resolved.startsWith(simRoot),
        `${path.relative(ROOT, file)}:${entry.line} must not import src/sim/ (${entry.specifier})`,
      );
      assert.ok(
        allowedRoots.some((root) => resolved.startsWith(root)) || allowedSharedHelpers.has(resolved),
        `${path.relative(ROOT, file)}:${entry.line} may only import src/ui/zads6b/, src/view/ or shared UI helpers (${entry.specifier})`,
      );
    }
  }
});
