// Tier 1: runs universal blocks in order and satisfies the session's GNC interface.

export function createMissionExecutive({ id, blocks = [] }) {
  let index = 0;
  let initArgs = null;
  const current = () => blocks[index] ?? null;

  return {
    id,
    blocks,
    init(descriptor, config = {}) {
      index = 0;
      initArgs = [descriptor, config];
      blocks[0]?.init(...initArgs);
    },
    onTopologyChange(descriptor) {
      if (initArgs) initArgs[0] = descriptor;
      current()?.onTopologyChange(descriptor);
    },
    step(obs) {
      const out = [];
      const block = current();
      if (!block) return out;
      block.step(obs, out);
      if (block.done) {
        index += 1;
        current()?.init(...initArgs); // next block takes over on the next tick
      }
      return out;
    },
    getPhase() {
      if (!blocks.length) return 'idle';
      return current()?.status().phase ?? 'complete';
    },
    status() {
      return { mission: id, index, done: index >= blocks.length, blocks: blocks.map((b) => b.status()) };
    },
    exportState() {
      return { index, blocks: blocks.map((b) => b.exportState()) };
    },
    importState(snap) {
      if (!snap) return;
      index = snap.index;
      blocks.forEach((b, i) => b.importState(snap.blocks[i]));
    },
  };
}
