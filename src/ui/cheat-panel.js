// Cheat / debug panel model (S18b, Plan §4.9, §9.2).
//
// Every action goes through the S15 cheat API, so it flags the run (`sim.cheated`), appends a
// `cheat` event and records the action. The panel adds field names, defaults and validation only;
// it cannot bypass a state, actuator or engine contract.

export const CHEAT_ACTIONS = Object.freeze([
  Object.freeze({ id: 'refill', title: 'Refill all tanks', description: 'Load every tank to 100 %', fields: [] }),
  Object.freeze({ id: 'fuel', title: 'Set fuel fraction', description: 'Load every tank to a fraction of full', fields: [{ key: 'fraction', label: 'Fraction', type: 'number', min: 0, max: 1 }] }),
  Object.freeze({ id: 'teleport', title: 'Set position and velocity', description: 'Move a body (ECI metres and m/s)', fields: [{ key: 'bodyId', label: 'Body', type: 'text' }, { key: 'r', label: 'Position [m]', type: 'vector3' }, { key: 'v', label: 'Velocity [m/s]', type: 'vector3' }] }),
  Object.freeze({ id: 'attitude', title: 'Set attitude / rates', description: 'Set the quaternion and body rates', fields: [{ key: 'bodyId', label: 'Body', type: 'text' }, { key: 'q', label: 'Quaternion [w,x,y,z]', type: 'vector4' }, { key: 'w', label: 'Body rates [rad/s]', type: 'vector3' }] }),
  Object.freeze({ id: 'tick', title: 'Set simulation tick', description: 'Jump the clock (forward only while the bus has dispatched)', fields: [{ key: 'tick', label: 'Tick', type: 'integer', min: 0 }] }),
  Object.freeze({ id: 'engine', title: 'Set engine state', description: 'Force an engine runtime state', fields: [{ key: 'bodyId', label: 'Body', type: 'text' }, { key: 'engineId', label: 'Engine', type: 'text' }, { key: 'run', label: 'Run', type: 'boolean' }] }),
]);

export class CheatPanelError extends Error {
  constructor(code, path, message) {
    super(`${path}: ${message}`);
    this.name = 'CheatPanelError';
    this.code = code;
    this.path = path;
  }
}

const fail = (code, path, message) => {
  throw new CheatPanelError(code, path, message);
};

const vector = (value, length, path) => {
  if ((!Array.isArray(value) && !ArrayBuffer.isView(value)) || value.length !== length) {
    fail('bad_value', path, `must be ${length} finite numbers`);
  }
  const out = Array.from(value);
  if (!out.every((entry) => typeof entry === 'number' && Number.isFinite(entry))) {
    fail('bad_value', path, `must be ${length} finite numbers`);
  }
  return out;
};

/**
 * @param {object} options
 * @param {object} options.cheat  S15 cheat API (createCheat)
 */
export function createCheatPanel({ cheat } = {}) {
  if (!cheat || typeof cheat.setBody !== 'function' || typeof cheat.setFuel !== 'function') {
    throw new TypeError('createCheatPanel: needs the S15 cheat API');
  }

  const panel = {
    actions: () => CHEAT_ACTIONS,
    get flagged() { return cheat.cheated === true; },
    history: () => cheat.actions,

    refill() {
      return cheat.setFuel(1);
    },

    setFuel(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
        fail('bad_value', 'fraction', `must be a fraction in [0, 1], got ${String(value)}`);
      }
      return cheat.setFuel(value);
    },

    setPosition(bodyId, r, v) {
      if (typeof bodyId !== 'string' || bodyId.length === 0) fail('bad_value', 'bodyId', 'must be a non-empty string');
      return cheat.setBody(bodyId, { r: vector(r, 3, 'r'), v: vector(v, 3, 'v') });
    },

    setAttitude(bodyId, q, w) {
      if (typeof bodyId !== 'string' || bodyId.length === 0) fail('bad_value', 'bodyId', 'must be a non-empty string');
      return cheat.setBody(bodyId, { q: vector(q, 4, 'q'), w: vector(w, 3, 'w') });
    },

    setTick(tick) {
      if (!Number.isSafeInteger(tick) || tick < 0) fail('bad_value', 'tick', `must be a non-negative safe integer, got ${String(tick)}`);
      return cheat.setTick(tick);
    },

    setEngine(bodyId, engineId, patch) {
      if (typeof bodyId !== 'string' || bodyId.length === 0) fail('bad_value', 'bodyId', 'must be a non-empty string');
      if (typeof engineId !== 'string' || engineId.length === 0) fail('bad_value', 'engineId', 'must be a non-empty string');
      if (patch === null || typeof patch !== 'object') fail('bad_value', 'patch', 'must be an object');
      return cheat.setEngine(bodyId, engineId, patch);
    },

    /** Dispatch one of CHEAT_ACTIONS by id. Values are the action's own fields. */
    apply(actionId, values = {}) {
      const action = CHEAT_ACTIONS.find((entry) => entry.id === actionId);
      if (!action) fail('unknown_action', 'action', `no cheat action "${String(actionId)}"`);
      switch (action.id) {
        case 'refill': return panel.refill();
        case 'fuel': return panel.setFuel(values.fraction);
        case 'teleport': return panel.setPosition(values.bodyId, values.r, values.v);
        case 'attitude': return panel.setAttitude(values.bodyId, values.q, values.w);
        case 'tick': return panel.setTick(values.tick);
        case 'engine': return panel.setEngine(values.bodyId, values.engineId, values.patch ?? { run: values.run });
        default: return fail('unknown_action', 'action', `no handler for "${action.id}"`);
      }
    },
  };
  return Object.freeze(panel);
}
