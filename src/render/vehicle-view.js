// Vehicle meshes from the part tree (S16, Plan §9.3).
//
// `buildMeshSpecs` (pure) describes the vehicle; this module turns the description into THREE
// objects, one Group per body, and keeps a fleet of groups in step with the simulation bodies and
// the floating origin. Staging needs no special case: a separated body is simply a new entry in
// the body map with its own assembly, so `sync` creates (and on removal disposes) its meshes.
//
// Geometry is cached per shape kind inside one vehicle group; materials are shared by key across
// the fleet and disposed by the fleet view.

import * as THREE from 'three';
import { buildMeshSpecs, summarizeSpecs } from './mesh-specs.js';
import { PALETTE } from './palette.js';
import { createPlumeStub } from './plume.js';
import { resolveQuality } from './quality.js';

const TAU = Math.PI * 2;

function segmentsFor(quality, kind) {
  const base = kind === 'tank' ? quality.earthSegments / 2 : quality.earthSegments;
  return Math.max(8, Math.round(base));
}

function geometryFor(shape, quality) {
  const radial = segmentsFor(quality, shape.segments);
  let geometry;
  if (shape.type === 'cylinder' || shape.type === 'frustum') {
    const radiusTop = shape.type === 'cylinder' ? shape.radius : shape.radiusTop;
    const radiusBottom = shape.type === 'cylinder' ? shape.radius : shape.radiusBottom;
    const partial = shape.phiLength < TAU;
    geometry = new THREE.CylinderGeometry(radiusTop, radiusBottom, shape.height, radial, 1, partial, shape.phiStart, shape.phiLength);
    geometry.rotateX(Math.PI / 2);
    geometry.translate(0, 0, shape.centerZ ?? shape.height / 2);
  } else if (shape.type === 'lathe') {
    const points = shape.profile.map(([r, z]) => new THREE.Vector2(r, z));
    geometry = new THREE.LatheGeometry(points, radial, shape.phiStart, shape.phiLength);
    geometry.rotateX(Math.PI / 2);
  } else if (shape.type === 'box') {
    geometry = new THREE.BoxGeometry(shape.size[0], shape.size[1], shape.size[2]);
    geometry.translate(0, 0, shape.centerZ ?? 0);
  } else if (shape.type === 'plate') {
    geometry = new THREE.BoxGeometry(shape.thickness, shape.span, shape.chord);
    geometry.rotateZ(shape.azimuth ?? 0);
  } else if (shape.type === 'leg') {
    geometry = new THREE.CylinderGeometry(shape.radius, shape.radius * 0.8, shape.length, 8, 1, false);
    geometry.rotateX(Math.PI / 2);
    geometry.translate(0, 0, shape.length / 2);
  } else {
    throw new RangeError(`vehicle-view: unknown shape type "${String(shape.type)}"`);
  }
  geometry.computeBoundingSphere();
  return geometry;
}

function createMaterials() {
  const cache = new Map();
  return {
    get(key) {
      if (cache.has(key)) return cache.get(key);
      const look = PALETTE[key] ?? PALETTE.metal;
      const material = new THREE.MeshStandardMaterial({
        color: look.color,
        roughness: look.roughness,
        metalness: look.metalness,
        side: key === 'fairing' ? THREE.DoubleSide : THREE.FrontSide,
      });
      cache.set(key, material);
      return material;
    },
    dispose() {
      for (const material of cache.values()) material.dispose();
      cache.clear();
    },
  };
}

function rotateByQuat(out, q, v) {
  // v' = q v q*  (q = [w, x, y, z], body/root -> ECI or parent)
  const [w, x, y, z] = q;
  const ix = w * v[0] + y * v[2] - z * v[1];
  const iy = w * v[1] + z * v[0] - x * v[2];
  const iz = w * v[2] + x * v[1] - y * v[0];
  const iw = -x * v[0] - y * v[1] - z * v[2];
  out[0] = ix * w + iw * -x + iy * -z - iz * -y;
  out[1] = iy * w + iw * -y + iz * -x - ix * -z;
  out[2] = iz * w + iw * -z + ix * -y - iy * -x;
  return out;
}

/**
 * Build the mesh group for one assembly.
 * @param {object} assembly
 * @param {{legsDeploy?: number, quality?: string|object}} [options]
 * @returns {THREE.Group} with userData { partIds, specs, summary, plumes, engines }
 */
