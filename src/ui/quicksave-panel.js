// Quicksave panel model (S18b, Plan §4.9, §9.2).
//
// Named checkpoints on top of the S15 quicksave store. The panel validates labels and reports what a
// checkpoint holds (tick); capture and restore, including their refusal rules, stay in snapshot.js.

export class QuicksavePanelError extends Error {
  constructor(code, path, message) {
    super(`${path}: ${message}`);
    this.name = 'QuicksavePanelError';
    this.code = code;
    this.path = path;
  }
}

const fail = (code, path, message) => {
  throw new QuicksavePanelError(code, path, message);
};

const LABEL = /^[A-Za-z0-9 _.-]+$/;

/**
 * @param {object} options
 * @param {object} options.quicksave  S15 createQuicksave() store
 */
export function createQuicksavePanel({ quicksave } = {}) {
  if (!quicksave || typeof quicksave.save !== 'function' || typeof quicksave.load !== 'function') {
    throw new TypeError('createQuicksavePanel: needs the S15 quicksave store');
  }

  function checkLabel(label) {
    if (typeof label !== 'string' || label.trim().length === 0) fail('bad_label', 'label', 'must be a non-empty string');
    if (!LABEL.test(label)) fail('bad_label', 'label', 'use letters, digits, space, dot, dash or underscore');
    return label;
  }

  return Object.freeze({
    labels: () => quicksave.labels(),
    has: (label) => quicksave.has(checkLabel(label)),

    save(label = 'quick') {
      const name = checkLabel(label);
      const snapshot = quicksave.save(name);
      return Object.freeze({ label: name, tick: snapshot?.tick ?? null });
    },

    load(label = 'quick') {
      const name = checkLabel(label);
      const snapshot = quicksave.load(name);
      return Object.freeze({ label: name, tick: snapshot?.tick ?? null });
    },

    /** Checkpoint summaries, newest label order is the store's own. */
    list() {
      return Object.freeze(quicksave.labels().map((label) => Object.freeze({
        label,
        tick: quicksave.peek(label)?.tick ?? null,
      })));
    },

    clear() {
      quicksave.clear();
      return quicksave.labels();
    },
  });
}
