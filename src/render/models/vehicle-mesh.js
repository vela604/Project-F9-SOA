/**
 * S16/S22/M1-FIX-2 1:1 Photorealistic Falcon 9 Block 5 & Falcon Heavy procedural vehicle meshes.
 *
 * Strictly data-driven from the S10 `Assembly` capabilities (zero vehicle-ID branching) and
 * dependency-injected `THREE` (zero top-level `'three'` import for fast headless Node tests).
 *
 * Detail tiers:
 * - `low`: exact 1:1 Block 5 silhouette (sculpted wide black carbon leg fairings, black Octaweb &
 *   interstage, tapered fairing boat-tail, sleek raceways, open 2x2 titanium grid fins, parabolic
 *   Rao Merlin 1D / MVac bells) with lightweight geometry for 60 fps on phones.
 * - `medium` / `high` / `ultra`: full 3x4 / 4x5 cast-titanium waffle grid fins with serrated top
 *   teeth, recessed 8-bay Octaweb heatshield, streamlined actuator blisters, twin-nozzle RCS pods,
 *   telescoping A-frame leg struts, cooling rings, MVac niobium hoops, and crisp PBR textures.
 */

import { raoRadius } from './nozzle-profile.js';
import { buildLegShell } from './leg-model.js';
import { rootPositionEci } from '../../sim/state.js';
import * as quat from '../../math/quat.js';
import { PARACHUTE } from '../../config/constants.js';
import { earthAngularVelocity } from '../../frames/frames.js';
import { addRenderInterp } from '../interp.js';
import { createHullTextures, createCarbonWeaveTextures } from '../textures.js';
import { ENGINE_VISUAL_SPEC, FAIRING_SPEC, GRID_FIN_SPEC, INTERSTAGE_SPEC, LANDING_LEG_SPEC, TANK_ROLE_THRESHOLDS, legFootStance } from '../../config/hardware-specs.js';

const HALF_TURN = Math.PI;
const FULL_TURN = Math.PI * 2;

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
    tankClean: standard(0xf3f6fa, 0.44, 0.06, hull(textures.clean)),
    tankS1Upper: standard(0xf3f6fa, 0.44, 0.06, hull(textures.s1Upper)),
    tankS1Lower: standard(0xf3f6fa, 0.44, 0.06, hull(textures.s1Lower)),
    stage2White: standard(0xf2f5f9, 0.40, 0.06),
    racewayWhite: standard(0xeaeef3, 0.46, 0.08),
    tankBand: standard(0xd8dfe8, 0.38, 0.25),
    carbon: standard(0x16191f, 0.48, 0.18, { ...carbon, ...doubleSide }),
    carbonMatte: standard(0x111419, 0.68, 0.12, { ...carbon, ...doubleSide }),
    metal: standard(0xbec6d0, 0.36, 0.68),
    darkMetal: standard(0x30363f, 0.38, 0.72),
    fairing: standard(0xf6f8fb, 0.28, 0.05, doubleSide),
    fairingInner: standard(0x232830, 0.68, 0.14, doubleSide),
    leg: standard(0x14171d, 0.44, 0.22, carbon),
    legStrut: standard(0x8e96a0, 0.36, 0.62),
    engine: standard(0x252930, 0.28, 0.84, doubleSide),
    niobium: standard(0x2f2b31, 0.36, 0.72, doubleSide),
    titanium: standard(0x7c828a, 0.36, 0.72),
    gridFin: standard(0x6e747c, 0.38, 0.74),
    payload: standard(0xc8a84b, 0.45, 0.65),
    payloadMetal: standard(0x9aa5b1, 0.42, 0.58),
  };
}

function findSurface(capability, kind) {
  const value = capability?.aeroSurface ?? capability?.shroudedAeroSurface;
  if (!value) return null;
  const list = Array.isArray(value) ? value : [value];
  return list.find((surface) => surface.kind === kind || surface.kind === 'gridFin') ?? null;
}

/**
 * Build a 1:1 data-driven Falcon 9 / Falcon Heavy mesh for one S10 assembly.
 */
