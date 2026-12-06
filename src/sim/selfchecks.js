// Per-run self-checks (S13, Plan §4.9). They are cheap, read-only and fail loudly.
//
// Checked for every body: the S11 state contract (finite r/v/q/w, unit quaternion, valid mass
// properties), the body mass agreeing with its assembly's current mass properties, and — when a
// feed system is supplied — no negative tank mass and no over-filled tank.
//
// A run must not continue with a broken world: the hook throws SelfCheckError with the full
// report, and `runSelfChecks()` can be called directly (tests, tools) without throwing.

import { validateBody } from './state.js';
import * as quat from '../math/quat.js';

export class SelfCheckError extends Error {
  constructor(report) {
    const first = report.errors[0];
    super(`self-check failed at tick ${report.tick}: ${first ? `${first.code} (${first.bodyId ?? first.path}): ${first.message}` : 'unknown'}`);
    this.name = 'SelfCheckError';
    this.code = 'self_check_failed';
    this.report = report;
  }
}

/**
 * @param {object} sim
 * @param {{feed?: object|null, toleranceRel?: number}} [options]
 * @returns {{ok:boolean, tick:number, bodies:number, errors:object[]}}
 */
export function runSelfChecks(sim, { feed = null, toleranceRel = 1e-9 } = {}) {
  const errors = [];
  const tick = sim.state.tick;
  for (const body of sim.state.bodies.values()) {
    try {
      validateBody(body);
    } catch (error) {
      errors.push({ code: error.code ?? 'invalid_body', bodyId: body.id, message: error.message });
      continue;
    }
    if (!quat.isUnit(body.q)) errors.push({ code: 'quaternion_norm', bodyId: body.id, message: `|q| = ${quat.norm(body.q)}` });
    if (body.assembly) {
      const props = body.assembly.massProperties();
      if (props.status !== 'ok') {
        errors.push({ code: 'assembly_mass', bodyId: body.id, message: `assembly mass status ${props.status}` });
      } else if (Math.abs(props.mass - body.mass) > toleranceRel * Math.max(1, props.mass)) {
        errors.push({ code: 'stale_mass', bodyId: body.id, message: `body ${body.mass} kg vs assembly ${props.mass} kg` });
      }
    }
    for (const value of [body.mass, ...body.r, ...body.v, ...body.w, ...body.q]) {
      if (!Number.isFinite(value)) {
        errors.push({ code: 'non_finite', bodyId: body.id, message: 'a state component is not finite' });
        break;
      }
    }
  }
  if (feed !== null) {
    for (const tank of feed.snapshot().tanks) {
      if (!(tank.fuelMassKg >= 0) || !(tank.oxidizerMassKg >= 0)) {
        errors.push({ code: 'tank_negative', path: tank.id, message: `fuel ${tank.fuelMassKg} kg, oxidizer ${tank.oxidizerMassKg} kg` });
      }
      if (tank.fillFraction > 1 + toleranceRel) {
        errors.push({ code: 'tank_overfill', path: tank.id, message: `fill fraction ${tank.fillFraction}` });
      }
    }
  }
  return { ok: errors.length === 0, tick, bodies: sim.state.bodies.size, errors };
}

/** Self-check hook for the simulation's `events` stage (throws on the first failing tick). */
export function createSelfChecks(options = {}) {
  let last = null;
  return {
    hook: (sim) => {
      last = runSelfChecks(sim, options);
      if (!last.ok) throw new SelfCheckError(last);
      return last;
    },
    get last() { return last; },
  };
}
