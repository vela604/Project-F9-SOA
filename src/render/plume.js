// Engine plume FX stub (S16, Plan §9.3).
//
// One additive cone per engine, scaled and faded by the mass-flow fraction. It is a visual cue, not
// a flow model: no expansion, Mach discs, interactions or lighting. `enabled: false` presets keep
// the meshes out of the scene entirely (S16 'low' quality).

import * as THREE from 'three';

const CONE_SEGMENTS = 12;
const PLUME_LENGTH = 7; // cone length at full flow, in nozzle radii
const PLUME_RADIUS = 1.35; // cone base radius, in nozzle radii

/**
 * @param {{enabled?: boolean}} [options]
 * @returns {{object: THREE.Group, meshes: Map<string, THREE.Mesh>, setEngine(id, {position, radius}), setFlow(id, flow), clear(), dispose()}}
 */
export function createPlumeStub({ enabled = true } = {}) {
  const object = new THREE.Group();
  object.name = 'plumes';
  object.visible = enabled;
  const meshes = new Map();
  const geometry = new THREE.ConeGeometry(1, 1, CONE_SEGMENTS, 1, true);
  // Cone points along +Y with its apex up; move the apex to the origin so scaling stretches aft.
  geometry.translate(0, -0.5, 0);
  const material = new THREE.MeshBasicMaterial({
    color: 0xffc27a,
    transparent: true,
    opacity: 0.55,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  function addEngine(id, { position, radius, direction = [0, 0, 1] }) {
    if (meshes.has(id)) return meshes.get(id);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = `plume:${id}`;
    mesh.position.set(position[0], position[1], position[2]);
    mesh.userData.radius = radius;
    mesh.userData.direction = direction;
    // Nozzle exit plane: plume leaves along the engine's thrust axis (+Z in the part frame).
    mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(-direction[0], -direction[1], -direction[2]).normalize());
    mesh.visible = false;
    object.add(mesh);
    meshes.set(id, mesh);
    return mesh;
  }

  function setFlow(id, flow) {
    const mesh = meshes.get(id);
    if (!mesh) return;
    const f = Math.max(0, Math.min(1, flow));
    mesh.visible = enabled && f > 0;
    if (!mesh.visible) return;
    const radius = mesh.userData.radius;
    mesh.scale.set(radius * PLUME_RADIUS, radius * PLUME_LENGTH * f, radius * PLUME_RADIUS);
    mesh.material.opacity = 0.25 + 0.45 * f;
  }

  function clear() {
    for (const mesh of meshes.values()) mesh.visible = false;
  }

  function dispose() {
    object.removeFromParent();
    geometry.dispose();
    material.dispose();
    meshes.clear();
  }

  return { object, meshes, addEngine, setFlow, clear, dispose };
}
