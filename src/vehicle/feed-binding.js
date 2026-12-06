// Vehicle -> propellant feed wiring (S12). Reconciles the S10 stack builder's tank holders and
// engine capabilities with the S08b feed system (the reconciliation S10/S11 left open).
//
// Nothing here knows a vehicle, part or engine id. It walks the assembly once:
//   * a part with `capabilities.propellantTank` becomes a feed tank (domain = its stage tag);
//   * a part with `capabilities.resolvedEngine` becomes a feed engine (same domain);
//   * every engine is routed to every tank of its own stage/domain that holds a component of the
//     engine's own propellant. No route ever crosses a stage boundary, so crossfeed stays off.
//   * each tank's assembly mass provider is replaced by the feed's live tank state, and the
//     pairing is registered with bindMassTarget so a committed draw invalidates the mass cache
//     transactionally.
//
// Liquid bipropellant engines only (the S08b contract). An engine whose catalog record is not a
// liquid bipropellant with a machine-readable propellant id is skipped and reported, never guessed.
//
// O/F policy: when the engine record does not establish an overall mixture ratio (e.g. Merlin 1D,
// whose design O/F is unverified in the S07 record), the engine is registered with the S08b
// explicit opt-in `mixtureRatio: { source: 'propellant-reference' }`. That uses the propellant
// catalog's named overall-engine reference value, is reported by the feed as
// `mixtureRatioSource: 'propellant-reference'`, and is never applied to a record that does
// establish its own ratio. Pass `fallbackMixtureRatio: null` to refuse such engines instead.

import { createFeedSystem } from './feed.js';
import { getEngine } from '../parts/engines.js';

export class FeedBindingError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'FeedBindingError';
    this.code = code;
  }
}
const fail = (code, message) => {
  throw new FeedBindingError(code, message);
};

const stageDomain = (part) => {
  const stage = part.capabilities?.stage;
  if (typeof stage !== 'string' || stage.length === 0) {
    fail('no_stage', `part "${part.id}" has no stage tag; feed domains need one`);
  }
  return stage;
};

/**
 * @param {object} assembly        a built S10 assembly
 * @param {{crossfeed?: boolean}} [options]
 * @returns {{feed: object, tankIds: string[], engineIds: string[], skippedEngineIds: string[]}}
 */
export function wirePropellantFeed(assembly, { crossfeed = false, fallbackMixtureRatio = 'propellant-reference' } = {}) {
  if (fallbackMixtureRatio !== null && fallbackMixtureRatio !== 'propellant-reference') {
    throw new TypeError("wirePropellantFeed: fallbackMixtureRatio must be 'propellant-reference' or null");
  }
  if (!assembly || typeof assembly.nodes?.values !== 'function') {
    throw new TypeError('wirePropellantFeed: needs a vehicle assembly');
  }
  const feed = createFeedSystem({ crossfeed });
  const tanks = [];
  const engines = [];
  const skippedEngineIds = [];

  for (const part of assembly.nodes.values()) {
    if (part.capabilities?.propellantTank) tanks.push(part);
    else if (part.capabilities?.resolvedEngine) engines.push(part);
  }
  if (tanks.length === 0 || engines.length === 0) {
    fail('nothing_to_wire', `assembly "${assembly.root?.id ?? '?'}" needs at least one tank and one engine`);
  }

  for (const part of tanks) {
    const holder = part.capabilities.propellantTank;
    if (!holder.tank || !holder.tank.propellant) fail('bad_tank', `part "${part.id}" has no tank definition`);
    feed.addTank({
      id: part.id,
      tank: holder.tank,
      domain: stageDomain(part),
      fuelMass: holder.masses?.fuelMass ?? 0,
      oxidizerMass: holder.masses?.oxidizerMass ?? 0,
    });
  }

  const routed = [];
  for (const part of engines) {
    const resolved = part.capabilities.resolvedEngine;
    const record = getEngine(resolved.id);
    const propellantId = record?.propellantId;
    if (record?.kind !== 'liquid-bipropellant' || typeof propellantId !== 'string') {
      skippedEngineIds.push(part.id); // cold gas / mono-propellant: outside this liquid feed
      continue;
    }
    const mixtureRatio = resolved.mixtureRatio === null ? (fallbackMixtureRatio === 'propellant-reference' ? { source: 'propellant-reference' } : undefined) : undefined;
    if (resolved.mixtureRatio === null && mixtureRatio === undefined) {
      fail('no_mixture_ratio', `engine "${part.id}" has no established overall O/F and the propellant-reference fallback is disabled`);
    }
    feed.addEngine({ id: part.id, engine: resolved, domain: stageDomain(part), ...(mixtureRatio ? { mixtureRatio } : {}) });
    routed.push({ part, propellantId });
  }
  if (routed.length === 0) fail('no_liquid_engines', 'the assembly has no liquid-bipropellant engine to route');

  for (const { part, propellantId } of routed) {
    for (const tankPart of tanks) {
      const holder = tankPart.capabilities.propellantTank;
      if (stageDomain(tankPart) !== stageDomain(part)) continue;
      if (holder.tank.propellant.id !== propellantId) continue;
      for (const entry of holder.tank.contents) {
        feed.addRoute({ tankId: tankPart.id, engineId: part.id, component: entry.component });
      }
    }
  }

  for (const part of tanks) {
    assembly.setMassProvider(part.id, feed.massSource(part.id));
    feed.bindMassTarget(part.id, { assembly, partId: part.id });
  }

  const verdict = feed.validate();
  if (!verdict.ok) fail('invalid_feed', verdict.errors.map((e) => `${e.path}: ${e.message}`).join('; '));

  return {
    feed,
    tankIds: tanks.map((p) => p.id),
    engineIds: routed.map((r) => r.part.id),
    skippedEngineIds,
  };
}
