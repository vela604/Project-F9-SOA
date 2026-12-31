// Simulation Pro flight recorder and interpolated replay. Read-only over the live sim; no DOM work.
//
// The recorder keeps lightweight keyframes of what the renderer, telemetry and audio read. A replay
// frame is a facade with the same shapes as { sim, session, feed }, so those consumers run unchanged.
import { EARTH, SIM_HZ } from '../../src/config/constants.js';
import { flightEvents } from './sim-pro-report.js';

export const REPLAY_INTERVAL_S = 0.1;
export const REPLAY_MAX_S = 300;
/** A longer hole than this means the history is not one continuous flight, so it starts over. */
const MAX_GAP_S = 10;
const CLIP_LEAD_S = 4;
const CLIP_TAIL_S = 12;
const MIN_CLIP_S = 1;

const lerp = (a, b, t) => a + (b - a) * t;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const lerpArray = (a, b, t) => {
  const out = new Float64Array(a.length);
  for (let i = 0; i < a.length; i += 1) out[i] = lerp(a[i], b[i], t);
  return out;
};

/** Shortest-path spherical interpolation of two unit quaternions [w, x, y, z]. */
export function slerpQuat(a, b, t) {
  let dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  const sign = dot < 0 ? -1 : 1;
  dot = Math.min(1, Math.abs(dot));
  let wa = 1 - t;
  let wb = t;
  if (dot < 0.9995) {
    const angle = Math.acos(dot);
    const s = Math.sin(angle);
    wa = Math.sin((1 - t) * angle) / s;
    wb = Math.sin(t * angle) / s;
  }
  wb *= sign;
  const out = new Float64Array(4);
  for (let i = 0; i < 4; i += 1) out[i] = wa * a[i] + wb * b[i];
  const n = Math.hypot(out[0], out[1], out[2], out[3]) || 1;
  for (let i = 0; i < 4; i += 1) out[i] /= n;
  return out;
}

/**
 * Separation edits a body's assembly in place, so a keyframe cannot hold the live object. This view
 * keeps the same Part objects (no geometry is copied) with the membership and poses of its moment.
 */
function assemblyView(assembly) {
  const nodes = new Map(assembly.nodes);
  const poses = new Map();
  for (const id of nodes.keys()) poses.set(id, assembly.transformOf(id));
  return Object.freeze({
    root: assembly.root,
    nodes,
    revision: assembly.revision,
    size: nodes.size,
    has: (id) => nodes.has(id),
    get: (id) => nodes.get(id),
    transformOf: (id) => poses.get(id),
  });
}

