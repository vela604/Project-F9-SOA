#!/usr/bin/env node
// S11 integrator measurement (Plan §14 evidence). Compares candidate schemes at the project's fixed step DT
// on representative cases and prints accuracy and cost. Headless, deterministic, no I/O besides stdout.
//   node tools/measure-integrators.mjs [--quick]
//
// Translation schemes (state r, v in ECI; a = a(r, v, t)):
//   semi  semi-implicit Euler, one acceleration evaluation per step
//   kdk   kick-drift-kick (velocity-Verlet form) with velocity-dependent forces evaluated at the half-step velocity,
//         two evaluations per step (valid split: gravity is position-dependent, drag/thrust enter as kicks)
//   rk4   classical RK4, four evaluations per step
// Rotation schemes (body-frame Euler equation I w' = tau - w x I w, quaternion q):
//   exp1  explicit Euler on w, then the exact exponential map with the NEW w, one torque evaluation per step
//   exp2  RK4 on w only (torque frozen over the step), exponential map with the mean of the stage rates
//   rk4q  RK4 on the joint (q, w) state with renormalisation

import { DT, EARTH, G0 } from '../src/config/constants.js';
import { gravityAcceleration, gravityPotential } from '../src/world/gravity.js';
import { atmosphere, createAtmosphereState } from '../src/world/atmosphere-us76.js';
import * as quat from '../src/math/quat.js';
import * as mat3 from '../src/math/mat3.js';
import { createWorkspace, rk4, renormalizeQuats } from '../src/math/integrators.js';

const quick = process.argv.includes('--quick');
const OMEGA = EARTH.omega;
const atm = createAtmosphereState();

// ------------------------------------------------------------------ translation
const stepSemi = (acc, s, dt) => {
  acc(s.r, s.v, s.a);
  for (let i = 0; i < 3; i += 1) { s.v[i] += s.a[i] * dt; s.r[i] += s.v[i] * dt; }
  return 1;
};
const _a2 = new Float64Array(3), _vh = new Float64Array(3);
const stepKdk = (acc, s, dt) => {
  acc(s.r, s.v, s.a);
  for (let i = 0; i < 3; i += 1) { _vh[i] = s.v[i] + 0.5 * dt * s.a[i]; s.r[i] += dt * _vh[i]; }
  acc(s.r, _vh, _a2);
  for (let i = 0; i < 3; i += 1) s.v[i] = _vh[i] + 0.5 * dt * _a2[i];
  return 2;
};
const ws6 = createWorkspace(6);
const y6 = new Float64Array(6);
const stepRk4 = (acc, s, dt) => {
  y6.set(s.r, 0); y6.set(s.v, 3);
  const f = (t, y, out) => { acc(y.subarray(0, 3), y.subarray(3, 6), s.a); out[0] = y[3]; out[1] = y[4]; out[2] = y[5]; out[3] = s.a[0]; out[4] = s.a[1]; out[5] = s.a[2]; };
  rk4(f, 0, y6, dt, ws6);
  s.r.set(y6.subarray(0, 3)); s.v.set(y6.subarray(3, 6));
  return 4;
};
const TRANS = { semi: stepSemi, kdk: stepKdk, rk4: stepRk4 };

let evals = 0;
const orbitAcc = (j2) => (r, v, out) => { evals += 1; return gravityAcceleration(out, r, { j2 }); };
const energy = (s, j2) => 0.5 * (s.v[0] ** 2 + s.v[1] ** 2 + s.v[2] ** 2) + gravityPotential(s.r, { j2 });
const hvec = (s) => [s.r[1] * s.v[2] - s.r[2] * s.v[1], s.r[2] * s.v[0] - s.r[0] * s.v[2], s.r[0] * s.v[1] - s.r[1] * s.v[0]];

