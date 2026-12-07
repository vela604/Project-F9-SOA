// Browser-side simulation world (S18, Plan §9.2).
//
// The Node runner reads JSON with node:fs; a browser cannot. This module builds the same world from
// already-parsed data: vehicle assembly, propellant feed, propulsion plant, control hardware, ground
// contact, command bus, event log, recorder, scenario, cheat API and quicksave store. It is headless
// (no DOM, no fetch), so the sim-full page and the Node tests construct exactly the same world.
//
// The wiring follows `createScenarioWorld` in runner-node.js; that runner remains the reference for
// CLI runs. Recorder rows, command log and event log are the only outputs the UI reads.

import { earthRotationAngle, siteToEci, siteToEciVelocity } from '../frames/frames.js';
import { createWind } from '../world/wind.js';
import { buildVehicle } from '../vehicle/stack-builder.js';
import { wirePropellantFeed } from '../vehicle/feed-binding.js';
import { createAeroBinding } from '../sim/aero-binding.js';
import { attachContact } from '../sim/contact.js';
import { attachControls, controlsHook } from '../sim/controls.js';
import { createCommandBus } from '../sim/bus.js';
import { coreCommandHandlers, createSimulation, flightState, stepSimulation } from '../sim/core.js';
import { createEventLog } from '../sim/events.js';
import { createPropulsion } from '../sim/propulsion.js';
import { createRecorder, flightChannels } from '../sim/recorder.js';
import { createSeparationController } from '../sim/separation.js';
import { applyScenario } from '../sim/scenarios.js';
import { createCheat } from '../sim/cheat.js';
import { busContributor, controlsContributor, createQuicksave, eventsContributor, feedContributor, propulsionContributor } from '../sim/snapshot.js';
import { addBody, createBody, createSimState, getBody } from '../sim/state.js';

const isRegistry = (value) => value && typeof value.get === 'function' && Array.isArray(value.sites?? null ?? undefined) === false && typeof value.has === 'function';

/**
 * @param {object} options
 * @param {object} options.data            parsed data/vehicles/f9-vehicles.json (or a fleet stack document)
 * @param {object[]} [options.structures]  structure definitions (default: data.structureDefinitions)
 * @param {object} options.sites           sites registry from createSitesRegistry()
 * @param {string} [options.vehicleId='f9b5']
 * @param {string} [options.siteId='launch-f9-fl']
 * @param {string} [options.scenarioId='pad']
 * @param {number} [options.theta0=0]
 * @param {number|null} [options.fuelFraction]
 * @param {number|null} [options.legs]
 * @param {object|null} [options.wind]     createWind() config
 * @param {number} [options.deltaT=0]
 * @param {number} [options.padHeightM=0]  deck height a held vehicle stands on [m]
 * @param {boolean} [options.j2=true]
 * @param {number|null} [options.recorderRateHz]
 */
