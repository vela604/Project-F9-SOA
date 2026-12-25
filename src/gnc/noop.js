/**
 * ZADS-5E (B7): zero-algorithm GNC interface stub.
 *
 * This is the only GNC module in the core: it intentionally implements no guidance, navigation
 * or control law. It exists so tests and integrations can register a well-behaved GNC participant
 * at the GNC boundary without importing simulation state.
 */

export const GNC_INTERFACE_VERSION = 1;

export function createNoopGnc() {
  return {
    id: 'noop',
    init() {},
    onTopologyChange() {},
    step() { return []; },
    exportState() { return null; },
    importState() {},
  };
}