export function buildVehicleMesh(assembly, { legsDeploy = 0, quality = 'low' } = {}) {
  const preset = typeof quality === 'string' ? resolveQuality(quality) : quality;
  const specs = buildMeshSpecs(assembly, { legsDeploy });
  const group = new THREE.Group();
  group.name = `vehicle:${assembly.root?.id ?? 'assembly'}`;
  const materials = createMaterials();
  const meshes = [];
  const plumes = createPlumeStub({ enabled: preset.plumeFx });
  const engines = [];
  const engineSpecs = [];

  for (const spec of specs) {
    let object;
    if (spec.role === 'leg') {
      object = new THREE.Group();
      object.position.fromArray(spec.position);
      // Core quaternions are [w, x, y, z]; THREE takes (x, y, z, w).
      object.quaternion.set(spec.quaternion[1], spec.quaternion[2], spec.quaternion[3], spec.quaternion[0]);
      const shaft = new THREE.Mesh(geometryFor(spec.shape, preset), materials.get('leg'));
      shaft.castShadow = preset.shadows;
      object.add(shaft);
      const foot = new THREE.Mesh(
        new THREE.CylinderGeometry(spec.shape.footRadius, spec.shape.footRadius * 0.9, 0.12, 10),
        materials.get('leg'),
      );
      foot.geometry.rotateX(Math.PI / 2);
      foot.geometry.translate(0, 0, spec.shape.length);
      foot.castShadow = preset.shadows;
      object.add(foot);
    } else {
      object = new THREE.Mesh(geometryFor(spec.shape, preset), materials.get(spec.material));
      object.position.fromArray(spec.position);
      object.quaternion.set(spec.quaternion[1], spec.quaternion[2], spec.quaternion[3], spec.quaternion[0]);
      object.castShadow = preset.shadows;
      object.receiveShadow = preset.shadows;
      if (spec.role === 'engine') {
        const direction = rotateByQuat([0, 0, 0], spec.quaternion, [0, 0, 1]);
        engines.push({ partId: spec.partId, position: spec.position, radius: spec.shape.radiusBottom, direction });
        engineSpecs.push(spec);
      }
    }
    object.name = `${spec.role}:${spec.partId}`;
    group.add(object);
    meshes.push(object);
  }

  plumes.object.name = 'plumes';
  for (const engine of engines) plumes.addEngine(engine.partId, engine);
  group.add(plumes.object);

  group.userData = {
    partIds: specs.map((spec) => spec.partId),
    specs,
    summary: summarizeSpecs(specs),
    plumes: plumes,
    engines,
    meshes,
    materials,
  };
  return group;
}

/** Dispose every geometry/material this vehicle group owns. */
export function disposeVehicleMesh(group) {
  if (!group) return;
  group.userData.plumes?.dispose();
  for (const mesh of group.userData.meshes ?? []) {
    if (mesh.geometry) mesh.geometry.dispose();
    for (const child of mesh.children ?? []) child.geometry?.dispose();
  }
  group.userData.materials?.dispose();
}

const tmpRender = new Float64Array(3);
const tmpRoot = new Float64Array(3);
const NO_COM = Float64Array.of(0, 0, 0);

/**
 * Fleet of vehicle groups synced to a body map and a floating origin.
 * @param {THREE.Scene|THREE.Object3D} parent
 * @param {{quality?: string|object}} [options]
 */
export function createFleetView(parent, { quality = 'low' } = {}) {
  if (!parent || typeof parent.add !== 'function') throw new TypeError('createFleetView: needs a THREE parent object');
  const groups = new Map();
  const preset = typeof quality === 'string' ? resolveQuality(quality) : quality;

  function createFor(body) {
    if (!body.assembly) return null;
    const group = buildVehicleMesh(body.assembly, { legsDeploy: body.legsDeploy ?? 0, quality: preset });
    group.name = `body:${body.id}`;
    // The assembly revision is stamped on the group so a staging cut (which mutates this body's
    // part tree) rebuilds its meshes instead of leaving the detached parts drawn on both bodies.
    group.userData.assemblyRevision = body.assembly.revision;
    parent.add(group);
    groups.set(body.id, group);
    return group;
  }

  return {
    groups,
    get size() { return groups.size; },
    /** Create/remove/update one group per body, positioned relative to `origin`. */
    sync(bodies, origin) {
      for (const [id, group] of [...groups]) {
        if (!bodies.has(id)) {
          parent.remove(group);
          disposeVehicleMesh(group);
          groups.delete(id);
        }
      }
      for (const body of bodies.values()) {
        const existing = groups.get(body.id);
        if (existing && existing.userData.assemblyRevision !== (body.assembly?.revision ?? null)) {
          parent.remove(existing);
          disposeVehicleMesh(existing);
          groups.delete(body.id);
        }
        const group = groups.get(body.id) ?? createFor(body);
        if (!group) continue;
        group.userData.assemblyRevision = body.assembly.revision;
        // Meshes are built in root-part coordinates; body.r is the centre of mass. Place the group
        // at the root (aft) origin, r - R(q) comRoot, or the whole vehicle is drawn one COM offset
        // too high (floating above the pad and shifted in flight).
        rotateByQuat(tmpRoot, body.q, body.comRoot ?? NO_COM);
        tmpRoot[0] = body.r[0] - tmpRoot[0];
        tmpRoot[1] = body.r[1] - tmpRoot[1];
        tmpRoot[2] = body.r[2] - tmpRoot[2];
        origin.toRender(tmpRender, tmpRoot);
        group.position.set(tmpRender[0], tmpRender[1], tmpRender[2]);
        const q = body.q;
        group.quaternion.set(q[1], q[2], q[3], q[0]);
        group.visible = true;
      }
      return groups;
    },
    /** Mass-flow fraction per engine part id (plume stub). Missing ids are cleared. */
    setFlows(flows) {
      for (const group of groups.values()) {
        const plume = group.userData.plumes;
        if (!plume) continue;
        for (const engine of group.userData.engines) plume.setFlow(engine.partId, flows?.[engine.partId] ?? 0);
      }
    },
    dispose() {
      for (const group of groups.values()) {
        parent.remove(group);
        disposeVehicleMesh(group);
      }
      groups.clear();
    },
  };
}
