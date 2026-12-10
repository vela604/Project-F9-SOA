/**
 * S16/S22 procedural vehicle meshes.
 *
 * The mesh builder walks an S10 `Assembly` and turns each part into a Three.js primitive purely from
 * the part's resolved capabilities: tanks (`propellantTank`), structures (`geometry` +
 * `structureReport`), engines (`resolvedEngine`), grid fins (`aeroSurface.kind === 'grid-fin'`) and
 * generic bodies. Nothing here branches on a vehicle id.
 *
 * S22 adds the 1:1 photorealistic detail tiers. `detailLevel: 'low'` keeps the exact Falcon 9
 * silhouette (twin raceways, Octaweb bulkhead, A-frame legs, perforated fin cells, parabolic bells,
 * fairing seams) with lightweight geometry; `medium`/`high`/`ultra` scale up to the full lattice,
 * serrated teeth, cooling manifolds, turbopump ducts, MVac niobium ribs and PBR textures.
 *
 * Three.js is injected: `buildVehicleMesh(assembly, { THREE, segments, detailLevel, textureSize })`.
 * That keeps the module free of a top-level `'three'` import, so headless Node tests can pass a stub.
 *
 * Frames: parts are placed in the vehicle ROOT frame (+Z = nose) using `assembly.transformOf`, so a
 * part mesh starts at its part origin. `createVehicleMeshManager.sync` positions the body group with
 * the root position (`body.r - R(q) comRoot`) and the floating-origin quaternion.
 */

import { rootPositionEci } from '../sim/state.js';
import { createHullTextures, createCarbonWeaveTextures } from './textures.js';

const NOZZLE_LENGTH_FACTOR = 2.4;
const FIN_THICKNESS = 0.06;
const TANK_BAND_FRACTION = 0.06;
const HALF_TURN = Math.PI;
const FULL_TURN = Math.PI * 2;
const VACUUM_BELL_RADIUS = 0.75;

const DETAIL_RANK = Object.freeze({ low: 0, medium: 1, high: 2, ultra: 3 });

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const isNumber = (x) => typeof x === 'number' && Number.isFinite(x);

/** Merge only the non-null texture slots of an asset into a material descriptor. */
function textureFields(asset, keys) {
  const fields = {};
  if (!asset) return fields;
  for (const key of keys) if (asset[key]) fields[key] = asset[key];
  return fields;
}

