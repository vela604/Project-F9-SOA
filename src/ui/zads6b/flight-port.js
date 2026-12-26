/**
 * ZADS-6B: swappable FlightPort adapter over the S18 mission controller.
 *
 * Widgets in src/ui/zads6b/ talk only to this port (never to src/sim/). It returns the exact
 * canonical TelemetrySnapshot / topology shape from src/view/snapshot-layout.js so it can be
 * re-backed by createSimTransport later with zero widget changes.
 */

import {
  buildTelemetrySnapshot,
  buildTopologyMessage,
  collectTopology,
} from '../../view/snapshot-layout.js';

export function createControllerFlightPort(controller, { maxCheckpoints = 8 } = {}) {
  if (!controller || typeof controller.getUiState !== 'function') {
    throw new TypeError('createControllerFlightPort: pass a mission controller');
  }
  const limit = Number.isSafeInteger(maxCheckpoints) && maxCheckpoints > 0 ? maxCheckpoints : 8;

  let epoch = 1;
  let epochReason = 'init';
  let lastTopoKey = collectTopology(controller.session).key;
  let lastEventSeq = -1;
  let lastAckSeq = -1;
  let ackOutbox = [];
  let nextCheckpointId = 1;
  let checkpoints = [];
  let lens = {
    kind: 'body',
    id: controller.getUiState().focusBodyId ?? controller.getUiState().controlledBodyId ?? null,
  };
  const ackCallbacks = new Set();
  const telemetryCallbacks = new Set();

  function notifyPort(event) {
    for (const fn of [...telemetryCallbacks]) {
      try { fn(event); } catch { /* ignore listener errors */ }
    }
  }

  function resetCursors() {
    lastEventSeq = -1;
    lastAckSeq = -1;
    ackOutbox = [];
  }

  const unsubscribeAcks = controller.onCommandAcks((batch) => {
    ackOutbox.push(...batch);
    for (const fn of [...ackCallbacks]) {
      try { fn(batch); } catch { /* ignore listener errors */ }
    }
  });

  const unsubscribeController = controller.subscribe(({ reason }) => {
    if (reason === 'scenario') {
      epoch += 1;
      epochReason = 'init';
      resetCursors();
      checkpoints = [];
      lastTopoKey = collectTopology(controller.session).key;
      notifyPort({ reason, epoch, epochReason });
      return;
    }
    if (reason === 'quickload') {
      epoch += 1;
      epochReason = 'restore';
      resetCursors();
      lastTopoKey = collectTopology(controller.session).key;
      notifyPort({ reason, epoch, epochReason });
      return;
    }
    const topo = collectTopology(controller.session);
    if (topo.key !== lastTopoKey) {
      epoch += 1;
      epochReason = 'topology';
      lastTopoKey = topo.key;
    }
    notifyPort({ reason, epoch, epochReason });
  });

  function telemetry({ includeHashes = false } = {}) {
    const ui = controller.getUiState();
    const snapshot = buildTelemetrySnapshot(controller.session, {
      epoch,
      epochReason,
      warp: controller.timeScale,
      paused: controller.paused,
      focusBodyId: lens.kind === 'body' ? lens.id : null,
      controlledBodyId: ui.controlledBodyId,
      lastEventSeq,
      lastAckSeq,
      pendingAcks: ackOutbox,
      includeHashes,
    });
    ackOutbox = [];
    lastEventSeq = snapshot.logs.lastEventSeq;
    lastAckSeq = snapshot.logs.lastAckSeq;
    return snapshot;
  }

  function topology() {
    return buildTopologyMessage(controller.session, epoch, { epochReason });
  }

  function sites() {
    return controller.getUiState().siteTargets;
  }

  function renderEngineOrNull() {
    return controller.renderEngine ?? null;
  }

  function listViewpoints() {
    const engine = renderEngineOrNull();
    if (!engine || typeof engine.listViewpoints !== 'function') return [];
    try {
      const list = engine.listViewpoints();
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  function getViewpoint() {
    const engine = renderEngineOrNull();
    if (!engine || typeof engine.getViewpoint !== 'function') return null;
    try {
      return engine.getViewpoint() ?? null;
    } catch {
      return null;
    }
  }

  function setViewpoint(id) {
    const engine = renderEngineOrNull();
    if (!engine || typeof engine.setViewpoint !== 'function') return null;
    const result = id === null || id === undefined || id === '' ? engine.setViewpoint(null) : engine.setViewpoint(id);
    notifyPort({ reason: 'viewpoint', viewpoint: getViewpoint(), epoch, epochReason });
    return result ?? null;
  }

  function getLens() {
    return { ...lens };
  }

  function setLens(target) {
    if (!target || typeof target !== 'object') {
      throw new TypeError('flightPort.setLens: target must be { kind, id }');
    }
    if (target.kind === 'body') {
      controller.setFocusBody(target.id);
      lens = { kind: 'body', id: target.id };
    } else if (target.kind === 'site') {
      controller.setFocusSite(target.id);
      lens = { kind: 'site', id: target.id };
    } else {
      throw new RangeError(`flightPort.setLens: kind must be "body" or "site", got ${String(target.kind)}`);
    }
    notifyPort({ reason: 'lens', lens: { ...lens }, epoch, epochReason });
    return { ...lens };
  }

  function takeControl(bodyId, { moveCamera = false } = {}) {
    return controller.takeControl(bodyId, { moveCamera });
  }

  function send(cmd) {
    if (!cmd || typeof cmd !== 'object') {
      throw new TypeError('flightPort.send: command must be an object');
    }
    const payload = {
      ...cmd,
      bodyId: cmd.bodyId ?? controller.getUiState().controlledBodyId,
      source: cmd.source ?? 'manual',
    };
    if (cmd.type === 'time.scale') delete payload.bodyId;
    const normalized = controller.session.bus.enqueue(payload);
    return { seq: normalized.seq, tick: normalized.tick, type: normalized.type };
  }

  function onAcks(fn) {
    if (typeof fn !== 'function') throw new TypeError('flightPort.onAcks: listener must be a function');
    ackCallbacks.add(fn);
    return () => ackCallbacks.delete(fn);
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') throw new TypeError('flightPort.subscribe: listener must be a function');
    telemetryCallbacks.add(fn);
    return () => telemetryCallbacks.delete(fn);
  }

  function pause() { return controller.pause(); }
  function resume() { return controller.play(); }
  function togglePause() { return controller.togglePause(); }
  function setTimeScale(scale) { return controller.setTimeScale(scale); }
  function stepOnce() { return controller.stepOnce(); }

  function save(label = null) {
    const snapshotJson = controller.quicksave();
    const ui = controller.getUiState();
    const checkpoint = {
      id: `cp-${nextCheckpointId}`,
      label,
      tick: ui.tick,
      met: ui.timeS,
      epoch,
      snapshotJson,
    };
    nextCheckpointId += 1;
    checkpoints.push(checkpoint);
    while (checkpoints.length > limit) checkpoints.shift();
    const meta = {
      id: checkpoint.id,
      label: checkpoint.label,
      tick: checkpoint.tick,
      met: checkpoint.met,
      epoch: checkpoint.epoch,
    };
    notifyPort({ reason: 'checkpoint', action: 'save', checkpoint: { ...meta }, epoch, epochReason });
    return { ...meta };
  }

  function listCheckpoints() {
    return Object.freeze(checkpoints.map(({ id, label, tick, met, epoch: cpEpoch }) => Object.freeze({
      id, label, tick, met, epoch: cpEpoch,
    })));
  }

  function load(id) {
    const cp = checkpoints.find((entry) => entry.id === id);
    if (!cp) throw new RangeError(`flightPort.load: unknown checkpoint "${String(id)}"`);
    const result = controller.quickload(cp.snapshotJson);
    checkpoints = checkpoints.filter((entry) => entry.tick <= cp.tick);
    const loaded = {
      tick: result.tick,
      epoch,
      epochReason: 'restore',
    };
    notifyPort({ reason: 'checkpoint', action: 'load', checkpoint: { id: cp.id, tick: cp.tick }, ...loaded });
    return loaded;
  }

  function getController() { return controller; }

  function dispose() {
    try { unsubscribeAcks(); } catch { /* ignore */ }
    try { unsubscribeController(); } catch { /* ignore */ }
    ackCallbacks.clear();
    telemetryCallbacks.clear();
  }

  return {
    telemetry,
    topology,
    sites,
    listViewpoints,
    getViewpoint,
    setViewpoint,
    lens: getLens,
    setLens,
    takeControl,
    send,
    onAcks,
    subscribe,
    pause,
    resume,
    togglePause,
    setTimeScale,
    stepOnce,
    save,
    listCheckpoints,
    load,
    getController,
    dispose,
  };
}
