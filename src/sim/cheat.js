// Cheat / debug state edits (S15, Plan §4.9).
//
// A cheat sets simulation state directly: a body's position, velocity, attitude or rates, the tick,
// propellant load, an engine's state machine, or any command through the normal typed bus (with
// source `cheat`). Nothing here bypasses validation: every value goes through the same state,
// actuator and engine contracts as normal operation.
//
// ---- Flagging ------------------------------------------------------------------------------------
// Every cheat sets `sim.cheated = true` and appends a `cheat` event to the event log (source
// `cheat`), plus a frozen entry in `cheat.actions`. Runner summaries report `cheated`, so a cheated
// run can never be silently scored or compared with a clean one.

import { createEngineState } from '../parts/engines.js';
import * as quat from '../math/quat.js';
import { getBody, refreshMassProperties, validateBody } from './state.js';

export class CheatError extends Error {
  constructor(code, path, message) {
    super(`${path}: ${message}`);
    this.name = 'CheatError';
    this.code = code;
    this.path = path;
  }
}
const fail = (code, path, message) => {
  throw new CheatError(code, path, message);
};

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const finiteVec = (v, n) => (Array.isArray(v) || ArrayBuffer.isView(v)) && v.length === n && Array.from(v).every((x) => typeof x === 'number' && Number.isFinite(x));

const BODY_FIELDS = Object.freeze(['r', 'v', 'q', 'w']);
const ENGINE_STATE_FIELDS = Object.freeze(['phase', 'massFlowFraction', 'ignitionsUsed', 'phaseTimeS']);

/**
 * Cheat API bound to one simulation.
 * @param {object} sim
 * @param {{plant?: object|null, feed?: object|null, events?: object|null, bus?: object|null}} [options]
 */
