/**
 * Lateral propellant slosh: one equivalent spring-mass-damper per liquid tank, two axes (body x, y),
 * after Abramson (ed.), NASA SP-106.
 *
 * The rigid mass properties already carry all the liquid as if frozen in the tank, so the only extra
 * wrench is the reaction to the sloshing mass accelerating RELATIVE to the tank (-m_s xi'') plus the
 * moment of its lateral offset in the axial specific-force field. The oscillator is driven by the
 * acceleration from all other forces (no algebraic loop) and advanced with the exact solution of the
 * damped linear oscillator for a constant forcing, so it is unconditionally stable and bounded.
 *
 * Headless and deterministic; all state is JSON-safe through exportState/importState.
 */
import { DT, SLOSH } from '../config/constants.js';

const smooth = (x) => {
  const t = x <= 0 ? 0 : x >= 1 ? 1 : x;
  return t * t * (3 - 2 * t);
};

/**
 * Mode parameters of a cylindrical tank.
 * @returns {{omega:number, sloshMassKg:number, heightM:number}|null} height of the slosh mass above
 *   the liquid bottom; null when there is no mode (empty, or unsettled liquid)
 */
export function sloshMode({ liquidMassKg, fillFraction, radiusM, liquidHeightM, axialAccelMps2 }) {
  if (!(liquidMassKg > 0 && radiusM > 0 && liquidHeightM > 0 && axialAccelMps2 > SLOSH.minAxialAccelMps2)) return null;
  const k = SLOSH.eigenvalue;
  const hr = liquidHeightM / radiusM;
  const th = Math.tanh(k * hr);
  const fade = smooth(fillFraction / SLOSH.fillFadeFraction) * smooth((1 - fillFraction) / SLOSH.fillFadeFraction);
  const sloshMassKg = liquidMassKg * Math.min(1, (2 * th) / (k * (k * k - 1) * hr)) * fade;
  if (!(sloshMassKg > 0)) return null;
  return {
    omega: Math.sqrt((axialAccelMps2 * k * th) / radiusM),
    sloshMassKg,
    heightM: liquidHeightM - ((2 * radiusM) / k) * Math.tanh((k * hr) / 2),
  };
}

/** Damping ratio: smooth wall plus Miles' term for the highest submerged ring baffle. */
export function baffleDamping({ baffles, tankHeightM, liquidHeightM, radiusM, amplitudeM }) {
  let zeta = SLOSH.smoothWallZeta;
  const spacing = tankHeightM / (baffles + 1);
  const submerged = Math.min(baffles, Math.floor(liquidHeightM / spacing));
  if (submerged > 0) {
    const depth = liquidHeightM - submerged * spacing;
    const eta = Math.max(SLOSH.minWaveAmplitudeRatio, amplitudeM / radiusM);
    zeta += SLOSH.milesCoefficient * Math.exp((-SLOSH.milesDepthDecay * depth) / radiusM)
      * SLOSH.baffleBlockageArea ** 1.5 * Math.sqrt(eta);
  }
  return zeta;
}

/** Exact step of x'' + 2 z w x' + w^2 x = u over dt; returns [x, v]. */
function stepOscillator(x, v, omega, zetaIn, u, dt) {
  const zeta = Math.min(zetaIn, 0.999); // the underdamped solution needs zeta < 1
  const eq = u / (omega * omega);
  const y = x - eq;
  const wd = omega * Math.sqrt(1 - zeta * zeta);
  const decay = Math.exp(-zeta * omega * dt);
  const c = Math.cos(wd * dt);
  const s = Math.sin(wd * dt);
  const b = (v + zeta * omega * y) / wd;
  return [
    eq + decay * (y * c + b * s),
    decay * (v * c - ((omega * omega * y + zeta * omega * v) / wd) * s),
  ];
}

