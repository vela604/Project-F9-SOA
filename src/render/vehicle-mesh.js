/**
 * S16 procedural vehicle meshes.
 *
 * The mesh builder walks an S10 `Assembly` and turns each part into a Three.js primitive purely from
 * the part's resolved capabilities: tanks (`propellantTank`), structures (`geometry` +
 * `structureReport`), engines (`resolvedEngine`), grid fins (`aeroSurface.kind === 'grid-fin'`) and
 * generic bodies. Nothing here branches on a vehicle id.
 *
 * Three.js is injected: `buildVehicleMesh(assembly, { THREE, segments })`. That keeps the module
 * free of a top-level `'three'` import, so headless Node tests can pass a tiny stub.
 *
 * Frames: parts are placed in the vehicle ROOT frame (+Z = nose) using `assembly.transformOf`, so a
 * part mesh starts at its part origin. `createVehicleMeshManager.sync` positions the body group with
 * the root position (`body.r - R(q) comRoot`) and the floating-origin quaternion.
 */

import { rootPositionEci } from '../sim/state.js';

const NOZZLE_LENGTH_FACTOR = 2.4;
const FIN_THICKNESS = 0.06;
const LEG_STRUT_FRACTION = 0.16;
const TANK_BAND_FRACTION = 0.06;
const HALF_TURN = Math.PI;
const FULL_TURN = Math.PI * 2;

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const isNumber = (x) => typeof x === 'number' && Number.isFinite(x);

function makeMaterials(THREE, wireframe) {
  const standard = (color, roughness, metalness, extra = {}) => new THREE.MeshStandardMaterial({
    color,
    roughness,
    metalness,
    wireframe: !!wireframe,
    ...extra,
  });
  const doubleSide = THREE.DoubleSide !== undefined ? { side: THREE.DoubleSide } : {};
  return {
    tank: standard(0xeef1f5, 0.55, 0.08),
    tankBand: standard(0xb8c0ca, 0.35, 0.55),
    carbon: standard(0x1c2026, 0.45, 0.2),
    metal: standard(0xd7dde5, 0.4, 0.6),
    fairing: standard(0xf2f4f8, 0.5, 0.1, doubleSide),
    fairingInner: standard(0x2c313a, 0.65, 0.15, doubleSide),
    leg: standard(0x181c22, 0.5, 0.25),
    engine: standard(0x2a2e35, 0.35, 0.75),
    gridFin: standard(0x6e757d, 0.4, 0.7),
    payload: standard(0xc8a84b, 0.5, 0.6),
    payloadMetal: standard(0x9aa5b1, 0.45, 0.55),
  };
}

function findSurface(capability, kind) {
  const value = capability?.aeroSurface ?? capability?.shroudedAeroSurface;
  if (!value) return null;
  const list = Array.isArray(value) ? value : [value];
  return list.find((surface) => surface.kind === kind || surface.kind === 'gridFin') ?? null;
}

/**
 * Build a data-driven mesh for one assembly.
 * @param {object} assembly  S10 Assembly
 * @param {object} options
 * @param {object} options.THREE  injected Three.js namespace
 * @param {number} [options.segments=24]
 * @param {boolean} [options.wireframe=false]
 * @returns {{group:object, revision:number, nodeKey:string, engines:Map, gridFins:Map, legs:Array, materials:Array, meshCount:number, disposed:boolean, dispose:Function}}
 */
