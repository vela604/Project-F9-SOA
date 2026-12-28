import { raoRadius } from './nozzle-profile.js';
// Higher-fidelity type models for the component stage. THREE is injected; shapes are visual estimates.
const merlin = (record, { THREE, mat, addMesh: addMeshRaw }) => {
  const addMesh = (parent, geometry, material, x = 0, y = 0, z = 0, name = '', rot = null) => {
    const mesh = addMeshRaw(parent, geometry, material, x, y, z, name, rot);
    const primary = name === 'thruster-rao-bell' || name === 'thruster-niobium-extension';
    mesh.userData.shadowCaster = primary;
    mesh.castShadow = primary;
    mesh.receiveShadow = primary;
    return mesh;
  };
  const vac = /vacuum/i.test(record.displayName ?? record.id);
  const g = new THREE.Group();
  g.name = 'model-thruster';
  const metal = (color, roughness = 0.38, metalness = 0.85) => mat({ color, roughness, metalness, side: THREE.DoubleSide });
  const steel = metal(0x9aa0a8), dark = metal(0x45474d, 0.5), copper = metal(0x9a6a4c, 0.42), black = metal(0x25262b, 0.62, 0.55);
  const exitR = vac ? 1.65 : 0.46, throatR = 0.13, base = 0.14, nozzle = vac ? 2.75 : 1.55, throat = base + nozzle;
  const radius = (s) => raoRadius(throatR, exitR, nozzle, s * nozzle, { exitDeg: vac ? 7 : 8 }); // s: 0 at throat, 1 at exit
  const lathe = (from, to, material, name) => {
    const pts = [];
    for (let i = 0; i <= 24; i += 1) { const s = to + ((from - to) * i) / 24; pts.push(new THREE.Vector2(radius(s), throat - s * nozzle)); }
    return addMesh(g, new THREE.LatheGeometry(pts, 72), material, 0, 0, 0, name);
  };
  const ring = (r, tube, y, material, name) => addMesh(g, new THREE.TorusGeometry(r, tube, 10, 72), material, 0, y, 0, name, { x: Math.PI / 2 });
  const pipe = (points, r, material, name) => addMesh(g, new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points.map((p) => new THREE.Vector3(...p))), 40, r, 14), material, 0, 0, 0, name);
  const can = (rt, rb, h, material, x, y, z, name) => addMesh(g, new THREE.CylinderGeometry(rt, rb, h, 36), material, x, y, z, name);

  // Nozzle. Vacuum: short cooled section plus thin radiatively cooled extension with stiffeners.
  const split = vac ? 0.24 : 1;
  lathe(0, split, vac ? steel : copper, 'thruster-rao-bell');
  if (vac) {
    lathe(split, 1, black, 'thruster-niobium-extension');
    ring(radius(split), 0.035, throat - split * nozzle, steel, 'thruster-extension-joint');
    for (const s of [0.5, 0.75, 1]) ring(radius(s), 0.014, throat - s * nozzle, dark, 'thruster-stiffener');
  } else {
    for (let i = 0; i < 48; i += 1) { // coolant channels
      const a = (i / 48) * Math.PI * 2;
      pipe([0.06, 0.3, 0.55, 0.8, 1].map((s) => [Math.cos(a) * radius(s), throat - s * nozzle, Math.sin(a) * radius(s)]), 0.006, copper, 'thruster-regen-channel');
    }
    ring(exitR, 0.028, base, steel, 'thruster-exit-manifold');
  }
  // Fuel manifold, chamber, injector dome and gimbal mount.
  const manifoldS = vac ? 0.22 : 0.3;
  ring(radius(manifoldS) + 0.03, 0.045, throat - manifoldS * nozzle, steel, 'thruster-fuel-manifold');
  can(0.2, 0.2, 0.34, copper, 0, throat + 0.25, 0, 'thruster-combustion-chamber');
  can(0.2, throatR, 0.1, copper, 0, throat + 0.04, 0, 'thruster-throat');
  for (const y of [0.1, 0.25, 0.4]) ring(0.205, 0.018, throat + y, dark, 'thruster-chamber-band');
  addMesh(g, new THREE.SphereGeometry(0.21, 32, 16, 0, Math.PI * 2, 0, Math.PI / 2), steel, 0, throat + 0.42, 0, 'thruster-injector-dome');
  can(0.09, 0.12, 0.16, dark, 0, throat + 0.68, 0, 'thruster-gimbal-ring');
  can(0.3, 0.3, 0.05, steel, 0, throat + 0.79, 0, 'thruster-mount-plate');
  // Single-shaft turbopump beside the chamber, LOX inlet on top.
  const x = 0.42, y = throat + 0.24;
  can(0.11, 0.11, 0.2, steel, x, y + 0.2, 0, 'thruster-lox-pump');
  can(0.14, 0.14, 0.16, dark, x, y + 0.02, 0, 'thruster-fuel-pump');
  can(0.12, 0.1, 0.18, copper, x, y - 0.16, 0, 'thruster-turbine');
  pipe([[x, y + 0.3, 0], [x, y + 0.56, 0], [0.2, y + 0.62, 0], [0, y + 0.3, 0]], 0.065, steel, 'thruster-lox-duct');
  pipe([[x, y, 0.1], [0.3, y - 0.2, 0.3], [0, throat - manifoldS * nozzle, radius(manifoldS) + 0.05]], 0.045, steel, 'thruster-fuel-duct');
  // Gas generator and turbine exhaust running down beside the nozzle.
  addMesh(g, new THREE.SphereGeometry(0.1, 24, 16), dark, x - 0.06, y - 0.12, -0.24, 'thruster-gas-generator');
  const end = vac ? split : 0.95;
  pipe([[x, y - 0.24, 0], ...[0.12, 0.5, 1].map((k) => [radius(end * k) + 0.14, throat - end * k * nozzle, 0])], vac ? 0.08 : 0.065, black, 'thruster-exhaust-duct');
  // Two thrust-vector actuators, ninety degrees apart.
  for (const [dx, dz] of [[-1, 0], [0, -1]]) {
    pipe([[dx * 0.22, throat + 0.12, dz * 0.22], [dx * 0.36, throat + 0.46, dz * 0.36]], 0.035, dark, 'thruster-actuator');
    pipe([[dx * 0.36, throat + 0.46, dz * 0.36], [dx * 0.46, throat + 0.77, dz * 0.46]], 0.02, steel, 'thruster-actuator-rod');
  }
  for (const s of [0.08, 0.16]) ring(radius(s) + 0.012, 0.009, throat - s * nozzle, dark, 'thruster-hose-loop');
  return { group: g, key: vac ? 'merlin-vacuum' : 'merlin-1d' };
};

const MODELS = { 'merlin-1d': merlin, 'merlin-vacuum': merlin };

export const realisticModel = (record, kit) => MODELS[record.id]?.(record, kit) ?? null;