function makeMaterials(THREE, wireframe, textures) {
  const standard = (color, roughness, metalness, extra = {}) => new THREE.MeshStandardMaterial({
    color,
    roughness,
    metalness,
    wireframe: !!wireframe,
    ...extra,
  });
  const doubleSide = THREE.DoubleSide !== undefined ? { side: THREE.DoubleSide } : {};
  const hull = (asset) => textureFields(asset, ['map', 'roughnessMap', 'bumpMap']);
  const carbon = textureFields(textures.carbon, ['map', 'bumpMap']);
  return {
    tank: standard(0xeef1f5, 0.55, 0.08, hull(textures.clean)),
    tankSoot: standard(0xeef1f5, 0.55, 0.08, hull(textures.soot)),
    tankBand: standard(0xb8c0ca, 0.35, 0.55),
    carbon: standard(0x1c2026, 0.45, 0.2, carbon),
    metal: standard(0xd7dde5, 0.4, 0.6),
    fairing: standard(0xf2f4f8, 0.38, 0.1, doubleSide),
    fairingInner: standard(0x252a32, 0.65, 0.15, doubleSide),
    leg: standard(0x181c22, 0.5, 0.25, carbon),
    engine: standard(0x2a2e35, 0.35, 0.75),
    niobium: standard(0x363338, 0.42, 0.65, { emissive: 0x2a0c06, emissiveIntensity: 0.35 }),
    titanium: standard(0x7a828c, 0.34, 0.78),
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
 * @param {'low'|'medium'|'high'|'ultra'} [options.detailLevel='medium']
 * @param {number} [options.textureSize=512]
 * @returns {{group:object, revision:number, nodeKey:string, engines:Map, gridFins:Map, legs:Array, materials:Array, meshCount:number, detailLevel:string, disposed:boolean, dispose:Function}}
 */
export function buildVehicleMesh(assembly, { THREE, segments = 24, wireframe = false, detailLevel = 'medium', textureSize = 512 } = {}) {
  if (!THREE) throw new TypeError('buildVehicleMesh: THREE must be injected');
  if (!assembly || !assembly.nodes) throw new TypeError('buildVehicleMesh: pass an S10 assembly');
  const radialSegments = Math.max(3, Math.floor(segments));
  const detailRank = DETAIL_RANK[detailLevel] ?? DETAIL_RANK.medium;
  const atLeast = (level) => detailRank >= (DETAIL_RANK[level] ?? DETAIL_RANK.low);

  const textureAssets = [
    createHullTextures(THREE, { size: textureSize, sootStrength: 0.05, seed: 'f9-hull-clean' }),
    createHullTextures(THREE, { size: textureSize, sootStrength: 0.5, seed: 'f9-hull-soot' }),
    createCarbonWeaveTextures(THREE, { size: Math.max(64, Math.round(textureSize * 0.5)) }),
  ];
  const textures = { clean: textureAssets[0], soot: textureAssets[1], carbon: textureAssets[2] };

  const group = new THREE.Group();
  group.name = 'vehicle';
  group.userData = { kind: 'vehicle' };
  const materials = makeMaterials(THREE, wireframe, textures);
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

  const boxMesh = (parent, width, height, depth, material, x = 0, y = 0, z = 0, name = '') => {
    const geometry = new THREE.BoxGeometry(width, height, depth);
    geometries.push(geometry);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(x, y, z);
    if (name) mesh.name = name;
    meshCount += 1;
    parent.add(mesh);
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
    // Stage 1 booster tanks (long hulls) carry the reentry soot; the upper stage stays pristine.
    const tankMaterial = length > 15 ? materials.tankSoot : materials.tank;
    node.add(cylinderZ(radius, radius, length, { material: tankMaterial }));

    // 1:1 twin aerodynamic cable / propellant raceways along ±X (every detail tier).
    for (const side of [-1, 1]) {
      const raceway = boxMesh(node, 0.16, 0.11, length * 0.94, materials.carbon, side * radius * 1.0, 0, length * 0.53, 'raceway');
      raceway.rotation.z = 0;
    }

    const bandHeight = Math.max(0.02, radius * TANK_BAND_FRACTION);
    for (const shape of outer.shapes ?? []) {
      if (shape.curved !== true) continue;
      const z = shape.kind === 'aftDome' ? shape.zMax : shape.zMin;
      if (!isNumber(z)) continue;
      const band = cylinderZ(radius * 1.012, radius * 1.012, bandHeight, { material: materials.tankBand });
      band.position.z = z - bandHeight / 2;
      node.add(band);
    }

    if (atLeast('medium')) {
      // Circumferential weld rings.
      for (let i = 1; i <= 3; i += 1) {
        const ring = cylinderZ(radius * 1.02, radius * 1.02, bandHeight * 0.7, { material: materials.tankBand });
        ring.position.z = (length * i) / 4 - bandHeight / 2;
        ring.name = 'weld-ring';
        node.add(ring);
      }
      // External LOX transfer tunnel fairing on the opposite side.
      const tunnel = cylinderZ(0.18, 0.18, length * 0.9, { material: materials.metal });
      tunnel.position.set(-radius * 1.01, 0, length * 0.05);
      tunnel.name = 'feed-tunnel';
      node.add(tunnel);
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

        // 1:1 tapered carbon A-frame fairing shell.
        const shell = cylinderZ(diameter * 0.35, diameter, legLength * 0.96, { material: materials.leg });
        // cylinderZ spans z = 0..+0.96 L; rotation.y flips it to [-0.96 L, 0] right from the pivot.
        shell.position.z = 0;
        shell.rotation.y = HALF_TURN; // point the taper inward/upward
        shell.name = 'leg-fairing';
        pivot.add(shell);

        // Inner telescoping piston rod.
        const piston = cylinderZ(diameter * 0.2, diameter * 0.2, legLength * 0.55, { material: materials.metal });
        piston.position.z = -legLength * 0.05;
        piston.rotation.y = HALF_TURN;
        piston.name = 'leg-piston';
        pivot.add(piston);

        // Articulated crush-core footpad at the tip.
        const footGeometry = new THREE.CylinderGeometry(diameter * 0.95, diameter * 1.15, diameter * 0.28, radialSegments);
        if (footGeometry.rotateX) footGeometry.rotateX(HALF_TURN / 2); // face the footpad along -Z
        geometries.push(footGeometry);
        const footpad = new THREE.Mesh(footGeometry, materials.metal);
        footpad.position.z = -legLength * 0.98;
        footpad.name = 'leg-footpad';
        meshCount += 1;
        pivot.add(footpad);

        // Dual upper A-frame deployment struts (medium and above).
        const upperStruts = [];
        if (atLeast('medium')) {
          for (const side of [-1, 1]) {
            const strut = boxMesh(
              pivot, diameter * 0.55, diameter * 0.55, legLength * 0.42,
              materials.metal, side * diameter * 1.1, 0, -legLength * 0.34, 'leg-strut',
            );
            strut.rotation.x = side * 0.45;
            upperStruts.push(strut);
          }
        }

        node.add(pivot);
        legs.push({
          partId: part.id,
          pivot,
          stowedTilt,
          deployedTilt,
          fraction: 0,
          azimuthRad: phi,
          legLength,
          piston,
          footpad,
          upperStruts,
        });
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

          // Longitudinal separation seam trim flanges along both cut edges (every tier).
          for (const theta of [0, thetaLength]) {
            const seam = boxMesh(
              node, 0.12, 0.18, Math.max(0.2, cylinderLength),
              materials.fairingInner, radius * Math.cos(theta), radius * Math.sin(theta), cylinderLength / 2, 'fairing-seam',
            );
            seam.rotation.z = theta;
          }

          if (atLeast('medium')) {
            // Aft attach flange ring.
            const aftFlange = cylinderZ(radius * 1.01, radius * 1.01, 0.15, {
              material: materials.metal, thetaLength, openEnded: true,
            });
            aftFlange.position.z = 0.04;
            aftFlange.name = 'fairing-aft-flange';
            node.add(aftFlange);
            // Four interior acoustic/latch rib rings.
            for (let i = 0; i < 4; i += 1) {
              const rib = cylinderZ(radius * 0.975, radius * 0.975, 0.06, {
                material: materials.fairingInner, thetaLength, openEnded: true,
              });
              rib.position.z = cylinderLength * (0.15 + 0.18 * i);
              rib.name = 'fairing-rib';
              node.add(rib);
            }
          }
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

    if (part.kind === 'interstage') {
      // Top separation flange (every tier).
      const flange = cylinderZ(radius * 1.02, radius * 1.02, 0.12, { material: materials.metal });
      flange.position.z = Math.max(0, length - 0.12);
      flange.name = 'sep-flange';
      node.add(flange);
      if (atLeast('medium')) {
        // Central pneumatic separation pusher rod + housing.
        boxMesh(node, 0.55, 0.55, 0.6, materials.metal, 0, 0, Math.max(0, length - 0.35), 'pusher-housing');
        const rod = cylinderZ(0.12, 0.12, 0.9, { material: materials.metal });
        rod.position.z = Math.max(0, length - 0.6);
        rod.name = 'pusher-rod';
        node.add(rod);
        // Four exterior grid-fin hydraulic actuator pods around the upper rim.
        for (let k = 0; k < 4; k += 1) {
          const angle = Math.PI / 4 + (Math.PI / 2) * k;
          boxMesh(node, 0.5, 0.8, 0.4, materials.carbon, radius * Math.cos(angle), radius * Math.sin(angle), length * 0.8, 'actuator-pod');
        }
        // Two cold-gas nitrogen RCS pods on ±X.
        for (const side of [-1, 1]) {
          boxMesh(node, 0.35, 0.5, 0.6, materials.metal, side * radius, 0, length * 0.6, 'rcs-pod');
        }
      }
    }

    if (part.kind === 'skirt') {
      // Recessed Octaweb heatshield bulkhead plate (every tier).
      const bulkhead = cylinderZ(radius * 0.92, radius * 0.92, 0.06, { material: materials.carbon });
      bulkhead.position.z = 0.08;
      bulkhead.name = 'octaweb-bulkhead';
      node.add(bulkhead);
      if (atLeast('medium')) {
        // Eight radial structural gusset bays around the centre engine.
        for (let k = 0; k < 8; k += 1) {
          const angle = (FULL_TURN * k) / 8;
          boxMesh(node, radius * 0.5, 0.5, 0.08, materials.carbon, radius * 0.5 * Math.cos(angle), radius * 0.5 * Math.sin(angle), 0.2, 'octaweb-gusset');
        }
        // Four perimeter hold-down clamp lugs.
        for (const [sx, sy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          boxMesh(node, 0.4, 0.4, 0.5, materials.metal, sx * radius * 0.9, sy * radius * 0.9, 0.15, 'hold-down-lug');
        }
      }
    }

    group.add(node);
  };

  // ---- engines -----------------------------------------------------------------------------------

  const buildEngine = (part) => {
    const resolved = part.capabilities.resolvedEngine;
    const exitArea = isNumber(resolved?.exitAreaM2) ? resolved.exitAreaM2 : Math.PI * 0.5 * 0.5;
    const exitRadius = Math.sqrt(exitArea / Math.PI);
    const length = exitRadius * NOZZLE_LENGTH_FACTOR;
    // Vacuum detection is purely physical: a large exit radius means an MVac-class bell.
    const isVacuum = exitRadius > VACUUM_BELL_RADIUS;
    const node = partGroup(part, 'engine');
    const pivot = new THREE.Group();
    pivot.name = `${part.id}-gimbal`;

    // Parabolic Rao-contour bell: throat at z = 0 flaring to the exit lip at z = -length.
    const steps = Math.max(10, Math.round(radialSegments * 0.75));
    const throatRadius = Math.max(0.02, exitRadius * 0.34);
    const points = [];
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps;
      const r = throatRadius + (exitRadius - throatRadius) * Math.pow(t, 0.62);
      // t = 0 (throat) at y = length -> z = 0 after position.z = -length
      // t = 1 (wide exit) at y = 0 -> z = -length after position.z = -length
      points.push(new THREE.Vector2(r, (1 - t) * length));
    }
    const bellGeometry = new THREE.LatheGeometry(points, radialSegments);
    if (bellGeometry.rotateX) bellGeometry.rotateX(HALF_TURN / 2); // +Y profile axis -> +Z
    geometries.push(bellGeometry);
    const bell = new THREE.Mesh(bellGeometry, isVacuum ? materials.niobium : materials.engine);
    bell.position.z = -length;
    bell.name = 'engine-bell';
    meshCount += 1;
    pivot.add(bell);

    if (atLeast('medium')) {
      // Regenerative cooling manifold rings.
      for (const t of [0.35, 0.6, 0.82]) {
        const r = throatRadius + (exitRadius - throatRadius) * Math.pow(t, 0.62);
        const ring = cylinderZ(r * 1.03, r * 1.03, 0.05, { material: materials.metal });
        ring.position.z = -length * t;
        ring.name = 'engine-cooling-ring';
        pivot.add(ring);
      }
    }

    // Offset turbopump gas-generator exhaust duct (every tier — iconic Falcon 9 detail).
    const duct = cylinderZ(exitRadius * 0.09, exitRadius * 0.12, length * 0.7, { material: materials.metal });
    duct.position.set(exitRadius * 0.72, exitRadius * 0.18, -length * 0.62);
    duct.rotation.x = -0.08;
    duct.name = 'engine-turbopump-duct';
    pivot.add(duct);

    if (isVacuum) {
      // Stiffening ribs around the niobium MVac extension.
      for (let i = 0; i < 5; i += 1) {
        const t = 0.55 + 0.09 * i;
        const r = throatRadius + (exitRadius - throatRadius) * Math.pow(t, 0.62);
        const rib = cylinderZ(r * 1.02, r * 1.02, 0.045, { material: materials.niobium });
        rib.position.z = -length * t;
        rib.name = 'mvac-rib';
        pivot.add(rib);
      }
    }

    node.add(pivot);
    group.add(node);
    engines.set(part.id, { partId: part.id, pivot, mesh: bell, exitRadius, length, isVacuum });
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
    const frameGeometry = new THREE.BoxGeometry(span, FIN_THICKNESS, chord);
    geometries.push(frameGeometry);
    const frame = new THREE.Mesh(frameGeometry, materials.gridFin);
    frame.position.x = span / 2;
    frame.name = 'grid-fin-frame';
    meshCount += 1;
    pivot.add(frame);

    // Root hinge shaft connecting into the interstage actuator pod (every tier).
    const hinge = cylinderZ(0.05, 0.05, 0.32, { material: materials.titanium });
    hinge.rotation.y = HALF_TURN / 2; // lay the +Z cylinder along +X
    hinge.position.x = 0;
    hinge.name = 'grid-fin-hinge';
    pivot.add(hinge);

    // Perforated waffle lattice: low 2x2, medium 3x3, high/ultra 4x4.
    const cells = detailRank >= DETAIL_RANK.high ? 4 : detailRank >= DETAIL_RANK.medium ? 3 : 2;
    for (let i = 1; i < cells; i += 1) {
      const x = (span * i) / cells;
      boxMesh(pivot, 0.02, FIN_THICKNESS * 1.8, chord * 0.96, materials.titanium, x, 0, 0, 'grid-fin-rib');
    }
    for (let i = 1; i < cells; i += 1) {
      const z = -chord / 2 + (chord * i) / cells;
      boxMesh(pivot, span * 0.96, FIN_THICKNESS * 1.8, 0.02, materials.titanium, span / 2, 0, z, 'grid-fin-rib');
    }

    // Serrated aerodynamic leading-edge teeth (high/ultra only).
    if (atLeast('high')) {
      for (let i = 0; i < 6; i += 1) {
        const x = (span * (i + 0.5)) / 6;
        const tooth = boxMesh(pivot, 0.05, FIN_THICKNESS * 1.4, 0.09, materials.titanium, x, 0, -chord / 2 - 0.03, 'grid-fin-tooth');
        tooth.rotation.x = Math.PI / 4;
      }
    }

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
    detailLevel,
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
    for (const asset of textureAssets) asset?.dispose?.();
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
    if (leg.piston) leg.piston.position.z = -leg.legLength * (0.05 + 0.4 * fraction);
    if (leg.footpad) leg.footpad.position.z = -leg.legLength * (0.9 + 0.08 * fraction);
    if (leg.upperStruts) {
      for (let i = 0; i < leg.upperStruts.length; i += 1) {
        const side = i % 2 === 0 ? 1 : -1;
        leg.upperStruts[i].rotation.x = side * (0.45 + 0.35 * fraction);
      }
    }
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
export function createVehicleMeshManager({ THREE, scene, segments = 24, wireframe = false, detailLevel = 'medium', textureSize = 512 } = {}) {
  if (!THREE) throw new TypeError('createVehicleMeshManager: THREE must be injected');
  if (!scene) throw new TypeError('createVehicleMeshManager: pass a Three.js scene');

  const tracked = new Map();
  let builds = 0;
  let disposals = 0;
  let currentWireframe = !!wireframe;
  let currentDetail = detailLevel;
  let currentTexture = textureSize;
  const _root = new Float64Array(3);
  const _position = new Float64Array(3);
  const _quaternion = new Float64Array(4);

  function addRig(body, nodeKey) {
    const rig = buildVehicleMesh(body.assembly, {
      THREE,
      segments,
      wireframe: currentWireframe,
      detailLevel: currentDetail,
      textureSize: currentTexture,
    });
    rig.group.name = body.id;
    scene.add(rig.group);
    tracked.set(body.id, { rig, nodeKey, detailLevel: currentDetail, textureSize: currentTexture });
    builds += 1;
    return rig;
  }

  function sync(sim, session, origin) {
    if (!sim?.state?.bodies) throw new TypeError('vehicleManager.sync: pass a simulation');
    if (!origin?.eciToRenderPos) throw new TypeError('vehicleManager.sync: pass a floating origin');

    for (const body of sim.state.bodies.values()) {
      const nodeKey = body.assembly ? [...body.assembly.nodes.keys()].sort().join('|') : 'no-assembly';
      let record = tracked.get(body.id);
      const staleDetail = record && (record.detailLevel !== currentDetail || record.textureSize !== currentTexture);
      if (!record || record.nodeKey !== nodeKey || staleDetail) {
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

  /**
   * Live detail-tier switch. The new tier is recorded immediately and applied on the next `sync`,
   * where each rig whose detail/texture tier is stale is rebuilt (the plume manager re-attaches).
   * Keeping the current rigs alive until then preserves read paths such as `getRig()`.
   */
  function setDetailLevel(quality = {}) {
    if (quality?.detailLevel !== undefined) currentDetail = quality.detailLevel;
    if (quality?.textureSize !== undefined) currentTexture = quality.textureSize;
    return { detailLevel: currentDetail, textureSize: currentTexture };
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
    get detailLevel() { return currentDetail; },
    getRig,
    sync,
    setWireframe,
    setDetailLevel,
    disposeAll,
  };
}
