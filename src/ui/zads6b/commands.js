/**
 * ZADS-6B pure seq-matched command acknowledgement tracker.
 * Lifecycle: READY -> (queued|sent) -> ACCEPTED | REJECTED, keyed by UI action slot.
 * Zero DOM dependency and zero src/sim/ imports.
 */

export function createCommandTracker({ rejectDisplayMs = 4000, acceptDisplayMs = 1500 } = {}) {
  const byKey = new Map();
  const pendingBySeq = new Map();

  function trackSend(actionKey, { seq, type, paused = false } = {}, nowMs = Date.now()) {
    const entry = {
      key: actionKey,
      seq: seq ?? null,
      type: type ?? null,
      state: paused ? 'queued' : 'sent',
      reason: null,
      updatedMs: nowMs,
    };
    byKey.set(actionKey, entry);
    if (seq !== undefined && seq !== null) pendingBySeq.set(seq, actionKey);
    return { state: entry.state, reason: null, seq: entry.seq };
  }

  function ingestAcks(acks, nowMs = Date.now()) {
    if (!Array.isArray(acks)) return;
    for (const ack of acks) {
      if (!ack || typeof ack !== 'object') continue;
      if (!pendingBySeq.has(ack.seq)) continue;
      const key = pendingBySeq.get(ack.seq);
      pendingBySeq.delete(ack.seq);
      const entry = byKey.get(key);
      if (!entry) continue;
      entry.state = ack.accepted ? 'accepted' : 'rejected';
      entry.reason = ack.accepted ? null : String(ack.reason ?? 'rejected');
      entry.updatedMs = nowMs;
    }
  }

  function onEpochChange(epochReason) {
    if (epochReason === 'init' || epochReason === 'restore') {
      clearAll();
    }
  }

  function getStatus(actionKey, nowMs = Date.now()) {
    const entry = byKey.get(actionKey);
    if (!entry) return { state: 'ready', reason: null, seq: null };
    const age = nowMs - entry.updatedMs;
    if (entry.state === 'accepted' && age > acceptDisplayMs) {
      byKey.delete(actionKey);
      return { state: 'ready', reason: null, seq: null };
    }
    if (entry.state === 'rejected' && age > rejectDisplayMs) {
      byKey.delete(actionKey);
      return { state: 'ready', reason: null, seq: null };
    }
    return { state: entry.state, reason: entry.reason, seq: entry.seq };
  }

  function clearAll() {
    byKey.clear();
    pendingBySeq.clear();
  }

  return {
    trackSend,
    ingestAcks,
    onEpochChange,
    getStatus,
    clearAll,
  };
}