export function createReplayRecorder({ intervalS = REPLAY_INTERVAL_S, maxSeconds = REPLAY_MAX_S } = {}) {
  const stepTicks = Math.max(1, Math.round(intervalS * SIM_HZ));
  const maxFrames = Math.ceil(maxSeconds / intervalS) + 1;
  let views = new WeakMap();
  let frames = [];
  let source = null; // live { sim, session }

  function reset() {
    frames = [];
    views = new WeakMap();
    source = null;
  }

  function viewOf(assembly) {
    if (!assembly) return null;
    let view = views.get(assembly);
    if (!view || view.size !== assembly.nodes.size || view.root !== assembly.root) {
      view = assemblyView(assembly);
      views.set(assembly, view);
    }
    return view;
  }

  function captureBody(sim, session, body) {
    const assembly = viewOf(body.assembly);
    const engines = new Map();
    let ambientPa = null;
    for (const partId of assembly?.nodes.keys() ?? []) {
      const control = session.controls?.get(partId);
      if (!control) continue;
      // Every engine on one body shares its ambient pressure; measure it once.
      ambientPa ??= session.ambientPressureFor?.(partId) ?? 0;
      const gimbal = session.gimbal?.(partId) ?? null;
      engines.set(partId, {
        control,
        phase: control.state?.phase ?? 'off',
        massFlowFraction: control.state?.massFlowFraction ?? 0,
        run: Boolean(control.command?.run),
        gimbalPitch: gimbal?.pitch ?? null,
        gimbalYaw: gimbal?.yaw ?? null,
        ambientPressurePa: ambientPa,
      });
    }
    const hardware = session.hardware?.get?.(body.id) ?? null;
    const layout = hardware?.rcsLayout?.() ?? null;
    return {
      id: body.id,
      role: body.role,
      r: Float64Array.from(body.r),
      v: Float64Array.from(body.v),
      q: Float64Array.from(body.q),
      w: Float64Array.from(body.w ?? [0, 0, 0]),
      comRoot: Float64Array.from(body.comRoot ?? [0, 0, 0]),
      mass: body.mass,
      massScale: body.massScale,
      inertia: body.inertia ? Float64Array.from(body.inertia) : undefined,
      constraint: body.constraint ?? null,
      assembly,
      engines,
      contact: session.contactStatus?.(body.id) ?? null,
      chute: session.chuteState?.(body.id) ?? null,
      legsDeploy: hardware?.legDeployFraction?.(body) ?? 0,
      finDeploy: hardware?.finDeployFraction?.(body) ?? null,
      finDeflections: session.finDeflections?.({ body }) ?? {},
      rcs: layout ? { layout, stationZ: hardware.rcsStationZ?.() ?? 0, duties: hardware.getRcsPendingDuties?.() ?? {} } : null,
    };
  }

  const topologyChanged = (sim, last) => {
    if (sim.state.bodies.size !== last.bodies.size) return true;
    for (const body of sim.state.bodies.values()) {
      const record = last.bodies.get(body.id);
      if (!record || (body.assembly && record.assembly?.size !== body.assembly.nodes.size)) return true;
    }
    return false;
  };

  /**
   * Record the live flight if at least one interval of sim time has passed. Driven by the tick, so a
   * paused sim adds nothing and fast-forward progress callbacks can feed it too.
   */
  function capture(sim, session, feed = null) {
    const tick = sim.state.tick;
    if (source && (source.sim !== sim || tick < frames.at(-1)?.tick)) reset();
    let last = frames.at(-1) ?? null;
    if (last && (tick - last.tick) / SIM_HZ > MAX_GAP_S) { reset(); last = null; }
    if (last && tick === last.tick) return false;
    if (last && tick - last.tick < stepTicks && !topologyChanged(sim, last)) return false;
    source = { sim, session };
    const bodies = new Map();
    for (const body of sim.state.bodies.values()) bodies.set(body.id, captureBody(sim, session, body));
    frames.push({
      tick,
      theta0: sim.state.theta0 ?? 0,
      timeS: tick / SIM_HZ,
      activeBodyId: session.activeBodyId ?? null,
      finsDeployed: Boolean(session.finsDeployed),
      engineDelivery: new Map(sim.engineDelivery ?? []),
      tanks: (feed?.snapshot?.().tanks ?? []).map((t) => ({
        id: t.id, tankTypeId: t.tankTypeId, domain: t.domain,
        propellantMassKg: t.propellantMassKg, totalMassKg: t.totalMassKg, fillFraction: t.fillFraction,
      })),
      bodies,
    });
    const oldest = tick - maxSeconds * SIM_HZ;
    while (frames.length > 2 && (frames[0].tick < oldest || frames.length > maxFrames)) frames.shift();
    return true;
  }

  function range() {
    if (frames.length < 2) return null;
    const startS = frames[0].timeS;
    const endS = frames.at(-1).timeS;
    return { startS, endS, durationS: endS - startS };
  }

  /** Index of the last keyframe at or before timeS. */
  function indexAt(timeS) {
    let lo = 0;
    let hi = frames.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (frames[mid].timeS <= timeS) lo = mid; else hi = mid - 1;
    }
    return lo;
  }

  /**
   * One body between two keyframes. Where staging falls inside the bracket the old stack is held
   * (coasting on its velocity) until the exact keyframe where the pieces exist, so nothing blends
   * between two different centres of mass.
   */
  function blendBody(a, b, alpha, dtS) {
    const held = !b || a.assembly !== b.assembly;
    if (held || alpha === 0) {
      const r = Float64Array.from(a.r);
      if (dtS > 0) for (let i = 0; i < 3; i += 1) r[i] += a.v[i] * dtS;
      return { ...a, r };
    }
    const engines = new Map();
    for (const [partId, e0] of a.engines) {
      const e1 = b.engines.get(partId) ?? e0;
      engines.set(partId, {
        ...e0,
        massFlowFraction: lerp(e0.massFlowFraction, e1.massFlowFraction, alpha),
        gimbalPitch: e0.gimbalPitch === null || e1.gimbalPitch === null ? e0.gimbalPitch : lerp(e0.gimbalPitch, e1.gimbalPitch, alpha),
        gimbalYaw: e0.gimbalYaw === null || e1.gimbalYaw === null ? e0.gimbalYaw : lerp(e0.gimbalYaw, e1.gimbalYaw, alpha),
        ambientPressurePa: lerp(e0.ambientPressurePa, e1.ambientPressurePa, alpha),
      });
    }
    const finDeflections = {};
    for (const [key, value] of Object.entries(a.finDeflections)) finDeflections[key] = lerp(value, b.finDeflections[key] ?? value, alpha);
    return {
      ...a,
      r: lerpArray(a.r, b.r, alpha),
      v: lerpArray(a.v, b.v, alpha),
      q: slerpQuat(a.q, b.q, alpha),
      w: lerpArray(a.w, b.w, alpha),
      comRoot: lerpArray(a.comRoot, b.comRoot, alpha),
      // Canopy inflation: blend from stowed (or to collapsed) so it opens smoothly in replay.
      chute: a.chute || b.chute
        ? { ...(b.chute ?? a.chute), fraction: lerp(a.chute?.fraction ?? 0, b.chute?.fraction ?? 0, alpha) }
        : null,
      mass: lerp(a.mass, b.mass, alpha),
      legsDeploy: lerp(a.legsDeploy, b.legsDeploy, alpha),
      finDeploy: a.finDeploy === null ? null : lerp(a.finDeploy, b.finDeploy ?? a.finDeploy, alpha),
      finDeflections,
      engines,
    };
  }

  function facadeSession(frame, bodies, events) {
    const engines = new Map();
    for (const body of bodies.values()) for (const [partId, e] of body.engines) engines.set(partId, e);
    const controls = new Map();
    for (const [partId, e] of engines) {
      controls.set(partId, {
        part: e.control.part, engine: e.control.engine, stage: e.control.stage,
        state: { phase: e.phase, massFlowFraction: e.massFlowFraction }, command: { run: e.run },
      });
    }
    const hardware = new Map();
    for (const body of bodies.values()) {
      hardware.set(body.id, {
        legDeployFraction: () => body.legsDeploy,
        ...(body.finDeploy === null ? {} : { finDeployFraction: () => body.finDeploy }),
        rcsLayout: () => body.rcs?.layout ?? null,
        rcsStationZ: () => body.rcs?.stationZ ?? 0,
        getRcsPendingDuties: () => body.rcs?.duties ?? {},
      });
    }
    const activeId = bodies.has(frame.activeBodyId) ? frame.activeBodyId : bodies.keys().next().value ?? null;
    return {
      activeBodyId: activeId,
      activeBody: bodies.get(activeId) ?? null,
      finsDeployed: frame.finsDeployed,
      timeScale: 1,
      controls,
      hardware,
      events: { log: { list: () => events } },
      engineState: (partId) => { const c = controls.get(partId); return c ? { ...c.state } : null; },
      gimbal: (partId) => {
        const e = engines.get(partId);
        return e && e.gimbalPitch !== null ? { pitch: e.gimbalPitch, yaw: e.gimbalYaw } : null;
      },
      ambientPressureFor: (partId) => engines.get(partId)?.ambientPressurePa ?? 0,
      contactStatus: (bodyId) => bodies.get(bodyId)?.contact ?? null,
      chuteState: (bodyId) => bodies.get(bodyId)?.chute ?? null,
      finDeflections: (context) => bodies.get(context?.body?.id ?? activeId)?.finDeflections ?? {},
    };
  }

  /** The flight at any recorded instant, as { sim, session, feed, timeS, events }. */
  function buildReplayFrame(timeS) {
    if (!frames.length) return null;
    const t = clamp(timeS, frames[0].timeS, frames.at(-1).timeS);
    const i = indexAt(t);
    const a = frames[i];
    const b = frames[i + 1] ?? a;
    const dtS = t - a.timeS;
    const alpha = b === a ? 0 : clamp(dtS / (b.timeS - a.timeS), 0, 1);

    const bodies = new Map();
    for (const [id, record] of a.bodies) bodies.set(id, blendBody(record, b.bodies.get(id), alpha, dtS));

    const next = new Map(b.tanks.map((tank) => [tank.id, tank]));
    const tanks = a.tanks.map((tank) => {
      const to = next.get(tank.id) ?? tank;
      return {
        ...tank,
        propellantMassKg: lerp(tank.propellantMassKg, to.propellantMassKg, alpha),
        totalMassKg: lerp(tank.totalMassKg, to.totalMassKg, alpha),
        fillFraction: lerp(tank.fillFraction, to.fillFraction, alpha),
      };
    });
    const engineDelivery = new Map(a.engineDelivery);
    for (const [id, value] of engineDelivery) engineDelivery.set(id, lerp(value, b.engineDelivery.get(id) ?? value, alpha));

    // Physics helpers accept whole ticks only. The fraction goes into theta0, so the Earth still
    // turns smoothly under the interpolated vehicle.
    const exact = t * SIM_HZ;
    const tick = Math.floor(exact + 1e-6);
    const theta0 = a.theta0 + (EARTH.omega * (exact - tick)) / SIM_HZ;
    const events = (source?.session.events?.log.list() ?? []).filter((e) => e.timeS <= t + 1e-9);

    return {
      timeS: t,
      events,
      sim: { state: { tick, theta0, bodies }, config: source?.sim.config ?? {}, engineDelivery },
      session: facadeSession(a, bodies, events),
      feed: { snapshot: () => ({ tanks }) },
    };
  }

  /** Newest `seconds` of history, clamped to what exists; null until there is a second of it. */
  function lastSeconds(seconds) {
    const r = range();
    if (!r || r.durationS < MIN_CLIP_S) return null;
    return { startS: Math.max(r.startS, r.endS - seconds), endS: r.endS };
  }

  /**
   * Replayable moments: flight events, plus any `phases` a future guidance layer supplies in the
   * same { id, label, startTimeS, endTimeS } shape.
   */
  function getClips(events = [], phases = []) {
    const r = range();
    if (!r) return [];
    const clip = (id, label, kind, anchorTimeS, from, to) => ({
      id, label, kind, anchorTimeS, startTimeS: clamp(from, r.startS, r.endS), endTimeS: clamp(to, r.startS, r.endS),
    });
    return [
      ...flightEvents(events)
        .filter((e) => e.timeS >= r.startS - 1e-9 && e.timeS <= r.endS)
        .map((e) => clip(e.id, e.label, 'event', e.timeS, e.timeS - CLIP_LEAD_S, e.timeS + CLIP_TAIL_S)),
      ...phases.map((p) => clip(p.id, p.label, 'phase', p.anchorTimeS ?? p.startTimeS, p.startTimeS, p.endTimeS)),
    ].filter((c) => c.endTimeS - c.startTimeS >= MIN_CLIP_S);
  }

  /** Redraw a planet view's trail from history, up to (not including) `untilS`. */
  function seedTrails(planetView, untilS) {
    if (!planetView) return;
    planetView.clearTrails();
    for (const frame of frames) {
      if (frame.timeS >= untilS) break;
      planetView.recordSample({ state: { tick: frame.tick, theta0: frame.theta0, bodies: frame.bodies } });
    }
  }

  return {
    capture, reset, range, lastSeconds, getClips, buildReplayFrame, seedTrails,
    get size() { return frames.length; },
  };
}

