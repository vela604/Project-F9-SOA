// Control hardware (S14b, Plan §4.5, §4.8): landing legs, grid fins and RCS.
//
// One per-body model (`body.controls`, set through attachControls) owns the actuator states and the
// commanded duties; the core asks it for a force/moment each tick (same contract as aero/contact)
// and steps its actuators in the `actuators` stage.
//
// ---- Legs -----------------------------------------------------------------------------------------
// One S07 actuator per `legSet` part, `fraction` domain 0 (stowed) .. 1 (deployed), driven by
// CONTROL.legs. The mean position is published as `body.legsDeploy`, which a contact model can read
// through `deploy: () => body.legsDeploy` (S14a foot geometry follows the deployment).
// Command `legs.deploy { bodyId, fraction }`; `legs.deployed` is emitted once when every leg set
// reaches its deployed stop after such a command.
//
// ---- Grid fins ------------------------------------------------------------------------------------
// One S07 actuator per part whose aero surface kind is `grid-fin` (CONTROL.gridFin limits), commanded
// per fin with `gridfin.set { bodyId, finId, angleRad }`. The normal force is the flat-plate analogue
//     F = q * A_normal * (2*pi) * delta        along the fin's tangential direction
// where q is the air-relative dynamic pressure, A_normal the surface's normal reference area, and
// the tangential direction is z_body x r_hat of the fin's radial station (positive deflection pushes
// that station counter-clockwise seen from the nose). This is a control-surface sign model, not
// validated grid-fin aerodynamics: lattice interference, transonic behaviour and hinge moments are
// not modelled (the S09 surface notes say the same).
//
// ---- RCS ------------------------------------------------------------------------------------------
// The body's RCS layout (`capabilities.rcsLayout`) is evaluated with the S07 `rcsWrench` for the
// current per-thruster duties (`rcs.set { bodyId, thrusterId, duty }`, duty is a mass-flow fraction
// and persists until changed). The wrench is about the body COM, in body axes.

import { DT, CONTROL } from '../config/constants.js';
import { createActuator, defineActuatorSpec } from '../parts/actuators.js';
import { rcsWrench } from '../parts/rcs.js';
import { bodyEnvironment, emitSimEvent } from './core.js';
import { CommandError } from './bus.js';
import { getBody } from './state.js';

const failCommand = (code, path, message) => {
  throw new CommandError(code, path, message);
};

const LEG_SPEC = defineActuatorSpec({
  kind: 'leg',
  domain: 'fraction',
  min: 0,
  max: 1,
  maxRate: CONTROL.legs.maxRatePerS,
  maxAccel: CONTROL.legs.maxAccelPerS2,
  initial: 0,
});

const FIN_SPEC = defineActuatorSpec({
  kind: 'gridFin',
  domain: 'angle',
  min: -CONTROL.gridFin.maxAngleRad,
  max: CONTROL.gridFin.maxAngleRad,
  maxRate: CONTROL.gridFin.maxRateRadPerS,
  maxAccel: CONTROL.gridFin.maxAccelRadPerS2,
  initial: 0,
});

const scratch = {
  force: new Float64Array(3),
  moment: new Float64Array(3),
  normal: new Float64Array(3),
};

/**
 * Build the control model for one assembly.
 * @param {object} options
 * @param {object} options.assembly
 * @param {number} [options.legsInitial=0] initial deployment fraction of every leg set
 */
