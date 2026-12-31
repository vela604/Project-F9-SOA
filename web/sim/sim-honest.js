// Honest numbers: the speed frame choice, design-full tank loads and the telemetry row list.
// Altitude is measured at the vehicle base (not the centre of mass) and tank fill is relative to
// the design full load, both as reported by the telemetry store.

const FRAME_KEY = 'f9soa.sim.speedFrame.v1';
const listeners = new Set();
let frame = null;

export function isEarthFixed() {
  if (frame === null) {
    try { frame = globalThis.localStorage?.getItem(FRAME_KEY) === 'inertial' ? 'inertial' : 'earth'; } catch { frame = 'earth'; }
  }
  return frame === 'earth';
}

export function toggleSpeedFrame() {
  frame = isEarthFixed() ? 'inertial' : 'earth';
  try { globalThis.localStorage?.setItem(FRAME_KEY, frame); } catch { /* private mode */ }
  for (const listener of listeners) listener();
  return frame;
}

export function onSpeedFrame(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const frameName = () => (isEarthFixed() ? 'Earth FoR' : 'Inertial FoR');

/** Design full load per tank id. A tank at this raw fraction reads 100 %. */
export function designFills(controller) {
  const fills = new Map();
  for (const body of controller.sim.state.bodies.values()) {
    for (const part of body.assembly?.nodes?.values() ?? []) {
      const tank = part.capabilities?.propellantTank?.tank;
      const design = tank?.defaultFillFraction;
      if (!Number.isFinite(design) || design <= 0) continue;
      fills.set(part.id, design);
      if (typeof tank.id === 'string') fills.set(tank.id, design);
    }
  }
  return fills;
}

const num = (value, digits = 0) => (Number.isFinite(value)
  ? value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
  : '—');
const unit = (value, digits, suffix) => `${num(value, digits)} ${suffix}`;
const distance = (metres) => (Math.abs(metres) < 10000 ? unit(metres, 0, 'm') : unit(metres / 1000, 1, 'km'));
const speed = (mps) => (Math.abs(mps) < 1000 ? unit(mps, 1, 'm/s') : unit(mps / 1000, 3, 'km/s'));
const tonnes = (kg) => unit(kg / 1000, 1, 't');
const scientific = (value, suffix) => (Number.isFinite(value) ? `${value.toExponential(2)} ${suffix}` : '—');
/** Show a zero rather than "-0" for numerical noise at rest. */
const settle = (value) => (Math.abs(value) < 0.05 ? 0 : value);

/** [group, label, extended?, format(ext, earthFixed)] */
export const TELEMETRY_ROWS = Object.freeze([
  ['Flight', 'Altitude', false, (e) => distance(e.baseAltitudeM)],
  ['Flight', 'Height AGL', false, (e) => distance(e.aglM)],
  ['Flight', 'Speed', false, (e, ef) => speed(ef ? e.speedRelativeMps : e.speedInertialMps)],
  ['Flight', 'Vertical speed', false, (e, ef) => speed(settle(ef ? e.vRadialRelativeMps : e.vRadialMps))],
  ['Flight', 'Downrange', false, (e) => distance(e.downrangeM)],
  ['Trajectory', 'Apogee', false, (e) => distance(e.apogeeM)],
  ['Trajectory', 'Perigee', false, (e) => distance(e.perigeeM)],
  ['Vehicle', 'Thrust', false, (e) => unit(e.thrustN / 1000, 0, 'kN')],
  ['Vehicle', 'Load factor', false, (e) => unit(e.accelG, 2, 'g')],
  ['Vehicle', 'Throttle', false, (e) => `${num(e.throttleAvg * 100)}%`],
  ['Vehicle', 'Propellant', false, (e) => `${num(e.tankFillFraction * 100, 1)}% · ${tonnes(e.propellantKg)}`],
  ['Vehicle', 'TWR', false, (e) => `${num(e.twrLive, 2)} (${num(e.twrMax, 2)})`],
  ['Flight', 'CoM altitude', true, (e) => distance(e.altitudeM)],
  ['Flight', 'Tangential', true, (e, ef) => speed(ef ? e.vTangentialRelativeMps : e.vTangentialInertialMps)],
  ['Flight', 'East (Earth FoR)', true, (e) => speed(settle(e.vEastRelMps))],
  ['Flight', 'North (Earth FoR)', true, (e) => speed(settle(e.vNorthRelMps))],
  ['Flight', 'Downrange angle', true, (e) => `${num(e.downrangeDeg, 2)}°`],
  ['Flight', 'Mach', true, (e) => num(e.mach, 2)],
  ['Flight', 'Dynamic Q', true, (e) => unit(e.dynamicPressurePa / 1000, 2, 'kPa')],
  ['Flight', 'Air density', true, (e) => scientific(e.densityKgM3, 'kg/m³')],
  ['Flight', 'Gravity', true, (e) => unit(e.gravityMps2, 2, 'm/s²')],
  ['Trajectory', 'Orbit type', true, (e) => String(e.orbitKind ?? '—')],
  ['Trajectory', 'Eccentricity', true, (e) => num(e.eccentricity, 4)],
  ['Trajectory', 'Inclination', true, (e) => `${num(e.inclinationDeg, 1)}°`],
  ['Trajectory', 'Period', true, (e) => (e.periodS > 0 ? unit(e.periodS / 60, 1, 'min') : '—')],
  ['Trajectory', 'Specific energy', true, (e) => unit(e.specificEnergyJkg / 1e6, 3, 'MJ/kg')],
  ['Trajectory', 'Apogee speed (inertial)', true, (e) => speed(e.velAtApogeeMps)],
  ['Trajectory', 'Next apsis', true, (e) => `${e.nextApsisLabel ?? '—'} ${num(e.timeToNextApsisS)} s`],
  ['Vehicle', 'Pitch', true, (e) => `${num(e.pitchDeg, 1)}°`],
  ['Vehicle', 'Tilt', true, (e) => `${num(e.tiltFromVerticalDeg, 1)}°`],
  ['Vehicle', 'Heading', true, (e) => `${num(e.headingDeg, 1)}°`],
  ['Vehicle', 'Roll', true, (e) => `${num(e.rollDeg, 1)}°`],
  ['Vehicle', 'Body rate', true, (e) => unit(e.omegaRelativeDegS, 2, '°/s')],
  ['Vehicle', 'Angle of attack', true, (e) => `${num(e.aoaDeg, 1)}°`],
  ['Vehicle', 'Mass (dry)', true, (e) => `${tonnes(e.massKg)} (${tonnes(e.dryMassKg)})`],
  ['Vehicle', 'CoM height', true, (e) => unit(e.comHeightM, 2, 'm')],
  ['Vehicle', 'Inertia', true, (e) => scientific(e.inertiaKgM2, 'kg·m²')],
  ['Vehicle', 'Delta-v left', true, (e) => unit(e.deltaVRemainingMps, 0, 'm/s')],
  ['Vehicle', 'Gimbal', true, (e) => `P ${num(e.gimbalPitchDeg, 1)}° · Y ${num(e.gimbalYawDeg, 1)}°`],
  ['Vehicle', 'Clamps', true, (e) => `${e.clampsEngaged ? 'Locked' : 'Free'} · ${e.totalBodies ?? 1} body`],
]);
