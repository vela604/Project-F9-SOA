// Command deck model (S18b, Plan §9.2, §4.8).
//
// The deck is one thin layer between the sliders/buttons of the UI and the typed command bus: it
// discovers what the vehicle can do from part capabilities (engines, leg sets, grid fins, RCS
// layouts, separable parts), clamps UI input to the physical envelope, and sends the same commands
// a script or the future guidance layer would send. No command type is invented here and no part id
// or role string is inspected: everything comes from `capabilities`/`geometry`.
//
// The bus validates and tick-stamps every command, so a deck action is replayable exactly like a
// scripted one. `send` is injectable for headless tests.

import { CONTROL } from '../config/constants.js';
import { COMMAND_SOURCES } from '../sim/bus.js';

export class CommandDeckError extends Error {
  constructor(code, path, message) {
    super(`${path}: ${message}`);
    this.name = 'CommandDeckError';
    this.code = code;
    this.path = path;
  }
}

const fail = (code, path, message) => {
  throw new CommandDeckError(code, path, message);
};

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));
const fraction = (value, path) => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    fail('bad_value', path, `must be a finite number in [0, 1], got ${String(value)}`);
  }
  return value;
};
const angle = (value, path) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail('bad_value', path, `must be a finite angle [rad], got ${String(value)}`);
  return value;
};

/**
 * @param {object} options
 * @param {object} options.assembly  vehicle assembly (src/vehicle/assembly.js)
 * @param {string} options.bodyId    simulation body the assembly belongs to
 * @param {Function} options.send     bus.send(type, payload, { source })
 * @param {string} [options.source]   command source tag (default 'manual')
 * @param {(partId:string)=>string} [options.newBodyIdFor] id for a separated body
 */