export function buildVehicleMesh(assembly, { THREE, segments = 24, wireframe = false } = {}) {
  if (!THREE) throw new TypeError('buildVehicleMesh: THREE must be injected');
  if (!assembly || !assembly.nodes) throw new TypeError('buildVehicleMesh: pass an S10 assembly');
  const radialSegments = Math.max(3, Math.floor(segments));

  const group = new THREE.Group();
  group.name = 'vehicle';
  group.userData = { kind: 'vehicle' };
  const materials = makeMaterials(THREE, wireframe);
  const materialList = Object.values(materials);
  const geometries = [];

  const engines = new Map();
  const gridFins = new Map();
  const legs = [];
  let meshCount = 0;

  const cylinderZ = (radiusTop, radiusBottom, length, options = {}) => {
    const {
      thetaStart = 0,
      thetaLength = FULL_TURN,
      openEnded = false,
      material = materials.metal,
    } = options;
    const geometry = new THREE.CylinderGeometry(radiusTop, radiusBottom, length, radialSegments, 1, openEnded, thetaStart, thetaLength);
    if (geometry.rotateX) geometry.rotateX(HALF_TURN / 2);
    if (geometry.translate) geometry.translate(0, 0, length / 2);
    geometries.push(geometry);
    const mesh = new THREE.Mesh(geometry, material);
    meshCount += 1;
    return mesh;
  };

  const latheZ = (points, length, options = {}) => {
    const { phiStart = 0, phiLength = FULL_TURN, material = materials.metal } = options;
    const geometry = new THREE.LatheGeometry(points, radialSegments, phiStart, phiLength);
    if (geometry.rotateX) geometry.rotateX(HALF_TURN / 2);
    if (geometry.translate) geometry.translate(0, 0, length);
    geometries.push(geometry);
    const mesh = new THREE.Mesh(geometry, material);
    meshCount += 1;
    return mesh;
  };

  /** Tangent-ogive profile from base radius to tip, as LatheGeometry Vector2 points. */
  const ogivePoints = (radius, length, steps = 24) => {
    const rho = (radius * radius + length * length) / (2 * radius);
    const points = [];
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps;
      const x = t * length;
      const y = Math.sqrt(Math.max(0, rho * rho - x * x)) - (rho - radius);
      points.push(new THREE.Vector2(Math.max(0, y), x));
    }
    return points;
  };

  const partGroup = (part, renderType) => {
    const pose = assembly.transformOf(part.id);
    const node = new THREE.Group();
    node.name = part.id;
    node.userData = { partId: part.id, partKind: part.kind, renderType };
    node.position.set(pose.position[0], pose.position[1], pose.position[2]);
    node.quaternion.set(pose.orientation[1], pose.orientation[2], pose.orientation[3], pose.orientation[0]);
    return node;
  };

  // ---- tanks -------------------------------------------------------------------------------------

  const buildTank = (part) => {
    const holder = part.capabilities.propellantTank;
    const params = holder?.tank?.params ?? {};
    const outer = holder?.tank?.geometry?.outer ?? {};
    const radius = isNumber(params.outerRadius) ? params.outerRadius : 1;
    const length = isNumber(outer.length) ? outer.length : 4;
    const node = partGroup(part, 'tank');
    node.add(cylinderZ(radius, radius, length, { material: materials.tank }));
    const bandHeight = Math.max(0.02, radius * TANK_BAND_FRACTION);
    for (const shape of outer.shapes ?? []) {
      if (shape.curved !== true) continue;
      const z = shape.kind === 'aftDome' ? shape.zMax : shape.zMin;
      if (!isNumber(z)) continue;
      const band = cylinderZ(radius * 1.012, radius * 1.012, bandHeight, { material: materials.tankBand });
      band.position.z = z - bandHeight / 2;
      node.add(band);
    }
    group.add(node);
  };

  // ---- structures --------------------------------------------------------------------------------

  const structureMaterial = (part) => {
    const material = part.capabilities?.geometry?.params?.material ?? '';
    if (part.kind === 'interstage' || part.kind === 'fairing' || String(material).includes('carbon')) return materials.carbon;
    return materials.metal;
  };

  const buildStructure = (part) => {
    const geometry = part.capabilities.geometry;
    const params = geometry?.params ?? {};
    const type = geometry?.type ?? 'cylinder';

    if (type === 'legSet') {
      const node = partGroup(part, 'legs');
      const legParams = part.capabilities.legParams ?? params;
      const count = isNumber(legParams.legCount) ? Math.floor(legParams.legCount) : 4;
      const legLength = isNumber(legParams.legLength) ? legParams.legLength : 6;
      const attachRadius = isNumber(legParams.attachRadius) ? legParams.attachRadius : 1.8;
      const diameter = isNumber(legParams.outerDiameter) ? legParams.outerDiameter : 0.25;
      const stowedTilt = isNumber(legParams.stowedTilt) ? legParams.stowedTilt : 0.05;
      const deployedTilt = isNumber(legParams.deployedTilt) ? legParams.deployedTilt : 0.9;
      for (let k = 0; k < count; k += 1) {
        const phi = (FULL_TURN * k) / count;
        const pivot = new THREE.Group();
        pivot.name = `${part.id}-leg-${k + 1}`;
        pivot.position.set(attachRadius * Math.cos(phi), attachRadius * Math.sin(phi), 0);
        pivot.rotation.z = phi;
        const strut = cylinderZ(diameter * 0.5, diameter, legLength * 0.94, { material: materials.leg, openEnded: false });
        strut.position.z = -legLength;
        strut.rotation.y = Math.PI; // point the taper inward/upward
        pivot.add(strut);
        node.add(pivot);
        legs.push({ partId: part.id, pivot, stowedTilt, deployedTilt, fraction: 0, azimuthRad: phi });
      }
      group.add(node);
      return;
    }

    if (type === 'ogiveCylinder') {
      const radius = isNumber(params.radius) ? params.radius : 1;
      const cylinderLength = isNumber(params.cylinderLength) ? params.cylinderLength : 0;
      const ogiveLength = isNumber(params.ogiveLength) ? params.ogiveLength : 0;
      const ringFraction = isNumber(geometry.ringFraction) ? geometry.ringFraction : (isNumber(params.ringFraction) ? params.ringFraction : 1);
      const half = ringFraction < 1;
      const node = partGroup(part, half ? 'fairing-half' : 'nosecone');
      const thetaLength = FULL_TURN * ringFraction;
      node.add(cylinderZ(radius, radius, cylinderLength, {
        material: half ? materials.fairing : materials.metal,
        openEnded: true,
        thetaLength,
      }));
      if (ogiveLength > 0) {
        const points = ogivePoints(radius, ogiveLength);
        node.add(latheZ(points, cylinderLength, {
          material: half ? materials.fairing : materials.metal,
          phiLength: thetaLength,
        }));
        if (half) {
          const inner = latheZ(ogivePoints(radius * 0.985, ogiveLength * 0.99), cylinderLength, {
            material: materials.fairingInner,
            phiLength: thetaLength,
          });
          node.add(inner);
        }
      }
      group.add(node);
      return;
    }

    if (type === 'frustum') {
      const aft = isNumber(params.aftRadius) ? params.aftRadius : 1;
      const forward = isNumber(params.forwardRadius) ? params.forwardRadius : 1;
      const length = isNumber(params.length) ? params.length : 1;
      const node = partGroup(part, part.kind === 'adapter' ? 'adapter' : 'structure');
      node.add(cylinderZ(forward, aft, length, { material: structureMaterial(part), openEnded: true }));
      group.add(node);
      return;
    }

    const radius = isNumber(params.radius) ? params.radius : 1;
    const length = isNumber(params.length) ? params.length : 1;
    const node = partGroup(part, part.kind === 'skirt' ? 'skirt' : part.kind);
    node.add(cylinderZ(radius, radius, length, {
      material: structureMaterial(part),
      openEnded: part.kind === 'interstage',
    }));
    group.add(node);
  };

  // ---- engines -----------------------------------------------------------------------------------

  const buildEngine = (part) => {
    const resolved = part.capabilities.resolvedEngine;
    const exitArea = isNumber(resolved?.exitAreaM2) ? resolved.exitAreaM2 : Math.PI * 0.5 * 0.5;
    const exitRadius = Math.sqrt(exitArea / Math.PI);
    const length = exitRadius * NOZZLE_LENGTH_FACTOR;
    const node = partGroup(part, 'engine');
    const pivot = new THREE.Group();
    pivot.name = `${part.id}-gimbal`;
    const bell = cylinderZ(exitRadius * 0.45, exitRadius, length, { material: materials.engine, openEnded: true });
    // cylinderZ spans z = 0..length; shift it so the throat sits at the part origin and the wide
    // exit plane extends aft to z = -length.
    bell.position.z = -length;
    pivot.add(bell);
    node.add(pivot);
    group.add(node);
    engines.set(part.id, { partId: part.id, pivot, mesh: bell, exitRadius, length });
  };

  // ---- grid fins ---------------------------------------------------------------------------------

  const buildGridFin = (part) => {
    const surface = findSurface(part.capabilities, 'grid-fin');
    const area = isNumber(surface?.referenceAreas?.normal) ? surface.referenceAreas.normal : 0.25;
    const chord = isNumber(surface?.referenceLength) ? surface.referenceLength : 0.4;
    const span = Math.max(0.1, area / Math.max(0.05, chord));
    const node = partGroup(part, 'gridfin');
    const pivot = new THREE.Group();
    pivot.name = `${part.id}-hinge`;
    // Part +X points radially outward (hinge/span axis) and +Y tangentially; lay the fin along the
    // span and let it project outboard from the hull.
    const frame = new THREE.Mesh(new THREE.BoxGeometry(span, FIN_THICKNESS, chord), materials.gridFin);
    frame.position.x = span / 2;
    meshCount += 1;
    pivot.add(frame);
    node.add(pivot);
    group.add(node);
    gridFins.set(part.id, { partId: part.id, surfaceId: surface?.id ?? 'surface', pivot, mesh: frame });
  };

  // ---- generic bodies ----------------------------------------------------------------------------

  const buildBody = (part) => {
    const geometry = part.capabilities.geometry;
    const surface = findSurface(part.capabilities, 'cylinder');
    const radius = isNumber(geometry?.params?.radius)
      ? geometry.params.radius
      : (isNumber(surface?.referenceAreas?.axial) ? Math.sqrt(surface.referenceAreas.axial / Math.PI) : 0.5);
    const length = isNumber(geometry?.params?.length)
      ? geometry.params.length
      : (isNumber(surface?.referenceLength) ? surface.referenceLength : 1);
    const node = partGroup(part, 'payload');
    node.add(cylinderZ(radius, radius, length, { material: part.kind === 'payload' ? materials.payload : materials.payloadMetal }));
    group.add(node);
  };

  // ---- walk --------------------------------------------------------------------------------------

  for (const part of assembly.nodes.values()) {
    if (part.capabilities?.propellantTank) buildTank(part);
    else if (part.capabilities?.resolvedEngine) buildEngine(part);
    else if (findSurface(part.capabilities, 'grid-fin')) buildGridFin(part);
    else if (part.capabilities?.structure) buildStructure(part);
    else buildBody(part);
  }

  const nodeKey = [...assembly.nodes.keys()].sort().join('|');
  const rig = {
    group,
    revision: assembly.revision,
    nodeKey,
    engines,
    gridFins,
    legs,
    materials: materialList,
    meshCount,
    disposed: false,
    dispose,
  };

  function dispose() {
    const seen = new Set();
    const disposeObject = (object) => {
      if (!object || seen.has(object)) return;
      seen.add(object);
      if (object.geometry?.dispose) object.geometry.dispose();
      const material = object.material;
      if (Array.isArray(material)) for (const m of material) m?.dispose?.();
      else material?.dispose?.();
      for (const child of object.children ?? []) disposeObject(child);
    };
    disposeObject(group);
    for (const material of materialList) material?.dispose?.();
    for (const geometry of geometries) geometry?.dispose?.();
    rig.disposed = true;
    group.disposed = true;
  }

  return rig;
}

