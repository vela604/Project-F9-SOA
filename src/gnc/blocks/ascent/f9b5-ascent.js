// Tier 2: Test #1 open-loop ascent baseline for the Falcon 9 first stage.
// ignition -> spool -> vertical-hold -> kick (open-loop sine gimbal) -> alpha-hold -> meco
//
// Reads only obs + descriptor. airData.velocityBody is the air-data sensor (wind included).

import { DEG } from '../../../config/units.js';
import * as quat from '../../../math/quat.js';
import { localEnuBasisEci, solveGimbalForTorque } from '../../helpers.js';
import { defaultsOf, resolveParams } from '../../params/schema.js';
import { F9B5_ASCENT_SCHEMA } from '../../params/f9b5-ascent.js';

const STAGE = 's1';
const TINY = 1e-9;
const clamp = (x, lo, hi) => (x < lo ? lo : (x > hi ? hi : x));

export function createF9b5Ascent(overrides = {}) {
  let params = resolveParams(F9B5_ASCENT_SCHEMA, overrides);
  let descriptor = null;
  let engines = [];
  let targetInclinationDeg = null;
  let s = fresh();

  // Per-instance scratch: no vector allocation on the tick path.
  const qv = new Float64Array(4);
  const dirB = new Float64Array(3);
  const refB = new Float64Array(3);
  const vHat = new Float64Array(3);
  const target = new Float64Array(3);
  const torque = [0, 0, 0];

  function fresh() {
    return {
      phase: 'ignition', timeS: null, liftoffS: null, kickStartS: null, mecoS: null, s1FuelKg: null,
      holdAxis: [0, 0, 1], rollRef: [1, 0, 0], kickDir: [1, 0, 0], integ: [0, 0], rate: [0, 0, 0], blend: 0,
    };
  }

  function bind(desc) {
    descriptor = desc;
    engines = (desc?.engines ?? []).filter((e) => e.stage === STAGE);
  }

  const bodyAxis = (q, x, y, z) => {
    refB[0] = x; refB[1] = y; refB[2] = z;
    return Array.from(quat.rotate(vHat, q, refB));
  };

  function captureReferences(obs) {
    const q = obs.nav.attitude;
    s.holdAxis = bodyAxis(q, 0, 0, 1);
    s.rollRef = bodyAxis(q, 1, 0, 0);
    // Kick plane: target inclination plane through Earth's centre and the pad, turned about local up.
    const { east, north } = localEnuBasisEci(obs);
    const inc = (targetInclinationDeg ?? params.inclinationDeg) * DEG;
    let az = Math.asin(clamp(Math.cos(inc) / Math.max(TINY, Math.cos(obs.nav.latRad)), -1, 1));
    if (params.southbound) az = Math.PI - az;
    az += params.kickPlaneOffsetDeg * DEG;
    s.kickDir = [0, 1, 2].map((i) => east[i] * Math.sin(az) + north[i] * Math.cos(az));
  }

  function engineStates(obs) {
    const map = new Map();
    for (const e of obs.propulsion.engines) map.set(e.id, e);
    return map;
  }

  /** Total first moment of thrust about the COM [N*m per radian of gimbal]. */
  function gimbalLever(obs) {
    const states = engineStates(obs);
    const pa = obs.airData.pressurePa;
    const comZ = obs.vehicle.comRoot[2];
    let lever = 0;
    for (const d of engines) {
      const st = states.get(d.id);
      if (!d.gimbal || !st || st.failed) continue;
      const frac = st.massFlowFraction * st.deliveredFraction;
      if (!(frac > 0)) continue;
      lever += Math.max(0, frac * d.maxMassFlowKgS * d.veVacMps - pa * d.exitAreaM2) * (comZ - d.position[2]);
    }
    return lever;
  }

  function filterRates(obs) {
    const raw = obs.imu.valid ? obs.imu.gyroBody : obs.nav.ratesBody;
    const a = params.rateFilterAlpha;
    for (let i = 0; i < 3; i += 1) s.rate[i] += a * (raw[i] - s.rate[i]);
  }

  function rollTorque(obs) {
    const ref = quat.rotateInverse(refB, obs.nav.attitude, s.rollRef);
    const err = Math.atan2(ref[1], ref[0]);
    const wn = params.rollNatFreqRadS;
    return obs.vehicle.inertia[8] * (wn * wn * err - 2 * params.damping * wn * s.rate[2]);
  }

  /** PID: point body +Z along the ECI unit vector `axis`. */
  function holdTorque(obs, axis, dtS) {
    const d = quat.rotateInverse(dirB, obs.nav.attitude, axis);
    const lat = Math.hypot(d[0], d[1]);
    const scale = lat > TINY ? Math.atan2(lat, d[2]) / lat : 0;
    const err = [-d[1] * scale, d[0] * scale];
    const wn = params.natFreqRadS;
    const inertia = [obs.vehicle.inertia[0], obs.vehicle.inertia[4]];
    for (let i = 0; i < 2; i += 1) {
      s.integ[i] = clamp(s.integ[i] + err[i] * dtS, -params.integralLimitRadS, params.integralLimitRadS);
      torque[i] = inertia[i] * (wn * wn * err[i] - 2 * params.damping * wn * s.rate[i] + params.integralGain * s.integ[i]);
    }
    torque[2] = rollTorque(obs);
  }

  /** Open-loop single-cycle sine gimbal in the kick plane; only roll is closed-loop. */
  function kickTorque(obs, tS) {
    const delta = params.kickAmplitudeDeg * DEG * Math.sin((2 * Math.PI * tS) / params.kickPeriodS);
    const d = quat.rotateInverse(dirB, obs.nav.attitude, s.kickDir);
    const lat = Math.hypot(d[0], d[1]);
    const m = lat > TINY ? (gimbalLever(obs) * Math.sin(delta)) / lat : 0;
    torque[0] = -d[1] * m;
    torque[1] = d[0] * m;
    torque[2] = rollTorque(obs);
  }

  function alphaTarget(obs) {
    const air = obs.airData;
    const speed = air.airspeedMps;
    if (!(speed > params.alphaFadeStartMps)) return s.holdAxis;
    if (air.dynamicPressurePa >= params.alphaMinQPa) {
      const span = Math.max(TINY, params.alphaFadeFullMps - params.alphaFadeStartMps);
      const x = clamp((speed - params.alphaFadeStartMps) / span, 0, 1);
      s.blend = Math.max(s.blend, x * x * (3 - 2 * x));
    }
    if (!(s.blend > 0)) return s.holdAxis;
    qv.set(obs.nav.attitude);
    quat.rotate(vHat, qv, air.velocityBody);
    let n2 = 0;
    for (let i = 0; i < 3; i += 1) {
      target[i] = (1 - s.blend) * s.holdAxis[i] + (s.blend * vHat[i]) / speed;
      n2 += target[i] * target[i];
    }
    const inv = 1 / Math.sqrt(Math.max(TINY, n2));
    for (let i = 0; i < 3; i += 1) target[i] *= inv;
    return target;
  }

  function gimbal(obs, out) {
    for (const c of solveGimbalForTorque(torque, descriptor, obs, { stage: STAGE })) out.push(c);
  }

  function step(obs, out) {
    if (s.phase === 'meco') return;
    const dtS = s.timeS === null ? 0 : obs.timeS - s.timeS;
    s.timeS = obs.timeS;
    s.s1FuelKg = obs.propulsion.byStage[STAGE]?.propellantMassKg ?? null;
    filterRates(obs);
    const clamped = obs.vehicle.hasConstraint;

    if (s.phase === 'ignition') {
      captureReferences(obs);
      if (!clamped && obs.nav.altM > params.maxPadAltM) {
        s.phase = 'alpha-hold';
      } else {
        const states = engineStates(obs);
        for (const d of engines) {
          const st = states.get(d.id);
          if (st && !st.run && st.phase === 'off') out.push({ type: 'engine.ignite', engineId: d.id, throttle: 1 });
        }
        s.phase = 'spool';
        return;
      }
    }

    if (s.phase === 'spool') {
      if (clamped) {
        const states = engineStates(obs);
        const ready = engines.every((d) => {
          const st = states.get(d.id);
          return st && (st.failed || st.massFlowFraction * st.deliveredFraction >= params.spoolFraction);
        });
        if (ready) out.push({ type: 'clamp.release' });
        return;
      }
      s.liftoffS = obs.timeS;
      captureReferences(obs);
      s.phase = 'vertical-hold';
    }

    if (s.s1FuelKg !== null && s.s1FuelKg <= params.mecoFuelLeftKg) {
      for (const d of engines) {
        out.push({ type: 'engine.gimbal', engineId: d.id, pitch: 0, yaw: 0 });
        out.push({ type: 'engine.shutdown', engineId: d.id });
      }
      s.mecoS = obs.timeS;
      s.phase = 'meco';
      return;
    }

    // Half a microsecond of slack keeps tick-quantised times from slipping a whole tick.
    if (s.phase === 'vertical-hold' && obs.timeS - s.liftoffS >= params.verticalHoldS - 5e-7) {
      s.phase = 'kick';
      s.kickStartS = obs.timeS;
    }
    if (s.phase === 'kick') {
      const tS = obs.timeS - s.kickStartS;
      if (tS <= params.kickPeriodS) {
        kickTorque(obs, tS);
        gimbal(obs, out);
        return;
      }
      s.holdAxis = bodyAxis(obs.nav.attitude, 0, 0, 1); // post-kick attitude: held until airspeed builds
      s.integ = [0, 0];
      s.phase = 'alpha-hold';
    }

    holdTorque(obs, s.phase === 'alpha-hold' ? alphaTarget(obs) : s.holdAxis, dtS);
    gimbal(obs, out);
  }

  return {
    id: 'f9b5-ascent',
    defaultParams: defaultsOf(F9B5_ASCENT_SCHEMA),
    init(desc, { targetOrbit = null } = {}) {
      bind(desc);
      s = fresh();
      targetInclinationDeg = Number.isFinite(targetOrbit?.inclinationDeg) ? targetOrbit.inclinationDeg : null;
    },
    onTopologyChange: bind,
    step,
    get done() { return s.phase === 'meco'; },
    status() {
      return { phase: s.phase, liftoffS: s.liftoffS, mecoS: s.mecoS, s1FuelKg: s.s1FuelKg, alphaBlend: s.blend };
    },
    exportState() {
      return { params: { ...params }, targetInclinationDeg, s: structuredClone(s) };
    },
    importState(snap) {
      if (!snap?.s) return;
      params = resolveParams(F9B5_ASCENT_SCHEMA, snap.params);
      targetInclinationDeg = snap.targetInclinationDeg ?? null;
      s = structuredClone(snap.s);
    },
  };
}