export function createControls({ assembly, legsInitial = 0 } = {}) {
  if (!assembly || typeof assembly.nodes?.values !== 'function') throw new TypeError('createControls: needs an assembly');
  if (!(typeof legsInitial === 'number' && Number.isFinite(legsInitial) && legsInitial >= 0 && legsInitial <= 1)) {
    throw new RangeError('createControls: legsInitial must be in [0, 1]');
  }
  const legs = [];
  for (const part of assembly.nodes.values()) {
    if (part.geometry?.type !== 'legSet') continue;
    legs.push({ partId: part.id, actuator: createActuator(LEG_SPEC, { position: legsInitial }) });
  }
  const fins = [];
  for (const part of assembly.nodes.values()) {
    if (part.capabilities?.aeroSurface?.kind !== 'grid-fin') continue;
    const pose = assembly.transformOf(part.id);
    const { x, y, z } = { x: pose.position[0], y: pose.position[1], z: pose.position[2] };
    const radial = Math.hypot(x, y);
    const normal = radial > 0
      ? Float64Array.of(-y / radial, x / radial, 0)
      : Float64Array.of(pose.matrix[1], pose.matrix[4], pose.matrix[7]);
    fins.push({
      partId: part.id,
      actuator: createActuator(FIN_SPEC),
      position: Float64Array.from(pose.position),
      normal,
      area: part.capabilities.aeroSurface.referenceAreas?.normal ?? null,
      stationZ: z,
    });
  }
  const rcsParts = [];
  for (const part of assembly.nodes.values()) {
    if (!part.capabilities?.rcsLayout) continue;
    rcsParts.push({ partId: part.id, layout: part.capabilities.rcsLayout, duties: {} });
  }
  const state = { deployedEmitted: false, deployCommanded: false, target: legsInitial };

  const model = {
    assembly,
    legs,
    fins,
    rcs: rcsParts,
    state,
    actuate,
    forces,
    legsCommand,
    finCommand,
    rcsCommand,
    handlers: null,
    get legsDeploy() {
      if (legs.length === 0) return 0;
      return legs.reduce((sum, leg) => sum + leg.actuator.state.position, 0) / legs.length;
    },
    snapshot() {
      return {
        legs: legs.map((leg) => ({ partId: leg.partId, ...leg.actuator.snapshot() })),
        fins: fins.map((fin) => ({ partId: fin.partId, ...fin.actuator.snapshot() })),
        rcs: rcsParts.map((entry) => ({ partId: entry.partId, duties: { ...entry.duties } })),
        target: state.target,
      };
    },
    /** Full actuator, duty and emission state for an S15 snapshot. */
    capture() {
      return {
        legs: legs.map((leg) => ({ partId: leg.partId, actuator: leg.actuator.snapshot() })),
        fins: fins.map((fin) => ({ partId: fin.partId, actuator: fin.actuator.snapshot() })),
        rcs: rcsParts.map((entry) => ({ partId: entry.partId, duties: { ...entry.duties } })),
        state: { ...state },
      };
    },
    /** Restore `capture()`; part ids must match this body's hardware. */
    restore(data) {
      if (!data || !Array.isArray(data.legs) || !Array.isArray(data.fins) || !Array.isArray(data.rcs) || !data.state) {
        throw new TypeError('controls.restore: snapshot must be { legs, fins, rcs, state }');
      }
      if (data.legs.length !== legs.length || data.fins.length !== fins.length || data.rcs.length !== rcsParts.length) {
        throw new RangeError('controls.restore: hardware count does not match this body');
      }
      for (const leg of legs) {
        const saved = data.legs.find((entry) => entry.partId === leg.partId);
        if (!saved) throw new RangeError(`controls.restore: no saved state for leg set "${leg.partId}"`);
        leg.actuator.restore(saved.actuator);
      }
      for (const fin of fins) {
        const saved = data.fins.find((entry) => entry.partId === fin.partId);
        if (!saved) throw new RangeError(`controls.restore: no saved state for grid fin "${fin.partId}"`);
        fin.actuator.restore(saved.actuator);
      }
      for (const entry of rcsParts) {
        const saved = data.rcs.find((r) => r.partId === entry.partId);
        if (!saved) throw new RangeError(`controls.restore: no saved state for RCS "${entry.partId}"`);
        entry.duties = { ...saved.duties };
      }
      state.deployedEmitted = data.state.deployedEmitted === true;
      state.deployCommanded = data.state.deployCommanded === true;
      state.target = data.state.target;
      return data;
    },
  };

  function legsCommand(fraction) {
    state.target = fraction;
    state.deployCommanded = true;
    for (const leg of legs) leg.actuator.command(fraction);
  }

  function finCommand(finId, angleRad) {
    const fin = fins.find((entry) => entry.partId === finId);
    if (!fin) failCommand('unknown_fin', 'finId', `body has no grid fin "${String(finId)}" (have: ${fins.map((entry) => entry.partId).join(', ') || 'none'})`);
    fin.actuator.command(angleRad);
  }

  function rcsCommand(thrusterId, duty) {
    let found = false;
    for (const entry of rcsParts) {
      if (!entry.layout.thrusters.some((thruster) => thruster.id === thrusterId)) continue;
      entry.duties[thrusterId] = duty;
      found = true;
    }
    if (!found) failCommand('unknown_thruster', 'thrusterId', `body has no RCS thruster "${String(thrusterId)}"`);
  }

  function actuate(sim, body) {
    for (const leg of legs) leg.actuator.step(DT);
    for (const fin of fins) fin.actuator.step(DT);
    if (body) body.legsDeploy = model.legsDeploy;
    if (!state.deployedEmitted && state.deployCommanded && legs.length > 0 && legs.every((leg) => leg.actuator.state.atMax)) {
      state.deployedEmitted = true;
      if (body) emitSimEvent(sim, 'legs.deployed', { bodyId: body.id, fraction: model.legsDeploy }, 'sim');
    }
  }

  function forces(sim, body) {
    const env = bodyEnvironment(sim, body);
    let q = 0;
    const speedSq = env.vRelBody[0] ** 2 + env.vRelBody[1] ** 2 + env.vRelBody[2] ** 2;
    q = 0.5 * env.atm.rho * speedSq;

    const forceBody = scratch.force.fill(0);
    const momentBody = scratch.moment.fill(0);

    for (const fin of fins) {
      const deflection = fin.actuator.state.position;
      if (deflection === 0 || !(fin.area > 0)) continue;
      const magnitude = q * fin.area * CONTROL.gridFin.normalForceSlopePerRad * deflection;
      if (magnitude === 0) continue;
      for (let i = 0; i < 3; i += 1) forceBody[i] += magnitude * fin.normal[i];
      const arm = [fin.position[0] - body.comRoot[0], fin.position[1] - body.comRoot[1], fin.position[2] - body.comRoot[2]];
      momentBody[0] += arm[1] * magnitude * fin.normal[2] - arm[2] * magnitude * fin.normal[1];
      momentBody[1] += arm[2] * magnitude * fin.normal[0] - arm[0] * magnitude * fin.normal[2];
      momentBody[2] += arm[0] * magnitude * fin.normal[1] - arm[1] * magnitude * fin.normal[0];
    }

    for (const entry of rcsParts) {
      if (Object.keys(entry.duties).length === 0) continue;
      // Cold-gas thruster records have no established nozzle exit area, and engineThrust refuses
      // Pa > 0 without it: evaluate the wrench at vacuum (a cold-gas thruster's thrust does not
      // depend on ambient pressure in this model).
      const wrench = rcsWrench(entry.layout, entry.duties, {
        ambientPressurePa: 0,
        comM: { x: body.comRoot[0], y: body.comRoot[1], z: body.comRoot[2] },
      });
      forceBody[0] += wrench.force.x;
      forceBody[1] += wrench.force.y;
      forceBody[2] += wrench.force.z;
      momentBody[0] += wrench.torque.x;
      momentBody[1] += wrench.torque.y;
      momentBody[2] += wrench.torque.z;
    }

    return { forceBody, momentBody };
  }

  model.handlers = Object.freeze({
    'legs.deploy': (command, sim) => {
      const { bodyId, fraction } = command.payload;
      controlsOf(sim, bodyId).legsCommand(fraction);
    },
    'gridfin.set': (command, sim) => {
      const { bodyId, finId, angleRad } = command.payload;
      controlsOf(sim, bodyId).finCommand(finId, angleRad);
    },
    'rcs.set': (command, sim) => {
      const { bodyId, thrusterId, duty } = command.payload;
      controlsOf(sim, bodyId).rcsCommand(thrusterId, duty);
    },
  });

  return model;
}

function controlsOf(sim, bodyId) {
  let body;
  try {
    body = getBody(sim.state, bodyId);
  } catch {
    failCommand('unknown_body', 'bodyId', `no body "${String(bodyId)}"`);
  }
  if (!body.controls) failCommand('no_controls', 'bodyId', `body "${body.id}" has no control hardware`);
  return body.controls;
}

/** Attach a control model to a body; the core reads `body.controls` when assembling forces. */
export function attachControls(body, options) {
  if (!body.assembly) throw new Error(`attachControls: body "${body.id}" has no assembly`);
  const model = createControls({ assembly: body.assembly, ...options });
  body.controls = model;
  body.legsDeploy = model.legsDeploy;
  return model;
}

/** Step every body's control actuators; use as an `actuators` hook (after propulsion). */
export function controlsHook(sim) {
  for (const body of sim.state.bodies.values()) if (body.controls) body.controls.actuate(sim, body);
}