/** Smoothly apply live hardware state to a built rig. All angles are radians. */
export function updateArticulation(rig, { legDeployFraction = 0, finDeflections = {}, gimbals = {} } = {}) {
  if (!rig) return rig;
  const fraction = clamp01(Number.isFinite(legDeployFraction) ? legDeployFraction : 0);
  for (const leg of rig.legs) {
    leg.fraction = fraction;
    leg.pivot.rotation.y = -(leg.stowedTilt + (leg.deployedTilt - leg.stowedTilt) * fraction);
  }
  for (const [partId, fin] of rig.gridFins) {
    const key = `${partId}/${fin.surfaceId}`;
    const angle = Number.isFinite(finDeflections[key]) ? finDeflections[key]
      : (Number.isFinite(finDeflections[partId]) ? finDeflections[partId] : 0);
    fin.pivot.rotation.x = angle;
  }
  for (const [partId, engine] of rig.engines) {
    const pair = gimbals[partId];
    if (!pair) {
      engine.pivot.rotation.x = 0;
      engine.pivot.rotation.y = 0;
      continue;
    }
    // core.js: +pitch deflects thrust toward -Y (rotation about +X); +yaw deflects toward +X
    // (rotation about +Y).
    engine.pivot.rotation.x = Number.isFinite(pair.pitch) ? pair.pitch : 0;
    engine.pivot.rotation.y = Number.isFinite(pair.yaw) ? pair.yaw : 0;
  }
  return rig;
}