export function createCheat(sim, { plant = null, feed = null, events = sim.events ?? null, bus = null } = {}) {
  if (!sim?.state || !(sim.state.bodies instanceof Map)) throw new TypeError('createCheat: needs a simulation');
  const actions = [];

  function flag(action, data = {}) {
    sim.cheated = true;
    const entry = Object.freeze({ action, tick: sim.state.tick, data: Object.freeze({ ...data }) });
    actions.push(entry);
    events?.emit('cheat', { action, ...data }, { tick: sim.state.tick, source: 'cheat' });
    return entry;
  }

  const cheat = {
    get cheated() { return sim.cheated === true; },
    get actions() { return Object.freeze([...actions]); },

    /**
     * Set rigid-body state. Any of r, v, q, w; omitted components keep their value, q is
     * normalised, and the body is validated afterwards.
     */
    setBody(bodyId, patch) {
      if (!isObject(patch)) throw new TypeError('cheat.setBody: patch must be an object');
      for (const key of Object.keys(patch)) {
        if (!BODY_FIELDS.includes(key)) fail('bad_field', `cheat.setBody.${key}`, `unknown field; allowed: ${BODY_FIELDS.join(', ')}`);
      }
      const body = getBody(sim.state, bodyId);
      if (patch.r !== undefined) {
        if (!finiteVec(patch.r, 3)) fail('bad_value', 'cheat.setBody.r', 'must be 3 finite numbers');
        body.r.set(patch.r);
      }
      if (patch.v !== undefined) {
        if (!finiteVec(patch.v, 3)) fail('bad_value', 'cheat.setBody.v', 'must be 3 finite numbers');
        body.v.set(patch.v);
      }
      if (patch.q !== undefined) {
        if (!finiteVec(patch.q, 4)) fail('bad_value', 'cheat.setBody.q', 'must be 4 finite numbers');
        body.q.set(quat.normalize(new Float64Array(4), patch.q));
      }
      if (patch.w !== undefined) {
        if (!finiteVec(patch.w, 3)) fail('bad_value', 'cheat.setBody.w', 'must be 3 finite numbers');
        body.w.set(patch.w);
      }
      validateBody(body);
      flag('set_body', { bodyId: body.id, fields: Object.keys(patch) });
      return body;
    },

    /** Move the simulation clock. Rewinding a bus-driven run is refused (the bus cannot go back). */
    setTick(tick) {
      if (!Number.isSafeInteger(tick) || tick < 0) fail('bad_tick', 'cheat.setTick', `must be a non-negative safe integer, got ${String(tick)}`);
      if (bus && tick < bus.tick) fail('bus_rewind', 'cheat.setTick', `cannot go back to tick ${tick}; the command bus has dispatched tick ${bus.tick}`);
      sim.state.tick = tick;
      flag('set_tick', { tick });
      return tick;
    },

    /** Load every tank to `fraction` of full (0..1). */
    setFuel(fraction) {
      if (!feed) fail('no_feed', 'cheat.setFuel', 'no propellant feed was given to createCheat');
      if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
        fail('bad_value', 'cheat.setFuel', `fraction must be in [0, 1], got ${String(fraction)}`);
      }
      for (const tank of feed.snapshot().tanks) feed.loadTank(tank.id, fraction);
      for (const body of sim.state.bodies.values()) refreshMassProperties(body);
      flag('set_fuel', { fraction });
      return fraction;
    },

    /** Set one tank's component masses exactly [kg]. */
    setTankMass(tankId, masses) {
      if (!feed) fail('no_feed', 'cheat.setTankMass', 'no propellant feed was given to createCheat');
      if (!isObject(masses)) throw new TypeError('cheat.setTankMass: masses must be { fuelMass, oxidizerMass }');
      feed.setTankMasses(tankId, masses);
      for (const body of sim.state.bodies.values()) refreshMassProperties(body);
      flag('set_tank_mass', { tankId, masses: { ...masses } });
      return feed.snapshot().tanks.find((tank) => tank.id === tankId) ?? null;
    },

    /**
     * Set an engine's state machine and run/throttle flags. State fields come from the S07 engine
     * state contract and are validated by createEngineState.
     */
    setEngine(bodyId, engineId, patch) {
      if (!plant) fail('no_plant', 'cheat.setEngine', 'no propulsion plant was given to createCheat');
      if (!isObject(patch)) throw new TypeError('cheat.setEngine: patch must be an object');
      const allowed = new Set([...ENGINE_STATE_FIELDS, 'run', 'throttle']);
      for (const key of Object.keys(patch)) {
        if (!allowed.has(key)) fail('bad_field', `cheat.setEngine.${key}`, `unknown field; allowed: ${[...allowed].join(', ')}`);
      }
      const body = getBody(sim.state, bodyId);
      plant.ensure(body);
      const runtime = plant.runtimeOf(bodyId, engineId);
      if (!runtime) fail('unknown_engine', 'cheat.setEngine', `body "${bodyId}" has no engine "${String(engineId)}"`);
      const statePatch = {};
      for (const key of ENGINE_STATE_FIELDS) if (patch[key] !== undefined) statePatch[key] = patch[key];
      runtime.state = createEngineState({ ...runtime.state, ...statePatch });
      if (patch.run !== undefined) {
        if (typeof patch.run !== 'boolean') fail('bad_value', 'cheat.setEngine.run', 'must be a boolean');
        runtime.run = patch.run;
      }
      if (patch.throttle !== undefined) {
        if (typeof patch.throttle !== 'number' || !Number.isFinite(patch.throttle) || patch.throttle < 0 || patch.throttle > 1) {
          fail('bad_value', 'cheat.setEngine.throttle', 'must be in [0, 1]');
        }
        runtime.throttle = patch.throttle;
      }
      flag('set_engine', { bodyId, engineId, fields: Object.keys(patch) });
      return plant.snapshot().find((row) => row.bodyId === bodyId && row.engineId === engineId) ?? null;
    },

    /** Send any command through the normal bus with source `cheat` (applied at the current tick). */
    command(type, payload = {}) {
      if (!bus) fail('no_bus', 'cheat.command', 'no command bus was given to createCheat');
      const command = bus.send(type, payload, { tick: sim.state.tick, source: 'cheat' });
      flag('command', { type });
      return command;
    },
  };
  return Object.freeze(cheat);
}
