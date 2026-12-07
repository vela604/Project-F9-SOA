// Procedural vehicle mesh description from the part tree (S16, Plan §9.3).
//
// This module is pure: it turns an S10 assembly into plain "mesh specs" (shape + pose + material
// key), which `vehicle-view.js` converts into THREE geometry. Keeping the description separate
// means the pad/orbit look can be tested (part coverage, dimensions, transforms) in Node without a
// GPU, and a later LOD or instancing pass can consume the same specs.
//
// Axis convention: every spec is in ROOT-part coordinates with +Z toward the nose, the same axes
// the simulation uses. Shapes are described along +Z and are centred at `centerZ` where a shape is
// symmetric; `position` + `quaternion` place the part itself (assembly.transformOf).
//
// Visual approximations (not simulation data):
//   * engine nozzles have no published length: a frustum of 1.6 x exit radius is drawn from the
//     exit plane (the one established dimension is performance.exitArea, so the radius comes from it);
//   * stowed legs are drawn folded down along the body (physics only defines foot points when the
//     legs are deployed, so there is no stowed-foot convention to follow);
//   * RCS blocks and the payload use fixed small boxes/cylinders: the data records their mass and
//     layout, not their outer mould line.

import { materialKeyForPart } from './palette.js';

const CLOSED_TURN = Math.PI * 2;
const DOME_SEGMENTS = 6;

function normalize3(v) {
  const n = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / n, v[1] / n, v[2] / n];
}

/** Quaternion [w,x,y,z] taking +Z onto `direction` (unit). */
function quatFromZ(direction) {
  const [dx, dy, dz] = normalize3(direction);
  if (dz < -1 + 1e-12) return [0, 1, 0, 0]; // 180 deg about X
  const axis = [-dy, dx, 0];
  const w = 1 + dz;
  const n = Math.hypot(axis[0], axis[1], axis[2], w) || 1;
  return [w / n, axis[0] / n, axis[1] / n, axis[2] / n];
}

/**
 * Tank outer skin as a lathe profile [[radius, z], ...], aft point first. The domed ends are
 * internal structure: the visible vehicle is one smooth cylinder at the tank's outer radius, so
 * consecutive tanks do not read as separate pill-shaped canisters.
 */
function tankSkinProfile(params) {
  const r = params.outerRadius;
  const height = params.aftDomeHeight + params.barrelLength + params.forwardDomeHeight;
  return [[r, 0], [r, height]];
}

/** Fairing/ogive silhouette [[radius, z], ...] from the aft plane up. */
function ogiveProfile(params) {
  const r = params.radius;
  const cylinder = params.cylinderLength;
  const ogive = params.ogiveLength;
  const profile = [[r, 0], [r, cylinder]];
  for (let i = 1; i <= DOME_SEGMENTS * 2; i += 1) {
    const t = (i / (DOME_SEGMENTS * 2)) * (Math.PI / 2);
    profile.push([r * Math.cos(t), cylinder + ogive * Math.sin(t)]);
  }
  return profile;
}

function structureSpec(part) {
  const g = part.geometry;
  const params = part.params ?? {};
  if (g.type === 'cylinder') {
    const radius = params.radius;
    const height = params.length ?? g.length;
    const partial = (g.ringFraction ?? 1) < 1;
    return {
      role: 'structure',
      material: materialKeyForPart(part),
      shape: { type: 'cylinder', radius, height, phiStart: 0, phiLength: CLOSED_TURN * (g.ringFraction ?? 1), doubleSided: partial, centerZ: height / 2 },
    };
  }
  if (g.type === 'frustum') {
    return {
      role: 'structure',
      material: materialKeyForPart(part),
      shape: {
        type: 'frustum',
        radiusBottom: params.aftRadius,
        radiusTop: params.forwardRadius,
        height: params.length ?? g.length,
        phiStart: 0,
        phiLength: CLOSED_TURN,
        centerZ: (params.length ?? g.length) / 2,
      },
    };
  }
  if (g.type === 'ogiveCylinder') {
    // A fairing half is half a shell in the part's own frame; the other half is the other part,
    // whose pose already carries the 180 deg turn. Adding a sector offset here would rotate it
    // back onto the first half.
    const ring = g.ringFraction ?? 1;
    return {
      role: 'structure',
      material: materialKeyForPart(part),
      shape: { type: 'lathe', profile: ogiveProfile(params), segments: 'shell', phiStart: 0, phiLength: CLOSED_TURN * ring, doubleSided: ring < 1 },
    };
  }
  return null;
}