export function createCommandDeck({
  assembly,
  bodyId,
  send,
  source = 'manual',
  newBodyIdFor = null,
} = {}) {
  if (!assembly || typeof assembly.nodes?.values !== 'function') throw new TypeError('createCommandDeck: needs an assembly');
  if (typeof bodyId !== 'string' || bodyId.length === 0) throw new TypeError('createCommandDeck: bodyId must be a non-empty string');
  if (typeof send !== 'function') throw new TypeError('createCommandDeck: send must be a function');
  if (!COMMAND_SOURCES.includes(source)) {
    throw new RangeError(`createCommandDeck: source must be one of ${COMMAND_SOURCES.join(', ')}, got ${String(source)}`);
  }
  if (newBodyIdFor !== null && typeof newBodyIdFor !== 'function') throw new TypeError('createCommandDeck: newBodyIdFor must be a function');

  const sanitize = (value) => String(value).replace(/[^A-Za-z0-9_.-]+/g, '-');
  const bodyIdFor = (partId) => (newBodyIdFor ? newBodyIdFor(partId) : `${bodyId}-${sanitize(partId)}`);

  function emit(type, payload) {
    return send(type, payload, { source });
  }

  const nodes = () => [...assembly.nodes.values()];

  function engines() {
    return nodes()
      .filter((part) => part.capabilities?.resolvedEngine)
      .map((part) => Object.freeze({
        partId: part.id,
        engineId: part.id,
        engineTypeId: part.capabilities.resolvedEngine.id ?? null,
        label: part.name ?? part.id,
        stage: part.capabilities.stage ?? null,
        gimbal: Boolean(part.capabilities.resolvedEngine.gimbalEnvelope),
      }));
  }

  function separable() {
    return nodes()
      .filter((part) => part.capabilities?.separable === true)
      .map((part) => Object.freeze({
        partId: part.id,
        kind: part.kind ?? null,
        stage: part.capabilities.stage ?? null,
        newBodyId: bodyIdFor(part.id),
      }));
  }

  function fairingPairs() {
    const halves = separable().filter((part) => part.kind === 'fairing');
    const pairs = [];
    for (let index = 0; index + 1 < halves.length; index += 2) {
      pairs.push(Object.freeze({
        partIds: Object.freeze([halves[index].partId, halves[index + 1].partId]),
        newBodyIds: Object.freeze([halves[index].newBodyId, halves[index + 1].newBodyId]),
      }));
    }
    return Object.freeze(pairs);
  }

  function describe() {
    const engineList = engines();
    const byStage = new Map();
    for (const engine of engineList) {
      const key = engine.stage ?? '(no stage)';
      if (!byStage.has(key)) byStage.set(key, []);
      byStage.get(key).push(engine);
    }
    const stages = [...byStage.keys()].sort().map((stage) => Object.freeze({
      stage,
      engineIds: Object.freeze(byStage.get(stage).map((engine) => engine.engineId)),
    }));
    const legSets = nodes().filter((part) => part.geometry?.type === 'legSet').map((part) => part.id);
    const fins = nodes()
      .filter((part) => part.capabilities?.aeroSurface?.kind === 'grid-fin')
      .map((part) => part.id);
    const rcs = nodes()
      .filter((part) => part.capabilities?.rcsLayout)
      .flatMap((part) => part.capabilities.rcsLayout.thrusters.map((thruster) => Object.freeze({
        partId: part.id,
        thrusterId: thruster.id,
      })));
    return Object.freeze({
      bodyId,
      engines: Object.freeze(engineList),
      stages: Object.freeze(stages),
      legSets: Object.freeze(legSets),
      fins: Object.freeze(fins),
      rcs: Object.freeze(rcs),
      separable: Object.freeze(separable()),
      fairingPairs: fairingPairs(),
    });
  }

  const deck = {
    bodyId,
    describe,
    engines,
    stages: () => describe().stages,
    separable,
    fairingPairs,

    /** Engine throttle in [0, 1] (the S07 state machine still rate-limits the move). */
    throttle(engineId, value) {
      return emit('engine.throttle', { bodyId, engineId, throttle: fraction(value, 'throttle') });
    },

    throttleStage(stage, value) {
      const enginesOfStage = engines().filter((engine) => (engine.stage ?? '(no stage)') === stage);
      if (enginesOfStage.length === 0) fail('unknown_stage', 'stage', `no engine in stage "${String(stage)}"`);
      return enginesOfStage.map((engine) => emit('engine.throttle', { bodyId, engineId: engine.engineId, throttle: fraction(value, 'throttle') }));
    },

    /** Ignite one engine (optionally setting its throttle in the same command). */
    ignite(engineId, throttle = null) {
      const payload = { bodyId, engineId, run: true };
      if (throttle !== null) payload.throttle = fraction(throttle, 'throttle');
      return emit('engine.run', payload);
    },

    igniteStage(stage, throttle = null) {
      const enginesOfStage = engines().filter((engine) => (engine.stage ?? '(no stage)') === stage);
      if (enginesOfStage.length === 0) fail('unknown_stage', 'stage', `no engine in stage "${String(stage)}"`);
      return enginesOfStage.map((engine) => deck.ignite(engine.engineId, throttle));
    },

    shutdown(engineId) {
      return emit('engine.run', { bodyId, engineId, run: false });
    },

    shutdownStage(stage) {
      const enginesOfStage = engines().filter((engine) => (engine.stage ?? '(no stage)') === stage);
      if (enginesOfStage.length === 0) fail('unknown_stage', 'stage', `no engine in stage "${String(stage)}"`);
      return enginesOfStage.map((engine) => emit('engine.run', { bodyId, engineId: engine.engineId, run: false }));
    },

    /** Gimbal both axes [rad]; the S07 actuator enforces the engine's own envelope. */
    gimbal(engineId, pitch, yaw) {
      return emit('engine.gimbal', { bodyId, engineId, pitch: angle(pitch, 'pitch'), yaw: angle(yaw, 'yaw') });
    },

    releaseClamps() {
      return emit('clamps.release', { bodyId });
    },

    /** Landing-leg deployment fraction 0 (stowed) .. 1 (deployed). */
    legs(value) {
      return emit('legs.deploy', { bodyId, fraction: fraction(value, 'fraction') });
    },

    /** Grid-fin deflection, clamped to the CONTROL envelope before the actuator sees it. */
    fin(finId, angleRad) {
      const limit = CONTROL.gridFin.maxAngleRad;
      return emit('gridfin.set', { bodyId, finId, angleRad: clamp(angle(angleRad, 'angleRad'), -limit, limit) });
    },

    /** RCS thruster duty cycle 0..1 (a mass-flow fraction). */
    rcs(thrusterId, duty) {
      return emit('rcs.set', { bodyId, thrusterId, duty: fraction(duty, 'duty') });
    },

    /** Separate one part into a new body; the default id is `<body>-<part>`. */
    separate(partId, newBodyId = null) {
      const found = separable().find((part) => part.partId === partId);
      if (!found) fail('not_separable', 'partId', `part "${String(partId)}" is not separable`);
      const target = newBodyId ?? found.newBodyId;
      if (typeof target !== 'string' || target.length === 0) fail('bad_value', 'newBodyId', 'must be a non-empty string');
      return emit('stage.separate', { bodyId, partId, newBodyId: target });
    },

    /** Split the first (or `index`-th) fairing pair. */
    splitFairing(index = 0) {
      const pairs = fairingPairs();
      if (!Number.isSafeInteger(index) || index < 0 || index >= pairs.length) {
        fail('no_fairing', 'index', `no fairing pair ${String(index)} (have ${pairs.length})`);
      }
      const pair = pairs[index];
      return emit('fairing.split', { bodyId, partIds: [...pair.partIds], newBodyIds: [...pair.newBodyIds] });
    },
  };
  return Object.freeze(deck);
}
