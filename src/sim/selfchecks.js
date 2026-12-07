// Run-time self-checks (S13, Plan §4.9).
//
// The simulation is verified from the live state, not from a separate model:
//   - NaN guard: every body state number is finite
//   - quaternion norm: |q| = 1 within tolerance
//   - mass: every body has a finite mass > 0
//   - tank >= 0: no propellant state is negative beyond the tolerance
//   - conservation: mass, linear momentum and angular momentum survive a separation
//
// The checks never mutate the simulation. `runSelfChecks` returns a plain report; callers that
// want a hard failure use `assertSelfChecks`.

import { DEFAULTS } from '../config/constants.js';
import * as quat from '../math/quat.js';
import { captureSystem, checkConservation } from './separation.js';

export class SelfCheckError extends Error {
  constructor(report) {
    const first = report?.errors?.[0];
    super(`self-check failed: ${first ? `${first.code}: ${first.message}` : 'unknown error'}`);
    this.name = 'SelfCheckError';
    this.code = first?.code ?? 'self_check_failed';
    this.report = report;
  }
}

export const SELF_CHECK_DEFAULTS = Object.freeze({
  toleranceRel: 1e-8,
  quatNormTolerance: DEFAULTS.tolerance.quatNorm,
  tankMassTolerance: DEFAULTS.tolerance.absolute,
  minMassKg: 0,
});

const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const finiteVec = (v) => (Array.isArray(v) || ArrayBuffer.isView(v)) && Array.from(v).every(isFiniteNumber);

function checkBody(body, options, errors) {
  const label = `body "${body.id}"`;
  const bad = (code, message) => errors.push({ code, bodyId: body.id, message: `${label}: ${message}` });

  for (const [name, value, length] of [
    ['r', body.r, 3],
    ['v', body.v, 3],
    ['q', body.q, 4],
    ['w', body.w, 3],
    ['comRoot', body.comRoot, 3],
    ['inertia', body.inertia, 9],
    ['inertiaInv', body.inertiaInv, 9],
  ]) {
    if (!finiteVec(value) || value.length !== length) bad('non_finite', `${name} is not ${length} finite numbers`);
  }
  if (!(isFiniteNumber(body.mass) && body.mass > options.minMassKg)) bad('bad_mass', `mass must be a finite number > ${options.minMassKg} [kg], got ${body.mass}`);
  if (finiteVec(body.q) && body.q.length === 4) {
    const norm = quat.norm(body.q);
    if (!(Math.abs(norm - 1) <= options.quatNormTolerance)) bad('bad_quaternion', `|q| = ${norm} is not 1 within ${options.quatNormTolerance}`);
  }
  if (!body.assembly) return;
  for (const part of body.assembly.nodes.values()) {
    const holder = part.capabilities?.propellantTank;
    if (!holder) continue;
    const state = holder.state;
    if (!state || typeof state !== 'object') {
      bad('bad_tank_state', `tank "${part.id}" has no state`);
      continue;
    }
    for (const key of ['fuelMass', 'oxidizerMass', 'propellantMass']) {
      const value = state[key];
      if (value === undefined) continue;
      if (!isFiniteNumber(value)) bad('non_finite_tank', `tank "${part.id}".${key} is not finite`);
      else if (value < -options.tankMassTolerance) bad('negative_tank', `tank "${part.id}".${key} = ${value} kg is negative`);
    }
  }
}

/**
 * Check every body: finite state, unit quaternion, positive mass, non-negative tanks.
 * @returns {{ok:boolean, errors:Array<{code:string,bodyId?:string,message:string}>,
 *            bodyCount:number, massKg:number, tick:number}}
 */
export function checkState(sim, options = {}) {
  const o = { ...SELF_CHECK_DEFAULTS, ...(options || {}) };
  const errors = [];
  if (!sim || !sim.state || !sim.state.bodies) {
    return { ok: false, errors: [{ code: 'bad_sim', message: 'checkState: pass a simulation' }], bodyCount: 0, massKg: 0, tick: 0 };
  }
  let massKg = 0;
  for (const body of sim.state.bodies.values()) {
    checkBody(body, o, errors);
    massKg += isFiniteNumber(body.mass) ? body.mass : 0;
  }
  return {
    ok: errors.length === 0,
    errors,
    bodyCount: sim.state.bodies.size,
    massKg,
    tick: sim.state.tick,
  };
}

/**
 * Verify that a separation conserved mass, linear momentum and angular momentum.
 * `before` is a captureSystem() snapshot taken immediately before the first detachment.
 */
export function checkSeparationConservation(before, sim, options = {}) {
  const o = { ...SELF_CHECK_DEFAULTS, ...(options || {}) };
  const after = captureSystem(sim);
  const conservation = checkConservation(before, after, { toleranceRel: o.toleranceRel });
  const errors = [];
  if (!conservation.mass.ok) errors.push({ code: 'mass_not_conserved', message: `mass changed by ${conservation.mass.absDiff} kg (tolerance ${conservation.mass.tolerance})` });
  if (!conservation.momentum.ok) errors.push({ code: 'momentum_not_conserved', message: `momentum changed by ${conservation.momentum.absDiff} (tolerance ${conservation.momentum.tolerance})` });
  if (!conservation.angularMomentum.ok) errors.push({ code: 'angular_momentum_not_conserved', message: `angular momentum changed by ${conservation.angularMomentum.absDiff} (tolerance ${conservation.angularMomentum.tolerance})` });
  return { ok: errors.length === 0, errors, conservation };
}

/**
 * Full self-check: live state plus the conservation checks recorded by separations.
 * @param {object} sim
 * @param {object} [options]
 * @param {object[]} [options.separationChecks] check objects returned by separation.js
 * @returns {{ok:boolean, errors:object[], state:object, separations:object[], tick:number}}
 */
export function runSelfChecks(sim, options = {}) {
  const state = checkState(sim, options);
  const separations = Array.isArray(options.separationChecks) ? options.separationChecks : [];
  const errors = [...state.errors];
  for (const check of separations) {
    if (check?.ok === false) {
      for (const error of check.errors ?? []) errors.push({ ...error, section: 'separation' });
    }
  }
  return { ok: errors.length === 0, errors, state, separations, tick: state.tick };
}

/** Throwing wrapper: raise SelfCheckError when any check fails. */
export function assertSelfChecks(sim, options = {}) {
  const report = runSelfChecks(sim, options);
  if (!report.ok) throw new SelfCheckError(report);
  return report;
}
