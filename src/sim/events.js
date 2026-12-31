/**
 * Event log and S12 flight-event detection.
 *
 * Events are tick-stamped facts about the run (Plan 4.8): ignition, liftoff, max-Q, MECO,
 * staging conditions, apogee, entry interface, touchdown, anomalies. The log is append-only and
 * deterministic; core.js records command consequences (ignition / shutdown / MECO / liftoff)
 * and an EventSystem samples the trajectory once per tick for the physics events.
 *
 * Types are open-ended so later milestones can add contact, separation and failure events
 * without changing the log contract, but the canonical names live in EVENT_TYPES.
 */

import { SECONDS } from '../config/constants.js';
import { ecefToGeodetic, earthRotationAngle, eciToEcef } from '../frames/frames.js';
import { atmosphere, createAtmosphereState } from '../world/atmosphere-us76.js';
import { airVelocityEci, createWind, windAt, windEnuToEcef } from '../world/wind.js';

export const EVENT_TYPES = Object.freeze([
  'ignition',
  'shutdown',
  'meco',
  'liftoff',
  'max-q',
  'apogee',
  'entry-interface',
  'sea-level-crossing',
  'touchdown',
  'staging-conditions',
  'separation',
  'fairing-split',
  'parachute-deploy',
  'clamp-release',
  'legs-deploy',
  'fin-deflect',
  'fin-deploy',
  'rcs-fire',
  'landed',
  'crash',
  'tip-over',
  'splashdown',
  'cheat',
  'anomaly',
]);

export const EVENT_SEVERITIES = Object.freeze(['debug', 'info', 'warning', 'error', 'critical']);

/** Provisional detection thresholds. Not performance values; scripts may override all of them. */
export const EVENT_DEFAULTS = Object.freeze({
  maxQMinPa: 1000,
  maxQDropFraction: 0.02,
  apogeeMinAltitudeM: 1000,
  entryInterfaceAltitudeM: 100000,
  touchdownAltitudeM: 0,
  stagingAltitudeM: 60000,
  stagingSpeedMps: 2000,
  liftoffMinVerticalSpeedMps: 0.5,
});

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);

export class EventError extends Error {
  constructor(code, path, message) {
    super(`${path}: ${message}`);
    this.name = 'EventError';
    this.code = code;
    this.path = path;
  }
}

const fail = (code, path, message) => {
  throw new EventError(code, path, message);
};

function deepFreezeCopy(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return Object.freeze(value.map(deepFreezeCopy));
  const out = {};
  for (const [key, child] of Object.entries(value)) out[key] = deepFreezeCopy(child);
  return Object.freeze(out);
}

/** Append-only, deterministic event log. */
export class EventLog {
  #events = [];
  #tick = 0;

