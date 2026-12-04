// Vehicle summary: mass / COM / inertia / TWR / delta-v per built vehicle. S10.
// Pure functions over a built vehicle ({ assembly, info } from stack-builder.js); no I/O.
//
// Burn model (ideal, vacuum): parts carry a stage tag (capabilities.stage). A burn lists the tags that burn
// (`burning`), tags dropped before it (`dropBefore`) and optionally the fraction of the REMAINING propellant
// of a tag it consumes (`consumeFraction`, default 1). Thrust, mass flow and Isp come from the engine
// records of the burning tags; dv = Isp_eff * g0 * ln(m0 / mf). No gravity, drag or steering losses and no
// throttle profile: this is a design-level sanity figure, not a trajectory.

import { AIR, G0 } from '../config/constants.js';
import { engineThrust } from '../parts/engines.js';
import { TANK_MASS_FIELDS } from './stack-builder.js';

export class VehicleReportError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'VehicleReportError';
    this.code = code;
  }
}
const fail = (code, message) => {
  throw new VehicleReportError(code, message);
};

function collectTags(assembly, info) {
  assembly.massProperties(); // fills every local-property cache
  const tags = new Map();
  for (const { id, stage } of info.parts) {
    const part = assembly.get(id);
    if (!tags.has(stage)) tags.set(stage, { dryKg: 0, propKg: 0, engines: [], parts: 0 });
    const entry = tags.get(stage);
    const holder = part.capabilities.propellantTank;
    const prop = holder ? TANK_MASS_FIELDS.reduce((sum, field) => sum + (holder.masses[field] ?? 0), 0) : 0; // only the documented fields
    entry.propKg += prop;
    entry.dryKg += part.local.mass - prop;
    entry.parts += 1;
    if (part.capabilities.resolvedEngine) entry.engines.push(part.capabilities.resolvedEngine);
  }
  return tags;
}

function thrustOf(engines, ambientPressurePa) {
  let thrustN = 0;
  let massFlowKgS = 0;
  for (const engine of engines) {
    const r = engineThrust(engine, { massFlowFraction: 1, ambientPressurePa });
    thrustN += r.thrustN;
    massFlowKgS += r.massFlowKgS;
  }
  return { thrustN, massFlowKgS };
}

/** Staged ideal burns for one built vehicle. */
export function burnSummary(assembly, info) {
  const tags = collectTags(assembly, info);
  const active = new Set(tags.keys());
  const remaining = new Map([...tags].map(([tag, t]) => [tag, t.propKg]));
  const massNow = () => [...active].reduce((sum, tag) => sum + tags.get(tag).dryKg + remaining.get(tag), 0);
  const burns = [];
  for (const burn of info.burns) {
    for (const tag of burn.dropBefore ?? []) {
      if (!active.delete(tag)) fail('bad_burn', `burn "${burn.id}": cannot drop tag "${tag}" (unknown or already dropped)`);
    }
    const engines = [];
    let consumedKg = 0;
    for (const tag of burn.burning) {
      if (!active.has(tag)) fail('bad_burn', `burn "${burn.id}": tag "${tag}" is not active`);
      engines.push(...tags.get(tag).engines);
      const fraction = burn.consumeFraction?.[tag] ?? 1;
      const used = remaining.get(tag) * fraction;
      consumedKg += used;
      remaining.set(tag, remaining.get(tag) - used);
    }
    if (engines.length === 0) fail('bad_burn', `burn "${burn.id}": no engines in [${burn.burning.join(', ')}]`);
    const startKg = massNow() + consumedKg;
    const endKg = startKg - consumedKg;
    if (!(consumedKg > 0)) fail('bad_burn', `burn "${burn.id}": no propellant to burn`);
    const vac = thrustOf(engines, 0);
    const ispVacS = vac.thrustN / (vac.massFlowKgS * G0);
    const row = {
      id: burn.id,
      startMassKg: startKg,
      endMassKg: endKg,
      propellantKg: consumedKg,
      engineCount: engines.length,
      thrustVacN: vac.thrustN,
      ispVacS,
      dvVacMps: ispVacS * G0 * Math.log(startKg / endKg),
      burnTimeS: consumedKg / vac.massFlowKgS,
    };
    if (burn.liftoff) {
      row.thrustSlN = thrustOf(engines, AIR.seaLevelPressure).thrustN;
      row.twrSl = row.thrustSlN / (startKg * G0);
    }
    burns.push(row);
  }
  return burns;
}

