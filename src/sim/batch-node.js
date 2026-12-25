/**
 * ZADS-5E (B7 / D4, D5, D7): headless Monte-Carlo batch runner (Node only).
 *
 * Each seed builds a fresh deterministic scenario from the same run manifest and advances the
 * fixed-tick core. Recorders in batch runs are disabled (maxSamples: 0) or bounded when asked.
 * Results are plain, frozen and deterministic: the same manifest + seed reproduces the same
 * stateHash and fullStateHash bit-for-bit.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { SIM_HZ } from '../config/constants.js';
import { createSitesRegistry } from '../world/sites.js';
import { createSimulation, stepSimulation } from './core.js';
import { createRunManifest } from './manifest.js';
import { createRecorder } from './recorder.js';
import { createScenario } from './scenarios.js';
import { hashState } from './state.js';

const VEHICLES_FILE = fileURLToPath(new URL('../../data/vehicles/f9-vehicles.json', import.meta.url));
const STRUCTURES_FILE = fileURLToPath(new URL('../../data/parts/f9b5-structures.json', import.meta.url));
const SITES_FILE = fileURLToPath(new URL('../../data/sites.json', import.meta.url));

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function loadDefaults() {
  const vehicles = JSON.parse(readFileSync(VEHICLES_FILE, 'utf8'));
  const structures = JSON.parse(readFileSync(STRUCTURES_FILE, 'utf8')).parts;
  const sites = createSitesRegistry(JSON.parse(readFileSync(SITES_FILE, 'utf8')));
  return { data: { vehicles, structures }, sites };
}

function windOption(manifest, seed) {
  if (!manifest || !isObject(manifest.wind)) return undefined;
  const w = manifest.wind;
  return {
    mode: w.mode,
    seed,
    gustScale: w.gustScale,
    baseSpeedMps: w.baseSpeedMps,
    directionRad: w.directionRad,
    steady: { speed: w.baseSpeedMps, from: w.directionRad },
    ...(w.profile ? { profile: w.profile } : {}),
    ...(w.gust ? { gust: w.gust } : {}),
    ...(w.shear ? { shear: w.shear } : {}),
  };
}

function evaluateMetrics(metrics, session, context) {
  if (metrics === null || metrics === undefined) return null;
  if (typeof metrics === 'function') return metrics(session, context);
  if (isObject(metrics)) {
    const out = {};
    for (const [key, getter] of Object.entries(metrics)) {
      out[key] = typeof getter === 'function' ? getter(session, context) : getter;
    }
    return out;
  }
  return null;
}

/**
 * Run a deterministic headless batch.
 * @param {object} [options]
 * @returns {ReadonlyArray<Readonly<{seed:number, manifestHash:string|null, stateHash:string,
 *   fullStateHash:string, tick:number, outcome:string, metrics:any}>>}
 */
export function runBatch(options = {}) {
  if (!isObject(options)) throw new TypeError('runBatch: options must be an object');
  const {
    manifest = null,
    seeds = [0],
    scenarioId = manifest?.scenarioId ?? 'pad-ready',
    vehicleId = manifest?.vehicleId ?? 'f9b5',
    gncFactory = null,
    stopWhen = null,
    maxTicks = SIM_HZ,
    metrics = null,
    record = false,
    maxSamples = 0,
    data = null,
    sites = null,
    wind = undefined,
    dispersions = undefined,
    hardwareOverrides = undefined,
  } = options;
  if (!Array.isArray(seeds)) throw new TypeError('runBatch: seeds must be an array');
  if (!Number.isSafeInteger(maxTicks) || maxTicks < 0) throw new RangeError('runBatch: maxTicks must be a non-negative integer');
  if (gncFactory !== null && typeof gncFactory !== 'function') throw new TypeError('runBatch: gncFactory must be a function or null');
  if (stopWhen !== null && typeof stopWhen !== 'function') throw new TypeError('runBatch: stopWhen must be a function or null');
  if (record && maxSamples !== 0 && (!Number.isSafeInteger(maxSamples) || maxSamples < 0)) {
    throw new RangeError('runBatch: maxSamples must be a non-negative integer');
  }

  let defaults = null;
  const getDefaults = () => {
    if (!defaults) defaults = loadDefaults();
    return defaults;
  };
  const vehicleData = data ?? getDefaults().data;
  const sitesRegistry = sites ?? getDefaults().sites;
  const baseManifest = manifest && isObject(manifest) && typeof manifest.hash === 'string'
    ? manifest
    : createRunManifest({
      scenarioId,
      vehicleId,
      ...(wind !== undefined ? { wind } : {}),
      ...(dispersions !== undefined ? { dispersions } : {}),
      ...(hardwareOverrides !== undefined ? { hardwareOverrides } : {}),
      ...(manifest && isObject(manifest) ? manifest : {}),
    });

  const results = [];
  for (const seed of seeds) {
    if (!Number.isFinite(seed)) throw new RangeError('runBatch: each seed must be finite');
    const recorder = createRecorder({ maxSamples: record ? (maxSamples || null) : 0 });
    const sc = createScenario(scenarioId, {
      data: vehicleData,
      sites: sitesRegistry,
      vehicleId,
      theta0: baseManifest.theta0,
      ...(Number.isFinite(baseManifest.epochJd) ? { jd0: baseManifest.epochJd } : {}),
      wind: windOption(baseManifest, seed),
      deltaT: baseManifest.deltaT,
      j2: baseManifest.j2,
      dispersions: baseManifest.dispersions,
      hardwareOverrides: baseManifest.hardwareSpecs,
      faults: baseManifest.faults,
      assumptions: baseManifest.assumptions,
      recorder,
    });

    if (typeof gncFactory === 'function') {
      sc.session.setGncFactory(gncFactory);
      const created = gncFactory(sc.body.id, sc.body.role ?? 'booster', sc.session.effectorDescriptor(sc.body.id));
      const instance = created && typeof created.step === 'function' ? created : created?.instance;
      if (instance && typeof instance.step === 'function') {
        sc.session.registerGnc(sc.body.id, instance, created?.options ?? created?.opts ?? {});
      }
    }

    let stopped = false;
    const startTick = sc.sim.state.tick;
    const targetTick = startTick + maxTicks;
    while (sc.sim.state.tick < targetTick) {
      if (typeof stopWhen === 'function' && stopWhen(sc.session)) {
        stopped = true;
        break;
      }
      stepSimulation(sc.sim);
    }
    if (!stopped && typeof stopWhen === 'function' && stopWhen(sc.session)) stopped = true;

    const outcome = stopped ? 'stopped' : 'completed';
    const stateHash = hashState(sc.sim.state);
    const fullStateHash = sc.session.fullStateHash();
    const context = Object.freeze({
      seed,
      scenarioId,
      vehicleId,
      tick: sc.sim.state.tick,
      outcome,
      scenario: sc,
      session: sc.session,
      sim: sc.sim,
    });
    const metricsValue = evaluateMetrics(metrics, sc.session, context);
    results.push(Object.freeze({
      seed,
      manifestHash: sc.manifest?.hash ?? baseManifest.hash ?? null,
      stateHash,
      fullStateHash,
      tick: sc.sim.state.tick,
      outcome,
      metrics: metricsValue,
    }));
  }
  return Object.freeze(results);
}