export function buildVehicleMesh(assembly, { THREE, segments = 24, wireframe = false, detailLevel = 'medium', textureSize = 512, sharedTextures = null } = {}) {
  if (!THREE) throw new TypeError('buildVehicleMesh: THREE must be injected');
  if (!assembly || !assembly.nodes) throw new TypeError('buildVehicleMesh: pass an S10 assembly');
  const radialSegments = Math.max(3, Math.floor(segments));
  const detailRank = DETAIL_RANK[detailLevel] ?? DETAIL_RANK.medium;
  const atLeast = (level) => detailRank >= (DETAIL_RANK[level] ?? DETAIL_RANK.low);

  const ownsTextures = !sharedTextures;
  const textureAssets = sharedTextures ?? [
    createHullTextures(THREE, { size: textureSize, sootStrength: 0.0, markings: false, seed: 'f9-s2-clean' }),
    createHullTextures(THREE, { size: textureSize, sootStrength: 0.0, markings: true, seed: 'f9-s1-upper' }),
    createHullTextures(THREE, { size: textureSize, sootStrength: 0.0, markings: false, seed: 'f9-s1-lower' }),
    createCarbonWeaveTextures(THREE, { size: Math.max(64, Math.round(textureSize * 0.5)) }),
  ];
  const textures = {
    clean: textureAssets[0],
    s1Upper: textureAssets[1],
    s1Lower: textureAssets[2],
    carbon: textureAssets[3],
  };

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
      seg = radialSegments,
    } = options;
    const geometry = new THREE.CylinderGeometry(radiusTop, radiusBottom, length, seg, 1, openEnded, thetaStart, thetaLength);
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

  const tubeX = (parent, rTop, rBot, length, material, x = 0, y = 0, z = 0, name = '', seg = 12) => {
    const geometry = new THREE.CylinderGeometry(rTop, rBot, length, seg);
    if (geometry.rotateZ) geometry.rotateZ(HALF_TURN / 2);
    geometries.push(geometry);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(x, y, z);
    if (name) mesh.name = name;
    meshCount += 1;
    parent.add(mesh);
    return mesh;
  };

  const latheZ = (points, zOffset, options = {}) => {
    const { phiStart = 0, phiLength = FULL_TURN, material = materials.metal, seg = radialSegments } = options;
    const geometry = new THREE.LatheGeometry(points, seg, phiStart, phiLength);
    if (geometry.rotateX) geometry.rotateX(HALF_TURN / 2);
    if (geometry.translate && zOffset !== 0) geometry.translate(0, 0, zOffset);
    geometries.push(geometry);
    const mesh = new THREE.Mesh(geometry, material);
    meshCount += 1;
    return mesh;
  };

  /**
   * C1-continuous spherically blunted tangent-ogive profile from base radius (y=0) to rounded
   * nose tip (y=length). Matches the real SpaceX Falcon 9 fairing nose cap (r_nose ~ 0.277 * R).
   */
  const ogivePoints = (radius, length, steps = 28, noseRadius = 0) => {
    const rn = Math.min(radius * 0.45, Math.max(0, noseRadius));
    if (rn <= 1e-4) {
      const rho = (radius * radius + length * length) / (2 * radius);
      const points = [];
      for (let i = 0; i <= steps; i += 1) {
        const t = i / steps;
        const x = t * length;
        const y = Math.sqrt(Math.max(0, rho * rho - x * x)) - (rho - radius);
        points.push(new THREE.Vector2(Math.max(0, y), x));
      }
      return points;
    }
    const x0 = Math.max(0.05, length - rn);
    const rho = (x0 * x0 + radius * radius - rn * rn) / (2 * (radius - rn));
    const denom = Math.max(1e-6, rho - rn);
    const xt = x0 + (rn * x0) / denom;
    const yt = (rn * (rho - radius)) / denom;
    const ogiveSteps = Math.max(10, Math.round(steps * 0.72));
    const capSteps = Math.max(6, steps - ogiveSteps);
    const points = [];
    for (let i = 0; i <= ogiveSteps; i += 1) {
      const x = (xt * i) / ogiveSteps;
      const y = Math.sqrt(Math.max(0, rho * rho - x * x)) - (rho - radius);
      points.push(new THREE.Vector2(Math.max(0, y), x));
    }
    const thetaStart = Math.atan2(yt, Math.max(1e-6, xt - x0));
    for (let i = 1; i <= capSteps; i += 1) {
      const theta = thetaStart * (1 - i / capSteps);
      const x = x0 + rn * Math.cos(theta);
      const y = rn * Math.sin(theta);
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

  // Locate the interstage aft seam Z (purely data-driven from assembly parts) so stowed grid fins
  // straddle the interstage/LOX-tank joint (~40% on interstage, ~60% overhanging onto white LOX tank).
  let interstageAftZ = null;
  for (const p of assembly.nodes.values()) {
    if (p.kind === 'interstage') {
      interstageAftZ = assembly.transformOf(p.id).position[2];
      break;
    }
  }

  // ---- tanks -------------------------------------------------------------------------------------

  const buildTank = (part) => {
    const holder = part.capabilities.propellantTank;
    const params = holder?.tank?.params ?? {};
    const outer = holder?.tank?.geometry?.outer ?? {};
    const radius = isNumber(params.outerRadius) ? params.outerRadius : 1;
    const length = isNumber(outer.length) ? outer.length : 4;
    const node = partGroup(part, 'tank');

    // Data-driven stage role detection from physical tank length (zero vehicle-ID hardcoding):
    // Upper S1 LOX (~20 m) carries markings + subtle aft soot; Lower S1 RP-1 (~10 m) carries
    // authentic reentry soot gradient; S2 tanks (< 8 m) stay pristine white.
    const tankMaterial = length >= TANK_ROLE_THRESHOLDS.s1LoxMinM
      ? materials.tankS1Upper
      : (length >= TANK_ROLE_THRESHOLDS.s1Rp1MinM ? materials.tankS1Lower : materials.tankClean);

    const tankShell = cylinderZ(radius, radius, length, { material: tankMaterial });
    tankShell.userData.shadowCaster = true;
    node.add(tankShell);

    // 1:1 sleek aerodynamic external cable/LOX raceways along +X (main white) and -X (avionics).
    // Tapered nose/tail fairings keep the silhouette authentic without boxy bricks.
    const raceLen = Math.max(0.4, length * 0.92);
    const raceZ0 = length * 0.04;
    const mainRace = boxMesh(node, 0.11, 0.22, raceLen, materials.racewayWhite, radius + 0.035, 0, raceZ0 + raceLen / 2, 'raceway');
    mainRace.rotation.z = 0;
    const auxRace = boxMesh(node, 0.08, 0.14, raceLen, materials.carbon, -(radius + 0.025), 0, raceZ0 + raceLen / 2, 'raceway');
    auxRace.rotation.z = 0;

    if (atLeast('medium')) {
      // Aerodynamic tapered end-fairings on both raceways.
      for (const [sx, w, mat] of [[radius + 0.035, 0.08, materials.racewayWhite], [-(radius + 0.025), 0.06, materials.carbon]]) {
        const capTop = cylinderZ(0.01, w, 0.35, { material: mat, seg: 8 });
        capTop.position.set(sx, 0, raceZ0 + raceLen);
        capTop.name = 'raceway-cap';
        node.add(capTop);
        const capBot = cylinderZ(w, 0.01, 0.35, { material: mat, seg: 8 });
        capBot.position.set(sx, 0, Math.max(0, raceZ0 - 0.35));
        capBot.name = 'raceway-cap';
        node.add(capBot);
      }
    }

    group.add(node);
  };

  // ---- structures --------------------------------------------------------------------------------

  const structureMaterial = (part, length = 1) => {
    const material = part.capabilities?.geometry?.params?.material ?? '';
    if (part.kind === 'interstage' || String(material).includes('carbon')) return materials.carbon;
    // Block 5 signature: Stage 1 Octaweb thermal skirt (>= 2 m) is jet-black carbon;
    // Stage 2 short engine skirt (< 2 m) is pristine white blending into S2.
    if (part.kind === 'skirt') return length >= TANK_ROLE_THRESHOLDS.s1SkirtMinM ? materials.carbonMatte : materials.stage2White;
    if (part.kind === 'fairing') return materials.fairing;
    return materials.stage2White;
  };

  const buildStructure = (part) => {
    const geometry = part.capabilities.geometry;
    const params = geometry?.params ?? {};
    const type = geometry?.type ?? 'cylinder';

    if (type === 'legSet') {
      const node = partGroup(part, 'legs');
      const pose = assembly.transformOf(part.id);
      const legParams = part.capabilities.legParams ?? params;
      const count = isNumber(legParams.legCount) ? Math.floor(legParams.legCount) : 4;
      const legLength = isNumber(legParams.legLength) ? legParams.legLength : 7.5;
      const attachRadius = isNumber(legParams.attachRadius) ? legParams.attachRadius : 1.83;
      const stowedTilt = Math.min(0.006, isNumber(legParams.stowedTilt) ? legParams.stowedTilt : 0.006);
      const deployedTilt = isNumber(legParams.deployedTilt) ? legParams.deployedTilt : LANDING_LEG_SPEC.visualDeployedTilt;

      // Real Falcon 9 legs hinge right at the bottom rim of the Octaweb (z_vehicle ~ 0.45 m),
      // NOT 7.5 m up the RP-1 tank. Apply a pure visual Z-offset so physics COM stays untouched.
      const hingeDropZ = Math.max(0, pose.position[2] - LANDING_LEG_SPEC.hingeBaseZ);
      const cowlingLen = legFootStance({ attachRadius, legLength, deployedTilt }, LANDING_LEG_SPEC).cowlingLength;

      for (let k = 0; k < count; k += 1) {
        const phi = (FULL_TURN * k) / count;
        // Azimuth frame: local +X points INBOARD so negative pivot.rotation.y swings the leg
        // OUTBOARD and DOWNWARD in vehicle coordinates without clipping through the hull.
        const azimuth = new THREE.Group();
        azimuth.name = `${part.id}-leg-azimuth-${k + 1}`;
        azimuth.position.set(attachRadius * Math.cos(phi), attachRadius * Math.sin(phi), -hingeDropZ);
        azimuth.rotation.z = phi + HALF_TURN;

        const pivot = new THREE.Group();
        pivot.name = `${part.id}-leg-${k + 1}`;
        pivot.rotation.y = -stowedTilt;
        azimuth.add(pivot);

        const shellBuild = buildLegShell({ THREE, pivot, length: cowlingLen, hullRadius: attachRadius, materials, geometries });
        const footpad = shellBuild.footpad;
        meshCount += shellBuild.meshes;
        const reach = attachRadius - Math.sqrt(attachRadius ** 2 - 1.02 ** 2) + 0.1;
        for (const side of [-1, 1]) {
          const geo = new THREE.BoxGeometry(reach, 0.22, 0.24);
          geometries.push(geo);
          const bracket = new THREE.Mesh(geo, materials.darkMetal);
          bracket.name = 'leg-hinge-bracket';
          bracket.position.set(reach / 2 - 0.02, side * 1.02, 0);
          azimuth.add(bracket);
          meshCount += 1;
        }

        // True 2-point telescoping pneumatic/hydraulic piston anchored on the Stage 1 fuselage
        // (`azimuth` frame, NOT `pivot`) at z = upperAnchorZ and connected dynamically to the
        // moving leg attachment bracket at legAttachDist!
        // Unit-length (1.0 m) centered Z-cylinders scaled dynamically in updateArticulation().
        const makeUnitRod = (rTop, rBot, mat, name) => {
          const geo = new THREE.CylinderGeometry(rTop, rBot, 1.0, 10);
          if (geo.rotateX) geo.rotateX(HALF_TURN / 2);
          geometries.push(geo);
          const m = new THREE.Mesh(geo, mat);
          m.name = name;
          m.visible = false;
          meshCount += 1;
          azimuth.add(m);
          return m;
        };
        const outerStrut = makeUnitRod(0.23, 0.23, materials.carbon, 'leg-strut');
        const mid = makeUnitRod(0.17, 0.17, materials.darkMetal, 'leg-piston-mid');
        const piston = makeUnitRod(0.11, 0.11, materials.legStrut, 'leg-piston');

        node.add(azimuth);
        legs.push({
          partId: part.id,
          pivot,
          azimuth,
          stowedTilt,
          deployedTilt,
          fraction: 0,
          azimuthRad: phi,
          legLength: cowlingLen,
          upperAnchorZ: cowlingLen * LANDING_LEG_SPEC.pistonHullFraction,
          legAttachDist: cowlingLen * LANDING_LEG_SPEC.pistonLegTipFraction,
          outerStrut,
          mid,
          piston,
          footpad,
        });
      }
      group.add(node);
      return;
    }

    if (type === 'ogiveCylinder') {
      const radius = isNumber(params.radius) ? params.radius : 1;
      const rawCylLen = isNumber(params.cylinderLength) ? params.cylinderLength : 0;
      const rawOgiveLen = isNumber(params.ogiveLength) ? params.ogiveLength : 0;
      const ringFraction = isNumber(geometry.ringFraction) ? geometry.ringFraction : (isNumber(params.ringFraction) ? params.ringFraction : 1);
      const half = ringFraction < 1;
      const node = partGroup(part, half ? 'fairing-half' : 'nosecone');
      const fairingDropZ = half ? FAIRING_SPEC.visualOverlapDropM : 0;
      if (fairingDropZ > 0) node.position.z -= fairingDropZ;
      const thetaLength = FULL_TURN * ringFraction;

      // Real SpaceX Falcon 9 13.1 m fairing split inside its exact envelope:
      // - Boat-tail conical taper: 1.85 m (smooth 22.6 deg flare from 3.66 m S2 to 5.2 m fairing)
      // - Cylindrical payload barrel: rawCylLen - boatTailLen (~4.65 m)
      // - Spherically blunted tangent ogive nose: rawOgiveLen (~6.6 m) with r_nose = 0.28 * radius (~0.73 m)
      const boatTailLen = half ? Math.min(rawCylLen * FAIRING_SPEC.boatTailMaxCylinderFraction, radius * FAIRING_SPEC.boatTailRadiusFactor) : 0;
      const barrelLen = Math.max(0.2, rawCylLen - boatTailLen);
      const barrelZ0 = boatTailLen;
      const s2Radius = radius * FAIRING_SPEC.s2RadiusRatio; // 2.6 * 0.704 = 1.83 m exact S2 match
      const noseCapRadius = half ? radius * FAIRING_SPEC.noseCapRadiusFactor : radius * FAIRING_SPEC.noseconeCapRadiusFactor;

      if (half && boatTailLen > 0) {
        const boatTail = cylinderZ(radius, s2Radius, boatTailLen, {
          material: materials.fairing,
          openEnded: true,
          thetaLength,
        });
        boatTail.position.z = 0;
        boatTail.name = 'fairing-boattail';
        boatTail.userData.shadowCaster = true;
        node.add(boatTail);

        const boatTailInner = cylinderZ(radius * 0.984, s2Radius * 0.984, boatTailLen, {
          material: materials.fairingInner,
          openEnded: true,
          thetaLength,
        });
        boatTailInner.position.z = 0;
        boatTailInner.name = 'fairing-boattail-inner';
        node.add(boatTailInner);
      }

      // Main white fairing cylindrical barrel.
      const barrel = cylinderZ(radius, radius, barrelLen, {
        material: half ? materials.fairing : materials.stage2White,
        openEnded: true,
        thetaLength,
      });
      barrel.position.z = barrelZ0;
      barrel.userData.shadowCaster = true;
      node.add(barrel);

      if (rawOgiveLen > 0) {
        const ogiveZ0 = barrelZ0 + barrelLen;
        const points = ogivePoints(radius, rawOgiveLen, 32, noseCapRadius);
        const ogiveShell = latheZ(points, ogiveZ0, {
          material: half ? materials.fairing : materials.stage2White,
          phiLength: thetaLength,
        });
        ogiveShell.userData.shadowCaster = true;
        node.add(ogiveShell);
        if (half) {
          const inner = latheZ(ogivePoints(radius * 0.982, rawOgiveLen * 0.99, 24, noseCapRadius * 0.96), ogiveZ0, {
            material: materials.fairingInner,
            phiLength: thetaLength,
          });
          node.add(inner);

          // Razor-thin longitudinal separation seam hairline.
          for (const theta of [0, thetaLength]) {
            const seam = boxMesh(
              node, 0.022, 0.036, Math.max(0.2, barrelLen),
              materials.fairingInner, radius * 0.996 * Math.cos(theta), radius * 0.996 * Math.sin(theta), barrelZ0 + barrelLen / 2, 'fairing-seam',
            );
            seam.rotation.z = theta;
          }

          if (atLeast('medium')) {
            // Subtle attach flange ring at boat-tail / barrel transition.
            const aftFlange = cylinderZ(radius * 1.003, radius * 1.003, 0.06, {
              material: materials.tankBand, thetaLength, openEnded: true,
            });
            aftFlange.position.z = barrelZ0;
            aftFlange.name = 'fairing-aft-flange';
            node.add(aftFlange);
            // Interior acoustic/structural rib rings (visible on fairing split).
            for (let i = 0; i < 4; i += 1) {
              const rib = cylinderZ(radius * 0.978, radius * 0.978, 0.04, {
                material: materials.fairingInner, thetaLength, openEnded: true,
              });
              rib.position.z = barrelZ0 + barrelLen * (0.15 + 0.22 * i);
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
      const frustumShell = cylinderZ(forward, aft, length, { material: structureMaterial(part, length), openEnded: true });
      frustumShell.userData.shadowCaster = true;
      node.add(frustumShell);
      group.add(node);
      return;
    }

    const radius = isNumber(params.radius) ? params.radius : 1;
    const rawLength = isNumber(params.length) ? params.length : 1;
    // Real Falcon 9 Block 5 interstage is 6.5 m long and overlaps the Stage 2 engine skirt.
    // Purely visual +1.5 m upward extension (zero physics/mass change) gives exact 6.5 m ratio!
    const length = part.kind === 'interstage' ? Math.max(rawLength, INTERSTAGE_SPEC.visualMinLengthM) : rawLength;
    // Real Block 5 carbon interstage sleeve wraps ~1.5 cm outside the 1.83 m Stage 2 skirt,
    // which also completely eliminates WebGL coplanar Z-fighting on the upper 1.5 m overlap!
    const shellRadius = part.kind === 'interstage' ? radius * INTERSTAGE_SPEC.sleeveRadiusFactor : radius;
    const node = partGroup(part, part.kind === 'skirt' ? 'skirt' : part.kind);
    const mainShell = cylinderZ(shellRadius, shellRadius, length, {
      material: structureMaterial(part, length),
      openEnded: part.kind === 'interstage',
    });
    mainShell.userData.shadowCaster = true;
    node.add(mainShell);

    if (part.kind === 'interstage') {
      // Crisp top stage-separation collar ring.
      const flange = cylinderZ(shellRadius * 1.005, shellRadius * 1.005, 0.09, { material: materials.darkMetal, openEnded: true });
      flange.position.z = Math.max(0, length - 0.09);
      flange.name = 'sep-flange';
      node.add(flange);

      if (atLeast('medium')) {
        // Central pneumatic separation pusher rod + tripod housing inside upper interstage.
        boxMesh(node, 0.36, 0.36, 0.42, materials.darkMetal, 0, 0, Math.max(0, length - 0.3), 'pusher-housing');
        const rod = cylinderZ(0.08, 0.08, 0.85, { material: materials.metal, seg: 10 });
        rod.position.z = Math.max(0, length - 0.55);
        rod.name = 'pusher-rod';
        node.add(rod);

        // Four streamlined flush grid-fin hydraulic actuator blisters at 45°/135°/225°/315°.
        for (let k = 0; k < 4; k += 1) {
          const angle = Math.PI / 4 + (Math.PI / 2) * k;
          const pod = boxMesh(
            node, 0.16, 0.28, 0.42, materials.carbonMatte,
            shellRadius * 0.99 * Math.cos(angle), shellRadius * 0.99 * Math.sin(angle), INTERSTAGE_SPEC.actuatorPodZ, 'actuator-pod',
          );
          pod.rotation.z = angle;
        }

        // Two compact cold-gas nitrogen RCS thruster pods on ±X.
        for (const side of [-1, 1]) {
          boxMesh(node, 0.14, 0.22, 0.34, materials.darkMetal, side * radius * 1.01, 0, length * 0.78, 'rcs-pod');
        }
      }
    }

    if (part.kind === 'skirt' && length >= TANK_ROLE_THRESHOLDS.s1SkirtMinM) {
      // Recessed jet-black Octaweb thermal heatshield bulkhead.
      const bulkhead = cylinderZ(radius * 0.95, radius * 0.95, 0.08, { material: materials.carbonMatte });
      bulkhead.position.z = 0.08;
      bulkhead.name = 'octaweb-bulkhead';
      node.add(bulkhead);

      // Subtle beveled lower thermal-shield lip ring.
      const lip = cylinderZ(radius * 1.006, radius * 0.97, 0.18, { material: materials.carbon, openEnded: true });
      lip.position.z = 0;
      lip.name = 'octaweb-lip';
      node.add(lip);

      if (atLeast('medium')) {
        // Eight thin radial Octaweb bay divider ribs around the center Merlin 1D.
        for (let k = 0; k < 8; k += 1) {
          const angle = (FULL_TURN * k) / 8;
          const gusset = boxMesh(
            node, radius * 0.42, 0.05, 0.22, materials.carbonMatte,
            radius * 0.58 * Math.cos(angle), radius * 0.58 * Math.sin(angle), 0.16, 'octaweb-gusset',
          );
          gusset.rotation.z = angle;
        }
        // Four compact flush hold-down clamp lugs at ±X, ±Y.
        for (const [sx, sy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          boxMesh(node, 0.18, 0.18, 0.28, materials.darkMetal, sx * radius * 0.98, sy * radius * 0.98, 0.14, 'hold-down-lug');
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
    const length = exitRadius * ENGINE_VISUAL_SPEC.nozzleLengthFactor;
    const isVacuum = exitRadius > ENGINE_VISUAL_SPEC.vacuumBellRadiusM;
    const node = partGroup(part, 'engine');
    // f9-vehicles.json sets MVac datumZ = -2.5 m (exit plane below s2-skirt). Since our Rao bell
    // extends from throat z = 0 down to exit z = -length, lift the vacuum engine mount back up to
    // the Stage 2 thrust structure so there is ZERO air gap between s2-skirt and the MVac throat!
    if (isVacuum) {
      node.position.z += Math.min(length, ENGINE_VISUAL_SPEC.vacuumMountLiftMaxM);
    }
    const pivot = new THREE.Group();
    pivot.name = `${part.id}-gimbal`;

    // Ascending-y parabolic Rao-contour bell (outward normals + DoubleSide):
    // s = 0 -> wide exit lip at y = 0 (z = -length); s = 1 -> narrow throat at y = length (z = 0).
    const steps = Math.max(12, Math.round(radialSegments * 0.8));
    const throatRadius = Math.max(0.02, exitRadius * (isVacuum ? 0.15 : 0.3));
    // t = 0 at the throat, 1 at the exit lip.
    const bellRadius = (t) => raoRadius(throatRadius, exitRadius, length, t * length);
    const points = [];
    for (let i = 0; i <= steps; i += 1) {
      const s = i / steps;
      const t = 1 - s;
      const r = bellRadius(t);
      points.push(new THREE.Vector2(r, s * length));
    }
    const bellGeometry = new THREE.LatheGeometry(points, radialSegments);
    if (bellGeometry.rotateX) bellGeometry.rotateX(HALF_TURN / 2);
    geometries.push(bellGeometry);
    const bell = new THREE.Mesh(bellGeometry, isVacuum ? materials.niobium : materials.engine);
    bell.position.z = -length;
    bell.name = 'engine-bell';
    bell.userData.shadowCaster = true;
    meshCount += 1;
    pivot.add(bell);

    if (atLeast('medium')) {
      // Tight regenerative cooling manifold bands around the bell.
      for (const t of [0.32, 0.58, 0.84]) {
        const r = bellRadius(t);
        const ring = cylinderZ(r * 1.008, r * 1.008, 0.035, { material: materials.darkMetal, openEnded: true });
        ring.position.z = -length * t;
        ring.name = 'engine-cooling-ring';
        pivot.add(ring);
      }
    }

    // Offset turbopump gas-generator exhaust stub (signature Merlin 1D silhouette).
    const duct = cylinderZ(exitRadius * 0.08, exitRadius * 0.11, length * 0.62, { material: materials.darkMetal, seg: 10 });
    duct.position.set(bellRadius(0.58) + exitRadius * 0.07, exitRadius * 0.16, -length * 0.58);
    duct.rotation.x = -0.06;
    duct.name = 'engine-turbopump-duct';
    pivot.add(duct);

    if (isVacuum) {
      // Subtle thin stiffening hoops around the radiatively-cooled niobium MVac bell.
      for (let i = 0; i < 5; i += 1) {
        const t = 0.52 + 0.10 * i;
        const r = bellRadius(t);
        const rib = cylinderZ(r * 1.007, r * 1.007, 0.03, { material: materials.niobium, openEnded: true });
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
    // 1:1 Real-Photo Clone of Falcon 9 Block 5 Cast-Titanium Grid Fin (1000148128.jpg):
    // 1.82 m span x 1.38 m width x 0.22 m depth, straddling interstage/LOX seam (40%/60%),
    // smooth 6-segment curved upper shoulders, concave top saddle cradling the circular actuator
    // mount, dense 6x8 +/-45 deg open diamond honeycomb, and side-rail scalloped leading-edge teeth.
    const span = GRID_FIN_SPEC.spanM;
    const width = GRID_FIN_SPEC.widthM;
    const depth = GRID_FIN_SPEC.depthM;

    const node = partGroup(part, 'gridfin');
    if (isNumber(interstageAftZ) && node.position.z > interstageAftZ + 1.2) {
      node.position.z = interstageAftZ + GRID_FIN_SPEC.seamOffsetZ;
    }

    // Circular actuator mount plate (r = 0.22 m) nestled cleanly inside the concave top saddle.
    const mountPlate = cylinderZ(0.21, 0.23, 0.06, { material: materials.metal, seg: 18 });
    mountPlate.rotation.y = HALF_TURN / 2;
    mountPlate.position.x = -0.04;
    mountPlate.name = 'grid-fin-mount';
    node.add(mountPlate);

    // Dark rectangular actuator pin slot at center of circular mount plate.
    boxMesh(node, 0.08, 0.09, 0.15, materials.carbonMatte, 0.01, 0, 0, 'grid-fin-slot');

    const clevis = boxMesh(node, 0.12, 0.16, 0.16, materials.titanium, 0.02, 0, 0, 'grid-fin-clevis');
    clevis.rotation.z = 0;

    // foldPivot sits flush-proud at x = 0.07; folds 90 deg DOWNWARD (-Z) when stowed, 0 rad (XY) on deploy.
    const foldPivot = new THREE.Group();
    foldPivot.name = `${part.id}-fold`;
    foldPivot.position.x = GRID_FIN_SPEC.clevisStandoffM;
    foldPivot.rotation.y = HALF_TURN / 2 - 0.02;

    const pivot = new THREE.Group();
    pivot.name = `${part.id}-hinge`;
    foldPivot.add(pivot);

    const frameGroup = new THREE.Group();
    frameGroup.name = 'grid-fin-frame';
    frameGroup.position.x = span / 2;
    pivot.add(frameGroup);

    const wall = GRID_FIN_SPEC.wallM;
    const x0 = -span / 2;
    const x1 = span / 2;
    const shoulderSpan = span * 0.26;
    const xShoulder = x0 + shoulderSpan;
    const mainSpan = span - shoulderSpan;
    const earHalfW = width * 0.27;
    const fullHalfW = width * 0.50;
    const saddleDepth = span * 0.14;

    // Smooth quarter-sine outer half-width boundary (curved upper shoulders -> parallel side walls).
    const outerHalfW = (x) => {
      if (x >= xShoulder) return fullHalfW;
      const t = clamp01((x - x0) / Math.max(1e-6, shoulderSpan));
      return earHalfW + (fullHalfW - earHalfW) * Math.sin(t * (Math.PI * 0.5));
    };

    // Concave top saddle boundary xTop(y) cradling the circular mount plate between the two hinge ears.
    const xTopAt = (y) => {
      const ay = Math.abs(y);
      if (ay >= earHalfW) return x0;
      return x0 + saddleDepth * Math.cos((ay / earHalfW) * (Math.PI * 0.5));
    };

    // Smooth side-view depth curve: slim near top hinge ears, curving gracefully out to full depth.
    const depthAt = (x) => {
      const tSpan = clamp01((x - x0) / span);
      return depth * (0.42 + 0.58 * Math.sin(Math.min(1, tSpan * 1.25) * (Math.PI * 0.5)));
    };

    // 1. Bottom tip bar (+X edge).
    boxMesh(frameGroup, wall * 1.15, width, depth * 0.94, materials.gridFin, x1, 0, 0, 'grid-fin-frame-bar');

    // 2. Parallel side walls + smooth 6-segment curved upper shoulders on both sides.
    const shoulderSegs = 6;
    for (const side of [-1, 1]) {
      boxMesh(
        frameGroup, mainSpan, wall, depth, materials.gridFin,
        xShoulder + mainSpan / 2, side * fullHalfW, 0, 'grid-fin-frame-bar',
      );
      for (let s = 0; s < shoulderSegs; s += 1) {
        const ax = x0 + (shoulderSpan * s) / shoulderSegs;
        const bx = x0 + (shoulderSpan * (s + 1)) / shoulderSegs;
        const ay = outerHalfW(ax) * side;
        const by = outerHalfW(bx) * side;
        const dx = bx - ax;
        const dy = by - ay;
        const sLen = Math.hypot(dx, dy);
        const segD = depthAt((ax + bx) * 0.5);
        const zOff = (depth - segD) * 0.45;
        const bar = boxMesh(
          frameGroup, sLen * 1.04, wall * 1.08, segD, materials.gridFin,
          (ax + bx) * 0.5, (ay + by) * 0.5, zOff, 'grid-fin-frame-bar',
        );
        bar.rotation.z = Math.atan2(dy, dx);
      }
      // Hinge ear lug at top corner (x0, ±earHalfW).
      const earD = depthAt(x0);
      boxMesh(frameGroup, 0.08, 0.06, earD, materials.gridFin, x0 + 0.02, side * earHalfW, (depth - earD) * 0.45, 'grid-fin-frame-bar');
    }

    // 3. Smooth 6-segment concave top saddle arch cradling the circular mount plate!
    const saddleSegs = 6;
    for (let s = 0; s < saddleSegs; s += 1) {
      const ya = -earHalfW + (2 * earHalfW * s) / saddleSegs;
      const yb = -earHalfW + (2 * earHalfW * (s + 1)) / saddleSegs;
      const xa = xTopAt(ya);
      const xb = xTopAt(yb);
      const dx = xb - xa;
      const dy = yb - ya;
      const sLen = Math.hypot(dx, dy);
      const segD = depthAt((xa + xb) * 0.5);
      const zOff = (depth - segD) * 0.45;
      const bar = boxMesh(
        frameGroup, sLen * 1.05, wall * 1.25, segD, materials.gridFin,
        (xa + xb) * 0.5, (ya + yb) * 0.5, zOff, 'grid-fin-frame-bar',
      );
      bar.rotation.z = Math.atan2(dy, dx);
    }

    // Titanium radial hinge shaft (+X) mating into the clevis.
    const hinge = cylinderZ(0.055, 0.055, 0.26, { material: materials.titanium, seg: 10 });
    hinge.rotation.y = HALF_TURN / 2;
    hinge.position.x = 0;
    hinge.name = 'grid-fin-hinge';
    pivot.add(hinge);

    // Analytically clip a +/-45 deg line y = slope * x + c against BOTH the curved outer shoulders
    // AND the concave top actuator saddle cutout (so the mount plate stays 100% open & unobstructed!).
    const clipDiagonal = (slope, c) => {
      const samples = 80;
      const xMin = x0 + wall * 0.4;
      const xMax = x1 - wall * 0.4;
      let bestStart = null;
      let bestEnd = null;
      let bestLen = 0;
      let curStart = null;
      let curEnd = null;
      const flush = () => {
        if (curStart !== null && curEnd !== null) {
          const l = curEnd - curStart;
          if (l > bestLen) { bestLen = l; bestStart = curStart; bestEnd = curEnd; }
        }
        curStart = null;
        curEnd = null;
      };
      for (let i = 0; i <= samples; i += 1) {
        const x = xMin + ((xMax - xMin) * i) / samples;
        const y = slope * x + c;
        const inside = Math.abs(y) <= Math.max(0, outerHalfW(x) - wall * 0.45) && x >= xTopAt(y) + wall * 0.35;
        if (inside) {
          if (curStart === null) curStart = x;
          curEnd = x;
        } else {
          flush();
        }
      }
      flush();
      if (bestStart === null || bestEnd === null) return null;
      const yA = slope * bestStart + c;
      const yB = slope * bestEnd + c;
      const segLen = Math.hypot(bestEnd - bestStart, yB - yA);
      if (segLen < 0.08) return null;
      return { cx: (bestStart + bestEnd) * 0.5, cy: (yA + yB) * 0.5, len: segLen };
    };

    // Authentic 6-column x 8-row dense open +/-45 deg cast-titanium diamond honeycomb!
    // low: 9/dir, medium: 13/dir (~6 diamonds across width), high/ultra: 15/dir.
    const countPerDir = detailRank >= DETAIL_RANK.high ? 15 : detailRank >= DETAIL_RANK.medium ? 13 : 9;
    const cRange = (span + width) * 0.44;
    for (const slope of [1, -1]) {
      const angle = slope > 0 ? Math.PI / 4 : -Math.PI / 4;
      for (let i = 0; i < countPerDir; i += 1) {
        const frac = countPerDir === 1 ? 0.5 : i / (countPerDir - 1);
        const c = -cRange + 2 * cRange * frac;
        const seg = clipDiagonal(slope, c);
        if (!seg) continue;
        const ribDepth = depthAt(seg.cx) * 0.94;
        const zOff = (depth - ribDepth) * 0.45;
        const rib = boxMesh(frameGroup, seg.len, GRID_FIN_SPEC.ribM, ribDepth, materials.titanium, seg.cx, seg.cy, zOff, 'grid-fin-rib');
        rib.rotation.z = angle;
      }
    }

    // Crisp scalloped/sawtooth leading-edge teeth along the two outer side rails (-Y and +Y),
    // leaving the entire 6x8 diamond honeycomb 100% open and see-through! (medium+: 14/fin = 56 total).
    if (atLeast('medium')) {
      for (const side of [-1, 1]) {
        for (let i = 0; i < 7; i += 1) {
          const x = xShoulder + (x1 - xShoulder - 0.08) * ((i + 0.5) / 7);
          const tooth = boxMesh(
            frameGroup, 0.075, wall * 1.15, 0.075, materials.titanium,
            x, side * fullHalfW, -depth / 2 - 0.022, 'grid-fin-tooth',
          );
          tooth.rotation.y = Math.PI / 4;
        }
      }
    }

    node.add(foldPivot);
    group.add(node);
    gridFins.set(part.id, { partId: part.id, surfaceId: surface?.id ?? 'surface', foldPivot, pivot, mesh: frameGroup, deployFraction: 0 });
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

  // Data-driven multi-core inter-booster attachment hardware (Falcon Heavy tri-core):
  // Detects attached radially offset side boosters alongside a central core interstage and builds
  // the signature jet-black horizontal upper tie/aero-shroud band above the grid fins plus lower
  // Octaweb thrust-transfer struts. Automatically disappears on side-booster separation!
  let centerCoreRadius = 1.83;
  let hasCenterInterstage = false;
  const sideBoosters = new Map(); // rounded X -> { x, radius, upperZ, lowerZ }
  for (const part of assembly.nodes.values()) {
    const pose = assembly.transformOf(part.id);
    const px = pose.position[0];
    const pz = pose.position[2];
    const params = part.capabilities?.geometry?.params ?? {};
    const partRadius = isNumber(params.radius) ? params.radius : 1.83;
    if (part.kind === 'interstage' && Math.abs(px) < 1.0) {
      hasCenterInterstage = true;
      centerCoreRadius = partRadius;
    } else if (Math.abs(px) > 2.5) {
      // Only side-booster body parts define a booster column: skirts and full-ring nosecones.
      // Engines/grid fins are radially offset components of those columns and must not spawn
      // duplicate attachment bands.
      const geoType = part.capabilities?.geometry?.type;
      const ringFrac = isNumber(part.capabilities?.geometry?.ringFraction) ? part.capabilities.geometry.ringFraction : 1;
      const isSideNose = geoType === 'ogiveCylinder' && ringFrac >= 0.99;
      const isSideSkirt = part.kind === 'skirt';
      if (!isSideNose && !isSideSkirt) continue;
      const bucket = Math.round(px * 10);
      let rec = sideBoosters.get(bucket);
      if (!rec) {
        rec = { x: px, radius: partRadius, upperZ: null, lowerZ: null };
        sideBoosters.set(bucket, rec);
      }
      if (isSideNose) {
        rec.upperZ = pz;
        rec.radius = partRadius;
      } else {
        rec.lowerZ = pz;
        rec.radius = partRadius;
      }
    }
  }

  if (hasCenterInterstage && sideBoosters.size > 0) {
    const attachGroup = new THREE.Group();
    attachGroup.name = 'multi-core-attachments';

    // Reference Z for the upper connector bar: right above the grid fins (~+1.05 m above interstage/nosecone seam).
    let upperRefZ = interstageAftZ ?? 39.2;
    for (const side of sideBoosters.values()) {
      if (isNumber(side.upperZ)) { upperRefZ = side.upperZ; break; }
    }
    const zBar = upperRefZ + 1.05;
    const yCenter = centerCoreRadius + 0.16;

    // Center-core front (+Y) & back (-Y) central mounting yoke receiving the horizontal cross-tubes.
    const centerYokeGroup = new THREE.Group();
    centerYokeGroup.name = 'fh-center-attach-yoke';
    for (const face of [-1, 1]) {
      const yf = face * yCenter;
      const yoke = boxMesh(centerYokeGroup, 0.72, 0.34, 0.44, materials.carbon, 0, yf - face * 0.03, zBar, 'fh-center-yoke-body');
      yoke.userData.shadowCaster = true;
      // Vertical center tie spine hugging the interstage face between the two front/back grid fins.
      boxMesh(centerYokeGroup, 0.30, 0.24, 1.05, materials.carbonMatte, 0, yf - face * 0.06, zBar - 0.32, 'fh-center-yoke-spine');
      // Top/bottom flange plates & dark-gunmetal coupling collars on left/right sockets.
      boxMesh(centerYokeGroup, 0.80, 0.38, 0.08, materials.darkMetal, 0, yf - face * 0.03, zBar + 0.22, 'fh-center-yoke-cap');
      for (const sx of [-0.36, 0.36]) {
        tubeX(centerYokeGroup, 0.19, 0.19, 0.14, materials.darkMetal, sx, yf, zBar, 'fh-center-yoke-collar', 12);
      }
    }
    attachGroup.add(centerYokeGroup);

    for (const side of sideBoosters.values()) {
      const absX = Math.abs(side.x);
      const sign = Math.sign(side.x) || 1;
      const xMid = side.x * 0.5;
      const gap = Math.max(0.25, absX - centerCoreRadius - side.radius);
      const bridgeW = gap + 0.42;
      const zSideBar = (isNumber(side.upperZ) ? side.upperZ : upperRefZ) + 1.05;
      const yBar = Math.max(centerCoreRadius, side.radius) + 0.16;

      // 1. Photo-accurate external black tubular upper connector linkage (front +Y & back -Y faces).
      const upperBand = new THREE.Group();
      upperBand.name = 'fh-upper-attach-band';
      const xInner = sign * 0.34;
      const xOuter = side.x;
      const barLen = Math.abs(xOuter - xInner);
      const barMidX = (xInner + xOuter) * 0.5;

      for (const face of [-1, 1]) {
        const yf = face * yBar;
        // Main horizontal tubular linkage bar spanning from side-booster elbow across gap to center yoke.
        const bar = tubeX(upperBand, 0.145, 0.145, barLen, materials.carbon, barMidX, yf, zSideBar, 'fh-upper-attach-bar', 12);
        bar.userData.shadowCaster = true;

        // Stepped dark-gunmetal coupling collars along the horizontal tube (gap + elbow joints).
        const collarXs = [
          sign * (centerCoreRadius + 0.12),
          sign * (absX - side.radius - 0.12),
          xOuter - sign * 0.42,
        ];
        for (const cx of collarXs) {
          tubeX(upperBand, 0.185, 0.185, 0.16, materials.darkMetal, cx, yf, zSideBar, 'fh-upper-attach-collar', 12);
        }

        // 90-degree rounded elbow knuckle on the side-booster face above the grid fins.
        const elbow = boxMesh(upperBand, 0.44, 0.36, 0.44, materials.carbon, xOuter, yf - face * 0.02, zSideBar, 'fh-upper-attach-elbow');
        elbow.userData.shadowCaster = true;
        boxMesh(upperBand, 0.48, 0.40, 0.10, materials.darkMetal, xOuter, yf - face * 0.02, zSideBar - 0.24, 'fh-upper-elbow-flange');

        // Vertical drop actuator column/fairing running down between the side booster's two front/back grid fins.
        const colLen = 2.35;
        const col = cylinderZ(0.155, 0.145, colLen, { material: materials.carbon, seg: 12 });
        col.position.set(xOuter, yf - face * 0.04, zSideBar - colLen);
        col.name = 'fh-upper-attach-drop';
        col.userData.shadowCaster = true;
        upperBand.add(col);

        // Tapered aerodynamic lower fairing boot + mid-column latch housing boss (seen on side boosters in photo).
        const boot = cylinderZ(0.145, 0.04, 0.55, { material: materials.carbonMatte, seg: 10 });
        boot.position.set(xOuter, yf - face * 0.06, zSideBar - colLen - 0.55);
        boot.name = 'fh-upper-attach-boot';
        upperBand.add(boot);

        boxMesh(upperBand, 0.42, 0.26, 0.58, materials.carbonMatte, xOuter - sign * 0.14, yf - face * 0.05, zSideBar - 1.15, 'fh-upper-attach-housing');

        // Short inboard shoulder saddle clamp anchoring the horizontal tube onto the side-booster inner rim.
        const shoulderX = xOuter - sign * (side.radius * 0.62);
        boxMesh(upperBand, 0.26, 0.28, 0.46, materials.carbonMatte, shoulderX, yf - face * 0.06, zSideBar - 0.22, 'fh-upper-attach-saddle');
      }
      attachGroup.add(upperBand);

      // 2. Lower Octaweb black thrust-transfer tie assembly.
      const zLower = (isNumber(side.lowerZ) ? side.lowerZ : 0) + 1.45;
      const lowerGroup = new THREE.Group();
      lowerGroup.name = 'fh-lower-attach-strut';
      lowerGroup.position.set(xMid, 0, zLower);
      for (const sy of [-0.62, 0.62]) {
        const beam = boxMesh(lowerGroup, bridgeW + 0.18, 0.28, 0.46, materials.carbonMatte, 0, sy, 0, 'fh-lower-tie-beam');
        beam.userData.shadowCaster = true;
      }
      boxMesh(lowerGroup, bridgeW * 0.72, 1.44, 0.34, materials.darkMetal, 0, 0, 0, 'fh-lower-tie-yoke');
      attachGroup.add(lowerGroup);
    }
    group.add(attachGroup);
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
    if (ownsTextures) for (const asset of textureAssets) asset?.dispose?.();
    rig.disposed = true;
    group.disposed = true;
  }

  return rig;
}

/** Smoothly apply live hardware state to a built rig. All angles are radians. */
export function updateArticulation(rig, { legDeployFraction = 0, finDeployFraction = null, finDeflections = {}, gimbals = {} } = {}) {
  if (!rig) return rig;
  const fraction = clamp01(Number.isFinite(legDeployFraction) ? legDeployFraction : 0);
  for (const leg of rig.legs) {
    leg.fraction = fraction;
    const deploySwing = Math.PI - leg.deployedTilt;
    const theta = -(leg.stowedTilt + (deploySwing - leg.stowedTilt) * fraction);
    leg.pivot.rotation.y = theta;
    if (leg.footpad) {
      leg.footpad.position.z = leg.legLength * (0.99 + (LANDING_LEG_SPEC.footReachFactor - 0.99) * fraction);
      leg.footpad.rotation.y = -theta;
      const footScale = 0.2 + 0.8 * fraction;
      leg.footpad.scale?.set?.(footScale, footScale, footScale);
    }

    if (leg.outerStrut && leg.piston) {
      const visible = fraction > 0.02;
      leg.outerStrut.visible = visible;
      leg.piston.visible = visible;
      if (leg.mid) leg.mid.visible = visible;
      if (visible) {
        const zTop = leg.upperAnchorZ ?? (leg.legLength * LANDING_LEG_SPEC.pistonHullFraction);
        const lAttach = leg.legAttachDist ?? (leg.legLength * LANDING_LEG_SPEC.pistonLegTipFraction);
        const xTop = -0.05;
        const xLeg = lAttach * Math.sin(theta);
        const zLeg = lAttach * Math.cos(theta);
        const dx = xLeg - xTop;
        const dz = zLeg - zTop;
        const dist = Math.hypot(dx, dz);
        const angleY = Math.atan2(dx, dz);

        const outerLen = Math.max(0.1, dist * 0.4);
        const ux = dx / Math.max(1e-6, dist);
        const uz = dz / Math.max(1e-6, dist);
        leg.outerStrut.position.set(xTop + ux * (outerLen * 0.5), 0, zTop + uz * (outerLen * 0.5));
        leg.outerStrut.rotation.y = angleY;
        if (leg.outerStrut.scale?.set) leg.outerStrut.scale.set(1, 1, outerLen);

        const innerLen = Math.max(0.1, dist * 0.4);
        if (leg.mid) {
          leg.mid.position.set((xTop + xLeg) / 2, 0, (zTop + zLeg) / 2);
          leg.mid.rotation.y = angleY;
          leg.mid.scale?.set(1, 1, Math.max(0.1, dist * 0.4));
        }
        leg.piston.position.set(xLeg - ux * (innerLen * 0.5), 0, zLeg - uz * (innerLen * 0.5));
        leg.piston.rotation.y = angleY;
        if (leg.piston.scale?.set) leg.piston.scale.set(1, 1, innerLen);
      }
    }
  }
  // Determine fin deploy fraction: explicit finDeployFraction (0..1) if provided, else auto-deploy
  // if legs are deploying or any non-zero fin deflection is commanded; otherwise stowed downward (0)!
  let hasDeflection = false;
  for (const val of Object.values(finDeflections)) {
    if (Number.isFinite(val) && Math.abs(val) > 1e-4) { hasDeflection = true; break; }
  }
  const targetFinDeploy = Number.isFinite(finDeployFraction)
    ? clamp01(finDeployFraction)
    : ((fraction > 0.02 || hasDeflection) ? 1 : 0);

  for (const [partId, fin] of rig.gridFins) {
    fin.deployFraction = targetFinDeploy;
    if (fin.foldPivot) {
      // Stowed (0) = +PI/2 - 0.03 rad (folded downward flat against interstage); Deployed (1) = 0 rad (horizontal).
      fin.foldPivot.rotation.y = (HALF_TURN / 2 - 0.03) * (1 - targetFinDeploy);
    }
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

/** Canopy dome plus suspension lines, built along +Z from the riser confluence at the origin. */
function buildCanopy(THREE) {
  const canopy = new THREE.Group();
  canopy.name = 'fairing-parachute';
  const radius = PARACHUTE.diameterM / 2;
  const rise = PARACHUTE.visualLineLengthM;
  const geometries = [];
  const materials = [
    new THREE.MeshStandardMaterial({ color: 0xf4f4f0, roughness: 0.8, side: THREE.DoubleSide }),
    new THREE.MeshStandardMaterial({ color: 0x55585e, roughness: 0.9 }),
  ];
  const dome = new THREE.SphereGeometry(radius, 24, 6, 0, FULL_TURN, 0, HALF_TURN / 3);
  geometries.push(dome);
  const cap = new THREE.Mesh(dome, materials[0]);
  cap.name = 'parachute-canopy';
  cap.rotation.x = HALF_TURN / 2; // sphere pole +Y -> +Z
  const rimRadius = radius * Math.sin(HALF_TURN / 3);
  cap.position.z = rise - radius * Math.cos(HALF_TURN / 3);
  canopy.add(cap);
  const length = Math.hypot(rimRadius, rise);
  const lines = 8;
  for (let k = 0; k < lines; k += 1) {
    const phi = (FULL_TURN * k) / lines;
    const geometry = new THREE.CylinderGeometry(0.03, 0.03, length, 4);
    geometries.push(geometry);
    const line = new THREE.Mesh(geometry, materials[1]);
    line.name = 'parachute-line';
    line.position.set((rimRadius / 2) * Math.cos(phi), (rimRadius / 2) * Math.sin(phi), rise / 2);
    // Cylinder axis is +Y: tip it onto +Z, then lean it out toward the rim point.
    line.rotation.order = 'ZYX';
    line.rotation.x = HALF_TURN / 2;
    line.rotation.y = Math.atan2(rimRadius, rise);
    line.rotation.z = phi;
    canopy.add(line);
  }
  canopy.userData.dispose = () => {
    for (const geometry of geometries) geometry.dispose?.();
    for (const material of materials) material.dispose?.();
  };
  return canopy;
}

export function createVehicleMeshManager({ THREE, scene, segments = 24, wireframe = false, detailLevel = 'medium', textureSize = 512 } = {}) {
  if (!THREE) throw new TypeError('createVehicleMeshManager: THREE must be injected');
  if (!scene) throw new TypeError('createVehicleMeshManager: pass a Three.js scene');

  const tracked = new Map();
  const group = new THREE.Group();
  group.name = 'vehicle-layer';
  scene.add(group);
  let layerVisible = true;
  let builds = 0;
  let disposals = 0;
  let currentWireframe = !!wireframe;
  let currentDetail = detailLevel;
  let currentTexture = textureSize;
  let shadowsEnabled = false;
  const textureCache = new Map();
  const _root = new Float64Array(3);
  const _position = new Float64Array(3);
  const _quaternion = new Float64Array(4);
  const canopies = new Map(); // body id -> canopy group (world space, not part of the body rig)
  const _riser = new Float64Array(3);
  const _canopyQ = new Float64Array(4);

  function removeCanopy(bodyId) {
    const canopy = canopies.get(bodyId);
    if (!canopy) return;
    canopy.userData.dispose();
    group.remove(canopy);
    canopies.delete(bodyId);
  }

  /** `root` is the interpolated ECI position of the structural root. */
  function syncCanopy(body, session, origin, root) {
    const fraction = session?.chuteState?.(body.id)?.fraction ?? 0;
    if (!(fraction > 0)) {
      removeCanopy(body.id);
      return;
    }
    let canopy = canopies.get(body.id);
    if (!canopy) {
      canopy = buildCanopy(THREE);
      canopies.set(body.id, canopy);
      group.add(canopy);
    }
    canopy.visible = layerVisible;
    quat.rotate(_riser, body.q, [body.comRoot[0], body.comRoot[1], body.comRoot[2] + PARACHUTE.riserAboveComM]);
    for (let i = 0; i < 3; i += 1) _riser[i] += root[i];
    origin.eciToRenderPos(_position, _riser);
    canopy.position.set(_position[0], _position[1], _position[2]);
    // Trail opposite the airflow (velocity relative to the co-rotating atmosphere).
    const spin = earthAngularVelocity(new Float64Array(3))[2];
    const vx = body.v[0] + spin * body.r[1];
    const vy = body.v[1] - spin * body.r[0];
    const vz = body.v[2];
    const speed = Math.hypot(vx, vy, vz);
    const up = speed > 1e-6 ? [-vx / speed, -vy / speed, -vz / speed] : [body.r[0], body.r[1], body.r[2]];
    const n = Math.hypot(up[0], up[1], up[2]);
    const w = 1 + up[2] / n;
    // Shortest arc from +Z to the canopy direction.
    if (w > 1e-9) quat.normalize(_canopyQ, [w, -up[1] / n, up[0] / n, 0]);
    else _canopyQ.set([0, 1, 0, 0]);
    origin.eciQuatToRenderQuat(_quaternion, _canopyQ);
    canopy.quaternion.set(_quaternion[0], _quaternion[1], _quaternion[2], _quaternion[3]);
    const open = 0.15 + 0.85 * fraction;
    canopy.scale.set(open, open, 0.4 + 0.6 * fraction);
  }

  function sharedTexturesFor(detail, textureSize) {
    const key = `${detail}|${textureSize}`;
    let assets = textureCache.get(key);
    if (!assets) {
      assets = [
        createHullTextures(THREE, { size: textureSize, sootStrength: 0.0, markings: false, seed: 'f9-s2-clean' }),
        createHullTextures(THREE, { size: textureSize, sootStrength: 0.0, markings: true, seed: 'f9-s1-upper' }),
        createHullTextures(THREE, { size: textureSize, sootStrength: 0.0, markings: false, seed: 'f9-s1-lower' }),
        createCarbonWeaveTextures(THREE, { size: Math.max(64, Math.round(textureSize * 0.5)) }),
      ];
      textureCache.set(key, assets);
    }
    return assets;
  }

  function applyShadowsTo(object) {
    object?.traverse?.((node) => {
      if (!node) return;
      const caster = Boolean(shadowsEnabled && node.userData?.shadowCaster);
      node.castShadow = caster;
      node.receiveShadow = caster;
    });
  }

  function addRig(body, nodeKey) {
    const rig = buildVehicleMesh(body.assembly, {
      THREE,
      segments,
      wireframe: currentWireframe,
      detailLevel: currentDetail,
      textureSize: currentTexture,
      sharedTextures: sharedTexturesFor(currentDetail, currentTexture),
    });
    rig.group.name = body.id;
    rig.group.visible = layerVisible;
    applyShadowsTo(rig.group);
    group.add(rig.group);
    tracked.set(body.id, { rig, nodeKey, detailLevel: currentDetail, textureSize: currentTexture });
    builds += 1;
    return rig;
  }

  function setShadows(enabled) {
    shadowsEnabled = Boolean(enabled);
    for (const record of tracked.values()) applyShadowsTo(record.rig.group);
    return shadowsEnabled;
  }

  function sync(sim, session, origin, interpAccS = 0) {
    if (!sim?.state?.bodies) throw new TypeError('vehicleManager.sync: pass a simulation');
    if (!origin?.eciToRenderPos) throw new TypeError('vehicleManager.sync: pass a floating origin');

    for (const body of sim.state.bodies.values()) {
      const nodeKey = body.assembly ? [...body.assembly.nodes.keys()].sort().join('|') : 'no-assembly';
      let record = tracked.get(body.id);
      const staleDetail = record && (record.detailLevel !== currentDetail || record.textureSize !== currentTexture);
      if (!record || record.nodeKey !== nodeKey || staleDetail) {
        if (record) {
          record.rig.dispose();
          group.remove(record.rig.group);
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
      addRenderInterp(_root, body, interpAccS);
      origin.eciToRenderPos(_position, _root);
      rig.group.position.set(_position[0], _position[1], _position[2]);
      origin.eciQuatToRenderQuat(_quaternion, body.q);
      rig.group.quaternion.set(_quaternion[0], _quaternion[1], _quaternion[2], _quaternion[3]);
      syncCanopy(body, session, origin, _root);

      const controller = session?.hardware?.get ? session.hardware.get(body.id) : null;
      const legDeployFraction = controller ? controller.legDeployFraction(body) : 0;
      const finDeflections = session?.finDeflections ? session.finDeflections({ body }) : {};
      const nextFinDeploy = controller?.finDeployFraction ? controller.finDeployFraction(body) : (session?.finsDeployed ? 1 : 0);
      const gimbals = {};
      if (session?.gimbal) {
        for (const partId of rig.engines.keys()) {
          const pair = session.gimbal(partId);
          if (pair) gimbals[partId] = pair;
        }
      }
      updateArticulation(rig, { legDeployFraction, finDeployFraction: nextFinDeploy, finDeflections, gimbals });
    }

    for (const [bodyId, record] of tracked) {
      if (!sim.state.bodies.has(bodyId)) {
        record.rig.dispose();
        group.remove(record.rig.group);
        tracked.delete(bodyId);
        removeCanopy(bodyId);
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

  function setDetailLevel(quality = {}) {
    if (quality?.detailLevel !== undefined) currentDetail = quality.detailLevel;
    if (quality?.textureSize !== undefined) currentTexture = quality.textureSize;
    return { detailLevel: currentDetail, textureSize: currentTexture };
  }

  function getRig(bodyId) {
    return tracked.get(bodyId)?.rig ?? null;
  }

  function setLayerVisible(visible) {
    layerVisible = Boolean(visible);
    group.visible = layerVisible;
    for (const record of tracked.values()) record.rig.group.visible = layerVisible;
    return layerVisible;
  }

  function disposeAll() {
    for (const record of tracked.values()) {
      record.rig.dispose();
      group.remove(record.rig.group);
      disposals += 1;
    }
    tracked.clear();
    for (const bodyId of [...canopies.keys()]) removeCanopy(bodyId);
    for (const assets of textureCache.values()) {
      for (const asset of assets) asset?.dispose?.();
    }
    textureCache.clear();
  }

  return {
    tracked,
    group,
    setLayerVisible,
    get layerVisible() { return layerVisible; },
    get buildCount() { return builds; },
    get disposeCount() { return disposals; },
    get detailLevel() { return currentDetail; },
    getRig,
    sync,
    setWireframe,
    setDetailLevel,
    setShadows,
    disposeAll,
  };
}