const QUANTITIES = Object.freeze({
  liftoffMassKg: (s) => s.burns.find((b) => b.thrustSlN !== undefined)?.startMassKg,
  liftoffThrustSlN: (s) => s.burns.find((b) => b.thrustSlN !== undefined)?.thrustSlN,
  heightM: (s) => s.heightM,
  totalDvVacMps: (s) => s.totalDvVacMps,
});

/** Full summary: mass properties, burns and the vehicle's declared sanity targets. */
export function summariseVehicle({ assembly, info }) {
  const props = assembly.massProperties();
  if (props.status !== 'ok') fail('no_mass', `vehicle "${info.id}" mass status is ${props.status}`);
  const burns = burnSummary(assembly, info);
  const summary = {
    id: info.id,
    name: info.name,
    partCount: assembly.size,
    heightM: info.heightM,
    massKg: props.mass,
    centerOfMass: Array.from(props.centerOfMass),
    inertia: Array.from(props.inertia),
    principalMoments: Array.from(props.principalMoments),
    burns,
    totalDvVacMps: burns.reduce((sum, b) => sum + b.dvVacMps, 0),
  };
  summary.targets = info.targets.map((target) => {
    const read = QUANTITIES[target.quantity];
    if (!read) fail('bad_target', `target "${target.id}": unknown quantity "${target.quantity}"`);
    const actual = read(summary);
    const relativeError = actual === undefined ? null : (actual - target.expected) / target.expected;
    return { ...target, actual, relativeError, ok: relativeError !== null && Math.abs(relativeError) <= target.toleranceRel };
  });
  return summary;
}

const n = (v, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : 'n/a');

/** Human-readable lines for tests/vehicle-report.mjs. */
export function formatSummary(s) {
  const lines = [`${s.id}: ${s.name}`, `  parts ${s.partCount}, height ${n(s.heightM, 2)} m, mass ${n(s.massKg, 0)} kg`];
  lines.push(`  COM [${s.centerOfMass.map((v) => n(v, 3)).join(', ')}] m (assembly root frame)`);
  lines.push(`  principal moments [${s.principalMoments.map((v) => n(v, 0)).join(', ')}] kg m^2`);
  for (const b of s.burns) {
    const twr = b.twrSl === undefined ? '' : `, TWR(SL) ${n(b.twrSl, 2)}, thrust(SL) ${n(b.thrustSlN / 1e3, 0)} kN`;
    lines.push(`  burn ${b.id}: ${b.engineCount} engines, m0 ${n(b.startMassKg, 0)} -> ${n(b.endMassKg, 0)} kg, Isp(vac) ${n(b.ispVacS, 1)} s, dv(vac) ${n(b.dvVacMps, 0)} m/s, ~${n(b.burnTimeS, 0)} s${twr}`);
  }
  lines.push(`  total ideal dv(vac) ${n(s.totalDvVacMps, 0)} m/s (no losses, no throttle profile)`);
  for (const t of s.targets) {
    const err = t.relativeError === null ? 'n/a' : `${n(t.relativeError * 100, 1)} %`;
    lines.push(`  target ${t.id}: model ${n(t.actual, 1)} vs ${n(t.expected, 1)} (${err}, tol ${n(t.toleranceRel * 100, 0)} %) ${t.ok ? 'OK' : 'OUT OF TOLERANCE'}  [${t.basis}]`);
  }
  return lines;
}