  get length() { return this.#events.length; }
  get tick() { return this.#tick; }

  /** Set the tick used when a record omits one. Core.js always passes its own tick. */
  setTick(tick) {
    if (!Number.isSafeInteger(tick) || tick < 0) fail('bad_tick', 'tick', `must be a non-negative safe integer, got ${String(tick)}`);
    this.#tick = tick;
    return this;
  }

  /**
   * Record one event.
   * @param {string} type
   * @param {{tick?:number, severity?:string, message?:string, data?:object}} [fields]
   */
  record(type, fields = {}) {
    if (typeof type !== 'string' || type.length === 0) fail('bad_type', 'type', `must be a non-empty string, got ${String(type)}`);
    if (!isObject(fields)) fail('bad_event', 'fields', 'must be an object');
    const tick = fields.tick === undefined ? this.#tick : fields.tick;
    if (!Number.isSafeInteger(tick) || tick < 0) fail('bad_tick', 'tick', `must be a non-negative safe integer, got ${String(tick)}`);
    const severity = fields.severity ?? 'info';
    if (!EVENT_SEVERITIES.includes(severity)) fail('bad_severity', 'severity', `must be one of ${EVENT_SEVERITIES.join(', ')}, got ${String(severity)}`);
    const event = Object.freeze({
      tick,
      timeS: SECONDS(tick),
      type,
      severity,
      message: fields.message === undefined ? type : String(fields.message),
      data: fields.data === undefined ? null : deepFreezeCopy(fields.data),
    });
    this.#events.push(event);
    this.#tick = tick;
    return event;
  }

  /** Alias accepting a whole event object ({type, tick, ...}). */
  push(event) {
    if (!isObject(event)) fail('bad_event', 'event', 'must be an object');
    const { type, ...fields } = event;
    return this.record(type, fields);
  }

  list({ type = null, sinceTick = null } = {}) {
    return Object.freeze(this.#events.filter((event) => (type === null || event.type === type) && (sinceTick === null || event.tick >= sinceTick)));
  }

  latest(type = null) {
    for (let i = this.#events.length - 1; i >= 0; i -= 1) {
      if (type === null || this.#events[i].type === type) return this.#events[i];
    }
    return null;
  }

  /** Frozen shallow slice by append order (for "events added this tick"). */
  slice(start = 0, end = this.#events.length) {
    return Object.freeze(this.#events.slice(start, end));
  }

  has(type) { return this.latest(type) !== null; }
  count(type = null) { return this.list({ type }).length; }

  clear() {
    this.#events = [];
    this.#tick = 0;
    return this;
  }

  toJSON() { return this.#events.map((event) => ({ ...event, data: event.data === null ? null : deepFreezeCopy(event.data) })); }
  exportJSON() { return JSON.stringify(this.toJSON()); }

  /** S15: plain JSON-safe state for a snapshot (append order, tick cursor and every event). */
  exportState() {
    return { tick: this.#tick, events: this.toJSON() };
  }

  /** S15: replace the log from an `exportState()` payload. */
  importState(snap) {
    if (!isObject(snap) || !Array.isArray(snap.events)) fail('bad_snapshot', 'events', 'must be { tick, events: [] }');
    this.#events = [];
    this.#tick = 0;
    for (const event of snap.events) {
      if (!isObject(event) || typeof event.type !== 'string') fail('bad_snapshot', 'events[]', 'each event needs a type');
      this.record(event.type, {
        tick: event.tick,
        severity: event.severity,
        message: event.message,
        data: event.data === null || event.data === undefined ? undefined : event.data,
      });
    }
    if (snap.tick !== undefined) this.setTick(snap.tick);
    return this;
  }
}

export function createEventLog(options = {}) { return new EventLog(options); }

/**
 * Measure one body for event detection. No state is changed.
 * @returns {{altitudeM:number, speedMps:number, verticalSpeedMps:number, dynamicPressurePa:number, densityKgM3:number, pressurePa:number}}
 */
export function measureBody(sim, body, scratch = null) {
  const s = scratch ?? { rEcef: new Float64Array(3), lla: new Float64Array(3), windEnu: new Float64Array(3), windEcef: new Float64Array(3), vAir: new Float64Array(3), atm: createAtmosphereState() };
  const theta = earthRotationAngle(sim.state.tick, sim.state.theta0);
  eciToEcef(s.rEcef, body.r, theta);
  ecefToGeodetic(s.lla, s.rEcef);
  const altitude = s.lla[2];
  atmosphere(s.atm, altitude, sim.config?.deltaT ?? 0);
  const wind = sim.config?.wind ?? createWind();
  windAt(s.windEnu, wind, altitude, SECONDS(sim.state.tick));
  windEnuToEcef(s.windEcef, s.windEnu, s.lla[0], s.lla[1]);
  airVelocityEci(s.vAir, s.rEcef, s.windEcef, theta);
  const vx = body.v[0] - s.vAir[0];
  const vy = body.v[1] - s.vAir[1];
  const vz = body.v[2] - s.vAir[2];
  const relSpeed = Math.hypot(vx, vy, vz);
  // G10: vertical speed is the exact time derivative of the WGS84 altitude, i.e. v . Up where Up
  // is the geodetic (ellipsoid-normal) unit vector in ECI. The old geocentric radial projection
  // differed by up to ~0.2 deg of latitude.
  const lat = s.lla[0];
  const lonEci = s.lla[1] + theta;
  const cl = Math.cos(lat);
  const upX = cl * Math.cos(lonEci);
  const upY = cl * Math.sin(lonEci);
  const upZ = Math.sin(lat);
  const vertical = body.v[0] * upX + body.v[1] * upY + body.v[2] * upZ;
  return Object.freeze({
    altitudeM: altitude,
    speedMps: Math.hypot(body.v[0], body.v[1], body.v[2]),
    verticalSpeedMps: vertical,
    dynamicPressurePa: 0.5 * s.atm.rho * relSpeed * relSpeed,
    densityKgM3: s.atm.rho,
    pressurePa: s.atm.p,
  });
}

/**
 * Per-tick physics event detector.
 *
 * It never guesses at separations (S13) and never changes the state. It records:
 *   max-q              once, after dynamic pressure has clearly fallen from its peak
 *   apogee             vertical speed crosses zero above a minimum altitude
 *   entry-interface    descending through the configured altitude
 *   sea-level-crossing descending through the ground altitude (touchdown is ContactTracker-only)
 *   staging-conditions altitude and inertial speed both reach the configured staging gates
 *   S14 adds the contact outcome events (touchdown / landed / crash / tip-over / splashdown),
 *   recorded by the session's contact tracker rather than the altitude gates above.
 */
export class EventSystem {
  #log;
  #options;
  #bodies = new Map();
  #scratch;

  constructor(options = {}) {
    if (!isObject(options)) fail('bad_option', 'options', 'must be an object');
    this.#log = options.log ?? createEventLog();
    const staging = options.staging ?? {};
    this.#options = deepFreezeCopy({
      maxQMinPa: options.maxQMinPa ?? EVENT_DEFAULTS.maxQMinPa,
      maxQDropFraction: options.maxQDropFraction ?? EVENT_DEFAULTS.maxQDropFraction,
      apogeeMinAltitudeM: options.apogeeMinAltitudeM ?? EVENT_DEFAULTS.apogeeMinAltitudeM,
      entryInterfaceAltitudeM: options.entryInterfaceAltitudeM ?? EVENT_DEFAULTS.entryInterfaceAltitudeM,
      touchdownAltitudeM: options.touchdownAltitudeM ?? EVENT_DEFAULTS.touchdownAltitudeM,
      stagingAltitudeM: staging.altitudeM ?? options.stagingAltitudeM ?? EVENT_DEFAULTS.stagingAltitudeM,
      stagingSpeedMps: staging.speedMps ?? options.stagingSpeedMps ?? EVENT_DEFAULTS.stagingSpeedMps,
      liftoffMinVerticalSpeedMps: options.liftoffMinVerticalSpeedMps ?? EVENT_DEFAULTS.liftoffMinVerticalSpeedMps,
    });
    this.#scratch = {
      rEcef: new Float64Array(3),
      lla: new Float64Array(3),
      windEnu: new Float64Array(3),
      windEcef: new Float64Array(3),
      vAir: new Float64Array(3),
      atm: createAtmosphereState(),
    };
  }

  get log() { return this.#log; }
  get options() { return this.#options; }

  /** Measure every body and append any newly crossed events. Returns the events added this tick. */
  update(sim) {
    const before = this.#log.length;
    for (const body of sim.state.bodies.values()) this.#updateBody(sim, body);
    return this.#log.slice(before);
  }

  #stateFor(bodyId) {
    let state = this.#bodies.get(bodyId);
    if (!state) {
      state = {
        previous: null,
        maxQ: 0,
        maxQEvent: null,
        maxQLogged: false,
        apogeeLogged: false,
        entryLogged: false,
        touchdownLogged: false,
        stagingLogged: false,
        liftoffLogged: false,
      };
      this.#bodies.set(bodyId, state);
    }
    return state;
  }

  #record(type, tick, data, message, severity = 'info') {
    return this.#log.record(type, { tick, data, message, severity });
  }

  #updateBody(sim, body) {
    const tick = sim.state.tick;
    const now = measureBody(sim, body, this.#scratch);
    const state = this.#stateFor(body.id);
    const previous = state.previous;

    if (now.dynamicPressurePa > state.maxQ) {
      state.maxQ = now.dynamicPressurePa;
      state.maxQEvent = { tick, altitudeM: now.altitudeM, speedMps: now.speedMps };
    } else if (!state.maxQLogged && state.maxQ >= this.#options.maxQMinPa && now.dynamicPressurePa < state.maxQ * (1 - this.#options.maxQDropFraction)) {
      state.maxQLogged = true;
      this.#record('max-q', tick, { bodyId: body.id, ...state.maxQEvent, dynamicPressurePa: state.maxQ }, 'maximum dynamic pressure', 'info');
    }

    if (!state.liftoffLogged && !body.constraint && now.verticalSpeedMps >= this.#options.liftoffMinVerticalSpeedMps) {
      state.liftoffLogged = true;
      this.#record('liftoff', tick, { bodyId: body.id, altitudeM: now.altitudeM, verticalSpeedMps: now.verticalSpeedMps }, 'liftoff', 'info');
    }

    if (previous) {
      if (!state.apogeeLogged && previous.verticalSpeedMps > 0 && now.verticalSpeedMps <= 0 && now.altitudeM > this.#options.apogeeMinAltitudeM) {
        state.apogeeLogged = true;
        this.#record('apogee', tick, { bodyId: body.id, altitudeM: now.altitudeM, speedMps: now.speedMps }, 'apogee', 'info');
      }
      if (!state.entryLogged && previous.altitudeM > this.#options.entryInterfaceAltitudeM && now.altitudeM <= this.#options.entryInterfaceAltitudeM) {
        state.entryLogged = true;
        this.#record('entry-interface', tick, { bodyId: body.id, altitudeM: now.altitudeM, verticalSpeedMps: now.verticalSpeedMps }, 'entry interface', 'info');
      }
      if (!state.touchdownLogged && previous.altitudeM > this.#options.touchdownAltitudeM && now.altitudeM <= this.#options.touchdownAltitudeM) {
        state.touchdownLogged = true;
        this.#record('sea-level-crossing', tick, { bodyId: body.id, altitudeM: now.altitudeM, verticalSpeedMps: now.verticalSpeedMps }, 'sea-level altitude crossing', 'info');
      }
    }

    if (!state.stagingLogged && now.altitudeM >= this.#options.stagingAltitudeM && now.speedMps >= this.#options.stagingSpeedMps) {
      state.stagingLogged = true;
      this.#record('staging-conditions', tick, {
        bodyId: body.id,
        altitudeM: now.altitudeM,
        speedMps: now.speedMps,
        targetAltitudeM: this.#options.stagingAltitudeM,
        targetSpeedMps: this.#options.stagingSpeedMps,
      }, 'staging conditions reached', 'info');
    }

    state.previous = now;
  }

  /**
   * Transfer flight-phase latches to a newly separated child body so ascent milestones
   * (liftoff, max-Q, staging-conditions) never re-fire on the upper stage or fairing, while
   * per-body trajectory milestones (apogee, entry-interface, sea-level-crossing) remain active.
   */
  inheritBody(parentId, childId) {
    const parent = this.#bodies.get(parentId);
    if (!parent) return;
    const child = this.#stateFor(childId);
    child.previous = parent.previous ? { ...parent.previous } : null;
    child.maxQ = parent.maxQ;
    child.maxQEvent = parent.maxQEvent ? { ...parent.maxQEvent } : null;
    child.maxQLogged = parent.maxQLogged;
    child.liftoffLogged = parent.liftoffLogged;
    child.stagingLogged = parent.stagingLogged;
    child.apogeeLogged = false;
    child.entryLogged = false;
    child.touchdownLogged = false;
  }

  /** S15: per-body latch state plus the underlying event log. */
  exportState() {
    const bodies = {};
    for (const [id, state] of this.#bodies) {
      bodies[id] = {
        previous: state.previous ? { ...state.previous } : null,
        maxQ: state.maxQ,
        maxQEvent: state.maxQEvent ? { ...state.maxQEvent } : null,
        maxQLogged: state.maxQLogged,
        apogeeLogged: state.apogeeLogged,
        entryLogged: state.entryLogged,
        touchdownLogged: state.touchdownLogged,
        stagingLogged: state.stagingLogged,
        liftoffLogged: state.liftoffLogged,
      };
    }
    return { log: this.#log.exportState(), bodies };
  }

  /** S15: restore per-body latches and the event log from `exportState()`. */
  importState(snap) {
    if (!isObject(snap) || !isObject(snap.log) || !isObject(snap.bodies)) fail('bad_snapshot', 'events', 'must be { log, bodies }');
    this.#log.importState(snap.log);
    this.#bodies.clear();
    for (const [id, body] of Object.entries(snap.bodies)) {
      this.#bodies.set(id, {
        previous: body.previous ? { ...body.previous } : null,
        maxQ: body.maxQ ?? 0,
        maxQEvent: body.maxQEvent ? { ...body.maxQEvent } : null,
        maxQLogged: body.maxQLogged === true,
        apogeeLogged: body.apogeeLogged === true,
        entryLogged: body.entryLogged === true,
        touchdownLogged: body.touchdownLogged === true,
        stagingLogged: body.stagingLogged === true,
        liftoffLogged: body.liftoffLogged === true,
      });
    }
    return this;
  }
}

export function createEventSystem(options = {}) { return new EventSystem(options); }