function legSpecs(part, pose, legsDeploy) {
  const p = part.params ?? {};
  const count = p.legCount ?? 4;
  const length = p.legLength;
  const attachRadius = p.attachRadius ?? 0;
  const stowedTilt = p.stowedTilt ?? 0.1;
  const deployedTilt = p.deployedTilt ?? 0.6;
  const outerRadius = (p.outerDiameter ?? 0.16) / 2;
  const specs = [];
  for (let i = 0; i < count; i += 1) {
    const phi = (CLOSED_TURN * i) / count;
    const cos = Math.cos(phi);
    const sin = Math.sin(phi);
    // Stowed: folded down along the body. Deployed: outward and down by deployedTilt.
    const stowed = normalize3([Math.sin(stowedTilt) * cos, Math.sin(stowedTilt) * sin, -Math.cos(stowedTilt)]);
    const deployed = normalize3([Math.sin(deployedTilt) * cos, Math.sin(deployedTilt) * sin, -Math.cos(deployedTilt)]);
    const direction = normalize3([
      stowed[0] + (deployed[0] - stowed[0]) * legsDeploy,
      stowed[1] + (deployed[1] - stowed[1]) * legsDeploy,
      stowed[2] + (deployed[2] - stowed[2]) * legsDeploy,
    ]);
    // The stowed strut lies along the body and must end at its aft plane (the pad surface), not
    // 2.5 m below it: drawing the full 10 m length downward would push the feet into the ground.
    const stowLength = Math.max(0.5, Math.min(length, pose.position[2] / Math.max(0.2, -stowed[2])));
    const drawnLength = stowLength + (length - stowLength) * legsDeploy;
    const hinge = [
      pose.position[0] + attachRadius * cos,
      pose.position[1] + attachRadius * sin,
      pose.position[2],
    ];
    specs.push({
      partId: part.id,
      role: 'leg',
      material: 'leg',
      position: hinge,
      quaternion: quatFromZ(direction),
      shape: { type: 'leg', length: drawnLength, radius: outerRadius, footRadius: 0.28, direction },
    });
  }
  return specs;
}

/**
 * Build mesh specs for every visible part of an assembly.
 * @param {object} assembly  S10 assembly
 * @param {{legsDeploy?:number}} [options] 0 = stowed, 1 = fully deployed
 * @returns {object[]} frozen specs `{ partId, role, material, position, quaternion, shape }`
 */
export function buildMeshSpecs(assembly, { legsDeploy = 0 } = {}) {
  if (!assembly || typeof assembly.nodes?.values !== 'function' || typeof assembly.transformOf !== 'function') {
    throw new TypeError('buildMeshSpecs: needs an S10 assembly');
  }
  if (!(typeof legsDeploy === 'number' && Number.isFinite(legsDeploy) && legsDeploy >= 0 && legsDeploy <= 1)) {
    throw new RangeError(`buildMeshSpecs: legsDeploy must be in [0, 1], got ${String(legsDeploy)}`);
  }
  const specs = [];
  for (const part of assembly.nodes.values()) {
    const pose = assembly.transformOf(part.id);
    const base = { partId: part.id, position: Array.from(pose.position), quaternion: Array.from(pose.orientation) };
    const caps = part.capabilities ?? {};

    if (part.geometry?.type === 'legSet') {
      specs.push(...legSpecs(part, pose, legsDeploy));
      continue;
    }
    if (part.geometry) {
      const spec = structureSpec(part);
      if (spec) specs.push({ ...base, ...spec });
      continue;
    }
    if (caps.resolvedEngine) {
      const area = caps.resolvedEngine.exitAreaM2;
      if (!(area > 0)) continue;
      const radius = Math.sqrt(area / Math.PI);
      const height = radius * 1.6;
      specs.push({
        ...base,
        role: 'engine',
        material: 'engine',
        shape: {
          type: 'frustum',
          radiusBottom: radius,
          radiusTop: radius * 0.42,
          height,
          centerZ: height / 2,
          phiStart: 0,
          phiLength: CLOSED_TURN,
        },
      });
      continue;
    }
    if (caps.propellantTank) {
      const tank = caps.propellantTank.tank;
      if (!tank?.params?.outerRadius) continue;
      specs.push({
        ...base,
        role: 'tank',
        material: 'tank',
        shape: { type: 'lathe', profile: tankSkinProfile(tank.params), segments: 'tank', phiStart: 0, phiLength: CLOSED_TURN },
      });
      continue;
    }
    if (caps.aeroSurface?.kind === 'grid-fin') {
      const area = caps.aeroSurface.referenceAreas?.normal ?? 0.27;
      const chord = caps.aeroSurface.referenceLength ?? 0.4;
      const span = area / chord;
      const azimuth = Math.atan2(pose.position[1], pose.position[0]);
      specs.push({
        ...base,
        role: 'gridFin',
        material: 'fin',
        shape: { type: 'plate', span, chord, thickness: 0.06, azimuth, centerZ: 0 },
      });
      continue;
    }
    if (caps.rcsLayout) {
      specs.push({
        ...base,
        role: 'rcs',
        material: 'metal',
        shape: { type: 'box', size: [0.7, 0.7, 0.45], centerZ: 0 },
      });
      continue;
    }
    if (part.kind === 'payload') {
      specs.push({
        ...base,
        role: 'payload',
        material: 'payload',
        shape: { type: 'cylinder', radius: 1.2, height: 2.5, phiStart: 0, phiLength: CLOSED_TURN, centerZ: 1.25 },
      });
    }
  }
  return Object.freeze(specs.map((spec) => Object.freeze({ ...spec, shape: Object.freeze(spec.shape) })));
}

/** Summary counts by role, for HUD lines and tests. */
export function summarizeSpecs(specs) {
  const byRole = {};
  for (const spec of specs) byRole[spec.role] = (byRole[spec.role] ?? 0) + 1;
  return Object.freeze({ total: specs.length, byRole });
}
