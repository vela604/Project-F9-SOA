// Read-only view of sim + session as acoustic emitters. Never writes to either.
import * as quat from '../../math/quat.js';
import { earthRotationAngle, eciToEcef, ecefToGeodetic } from '../../frames/frames.js';
import { atmosphere, createAtmosphereState } from '../../world/atmosphere-us76.js';
import { EARTH } from '../../config/constants.js';

const NOSE_BODY = [0, 0, 1];

const theta = (sim) => earthRotationAngle(sim.state.tick, sim.state.theta0);

// Height above the ellipsoid; falls back to the radius near the Earth's centre.
function altitude(geo, pos) {
  const r = Math.hypot(pos[0], pos[1], pos[2]);
  return r > EARTH.b / 2 ? ecefToGeodetic(geo, pos)[2] : 0;
}

const familyOf = (control) => {
  const id = String(control.engine.id ?? '');
  if (/raptor/i.test(id)) return 'raptor';
  return /vac/i.test(id) ? 'mvac' : 'merlin';
};

export function createSimAudioSourceAdapter() {
  const cache = new Map();
  const atm = createAtmosphereState();
  const geo = [0, 0, 0];
  const noseEci = [0, 0, 0];
  const out = { tick: 0, emitters: [] };

  const emitterFor = (bodyId) => {
    let e = cache.get(bodyId);
    if (!e) {
      e = {
        bodyId, posEcef: [0, 0, 0], axisEcef: [0, 0, 0], altM: 0, rhoSrc: 0, powerW: 0, thrustN: 0,
        veMps: 0, exitDiameterM: 0, activeEngines: 0, engineFamily: 'merlin',
      };
      cache.set(bodyId, e);
    }
    return e;
  };

  function engines(body, sim, session, e, ambientPa) {
    const scale = Number.isFinite(sim.config?.thrustScale) ? sim.config.thrustScale : 1;
    let thrust = 0;
    let impulse = 0;
    let active = 0;
    let owned = 0;
    let diaAll = 0;
    let diaActive = 0;
    let lead = -1;
    for (const c of session?.controls?.values() ?? []) {
      if (!body.assembly?.nodes.has(c.part.id)) continue;
      const { veVacMps, maxMassFlowKgS, exitAreaM2 = 0 } = c.engine;
      const diameter = Math.sqrt((4 * exitAreaM2) / Math.PI);
      owned += 1;
      diaAll += diameter;
      const flow = (c.state.massFlowFraction ?? 0) * (sim.engineDelivery?.get(c.part.id) ?? 1) * maxMassFlowKgS;
      const t = flow > 0 ? Math.max(flow * veVacMps - ambientPa * exitAreaM2, 0) * scale : 0;
      if (t > 0) {
        active += 1;
        thrust += t;
        impulse += t * (t / flow);
        diaActive += diameter;
      }
      // The family of the strongest engine; with all off, of the first one owned.
      if (t > lead) {
        lead = t;
        e.engineFamily = familyOf(c);
      }
    }
    if (owned === 0) e.engineFamily = 'merlin';
    e.thrustN = thrust;
    e.activeEngines = active;
    e.veMps = thrust > 0 ? impulse / thrust : 0;
    e.exitDiameterM = active > 0 ? diaActive / active : owned > 0 ? diaAll / owned : 0;
    e.powerW = 0.005 * 0.5 * e.thrustN * e.veMps;
  }

  function extract(sim, session) {
    const angle = theta(sim);
    out.tick = sim.state.tick;
    out.emitters.length = 0;
    for (const body of sim.state.bodies.values()) {
      const e = emitterFor(body.id);
      eciToEcef(e.posEcef, body.r, angle);
      quat.rotate(noseEci, body.q, NOSE_BODY);
      eciToEcef(e.axisEcef, noseEci, angle);
      // Exhaust points opposite the nose.
      for (let i = 0; i < 3; i += 1) e.axisEcef[i] = -e.axisEcef[i];
      e.altM = altitude(geo, e.posEcef);
      atmosphere(atm, e.altM);
      e.rhoSrc = atm.rho;
      engines(body, sim, session, e, atm.p);
      out.emitters.push(e);
    }
    for (const id of cache.keys()) {
      if (!sim.state.bodies.has(id)) cache.delete(id);
    }
    return out;
  }

  return { extract };
}

const listener = { mode: 'ground', listenerEcef: [0, 0, 0], listenerAltM: 0, onboardBodyId: null };
const listenerGeo = [0, 0, 0];

// cameraInfo: { mode, posEcef?, bodyId? }. Without posEcef the camera sits on the body.
// Returns a reused object, or null when there is no position to listen from.
export function extractListenerEcef(cameraInfo = {}, sim = null) {
  const raw = cameraInfo.mode ?? 'ground';
  const mode = raw === 'onboard' ? 'onboard' : raw === 'ground' || raw === 'spectator' ? 'ground' : 'cinematic';
  const body = sim?.state.bodies.get(cameraInfo.bodyId) ?? sim?.state.bodies.values().next().value ?? null;
  const pos = mode === 'onboard' ? null : cameraInfo.posEcef;
  if (pos) {
    listener.listenerEcef[0] = pos.x ?? pos[0];
    listener.listenerEcef[1] = pos.y ?? pos[1];
    listener.listenerEcef[2] = pos.z ?? pos[2];
  } else if (body && mode !== 'ground') {
    eciToEcef(listener.listenerEcef, body.r, theta(sim));
  } else {
    return null;
  }
  if (!listener.listenerEcef.every(Number.isFinite)) return null;
  listener.mode = mode;
  listener.listenerAltM = altitude(listenerGeo, listener.listenerEcef);
  listener.onboardBodyId = mode === 'onboard' ? body?.id ?? null : null;
  return listener;
}