function orbitCase(name, step, j2, orbits) {
  const r0 = EARTH.a + 400e3;
  const s = { r: Float64Array.of(r0, 0, 0), v: Float64Array.of(0, Math.sqrt(EARTH.GM / r0) * Math.cos(0.9), Math.sqrt(EARTH.GM / r0) * Math.sin(0.9)), a: new Float64Array(3) };
  const period = 2 * Math.PI * Math.sqrt(r0 ** 3 / EARTH.GM);
  const n = Math.round((orbits * period) / DT);
  const e0 = energy(s, j2); const h0 = hvec(s);
  const acc = orbitAcc(j2); evals = 0;
  let eMaxDev = 0;
  const t0 = process.hrtime.bigint();
  for (let k = 0; k < n; k += 1) {
    step(acc, s, DT);
    if (k % 800 === 0) eMaxDev = Math.max(eMaxDev, Math.abs((energy(s, j2) - e0) / e0));
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  const h1 = hvec(s);
  const dh = Math.hypot(h1[0] - h0[0], h1[1] - h0[1], h1[2] - h0[2]) / Math.hypot(...h0);
  return { name, orbits, steps: n, evalsPerStep: evals / n, eMaxDev, dhRel: dh, dhz: Math.abs(h1[2] - h0[2]) / Math.abs(h0[2]), ms };
}

// Ballistic drop with the US76 atmosphere, co-rotating air, quadratic drag (ballistic coefficient beta = m / (Cd A)).
const BETA = 400; // kg/m^2, representative of a dense stage
const CD = 1;
function dropAcc(r, v, out) {
  evals += 1;
  gravityAcceleration(out, r, { j2: true });
  const rr = Math.hypot(r[0], r[1], r[2]);
  const alt = rr - EARTH.a; // spherical altitude is enough for a scheme comparison
  atmosphere(atm, alt);
  const vx = v[0] + OMEGA * r[1], vy = v[1] - OMEGA * r[0], vz = v[2]; // v - w x r
  const sp = Math.hypot(vx, vy, vz);
  const k = -0.5 * atm.rho * CD * sp / BETA;
  out[0] += k * vx; out[1] += k * vy; out[2] += k * vz;
  return out;
}
function dropNg(r, v, out) { // drag only
  evals += 1;
  const alt = Math.hypot(r[0], r[1], r[2]) - EARTH.a;
  atmosphere(atm, alt);
  const vx = v[0] + OMEGA * r[1], vy = v[1] - OMEGA * r[0], vz = v[2];
  const k = -0.5 * atm.rho * CD * Math.hypot(vx, vy, vz) / BETA;
  out[0] = k * vx; out[1] = k * vy; out[2] = k * vz;
  return out;
}
// "Frozen" variants: gravity is re-evaluated at every stage (cheap, analytic) but the non-gravitational
// acceleration (drag, thrust, aero) is assembled ONCE per tick at the start state and held over the step.
const _g = new Float64Array(3), _n = new Float64Array(3), _gh = new Float64Array(3);
const stepKdkFrozen = (acc, s, dt) => {
  gravityAcceleration(_g, s.r, { j2: true }); dropNg(s.r, s.v, _n);
  for (let i = 0; i < 3; i += 1) { _vh[i] = s.v[i] + 0.5 * dt * (_g[i] + _n[i]); s.r[i] += dt * _vh[i]; }
  gravityAcceleration(_gh, s.r, { j2: true });
  for (let i = 0; i < 3; i += 1) s.v[i] = _vh[i] + 0.5 * dt * (_gh[i] + _n[i]);
  return 1;
};
const stepRk4Frozen = (acc, s, dt) => {
  dropNg(s.r, s.v, _n);
  y6.set(s.r, 0); y6.set(s.v, 3);
  rk4((t, y, out) => { gravityAcceleration(_g, y.subarray(0, 3), { j2: true }); out[0] = y[3]; out[1] = y[4]; out[2] = y[5]; out[3] = _g[0] + _n[0]; out[4] = _g[1] + _n[1]; out[5] = _g[2] + _n[2]; }, 0, y6, dt, ws6);
  s.r.set(y6.subarray(0, 3)); s.v.set(y6.subarray(3, 6));
  return 1;
};
const DROP_SCHEMES = { ...TRANS, 'kdk-frozen': stepKdkFrozen, 'rk4-frozen': stepRk4Frozen };
function dropRun(step, dt, seconds, start) {
  const r = Float64Array.of(EARTH.a + start.alt, 0, 0);
  const s = { r, v: Float64Array.of(-start.down, OMEGA * r[0] + start.along, 0), a: new Float64Array(3) };
  const n = Math.round(seconds / dt); evals = 0;
  const t0 = process.hrtime.bigint();
  for (let k = 0; k < n; k += 1) step(dropAcc, s, dt);
  return { s, ms: Number(process.hrtime.bigint() - t0) / 1e6, evalsPerStep: evals / n };
}

// ------------------------------------------------------------------ rotation
const I = Float64Array.of(120, 5, -3, 5, 900, 8, -3, 8, 950);
const Iinv = mat3.invert(mat3.create(), I);
const _L = new Float64Array(3), _c = new Float64Array(3), _t = new Float64Array(3);
function wdot(out, w, tau) {
  mat3.mulVec(_L, I, w);
  _c[0] = w[1] * _L[2] - w[2] * _L[1]; _c[1] = w[2] * _L[0] - w[0] * _L[2]; _c[2] = w[0] * _L[1] - w[1] * _L[0];
  _t[0] = tau[0] - _c[0]; _t[1] = tau[1] - _c[1]; _t[2] = tau[2] - _c[2];
  return mat3.mulVec(out, Iinv, _t);
}
const wd = new Float64Array(3);
const rotExp1 = (s, tau, dt) => {
  wdot(wd, s.w, tau);
  for (let i = 0; i < 3; i += 1) s.w[i] += dt * wd[i];
  quat.integrateBodyRates(s.q, s.q, s.w, dt); quat.renormalize(s.q, s.q);
};
const ws3 = createWorkspace(3); const w3 = new Float64Array(3); const wm = new Float64Array(3);
const rotExp2 = (s, tau, dt) => {
  w3.set(s.w); const w0 = Float64Array.from(w3);
  rk4((t, y, out) => wdot(out, y, tau), 0, w3, dt, ws3);
  for (let i = 0; i < 3; i += 1) wm[i] = 0.5 * (w0[i] + w3[i]);
  s.w.set(w3);
  quat.integrateBodyRates(s.q, s.q, wm, dt); quat.renormalize(s.q, s.q);
};
const ws7 = createWorkspace(7); const y7 = new Float64Array(7); const qd = new Float64Array(4); const wdd = new Float64Array(3);
const rotRk4q = (s, tau, dt) => {
  y7.set(s.q, 0); y7.set(s.w, 4);
  rk4((t, y, out) => { quat.derivative(qd, y, y.subarray(4, 7)); wdot(wdd, y.subarray(4, 7), tau); out.set(qd, 0); out.set(wdd, 4); }, 0, y7, dt, ws7);
  renormalizeQuats(y7, [0]); s.q.set(y7.subarray(0, 4)); s.w.set(y7.subarray(4, 7));
};
const ROT = { exp1: rotExp1, exp2: rotExp2, rk4q: rotRk4q };
const _Lb = new Float64Array(3), _Lw = new Float64Array(3);
const rotKinetic = (s) => 0.5 * (s.w[0] * mat3.mulVec(_Lb, I, s.w)[0] + s.w[1] * _Lb[1] + s.w[2] * _Lb[2]);
const angMomInertial = (s) => quat.rotate(_Lw, s.q, mat3.mulVec(_Lb, I, s.w)).slice();
function rotationCase(name, fn, seconds) {
  const s = { q: Float64Array.of(1, 0, 0, 0), w: Float64Array.of(0.3, 1.6, 0.2) };
  const n = Math.round(seconds / DT); const tau = new Float64Array(3);
  const e0 = rotKinetic(s); const L0 = angMomInertial(s);
  let eMax = 0; const t0 = process.hrtime.bigint();
  for (let k = 0; k < n; k += 1) { fn(s, tau, DT); if (k % 400 === 0) eMax = Math.max(eMax, Math.abs((rotKinetic(s) - e0) / e0)); }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  const L1 = angMomInertial(s);
  return { name, seconds, eMax, dL: Math.hypot(L1[0] - L0[0], L1[1] - L0[1], L1[2] - L0[2]) / Math.hypot(...L0), qErr: Math.abs(quat.norm(s.q) - 1), ms };
}
function rotRef(seconds, tau) { // reference: RK4q at DT/16
  const s = { q: Float64Array.of(1, 0, 0, 0), w: Float64Array.of(0.3, 1.6, 0.2) };
  const h = DT / 16; const n = Math.round(seconds / h);
  for (let k = 0; k < n; k += 1) rotRk4q(s, tau, h);
  return s;
}

// ------------------------------------------------------------------ run
const fmt = (x) => x.toExponential(2);
const orbits = quick ? 2 : 10;
console.log(`# DT = ${DT} s (${1 / DT} Hz)  quick=${quick}`);
console.log('\n## LEO 400 km, inclined, vacuum');
for (const j2 of [false, true]) {
  for (const [name, step] of Object.entries(TRANS)) {
    const r = orbitCase(name, step, j2, orbits);
    console.log(`j2=${j2} ${name.padEnd(4)} orbits ${r.orbits}  evals/step ${r.evalsPerStep}  max|dE/E| ${fmt(r.eMaxDev)}  |dh|/h ${fmt(r.dhRel)}  dHz/Hz ${fmt(r.dhz)}  cpu ${r.ms.toFixed(0)} ms`);
  }
}
const DROPS = [
  { label: 'drop from rest at 30 km, 180 s', start: { alt: 30e3, down: 0, along: 0 }, seconds: quick ? 60 : 180 },
  { label: 'fast descent from 50 km at 1500 m/s, 60 deg below horizontal, 40 s', start: { alt: 50e3, down: 1299, along: 750 }, seconds: 40 },
];
for (const drop of DROPS) {
  console.log(`\n## Atmospheric ${drop.label} (US76, co-rotating air, quadratic drag), error vs RK4 at DT/16`);
  const ref = dropRun(stepRk4, DT / 16, drop.seconds, drop.start).s;
  for (const [name, step] of Object.entries(DROP_SCHEMES)) {
    const { s, ms, evalsPerStep } = dropRun(step, DT, drop.seconds, drop.start);
    const dr = Math.hypot(s.r[0] - ref.r[0], s.r[1] - ref.r[1], s.r[2] - ref.r[2]);
    const dv = Math.hypot(s.v[0] - ref.v[0], s.v[1] - ref.v[1], s.v[2] - ref.v[2]);
    console.log(`${name.padEnd(10)} drag evals/step ${evalsPerStep}  |dr| ${fmt(dr)} m  |dv| ${fmt(dv)} m/s  (|v_ref| ${Math.hypot(...ref.v).toFixed(1)})  cpu ${ms.toFixed(0)} ms`);
  }
}
console.log('\n## Torque-free asymmetric tumble (full inertia tensor)');
const T_ROT = quick ? 120 : 600;
for (const [name, fn] of Object.entries(ROT)) {
  let r;
  try { r = rotationCase(name, fn, T_ROT); } catch (error) { console.log(`${name.padEnd(5)} DIVERGED (${error.message.slice(0, 50)})`); continue; }
  console.log(`${name.padEnd(5)} ${T_ROT} s  max|dE/E| ${fmt(r.eMax)}  |dL|/L ${fmt(r.dL)}  | |q|-1 | ${fmt(r.qErr)}  cpu ${r.ms.toFixed(0)} ms`);
}
console.log('\n## Constant body torque (attitude error vs RK4q at DT/16, angle between attitudes)');
const tauC = Float64Array.of(3, -2, 1); // N m: body rates stay of order 1 rad/s, as for a real vehicle
const T_T = quick ? 30 : 120;
const rr = rotRef(T_T, tauC);
for (const [name, fn] of Object.entries(ROT)) {
  const s = { q: Float64Array.of(1, 0, 0, 0), w: Float64Array.of(0.3, 1.6, 0.2) };
  const n = Math.round(T_T / DT);
  try {
    for (let k = 0; k < n; k += 1) fn(s, tauC, DT);
    console.log(`${name.padEnd(5)} attitude error ${fmt(quat.angleBetween(s.q, rr.q))} rad  |dw| ${fmt(Math.hypot(s.w[0] - rr.w[0], s.w[1] - rr.w[1], s.w[2] - rr.w[2]))} rad/s`);
  } catch (error) {
    console.log(`${name.padEnd(5)} DIVERGED (${error.message.slice(0, 60)})`);
  }
}