export function createSloshModel() {
  const states = new Map(); // tank part id -> [x, y, vx, vy]
  const summaries = new Map(); // body id -> tank summaries of the last tick

  /**
   * @param {{body:object, assembly:object, comRoot:ArrayLike<number>, accelBody:ArrayLike<number>,
   *          alphaBody:ArrayLike<number>, omegaBody:ArrayLike<number>}} context
   * @returns {{forceBody:Float64Array, torqueBody:Float64Array}}
   */
  function wrench({ body, assembly, comRoot, accelBody, alphaBody: al, omegaBody: w }) {
    const forceBody = new Float64Array(3);
    const torqueBody = new Float64Array(3);
    const tanks = [];
    for (const part of assembly?.nodes.values() ?? []) {
      const holder = part.capabilities?.propellantTank;
      if (!holder) continue;
      const { tank } = holder;
      const component = tank.contents[0]?.component;
      const liquidMassKg = holder.masses[`${component}Mass`] ?? 0;
      const radiusM = tank.params.outerRadius;
      const density = tank.propellant[component]?.densityKgM3?.value;
      if (!(liquidMassKg > 0 && density > 0)) {
        states.delete(part.id);
        continue;
      }
      const volume = liquidMassKg / density;
      const fillFraction = Math.min(1, volume / tank.capacity.availableVolume);
      const area = Math.PI * radiusM * radiusM;
      const liquidHeightM = volume / area;
      const pose = assembly.transformOf(part.id).position;
      const bottomZ = pose[2] + tank.params.aftDomeHeight / 2;

      // Specific force at the liquid surface: a_com + alpha x r + w x (w x r).
      const r = [pose[0] - comRoot[0], pose[1] - comRoot[1], bottomZ + liquidHeightM - comRoot[2]];
      const wr = [w[1] * r[2] - w[2] * r[1], w[2] * r[0] - w[0] * r[2], w[0] * r[1] - w[1] * r[0]];
      const ax = accelBody[0] + al[1] * r[2] - al[2] * r[1] + w[1] * wr[2] - w[2] * wr[1];
      const ay = accelBody[1] + al[2] * r[0] - al[0] * r[2] + w[2] * wr[0] - w[0] * wr[2];
      const az = accelBody[2] + al[0] * r[1] - al[1] * r[0] + w[0] * wr[1] - w[1] * wr[0];

      const mode = sloshMode({ liquidMassKg, fillFraction, radiusM, liquidHeightM, axialAccelMps2: az });
      if (!mode) {
        states.delete(part.id);
        continue;
      }
      const state = states.get(part.id) ?? [0, 0, 0, 0];
      const zeta = baffleDamping({
        baffles: holder.baffles ?? SLOSH.defaultBaffles,
        tankHeightM: tank.capacity.availableVolume / area,
        liquidHeightM,
        radiusM,
        amplitudeM: Math.hypot(state[0], state[1]),
      });
      let [x, vx] = stepOscillator(state[0], state[2], mode.omega, zeta, -ax, DT);
      let [y, vy] = stepOscillator(state[1], state[3], mode.omega, zeta, -ay, DT);
      const amplitude = Math.hypot(x, y);
      const limit = SLOSH.maxWaveAmplitudeRatio * radiusM;
      if (amplitude > limit) {
        const nx = x / amplitude;
        const ny = y / amplitude;
        const outward = Math.max(0, vx * nx + vy * ny);
        x = nx * limit;
        y = ny * limit;
        vx -= outward * nx;
        vy -= outward * ny;
      }
      const fx = (-mode.sloshMassKg * (vx - state[2])) / DT;
      const fy = (-mode.sloshMassKg * (vy - state[3])) / DT;
      states.set(part.id, [x, y, vx, vy]);

      const zArm = bottomZ + mode.heightM - comRoot[2];
      const weight = mode.sloshMassKg * az;
      forceBody[0] += fx;
      forceBody[1] += fy;
      // r x F for the reaction at height zArm, plus offset (x, y) x (0, 0, -m_s a_z).
      torqueBody[0] += -zArm * fy - y * weight;
      torqueBody[1] += zArm * fx + x * weight;
      torqueBody[2] += r[0] * fy - r[1] * fx;
      tanks.push({
        partId: part.id,
        frequencyHz: mode.omega / (2 * Math.PI),
        zeta,
        sloshMassKg: mode.sloshMassKg,
        displacementM: [x, y],
      });
    }
    summaries.set(body.id, { tanks, forceBody: Array.from(forceBody), torqueBody: Array.from(torqueBody) });
    return { forceBody, torqueBody };
  }

  return {
    wrench,
    summary: (bodyId) => summaries.get(bodyId) ?? null,
    remove: (bodyId) => summaries.delete(bodyId),
    exportState: () => ({ tanks: [...states].map(([id, s]) => [id, [...s]]) }),
    importState(snap) {
      states.clear();
      summaries.clear();
      for (const [id, s] of snap?.tanks ?? []) states.set(id, [...s]);
    },
  };
}