/**
 * The same instant with an earlier tick. Rendering it once before a clip (re)starts lets one-shot
 * ignition effects finish first, instead of flashing on engines that were already burning.
 */
export function primedSim(sim, seconds = 1) {
  const back = Math.min(sim.state.tick, Math.round(seconds * SIM_HZ));
  return {
    ...sim,
    state: { ...sim.state, tick: sim.state.tick - back, theta0: (sim.state.theta0 ?? 0) + (EARTH.omega * back) / SIM_HZ },
    config: sim.config,
    engineDelivery: sim.engineDelivery,
  };
}

/** Copy every pane's live trail so replay can draw over it. Keyed by pane object. */
export function snapshotTrails(panes, saved = new Map()) {
  for (const pane of panes) {
    const view = pane.engine.planetView;
    if (!view || saved.has(pane)) continue;
    saved.set(pane, new Map([...view.trails].map(([id, entry]) => [id, {
      samples: entry.samples.slice(), ecefSamples: entry.ecefSamples.slice(), lastTick: entry.lastTick,
    }])));
  }
  return saved;
}

/** Put the saved live trails back, recreating any that replay removed. `sim` is the live sim. */
export function restoreTrails(panes, saved, sim) {
  for (const pane of panes) {
    const view = pane.engine.planetView;
    const trails = saved.get(pane);
    if (!view || !trails) continue;
    view.clearTrails();
    for (const [id, data] of trails) {
      const body = sim.state.bodies.get(id);
      if (!view.trails.has(id) && body) {
        view.recordSample({ state: { tick: sim.state.tick, theta0: sim.state.theta0, bodies: new Map([[id, body]]) } });
      }
      const entry = view.trails.get(id);
      if (!entry) continue;
      entry.samples = data.samples.slice();
      entry.ecefSamples = data.ecefSamples.slice();
      entry.lastTick = data.lastTick;
    }
  }
}