export function createSimWorld({
  data,
  structures = null,
  sites,
  vehicleId = 'f9b5',
  siteId = 'launch-f9-fl',
  scenarioId = 'pad',
  theta0 = 0,
  fuelFraction = null,
  legs = null,
  wind = null,
  deltaT = 0,
  padHeightM = 0,
  j2 = true,
  recorderRateHz = null,
} = {}) {
  if (!data || !Array.isArray(data.vehicles)) throw new TypeError('createSimWorld: data must be the parsed vehicle data');
  if (!sites || typeof sites.get !== 'function' || typeof sites.has !== 'function') {
    throw new TypeError('createSimWorld: sites must be a sites registry');
  }
  if (!sites.has(siteId)) throw new RangeError(`createSimWorld: no site "${String(siteId)}"`);
  if (!Number.isFinite(theta0)) throw new RangeError('createSimWorld: theta0 must be finite');

  const built = buildVehicle(data, vehicleId, { structureDefinitions: structures ?? data.structureDefinitions ?? [] });
  const siteEntry = sites.get(siteId);
  const site = Object.freeze({ ...siteEntry.frame, id: siteEntry.id });

  const theta = earthRotationAngle(0, theta0);
  const r = siteToEci(new Float64Array(3), site, new Float64Array(3), theta);
  const v = siteToEciVelocity(new Float64Array(3), site, new Float64Array(3), new Float64Array(3), theta);
  const state = createSimState({ theta0 });
  const body = createBody({ id: vehicleId, assembly: built.assembly, r, v });
  addBody(state, body);

  const wiring = wirePropellantFeed(built.assembly);
  const plant = createPropulsion({ feed: wiring.feed });
  const separation = createSeparationController({ feed: wiring.feed, plant });
  const controls = attachControls(body, { legsInitial: 0 });
  // A launch pad holds the vehicle on its mount, not on the contact surface: attaching the flat
  // ground patch there would put the engine exits below the deck and emit a spurious crash the
  // moment the clamps release. Return/landing sites keep the contact model.
  const contact = siteEntry.type === 'launchPad'
    ? null
    : attachContact(body, { site, siteId, surface: siteEntry.type, deploy: () => body.legsDeploy });
  const events = createEventLog();
  const bus = createCommandBus({ handlers: { ...coreCommandHandlers(), ...plant.handlers, ...controls.handlers, ...separation.handlers } });
  const recorder = createRecorder({
    channels: flightChannels(),
    ...(recorderRateHz ? { rateHz: recorderRateHz } : {}),
  });
  const sim = createSimulation({
    state,
    j2,
    deltaT,
    wind: wind ? createWind(wind) : null,
    aero: createAeroBinding(),
    events,
    engineInput: plant.throttle,
    engineGimbal: plant.gimbal,
    hooks: {
      commands: bus.dispatch,
      actuators: [(each) => plant.actuators(each), controlsHook],
      feed: plant.feedTick,
      recorder: recorder.sample,
    },
  });
  const scenario = applyScenario(sim, scenarioId, { bodyId: vehicleId, site, feed: wiring.feed, fuelFraction, legs, padHeightM });

  const cheat = createCheat(sim, { plant, feed: wiring.feed, events, bus });
  const quicksave = createQuicksave(sim, {
    contributors: [
      propulsionContributor(plant),
      feedContributor(wiring.feed),
      controlsContributor(),
      busContributor(bus),
      eventsContributor(events),
    ],
    resolveSite: (id) => {
      if (!sites.has(id)) {
        throw new RangeError(`createSimWorld: cannot restore pad hold at unknown site "${String(id)}"`);
      }
      const entry = sites.get(id);
      return Object.freeze({ ...entry.frame, id: entry.id });
    },
  });

  return Object.freeze({
    sim,
    state,
    body,
    built,
    site,
    siteEntry,
    sites,
    data,
    vehicleId,
    siteId,
    feed: wiring.feed,
    plant,
    separation,
    controls,
    contact,
    bus,
    events,
    recorder,
    cheat,
    quicksave,
    scenario,
    wind: wind ?? null,

    /** Every body, including separated ones (a live Map). */
    bodies: () => state.bodies,
    bodyFor(bodyId) {
      return getBody(state, bodyId);
    },
    /** Flight numbers of one body (default: the original vehicle body). */
    flight(bodyId = null) {
      return flightState(sim, getBody(state, bodyId ?? vehicleId));
    },
    /** Advance whole fixed ticks; returns the new tick. */
    step(ticks = 1) {
      if (!Number.isSafeInteger(ticks) || ticks < 0) throw new RangeError(`simWorld.step: ticks must be a non-negative integer, got ${String(ticks)}`);
      for (let index = 0; index < ticks; index += 1) stepSimulation(sim);
      return state.tick;
    },
  });
}

/** Convenience: a sites registry is recognised for the error message above. */
export function isSitesRegistry(value) {
  return isRegistry(value);
}