function countMeshes(object) {
  let count = 0;
  const walk = (node) => {
    if (!node) return;
    if (node.isMesh) count += 1;
    for (const child of node.children ?? []) walk(child);
  };
  walk(object);
  return count;
}

/**
 * Keep one mesh per simulated body in sync with `sim.state`.
 * Detached stages and fairing halves spawn their own meshes automatically; fuel burn does not
 * rebuild geometry because the check is the assembly's node set, not its mass revision.
 */
export function createVehicleMeshManager({ THREE, scene, segments = 24, wireframe = false } = {}) {
  if (!THREE) throw new TypeError('createVehicleMeshManager: THREE must be injected');
  if (!scene) throw new TypeError('createVehicleMeshManager: pass a Three.js scene');

  const tracked = new Map();
  let builds = 0;
  let disposals = 0;
  let currentWireframe = !!wireframe;
  const _root = new Float64Array(3);
  const _position = new Float64Array(3);
  const _quaternion = new Float64Array(4);

  function addRig(body, nodeKey) {
    const rig = buildVehicleMesh(body.assembly, { THREE, segments, wireframe: currentWireframe });
    rig.group.name = body.id;
    scene.add(rig.group);
    tracked.set(body.id, { rig, nodeKey });
    builds += 1;
    return rig;
  }

  function sync(sim, session, origin) {
    if (!sim?.state?.bodies) throw new TypeError('vehicleManager.sync: pass a simulation');
    if (!origin?.eciToRenderPos) throw new TypeError('vehicleManager.sync: pass a floating origin');

    for (const body of sim.state.bodies.values()) {
      const nodeKey = body.assembly ? [...body.assembly.nodes.keys()].sort().join('|') : 'no-assembly';
      let record = tracked.get(body.id);
      if (!record || record.nodeKey !== nodeKey) {
        if (record) {
          record.rig.dispose();
          scene.remove(record.rig.group);
          disposals += 1;
        }
        addRig(body, nodeKey);
        record = tracked.get(body.id);
      }

      const rig = record.rig;
      if (body.assembly) rootPositionEci(_root, body);
      else {
        _root[0] = body.r[0];
        _root[1] = body.r[1];
        _root[2] = body.r[2];
      }
      origin.eciToRenderPos(_position, _root);
      rig.group.position.set(_position[0], _position[1], _position[2]);
      origin.eciQuatToRenderQuat(_quaternion, body.q);
      rig.group.quaternion.set(_quaternion[0], _quaternion[1], _quaternion[2], _quaternion[3]);

      const controller = session?.hardware?.get ? session.hardware.get(body.id) : null;
      const legDeployFraction = controller ? controller.legDeployFraction(body) : 0;
      const finDeflections = session?.finDeflections ? session.finDeflections({ body }) : {};
      const gimbals = {};
      if (session?.gimbal) {
        for (const partId of rig.engines.keys()) {
          const pair = session.gimbal(partId);
          if (pair) gimbals[partId] = pair;
        }
      }
      updateArticulation(rig, { legDeployFraction, finDeflections, gimbals });
    }

    for (const [bodyId, record] of tracked) {
      if (!sim.state.bodies.has(bodyId)) {
        record.rig.dispose();
        scene.remove(record.rig.group);
        tracked.delete(bodyId);
        disposals += 1;
      }
    }

    let meshCount = 0;
    for (const record of tracked.values()) meshCount += countMeshes(record.rig.group);
    return { bodiesRendered: tracked.size, meshCount };
  }

  function setWireframe(on) {
    currentWireframe = !!on;
    for (const record of tracked.values()) {
      for (const material of record.rig.materials) if ('wireframe' in material) material.wireframe = currentWireframe;
    }
  }

  function getRig(bodyId) {
    return tracked.get(bodyId)?.rig ?? null;
  }

  function disposeAll() {
    for (const record of tracked.values()) {
      record.rig.dispose();
      scene.remove(record.rig.group);
      disposals += 1;
    }
    tracked.clear();
  }

  return {
    tracked,
    get buildCount() { return builds; },
    get disposeCount() { return disposals; },
    getRig,
    sync,
    setWireframe,
    disposeAll,
  };
}
